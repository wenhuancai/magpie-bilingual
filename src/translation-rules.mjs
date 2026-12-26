import { checkObjects, checkRestrictions } from "./translation-constraints.mjs";

// Adapted for interactive requests from DeepSeek Harness's bilingual docs workflow.
// Only known terminology can enter a subsequent prompt, never a previous message.
const TERMS = [
  ["repository", "仓库", "代码库"], ["branch", "分支"], ["commit", "提交"], ["push", "推送"],
  ["working tree", "工作树"], ["staging area", "暂存区"], ["pull request", "拉取请求"],
  ["remote repository", "远程仓库", "远端仓库"], ["remote branch", "远程分支", "远端分支"],
  ["upstream branch", "上游分支"], ["tracking branch", "跟踪分支"], ["untracked file", "未跟踪文件"],
  ["commit message", "提交信息", "提交说明", "提交消息"], ["commit history", "提交历史"], ["merge commit", "合并提交"],
  ["force push", "强制推送"], ["rebase", "变基"], ["cherry-pick", "拣选提交"],
  ["squash commits", "压缩提交"], ["submodule", "子模块"],
  ["test suite", "测试套件"], ["tool approval", "工具审批"], ["exit code", "退出码"], ["diff", "代码差异"],
  ["merge conflict", "合并冲突"], ["rollback", "回滚"], ["deployment", "部署"],
  ["workspace", "工作区", "工作空间"], ["dependency", "依赖项", "依赖"],
  ["regression test", "回归测试"], ["unit test", "单元测试"], ["stack trace", "堆栈跟踪", "堆栈信息"],
  ["build", "构建"], ["release", "发布"], ["log", "日志"], ["permission", "权限"],
  ["middleware", "中间件"], ["false positive", "误报"], ["false negative", "漏检"],
  ["adapter", "适配器"], ["artifact", "产物"], ["plugin", "插件"], ["sandbox", "沙箱"],
  ["system prompt", "系统提示词"], ["session", "会话"], ["tool result", "工具结果"],
  ["runtime", "运行时"], ["smoke test", "冒烟测试"], ["snapshot", "快照"],
  ["typecheck", "类型检查"], ["workflow", "工作流"], ["wire format", "协议格式"],
  ["gateway", "网关"], ["provider", "供应商", "提供商"], ["tool call", "工具调用"],
  ["context window", "上下文窗口"], ["rate limit", "速率限制", "限流"], ["timeout", "超时"],
].map(([english, ...chinese]) => {
  const plural = english.endsWith("y") ? english.slice(0, -1) + "ies" : english + (english.endsWith("h") ? "es" : "s");
  const pattern = english === "rebase" ? /\brebas(?:e[ds]?|ing)\b/i
    : new RegExp("\\b(?:" + english + "|" + plural + ")\\b", "i");
  return { english, chinese, pattern };
});

// Match whole Git expressions so 未暂存 and 取消暂存 cannot also select 暂存.
function stagingTerms(source) {
  const terms = new Map();
  const phrases = /(取消|撤销|未|已)?(暂存|贮藏|储藏)(?!区)(的)?(修改|改动|更改|变更|文件|代码)?/g;
  for (const match of source.matchAll(phrases)) {
    const [phrase, prefix, verb, particle, object] = match;
    if (prefix === "取消" || prefix === "撤销") {
      if (verb === "暂存") terms.set(prefix + "暂存", ["unstage"]);
      continue;
    }
    const before = source.slice(Math.max(0, match.index - 48), match.index);
    const command = before.match(/\bgit +(add|stash)\b(?: +push\b)?[ \t]*(?:来|进行|把[^，。；,;\n]{1,12})?$/i);
    if (!command && !object && !/分支|暂存区|工作树|\bgit\b/i.test(before)) continue;
    const stash = verb !== "暂存" || command?.[1].toLowerCase() === "stash";
    let english = stash ? "stash" : "stage";
    if (prefix === "未") english = stash ? "not stashed" : "unstaged";
    else if (prefix === "已" || particle) english = stash ? "stashed" : "staged";
    if (object) english += { "文件": " files", "代码": " code" }[object] ?? " changes";
    if (!terms.has(phrase)) terms.set(phrase, []);
    terms.get(phrase).push(english);
  }
  return Array.from(terms, ([phrase, meanings]) => {
    const target = new Set(meanings).size === 1 ? meanings[0] : meanings.join(" / ") + " (in order)";
    return phrase + " → " + target;
  });
}

