import { withDatabase } from "./translation-cache.mjs";

function localDay() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
}

function emptyStats() {
  return { calls: 0, failures: 0, hits: 0, misses: 0, promptTokens: 0, completionTokens: 0,
    latencyMs: 0, reported: 0, priced: 0, estimatedCost: 0,
    inputs: 0, inputMs: 0, modelStreams: 0, modelMs: 0, translatedStreams: 0, firstMs: 0,
    historyHits: 0, historyMisses: 0, attempts: 0, retries: 0, fallbacks: 0, lastError: null };
}

function addTotals(target, delta) {
  for (const name of Object.keys(target)) {
    if (name !== "lastError" && Number.isFinite(delta[name])) target[name] += delta[name];
  }
  const error = delta.lastError;
  if (Number.isFinite(error?.at) && error.at >= (target.lastError?.at ?? 0) && /^BILINGUAL_[A-Z0-9_]{1,64}$/.test(error.code)) {
    target.lastError = { code: error.code, at: error.at };
  }
}

// Multiple workers merge counters and the most recent diagnostic under one lock.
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

export function recordMetric(code, data = {}) {
  const today = localDay();
  if (day !== today) {
    day = today;
    delta = emptyStats();
  }
  if (code.endsWith("_failure") && data.reason && data.reason !== "BILINGUAL_CANCELLED"
    && data.reason !== "BILINGUAL_OUTPUT_TRANSLATION_FAILED") {
    delta.lastError = { code: data.reason, at: Date.now() };
  }
  switch (code) {
    case "input_ready":
      delta.inputs++;
      delta.inputMs += data.inputMs;
      break;
    case "model_content":
      delta.modelStreams++;
      delta.modelMs += data.modelMs;
      break;
    case "first_translation":
      delta.translatedStreams++;
      delta.firstMs += data.firstMs;
      break;
    case "history_hit": delta.historyHits++; break;
    case "history_miss": delta.historyMisses++; break;
    case "translation_call":
      delta.attempts++;
      if (data.retry) delta.retries++;
      break;
    case "translation_fallback": delta.fallbacks++; break;
    case "gateway_failure":
    case "stream_failure":
    case "request_failure": break;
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
      if (data.reported && data.priced) delta.estimatedCost += data.estimatedCost;
      break;
    default: return;
  }
  timer ??= setTimeout(flush, 50);
}

export async function todayStats() {
  await flush();
  const stats = await update(localDay(), {});
  const average = (sum, count) => count ? Math.round(sum / count) : null;
  const percent = (sum, count) => count ? Math.round(sum * 1000 / count) / 10 : null;
  return {
    ...stats,
    averageMs: average(stats.latencyMs, stats.calls),
    averageInputMs: average(stats.inputMs, stats.inputs),
    averageModelMs: average(stats.modelMs, stats.modelStreams),
    averageFirstMs: average(stats.firstMs, stats.translatedStreams),
    hitRate: percent(stats.hits, stats.hits + stats.misses),
    historyRate: percent(stats.historyHits, stats.historyHits + stats.historyMisses),
    retryRate: percent(stats.retries, stats.attempts),
  };
}
