import { randomBytes, createHash } from "node:crypto";

export const hasChinese = (text) => /\p{Script=Han}/u.test(text);
export const digest = (text) => createHash("sha256").update(text).digest("hex");

const PRODUCT_NAMES = /\b(?:GitHub|GitLab|Git|React(?: Native)?|Vue|Docker|Node\.js|JavaScript|TypeScript|Python|Linux|Windows|macOS|OpenAI|Codex|Magpie|DeepSeek(?: Flash)?|npm|pnpm|Bun|Rust|Kubernetes|Redis|SQLite|Markdown)\b/g;

export function needsTranslation(text, direction) {
  if (direction === "en") return hasChinese(text);
  if (!/[a-zA-Z]{2}/.test(text)) return false;
  return !hasChinese(text) || /[a-zA-Z]/.test(text.replace(PRODUCT_NAMES, ""));
}

const GREETINGS = {
  en: new Map([["你好", "Hello"], ["您好", "Hello"], ["谢谢", "Thank you"], ["谢谢你", "Thank you"], ["非常感谢", "Thank you very much"]]),
  zh: new Map([["hello", "你好"], ["hi", "你好"], ["thanks", "谢谢"], ["thank you", "谢谢"], ["thank you very much", "非常感谢"]]),
};

export function localGreeting(text, direction) {
  const source = text.trim();
  if (source.length > 20 || /^(?: {4}|\t)/m.test(text)) return;
  const phrase = source.replace(/[。.!！]$/, "");
  const result = GREETINGS[direction].get(phrase.toLowerCase());
  if (!result) return;
  const mark = direction === "en" ? source.slice(phrase.length).replace("。", ".").replace("！", "!")
    : source.slice(phrase.length).replace(".", "。").replace("!", "！");
  return text.replace(source, result + mark);
}

// Codex can prepend several context records to one user text block. Exclude
// that prefix from the translation cache key even if its cwd or date changes.
export const AGENTS_HEADER = /# AGENTS\.md instructions(?: for [^\r\n]+|[ \t]*)\r?\n/;
const CODEX_CONTEXT = new RegExp([
  AGENTS_HEADER.source + /\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/.source,
  /<environment_context>[\s\S]*?<\/environment_context>/.source,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/.source,
  /<system-reminder>[\s\S]*?<\/system-reminder>/.source,
].join("|"), "g");
const CONTEXT_PREFIX = new RegExp("\\s*(?:" + CODEX_CONTEXT.source + ")(?:[ \\t]*\\r?\\n)*", "y");

