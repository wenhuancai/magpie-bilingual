import { digest, protect } from "./text.mjs";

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

// Hash the original, client-visible prefix before any request transformations.
// A shortened history beginning with an assistant turn may use the unique
// match. Edited branches with an explicit prefix require an exact match.
export function historyKeys(body, session, target) {
  const scope = digest(JSON.stringify([session, target]));
  let prefix = scope;
  const keys = new Map();
  function pair(text, block) {
    const shared = digest(scope + ":" + text);
    return [digest(prefix + ":" + block + ":" + shared), shared];
  }
  for (const [index, { role, content }] of body.messages.entries()) {
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const normalized = Array.isArray(blocks) ? blocks.map((block, position) => {
      if (block?.type !== "text") return block;
      if (role === "assistant" && typeof block.text === "string") {
        const ids = pair(block.text, position);
        keys.set(index + ":" + position, index === 0 ? ids : [ids[0]]);
      }
      return ["text", block.text];
    }) : blocks;
    prefix = digest(prefix + JSON.stringify([role, normalized]));
  }
  return { keys, pair };
}
