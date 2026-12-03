// Keeps an answer in this server's memory for a few seconds, so a crowd opening the same page
// causes one database query each few seconds instead of one per visitor. Visitors who arrive while
// the query is still running wait for that same query, they don't start their own. A failed query
// is not kept. Only for answers that are the same for everyone: never per user data.
export function shortCache<K, T>(ttlMs: number, load: (key: K) => Promise<T>) {
  const saved = new Map<string, { until: number; value: Promise<T> }>();

  return (key: K): Promise<T> => {
    const name = String(key);
    const hit = saved.get(name);
    if (hit && Date.now() < hit.until) return hit.value;

    const value = load(key);
    saved.set(name, { until: Date.now() + ttlMs, value });
    value.catch(() => {
      if (saved.get(name)?.value === value) saved.delete(name);
    });
    return value;
  };
}
