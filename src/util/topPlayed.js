import { ref, computed } from "vue";

const TOP_LIMIT = 20;

export function recordPlay(path) {
  // fire-and-forget; keepalive lets the request finish even if the page unloads
  return fetch("/api/play", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
    keepalive: true,
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

export function topPlayed(audioList) {
  const open = ref(false);
  const loading = ref(false);
  const error = ref(false);
  const items = ref([]);

  const topList = computed(() => {
    const byPath = new Map(audioList.value.map((a) => [a.path, a]));
    return items.value
      .filter((item) => byPath.has(item.path))
      .map((item) => ({ ...byPath.get(item.path), count: item.count }));
  });

  async function refresh() {
    loading.value = true;
    try {
      const res = await fetch(`/api/top-played?limit=${TOP_LIMIT}`);
      if (!res.ok) throw new Error(res.statusText);
      const data = await res.json();
      items.value = Array.isArray(data.items) ? data.items : [];
      error.value = false;
    } catch (e) {
      error.value = true;
    } finally {
      loading.value = false;
    }
  }

  // update the visible list with a server-confirmed count, without refetching
  function applyCount(path, count) {
    if (!open.value || typeof count !== "number") return;
    const next = items.value.filter((item) => item.path !== path);
    next.push({ path, count });
    next.sort((a, b) => b.count - a.count);
    items.value = next.slice(0, TOP_LIMIT);
  }

  function toggle() {
    open.value = !open.value;
    if (open.value) refresh();
  }

  return { open, loading, error, topList, refresh, applyCount, toggle };
}
