import { withDatabase } from "./translation-cache.mjs";

function localDay() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
}

function emptyStats() {
  return { calls: 0, failures: 0, hits: 0, misses: 0, promptTokens: 0, completionTokens: 0,
    latencyMs: 0, reported: 0, priced: 0, estimatedCost: 0 };
}

function addTotals(target, delta) {
  for (const name of Object.keys(target)) {
    if (Number.isFinite(delta[name])) target[name] += delta[name];
  }
}

// The page and translators can run in separate workers. Merge only numeric
// deltas under the SQLite write lock, keeping a single local day's totals.
function update(day, delta) {
  return withDatabase("usage.sqlite", (db) => {
    db.exec("CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, totals TEXT)");
    const stats = emptyStats();
    const row = db.prepare("SELECT totals FROM usage WHERE day = ?").get(day);
    if (row) addTotals(stats, JSON.parse(row.totals));
    addTotals(stats, delta);
    if (day === localDay()) {
      db.prepare("DELETE FROM usage WHERE day <> ?").run(day);
      db.prepare("INSERT OR REPLACE INTO usage VALUES (?, ?)").run(day, JSON.stringify(stats));
    }
    return stats;
  });
}

let day = localDay();
let delta = emptyStats();
let timer;
let writing = Promise.resolve();
function flush() {
  clearTimeout(timer);
  timer = undefined;
  const date = day;
  const batch = delta;
  delta = emptyStats();
  writing = writing.then(() => update(date, batch)).catch(() => {
    if (date === day) addTotals(delta, batch);
  });
  return writing;
}

export function recordMetric(code, data) {
  const today = localDay();
  if (day !== today) {
    day = today;
    delta = emptyStats();
  }
  switch (code) {
    case "cache_hit": delta.hits++; break;
    case "cache_miss": delta.misses++; break;
    case "translation_success":
    case "translation_failure":
      delta.calls++;
      if (code === "translation_failure") delta.failures++;
      delta.latencyMs += data.latencyMs;
      break;
    case "translation_usage":
      if (data.reported) delta.reported++;
      if (data.reported && data.priced) delta.priced++;
      delta.promptTokens += data.promptTokens;
      delta.completionTokens += data.completionTokens;
      delta.estimatedCost += data.estimatedCost;
      break;
    default: return;
  }
  timer ??= setTimeout(flush, 50);
}

export async function todayStats() {
  await flush();
  const stats = await update(localDay(), {});
  const lookups = stats.hits + stats.misses;
  return { ...stats, averageMs: stats.calls ? Math.round(stats.latencyMs / stats.calls) : null,
    hitRate: lookups ? Math.round(stats.hits * 1000 / lookups) / 10 : null };
}
