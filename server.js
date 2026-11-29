import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { DatabaseSync } from "node:sqlite";

const app = express();
const PORT = process.env.PORT || 3001;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "1kb" }));

// --- Play count (SQLite) ---
const PLAYCOUNT_DB_PATH =
  process.env.PLAYCOUNT_DB_PATH || path.join(__dirname, "data", "playcount.db");
fs.mkdirSync(path.dirname(PLAYCOUNT_DB_PATH), { recursive: true });

const db = new DatabaseSync(PLAYCOUNT_DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS play_counts (
    path TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    last_played_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_play_counts_count ON play_counts (count DESC);
`);

const incrementPlayStmt = db.prepare(`
  INSERT INTO play_counts (path, count, last_played_at) VALUES (?, 1, ?)
  ON CONFLICT(path) DO UPDATE SET
    count = count + 1,
    last_played_at = excluded.last_played_at
  RETURNING count
`);
const topPlayedStmt = db.prepare(
  "SELECT path, count FROM play_counts ORDER BY count DESC, last_played_at DESC LIMIT ?",
);

const UMAMI_BASE_URL = process.env.UMAMI_BASE_URL?.replace(/\/$/, "");
const UMAMI_WEBSITE_ID = process.env.UMAMI_WEBSITE_ID;
const UMAMI_API_KEY = process.env.UMAMI_API_KEY;
const UMAMI_START_AT = toMilliseconds(process.env.UMAMI_START_AT, 0);

function toMilliseconds(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }

  const numericValue = Number(value);
  if (Number.isFinite(numericValue)) {
    return numericValue < 1e12 ? numericValue * 1000 : numericValue;
  }

  const parsedDate = Date.parse(value);
  return Number.isNaN(parsedDate) ? fallback : parsedDate;
}

function getUmamiAuthHeader() {
  if (UMAMI_API_KEY) {
    return `Bearer ${UMAMI_API_KEY}`;
  }
  return null;
}

async function fetchUmamiVisitors() {
  if (!UMAMI_BASE_URL) {
    throw new Error("UMAMI_BASE_URL is not configured");
  }

  if (!UMAMI_WEBSITE_ID) {
    throw new Error("UMAMI_WEBSITE_ID is not configured");
  }

  const authHeader = getUmamiAuthHeader();
  if (!authHeader) {
    throw new Error("UMAMI_API_KEY is not configured");
  }

  const params = new URLSearchParams({
    startAt: String(UMAMI_START_AT),
    endAt: String(Date.now()),
  });

  const requestUrl = `${UMAMI_BASE_URL}/api/websites/${UMAMI_WEBSITE_ID}/stats?${params.toString()}`;

  const response = await fetch(requestUrl, {
    headers: {
      Accept: "application/json",
      Authorization: authHeader,
    },
  });

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 404) {
      throw new Error(
        `Umami API request failed (404) for ${requestUrl}. ` +
          "This base URL does not appear to expose the Umami admin API. " +
          "Point UMAMI_BASE_URL at the actual Umami API origin, not the public site URL.",
      );
    }
    throw new Error(
      `Umami API request failed (${response.status}): ${errText}`,
    );
  }

  const stats = await response.json();
  if (typeof stats?.visitors !== "number") {
    throw new Error(
      "Umami API response does not contain numeric visitors field",
    );
  }

  return stats.visitors;
}

app.get("/api/visitor-count", async (req, res) => {
  try {
    const count = await fetchUmamiVisitors();
    res.json({ count });
  } catch (error) {
    console.error("Failed to fetch Umami visitor count:", error);
    res.status(500).json({ error: "Failed to fetch visitor count from Umami" });
  }
});

app.post("/api/visitor-count", async (req, res) => {
  try {
    const count = await fetchUmamiVisitors();
    res.json({ count });
  } catch (error) {
    console.error("Failed to fetch Umami visitor count:", error);
    res.status(500).json({ error: "Failed to fetch visitor count from Umami" });
  }
});

// Prefer the built dist/audio (production) over public/audio (local dev),
// so the production image only needs to ship dist/ and not a duplicate public/audio.
function getAudioDir() {
  const distAudioDir = path.join(__dirname, "dist", "audio");
  if (fs.existsSync(distAudioDir)) {
    return distAudioDir;
  }
  return path.join(__dirname, "public", "audio");
}

// get the count of audio files
app.get("/api/file-count", (req, res) => {
  const audioDir = getAudioDir();
  fs.readdir(audioDir, (err, files) => {
    if (err) {
      res.status(500).json({ error: "Directory not found" });
    } else {
      const count = files.filter((f) => f !== "audioList.json").length;
      res.json({ count });
    }
  });
});

//use latest dateAdded in audioList.json as update timestamp
app.get("/api/lastmod", (req, res) => {
  const audioListPath = path.join(getAudioDir(), "audioList.json");
  fs.readFile(audioListPath, "utf-8", (err, data) => {
    if (err) {
      res.status(500).json({ error: "File not found" });
      return;
    }
    try {
      const list = JSON.parse(data);
      const latest = list.reduce((max, item) => {
        if (item.dateAdded && (!max || item.dateAdded > max)) {
          return item.dateAdded;
        }
        return max;
      }, null);
      res.json({ lastModified: latest || null });
    } catch (e) {
      res.status(500).json({ error: "Invalid JSON" });
    }
  });
});

// Cache the set of valid audio paths, reloading when audioList.json changes,
// so play counts can only be recorded for audio that actually exists.
let audioPathCache = { mtimeMs: -1, paths: new Set() };
function getValidAudioPaths() {
  const audioListPath = path.join(getAudioDir(), "audioList.json");
  const { mtimeMs } = fs.statSync(audioListPath);
  if (mtimeMs !== audioPathCache.mtimeMs) {
    const list = JSON.parse(fs.readFileSync(audioListPath, "utf-8"));
    audioPathCache = {
      mtimeMs,
      paths: new Set(list.map((item) => item.path)),
    };
  }
  return audioPathCache.paths;
}

// record one play of an audio file
app.post("/api/play", (req, res) => {
  const audioPath = req.body?.path;
  if (typeof audioPath !== "string") {
    res.status(400).json({ error: "Missing path" });
    return;
  }
  try {
    if (!getValidAudioPaths().has(audioPath)) {
      res.status(404).json({ error: "Unknown audio" });
      return;
    }
    const { count } = incrementPlayStmt.get(audioPath, Date.now());
    res.json({ path: audioPath, count });
  } catch (error) {
    console.error("Failed to record play:", error);
    res.status(500).json({ error: "Failed to record play" });
  }
});

// top played audio files, most played first
app.get("/api/top-played", (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  try {
    const validPaths = getValidAudioPaths();
    // over-fetch a little so removed audio files don't shrink the list
    const rows = topPlayedStmt
      .all(limit + 20)
      .filter((row) => validPaths.has(row.path))
      .slice(0, limit);
    res.json({ items: rows });
  } catch (error) {
    console.error("Failed to fetch top played:", error);
    res.status(500).json({ error: "Failed to fetch top played" });
  }
});

// Serve static files from dist (production build)
app.use(express.static(path.join(__dirname, "dist")));

// SPA fallback
app.get(/^\/(?!api).*/, (req, res) => {
  res.sendFile(path.join(__dirname, "dist", "index.html"));
});

app.listen(PORT, () => {
  console.log(`Backend running on port ${PORT}`);
});
