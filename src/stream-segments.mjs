import { AGENTS_HEADER, isCodeLine } from "./text.mjs";

// Mask complete inline spans without changing offsets. Stop scanning at
// the first unresolved delimiter so punctuation inside it cannot split a span.
const INLINE = new RegExp([
  /(?<!\x60)(\x60{1,2})(?!\x60)[^\x60\n]+\1(?!\x60)/.source,
  /!?\[[^\[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)/.source,
  /\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~/.source,
  /(?<!\*)\*[^*\n]+\*(?!\*)|(?<!\w)_[^_\n]+_(?!\w)/.source,
].join("|"), "g");
const STRUCTURED = /[\x60~|\[\]{}<>*_()]/;
const ABBREVIATION = /\b(?:[A-Z]|Dr|Mr|Mrs|Ms|Prof|vs|etc|e\.g|i\.e|Fig|No)\.$/i;

function closingMarker(line) {
  const fence = line.match(/(\x60{3,})(?!\x60)[^\x60\n]*\r?\n?$|(~{3,})/);
  if (fence) {
    const marker = fence[1] ?? fence[2];
    return new RegExp("^[ \\t]*" + marker[0] + "{" + marker.length + ",}\\s*$");
  }
  if (line.includes("-----BEGIN ") && !line.includes("-----END ")) return /-----END [^-]+-----/;
  if (AGENTS_HEADER.test(line)) return /<\/INSTRUCTIONS>/;
  const tag = line.match(/<(environment_context|turn_aborted|system-reminder|local-command-stdout|local-command-stderr)>/);
  if (tag && !line.includes("</" + tag[1] + ">")) return new RegExp("</" + tag[1] + ">");
}

// JSON strings can contain escaped quotes and braces. Count only delimiters
// outside strings, and wait for the matching outer delimiter before translating.
function jsonDepthChange(line) {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted && char === "\\") i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "{" || char === "[")) depth++;
    else if (!quoted && (char === "}" || char === "]")) depth--;
  }
  return depth;
}

function proseBoundary(line, limit, hardLimit) {
  const head = line.slice(0, hardLimit + 1);
  if (isCodeLine(head) || /^\s*(?:#{1,6}|[-+*>]|\d+[.)]|\$)\s/.test(head)) return 0;
  const masked = head.replace(INLINE, (span) => "x".repeat(span.length));
  const open = masked.search(STRUCTURED);
  const prefix = open < 0 ? masked : masked.slice(0, open);
  let sentence = 0;
  for (const match of prefix.matchAll(/[.!?。！？][”’"']?(?=\s)/g)) {
    const end = match.index + match[0].length;
    if (ABBREVIATION.test(line.slice(Math.max(0, end - 8), end))) continue;
    if (end > limit && sentence >= limit / 2) break;
    sentence = end;
    if (sentence >= limit) break;
  }
  if (sentence >= limit / 2) return sentence;
  if (line.length < hardLimit || open >= 0) return 0;
  return Math.max(0, prefix.lastIndexOf(" ", hardLimit));
}

export class StreamSegments {
  constructor(chunkChars = 2000) {
    this.chunkChars = chunkChars;
    this.limit = Math.min(240, chunkChars);
    this.paragraph = "";
    this.line = "";
    this.closer = null;
    this.jsonDepth = 0;
    this.holdLine = false;
  }

  *append(text) {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline + 1;
      const added = text.slice(start, end);
      this.line += added;
      start = end;

      if (this.closer || this.jsonDepth) {
        if (newline < 0) return;
        this.paragraph += this.line;
        if (this.jsonDepth) this.jsonDepth = Math.max(0, this.jsonDepth + jsonDepthChange(this.line));
        if (!this.jsonDepth && (!this.closer || this.closer.test(this.line.trimEnd()))) {
          this.closer = null;
          yield this.paragraph;
          this.paragraph = "";
        }
        this.line = "";
        continue;
      }

      if (newline < 0 && (this.holdLine || this.line.length < this.limit || !/\s/.test(added))) return;
      const closer = closingMarker(this.line);
      if (newline >= 0 && !closer && /^\s*[\[{]/.test(this.line)) {
        this.jsonDepth = Math.max(0, jsonDepthChange(this.line));
      }
      if (closer || this.jsonDepth) {
        if (newline < 0) return;
        if (this.paragraph) yield this.paragraph;
        this.holdLine = false;
        this.closer = closer;
        this.paragraph = this.line;
        this.line = "";
        continue;
      }

      if (this.paragraph && this.line.length >= this.limit && !this.paragraph.includes("|")) {
        yield this.paragraph;
        this.paragraph = "";
      }
      if (!this.paragraph && !this.holdLine) {
        while (this.line.length >= this.limit) {
          const boundary = proseBoundary(this.line, this.limit, this.chunkChars);
          if (!boundary) break;
          this.limit = Math.min(800, this.chunkChars);
          yield this.line.slice(0, boundary);
          this.line = this.line.slice(boundary);
        }
      }
      if (newline < 0) {
        this.holdLine = this.line.length >= this.chunkChars || (this.line.length >= this.limit && isCodeLine(this.line));
        return;
      }
      this.holdLine = false;
      this.paragraph += this.line;
      const blank = !this.line.trim();
      const table = this.line.includes("|");
      this.line = "";
      if (blank || (!table && this.paragraph.length >= this.limit)) {
        if (this.paragraph.trim()) this.limit = Math.min(800, this.chunkChars);
        yield this.paragraph;
        this.paragraph = "";
      }
    }
  }

  tail() { return this.paragraph + this.line; }
}
