import { digest, historySource, protect } from "./text.mjs";

// Persist only masked prose. Recover protected spans from the client's copy of
// the reply, even when the translation changed their order.
const TOKEN = /__BP_[a-f0-9]+_\d+__/g;

export function encodeOriginal(original, displayed) {
  const source = protect(original);
  if (!source.tokenValues.length) return digest(original) + ":" + original;
  const positions = new Map();
  for (const [index, value] of protect(displayed).tokenValues.entries()) {
    if (!positions.has(value)) positions.set(value, []);
    positions.get(value).push(index);
  }
  const indexes = source.tokenValues.map((value) => positions.get(value)?.pop());
  if (indexes.includes(undefined)) return null;
  let next = 0;
  const masked = source.masked.replace(TOKEN, () => "__BP_0_" + indexes[next++] + "__");
  return digest(original) + ":" + masked;
}

export function decodeOriginal(record, displayed) {
  if (typeof record !== "string") return;
  const masked = record.slice(65);
  const tokenValues = masked.includes("__BP_0_") ? protect(displayed).tokenValues : [];
  const original = masked.replace(/__BP_0_(\d+)__/g, (_, index) => tokenValues[index] ?? "");
  if (digest(original) === record.slice(0, 64)) return original;
}

// Keep exact keys for older caches and prefer them over environment-neutral
// keys. Only a truncated history starting at an assistant can use a shared key.
export function historyKeys(body, session, target) {
  const scope = digest(JSON.stringify([session, target]));
  let prefix = scope;
  let stablePrefix = scope;
  const keys = new Map();
  function pair(text, block) {
    const shared = digest(scope + ":" + text);
    const suffix = ":" + block + ":" + shared;
    const ids = [digest(prefix + suffix)];
    if (stablePrefix !== prefix) ids.push(digest("env:" + stablePrefix + suffix));
    return { ids, shared };
  }
  for (const [index, { role, content }] of body.messages.entries()) {
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const normalized = Array.isArray(blocks) ? blocks.map((block, position) => {
      if (block?.type !== "text") return block;
      if (role === "assistant" && typeof block.text === "string") {
        const { ids, shared } = pair(block.text, position);
        if (index === 0) ids.push(shared);
        keys.set(index + ":" + position, ids);
      }
      return ["text", block.text];
    }) : blocks;
    const exact = JSON.stringify([role, normalized]);
    let stable = exact;
    if (role === "user" && Array.isArray(normalized) && exact.includes("<environment_context>")) {
      const context = normalized.map((part) => part?.[0] === "text" && typeof part[1] === "string"
        ? ["text", historySource(part[1])] : part);
      stable = JSON.stringify([role, context]);
    }
    const same = stablePrefix === prefix && stable === exact;
    prefix = digest(prefix + exact);
    stablePrefix = same ? prefix : digest(stablePrefix + stable);
  }
  return { keys, pair };
}