function contextEnd(text) {
  if (!/^\s*(?:# AGENTS\.md|<)/.test(text)) return 0;
  let start = 0;
  CONTEXT_PREFIX.lastIndex = 0;
  while (CONTEXT_PREFIX.test(text)) start = CONTEXT_PREFIX.lastIndex;
  return start;
}

export function inputSource(text) {
  return text.slice(contextEnd(text));
}

// History may ignore a refreshed environment, but edits to rules and quoted
// examples must still distinguish conversation branches.
export function historySource(text) {
  const end = contextEnd(text);
  if (!end) return text;
  return text.slice(0, end).replace(CODEX_CONTEXT, (record) =>
    record.startsWith("<environment_context>") ? "<environment_context/>" : record) + text.slice(end);
}

// Sequential protection rules ordered from largest structural blocks to inline technical tokens.
const BLOCK_RULES = [
  // A context record embedded in prose or a code fence stays in place.
  CODEX_CONTEXT,
  // PEM keys and system/command XML tags
  /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----|<(local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g,
  // Protect pasted fences even when the opener follows prose. A closer may
  // be indented, longer than the opener or on the very next line.
  /(\x60{3,})(?!\x60)[^\x60\n]*\n[\s\S]*?(?:^[ \t]*\1\x60*[ \t]*(?=\r?$)|(?![\s\S]))|(~{3,})(?!~)[^\n]*\n[\s\S]*?(?:^[ \t]*\2~*[ \t]*(?=\r?$)|(?![\s\S]))|\x60+[^\x60\n]+\x60+/gm,
  // Declarations and assignments
  /(?:^|\n)[ \t]*(?:(?:const|let|var|import|function|class|def|from|return|throw)\s+[^\n]+|[A-Za-z_]\w*\s*=\s*[^\n]+)/g,
  // Indented code lines, control-flow headers, comments, and call lines
  /(?:^|\n)(?:[ \t]{4,}\S[^\n]*|[ \t]*(?:(?:if|for|while|switch|catch|with)\s*\([^\n]*|(?:if|for|while|elif|else|try|except|finally)\b[^\n]*:|(?:async\s+)?(?:function|def|class|public|private|protected|interface|struct|enum|fn|func)\b[^\n]*|(?:\/\/|\/\*|[{};])[^\n]*|[\w$.]+\s*\([^\n]*))/g,
];

const CALL_EXPRESSION_RULE = /\b(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*\s*\((?:[^()"'`\n]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)*\)/g;
const SECRET_ASSIGNMENT_RULE = /\b(?:api[_-]?key|password|secret|token)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const SHELL_COMMAND_RULE = /(?:^|\n)(?:[ \t]*)(?:\$ |> )?(?:npm|pnpm|yarn|bun|git|curl|wget|ssh|sudo|docker|kubectl|node|python3?|pip3?|cd|ls|cat|rm|mkdir|chmod|export)\s+[^\n]+/g;

// Streaming must not split a command or declaration before protect() sees it.
const CODE_LINES = [...BLOCK_RULES.slice(3), SHELL_COMMAND_RULE, SECRET_ASSIGNMENT_RULE]
  .map((rule) => new RegExp(rule.source, rule.ignoreCase ? "i" : ""));
export const isCodeLine = (line) => CODE_LINES.some((rule) => rule.test(line));
const JSON_FRAGMENT_RULE = /\{[^{}]*\}|\[[^\[\]\n]*\]/g;
// Leave the Markdown delimiters visible, even for URLs with parentheses.
const LINK_DESTINATION = /(?<=\]\()(?:[^()\n]|\([^()\n]*\))+(?=\))/g;
const MODAL_WORD = /^(?:MUST|NOT|SHOULD|SHALL|MAY|NEVER|ONLY|DO|REQUIRED|OPTIONAL)$/;
const INLINE_TOKEN_RULE = /https?:\/\/[^\s<>"'`，。；！？）]+|(?:\/|~\/|[A-Za-z]:\\)[\w./\\@~+\-\p{Script=Han}]+|[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}|(?:sk|ghp|gho|github_pat)-?[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~-]+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\$\{[^}]+\}|\$[A-Za-z_]\w*|<\/?[A-Za-z][^>\n]*>|\b[A-Za-z]\w*(?:[._/-][\w.-]+)+\b|\b[a-z]+[A-Z]\w*\b|\b[A-Z][A-Z0-9_]+\b|(?<!\w)[-+]?\d+(?:\.\d+)*(?:%|‰|°[CF]|[a-zA-Z]+\b)?/gu;

export function protect(text) {
  const prefix = `__BP_${randomBytes(8).toString("hex")}_`;
  const tokenPattern = new RegExp(`${prefix}(\\d+)__`, "g");
  const values = [];
  const expand = (value) => value.replace(tokenPattern, (_, index) => values[Number(index)]);
  const store = (value) => `${prefix}${values.push(expand(value)) - 1}__`;

  let masked = text;
  for (const rule of BLOCK_RULES) masked = masked.replace(rule, store);
  masked = masked.replace(LINK_DESTINATION, store);

  let previous;
  do {
    previous = masked;
    masked = masked.replace(CALL_EXPRESSION_RULE, store);
  } while (previous !== masked);

  masked = masked
    .replace(SECRET_ASSIGNMENT_RULE, store)
    .replace(SHELL_COMMAND_RULE, store)
    .replace(JSON_FRAGMENT_RULE, (value, index, input) => {
      // An unchecked Markdown task is also a syntactically valid JSON array.
      if (value === "[ ]" && /(?:^|\n)[ \t]*(?:[-+*]|\d+[.)])[ \t]+$/.test(input.slice(Math.max(0, index - 80), index))) return value;
      try { JSON.parse(value); return store(value); } catch { return value; }
    });

  do {
    previous = masked;
    masked = masked.replace(JSON_FRAGMENT_RULE, (value) => (value.includes(prefix) ? store(value) : value));
  } while (previous !== masked);

  masked = masked.replace(INLINE_TOKEN_RULE, (value) => {
    if (value.startsWith(prefix) || MODAL_WORD.test(value)) return value;
    return store(value);
  });

  const exactTokenPattern = new RegExp(`${prefix}\\d+__`, "g");
  const expectedTokens = [...masked.matchAll(exactTokenPattern)].map((match) => match[0]);

  return {
    masked,
    expand,
    tokenValues: expectedTokens.map(expand),
    fenceTokens: new Set(expectedTokens.filter((token) => /^[ \t]*(?:\x60{3,}|~{3,})[^\n]*\n/.test(expand(token)))),
    numericTokens: new Set(expectedTokens.filter((token) => /^[-+]?\d/.test(expand(token)))),
    plain: masked.replace(exactTokenPattern, ""),
    restore(translated) {
      if (typeof translated !== "string" || !translated.trim()) throw new Error("BILINGUAL_EMPTY_TRANSLATION");
      const actualTokens = translated.match(exactTokenPattern) ?? [];
      const actual = new Set(actualTokens);
      const hasExactTokens = actualTokens.length === expectedTokens.length
        && expectedTokens.every((token) => actual.has(token));
      const hasStrayMarker = translated.replace(exactTokenPattern, "").includes("__BP_");
      if (!hasExactTokens || hasStrayMarker) {
        throw new Error("BILINGUAL_PLACEHOLDER_MISMATCH");
      }
      return expand(translated);
    },
  };
}

export function splitText(text, limit) {
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let boundary = remaining.lastIndexOf("\n", limit);
    if (boundary < limit / 2) {
      const sentence = remaining.slice(0, limit).match(/^.*(?:[。！？]|[.!?](?=\s))/s)?.[0];
      if (sentence && sentence.length >= limit / 2) boundary = sentence.length - 1;
    }
    if (boundary < limit / 2) boundary = remaining.lastIndexOf(" ", limit);
    if (boundary < limit / 2) boundary = limit;
    else boundary += 1;
    const tokenStart = remaining.lastIndexOf("__BP_", boundary);
    if (tokenStart >= 0) {
      const end = remaining.indexOf("__", tokenStart + 5) + 2;
      if (end > boundary) boundary = tokenStart || end;
    }
    if (/[\uD800-\uDBFF]/.test(remaining[boundary - 1])) boundary--;
    parts.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export class MemoryCache {
  constructor(ttl, max) { this.ttl = ttl; this.max = max; this.entries = new Map(); }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) { this.entries.delete(key); return undefined; }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }
  set(key, value) {
    if (!this.max || !this.ttl) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + this.ttl });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
  }
}