export function terminology(direction, source, preferences) {
  const terms = [];
  for (const { english, chinese, pattern } of TERMS) {
    if (direction === "en") {
      const term = chinese.find((word) => source.includes(word));
      if (term) terms.push(term + " → " + english);
    } else if (pattern.test(source)) {
      terms.push(english + " → " + (preferences.get(english) ?? chinese[0]));
    }
  }
  if (direction === "zh") {
    if (/\bstaged changes\b/i.test(source)) terms.push("staged changes → 已暂存的更改");
    else if (/\bstag(?:ed?|ing) (?:and unstaged |the |these |my |all )?(?:changes?|files?|patches)\b/i.test(source)) {
      terms.push("stage → 暂存");
    }
    if (/\bunstaged (?:changes|files)\b/i.test(source)) terms.push("unstaged → 未暂存的");
    else if (/\bunstag(?:ed?|ing)\b/i.test(source)) terms.push("unstage → 取消暂存");
    if (/\bstash(?:es|ed|ing)?\b/i.test(source)) terms.push("stash → 贮藏");
    for (const term of ["agent", "subagent", "worktree", "skill", "schema", "fixture", "mock"]) {
      if (new RegExp("\\b" + term + "s?\\b", "i").test(source)) terms.push(term + " → " + term);
    }
  }
  if (direction === "en" && /暂存|贮藏|储藏/.test(source)) terms.push(...stagingTerms(source));
  if (direction === "en" && /强推/.test(source) && /分支|远端|远程|仓库|\bgit\b/i.test(source)) terms.push("强推 → force push");
  if (direction === "en" && /并非不能|不是不能/.test(source)) {
    terms.push("不是不能 or 并非不能 expresses possibility. Use can or possible. Avoid granting permission or issuing an order.");
  }
  return terms.length ? "Terms: " + terms.join(", ") : "";
}

export function rememberTerms(preferences, englishText, chineseText) {
  for (const { english, chinese, pattern } of TERMS) {
    if (chinese.length < 2 || !pattern.test(englishText)) continue;
    const match = chinese.find((word) => chineseText.includes(word));
    if (match && !preferences.has(english)) preferences.set(english, match);
  }
}

function markdownShape(text, fenceTokens) {
  const shape = [];
  for (const line of text.split("\n")) {
    const marker = line.match(/^([ \t]*)(#{1,6}|[-+*]|(?:\d+|__BP_[a-f0-9]+_\d+__)[.)])[ \t]+(?:\[([ xX])\](?=\s|$))?/);
    if (marker) shape.push(marker[1] + marker[2] + (marker[3]?.toLowerCase() ?? ""));
    if (fenceTokens.size) {
      for (const token of line.match(/__BP_[a-f0-9]+_\d+__/g) ?? []) {
        if (fenceTokens.has(token)) shape.push("fence=" + token);
      }
    }
    const pipes = line.match(/(?<!\\)\|/g)?.length ?? 0;
    if (pipes >= 1) shape.push("pipes=" + pipes);
    if (pipes && line.trim().replace(/^\||\|$/g, "").split("|").every((cell) => /^:?-+:?$/.test(cell.trim()))) {
      shape.push("table divider");
    }
    const emphasis = line.replace(/__BP_[a-f0-9]+_\d+__/g, "").match(/(?<!\\)\*{2}|__/g);
    if (emphasis) shape.push(...emphasis);
    for (const link of line.matchAll(/\[[^\[\]\n]*\]\((__BP_[a-f0-9]+_\d+__)\)/g)) shape.push(link[1]);
  }
  return shape.join("\n");
}

function checkDirection(source, result, direction, numericTokens) {
  const directional = direction === "en" ? /(?:复制|拷贝|移动|迁移|重命名|改名|替换|从)[^，。；\n]{0,160}(?:到|至|为|成)/
    : /\b(?:copy|move|rename|replace|migrate|from)\b[^.;\n]{0,160}\b(?:to|into|with|as)\b/i;
  if (!directional.test(source)) return;
  const tokens = source.match(/__BP_[a-f0-9]+_\d+__/g) ?? [];
  if (tokens.length < 2) return;
  const translated = result.match(/__BP_[a-f0-9]+_\d+__/g) ?? [];
  // “in FILE from 30 to 60” includes a file before the numeric range.
  const reversed = direction === "en" ? /__BP_[a-f0-9]+_\d+__\s+from\s+(__BP_[a-f0-9]+_\d+__)/gi
    : /__BP_[a-f0-9]+_\d+__\s*从\s*(__BP_[a-f0-9]+_\d+__)/g;
  const flipped = [...result.matchAll(reversed)].some(([, token]) => {
    const index = tokens.indexOf(token);
    return numericTokens.has(tokens[index - 1]) || !numericTokens.has(token) || !numericTokens.has(tokens[index + 1]);
  });
  if (tokens.some((token, i) => token !== translated[i]) || flipped) {
    throw new Error("BILINGUAL_DIRECTION_MISMATCH");
  }
}

const BOUNDS = [
  ["lower", /(?:至少|最少|不低于|不少于|不小于|大于等于|大于或等于|≥|>=|\b(?:at least|no (?:less|fewer) than|not less than|greater than or equal to))$/i],
  ["upper", /(?:最多|至多|不超过|不得超过|不多于|不大于|不高于|小于等于|小于或等于|≤|<=|\b(?:at most|up to|no (?:more|greater) than|not (?:more than|exceed)|less than or equal to))$/i],
  ["above", /(?:大于|高于|超过|>|\b(?:more than|greater than|above|over))$/i],
  ["below", /(?:小于|低于|少于|<|\b(?:less than|fewer than|below|under))$/i],
];

function numericBounds(text, numericTokens) {
  const bounds = new Map();
  for (const match of text.matchAll(/__BP_[a-f0-9]+_\d+__/g)) {
    if (!numericTokens.has(match[0])) continue;
    const prefix = text.slice(Math.max(0, match.index - 50), match.index).trimEnd()
      .replace(/(?:为|重试|尝试|执行|运行|保留|等待|使用|允许)$/, "");
    const bound = BOUNDS.find(([, pattern]) => pattern.test(prefix));
    if (bound) bounds.set(match[0], bound[0]);
  }
  return bounds;
}

export function checkTranslation(source, result, direction, sourceNatural, natural, numericTokens, fenceTokens) {
  if (markdownShape(source, fenceTokens) !== markdownShape(result, fenceTokens)) throw new Error("BILINGUAL_MARKDOWN_MISMATCH");
  if ((sourceNatural.match(/\d+/g) ?? []).join(",") !== (natural.match(/\d+/g) ?? []).join(",")) {
    throw new Error("BILINGUAL_NUMBER_MISMATCH");
  }
  const prose = sourceNatural.replace(/[*_]/g, "");
  if (numericTokens.size) {
    const actual = numericBounds(result, numericTokens);
    for (const [token, bound] of numericBounds(source, numericTokens)) {
      if (actual.get(token) !== bound) throw new Error("BILINGUAL_NUMBER_MISMATCH");
    }
  }
  checkDirection(source, result, direction, numericTokens);
  checkObjects(source, result, numericTokens);
  checkRestrictions(prose, natural.replace(/[*_]/g, ""), direction);
}

export const RETRY_HINTS = {
  BILINGUAL_INVALID_TRANSLATION: "Translate the entire source. Omit JSON wrappers, fences, context and labels from the translation.",
  BILINGUAL_EXTRA_CONTEXT: "Translate only the single source line. Keep the translation on one line and omit surrounding context.",
  BILINGUAL_INVALID_REVIEW: "Return translation, review and final in order. Write the full translated text in final this time, even for an unchanged draft.",
  BILINGUAL_CONSTRAINT_MISMATCH: "Keep actions, approval timing, conditions, permissions and negations exact. Distinguish planned from completed work. Never add actions to a short reply.",
  BILINGUAL_DIRECTION_MISMATCH: "Keep each source and destination in order. Translate operations as from SOURCE to DESTINATION.",
  BILINGUAL_MARKDOWN_MISMATCH: "Restore the exact source headings, list markers, checkbox states, emphasis, code block order, table structure and links.",
  BILINGUAL_NUMBER_MISMATCH: "Keep digits and numeric placeholders in order with the same explicit inclusive or exclusive bounds. Never introduce digits or expand placeholders.",
  BILINGUAL_PLACEHOLDER_MISMATCH: "Copy every source placeholder byte for byte exactly once. Do not invent placeholders.",
  BILINGUAL_UNTRANSLATED_TEXT: "Translate every prose segment into the requested language.",
};
