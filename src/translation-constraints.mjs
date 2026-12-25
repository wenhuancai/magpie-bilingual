// Check explicit operational claims, leaving ambiguous prose to the reviewer.
// Match compounds before individual negatives: 不得不 and 不得 have opposite force.
const ACTIONS = [
  ["修改|更改|改动|编辑|改写|改|动代码|更新", "edit|chang|modif|alter|touch|rewrit|updat"],
  ["删除|移除|删", "delet|remov|eras"], ["提交", "commit|submit"], ["推送", "push"],
  ["部署", "deploy"], ["发布", "publish|releas"], ["合并", "merg"],
  ["运行|执行", "run|ran|execut"], ["安装", "install"], ["测试", "test"], ["验证", "verif"],
  ["回滚", "roll(?:ed|ing)? back|rollback"], ["重启|重新启动", "restart|reboot"], ["写入", "writ|wrote"],
];
const EDIT = 0;
const VERBS = {
  zh: new RegExp(ACTIONS.map(([zh]) => "(" + zh + ")").join("|"), "g"),
  en: new RegExp("\\b(?:" + ACTIONS.map(([, en]) => "(" + en + ")").join("|") + ")\\w*\\b", "gi"),
};

const MODALITY = [
  ["possible", /(?:不是不能|并非不能|\b(?:not impossible|possible) to)$/i],
  ["not-prohibited", /(?:不是不让你|不是让你不|不是让你不要|没(?:有)?(?:让|要求)你不(?:要)?|并非不让你|不是说不能|\b(?:not saying you cannot|not (?:asking|telling) you not to|(?:did not|didn't) (?:ask|tell) you not to|not saying you can't))$/i],
  ["not-requested", /(?:不是让你|并未要求你|没有要求你|\b(?:not (?:being )?asked to|not (?:asking|telling) you to|(?:did not|didn't) (?:ask|tell) you to))$/i],
  ["optional", /(?:不必|无需|无须|不用|不需要|可以不|并非必须|不是必须|没有必要|\b(?:may skip|can skip|need not|needn't|(?:do not|don't|doesn't) (?:need|have) to|no need to|not required to|not necessary to))$/i],
  ["required", /(?:别无选择，?只能|不得不|不能不|不可不|不要不|必须|务必|一定要|\b(?:must|shall|have to|has to|required to|cannot avoid|can't avoid|cannot not|can't not|no choice but to))$/i],
  ["allowed", /(?:不是不允许|并非不允许|未被禁止|没有被禁止|并未禁止|没有禁止|只能|仅能|并非不可以|不是不可以|(?<!不)可以|(?<!不)允许|获准|\b(?:can|may|allowed to|permitted to|not forbidden to|not prohibited (?:from|to)))$/i],
  ["unperformed", /(?:尚未|还没|没有|从未|未|没|\b(?:did not|have not|has not|had not|didn't|haven't|hasn't|hadn't|never did))$/i],
  ["forbidden", /(?:不要|禁止|不可以|不许|不准|不得|不能|不可|不允许|不让你|勿|(?<!区|分|特|识)别|暂不|避免|不|\b(?:not|never|no|without|avoid|cannot|prohibit\w*|forbid\w*|refrain from|hold off(?: on)?)|n't)$/i],
];

function modality(gap, language, previous) {
  const prefix = gap.trimEnd()
    .replace(/(?:对|向)[^，。！？；、]{1,24}(?:做|进行)(?:任何)?$/, "")
    .replace(/(?:在本地|本地|直接|擅自|自行|急着|着急|再|去|进行|立即|成功|过|任何|做|\s+(?:locally|only|ever|yet|make|any|be|directly|actually|immediately|automatically|manually|been))*$/i, "");
  if (/(?:\bnot|\bnever|\bcannot|n't) (?:be )?(?:allowed|permitted|possible) to$/i.test(prefix)) return "forbidden";
  for (const [kind, pattern] of MODALITY) {
    if (pattern.test(prefix)) return kind;
  }
  const coordinated = language === "en"
    ? /^[^,;.!?]{0,40}\s*,?\s*\b(?:or|nor|and)$/i.test(prefix) && !/\b(?:but|then|instead|however)\b/i.test(prefix)
    : /^[^，。；！？]{0,20}(?:或|或者|和|、|以及|并)$/.test(prefix);
  return coordinated ? previous : undefined;
}

const ASK_FIRST = /(?:先|之前|前)(?:先)?(?:询问|问过|问)(?:我|用户)|\bask (?:me|the user) (?:first|before)\b/i;
const APPROVAL = /确认|批准|同意|许可|授权|(?:未经|我|用户)允许|\b(?:confirm\w*|approv\w*|agrees?|consent|permission|authoriz\w*|go-ahead)\b/i;
const CONDITION = /如果|若|只有|仅当|仅在|除非|一旦|直到|前提|才(?:能|可)|(?:通过|失败|成功)(?:后|时|前)|\b(?:if|unless|when|once|after|until|before|without|on failure|on success|only (?:a )?successful)\b/i;
const NEGATIVE_CONDITION = /未经|未获|没有得到|不等|直到|之前|前不|(?:批准|确认|通过)前|除非|\b(?:before|without|until|unless)\b/i;
const PASS = /通过|成功|\b(?:pass(?:es|ed)?|succeed\w*|success\w*|green)\b/i;
const FAIL = /未通过|没通过|不通过|失败|\b(?:fail\w*|unsuccessful|not pass|n't pass)\b/i;

function condition(clause, kind) {
  if (ASK_FIRST.test(clause)) return "ask";
  if (APPROVAL.test(clause) && /无需|不用|不必|\bno (?:need|approval|confirmation)|not required/i.test(clause)) return "waived";
  const negative = NEGATIVE_CONDITION.test(clause) && !/\b(?:wait for|get|obtain|seek)\b.+\bbefore\b/i.test(clause);
  if (APPROVAL.test(clause) && (negative || CONDITION.test(clause) || /等|经|后|需|必须先|\b(?:wait|requires?|need\w*|pending|only with|subject to|first)\b/i.test(clause))) {
    if (negative && kind !== "forbidden") return "waived";
    return "approved";
  }
  if (!CONDITION.test(clause)) return;
  // An adjunct such as “without modifying the file” can be rendered as
  // “不修改文件”. Only require evidence for explicit conditional branches.
  if (!PASS.test(clause) && !FAIL.test(clause)) {
    if (/如果|若|除非|只有|仅当|\b(?:if|unless)\b/i.test(clause)) return "conditional";
    return;
  }
  if (/\bmust (?:pass|succeed) before\b/i.test(clause)) return "success";
  if (FAIL.test(clause)) return negative && kind !== "forbidden" ? "success" : "failure";
  return negative && kind !== "forbidden" ? "failure" : "success";
}

function claims(text, language) {
  const result = new Map();
  // Keep the comma in “if X, do Y”, but start a new scope at an
  // alternative branch or a second instruction with its own approval gate.
  const clauses = text.replaceAll("’", "'")
    .replace(/(除非[^，,。；\n]+)[，,]\s*否则/g, "$1，")
    .split(
      /[。.!！;；\n]|\b(?:but(?! to)|however)\b|但是|但(?!凡)|[，,]\s*(?=否则|otherwise\b|等(?:待)?(?:我|你|用户)|wait for\b)/i,
    );
  for (const clause of clauses) {
    let previous = 0;
    let kind;
    for (const match of clause.matchAll(VERBS[language])) {
      const gap = clause.slice(previous, match.index);
      const action = match.slice(1).findIndex((value) => value !== undefined);
      kind = modality(gap, language, kind);
      previous = match.index + match[0].length;
      const suffix = clause.slice(previous);
      if (/^\s+(?:is|are) (?:allowed|permitted|not forbidden|not prohibited)\b/i.test(suffix)) kind = "allowed";
      if (/^\s+(?:is|are) (?:only )?possible\b/i.test(suffix) && !CONDITION.test(clause)) kind = "possible";
      if (/^\s+(?:is |are |was )?(?:forbidden|prohibited|not allowed|not permitted|not possible)\b/i.test(suffix)) kind = "forbidden";
      if (/^\s+(?:is )?(?:optional|not required|unnecessary)\b/i.test(suffix)) kind = "optional";
      if (/^\s+(?:is )?(?:required|mandatory|necessary|unavoidable)\b/i.test(suffix)) {
        kind = /\bno\s*$/i.test(gap) ? "optional" : "required";
      }
      // “Tests pass” describes the condition, not an instruction to run tests.
      if (/^\s*(?:都|全部|未|没|不|must )?(?:通过|失败|成功|pass\w*\b|fail\w*\b|succeed\w*\b)/i.test(suffix) && !kind) continue;
      if (language === "en" && /\b(?:allowed|permitted)\s*$/i.test(gap)) kind = "allowed";
      const gate = condition(clause, kind);
      // Compare a ban until X with an operation allowed only after X.
      const guarded = gate && kind === "forbidden" && NEGATIVE_CONDITION.test(clause);
      const effective = guarded ? undefined : kind;
      const necessary = Boolean(guarded) || /只有|仅当|仅在|才(?:能|可|允许)|\bonly\b|\bmust (?:pass|succeed) before\b/i.test(clause);
      const explicitGate = /只有|仅当|仅在|才(?:能|可|允许)|\bonly\b.*\bif\b/i.test(clause);
      if (!result.has(action)) result.set(action, []);
      const capability = /\bcan\b|可以/i.test(gap);
      result.get(action).push({ kind: effective, gate, necessary, explicitGate, capability, question: /[?？]/.test(clause) });
    }
  }
  return result;
}

const READ_ONLY = /(?:只|仅)(?:能|做|需要|需)?(?:分析|检查|查看|解释|审查)|\b(?:only|just) (?:analy[sz]e|inspect|check|review|explain)\b/i;
const NESTED_NEGATIVE = /(?:不|没|非|未|无)[^，。！？；\n]{0,12}(?:不|没|非|未|无|所有|都)|(?:\b(?:not|never|cannot|no)|n't)\s+(?:all|every|impossible|un\w+|non\w+|without|forbidden|prohibited|not)\b/i;
const RESTRICTION = /不得|禁止|不要|不准|不允许|不必|无需|只允许|仅允许|只读|只能|仅限|否则|除外|\b(?:must not|do not|don't|never|prohibited|forbidden|read[- ]only|except|otherwise|only if|no choice but)\b/i;

export function needsReview(prose, direction) {
  const text = prose.replace(/[*_]/g, "").replaceAll("’", "'");
  if (ASK_FIRST.test(text) || APPROVAL.test(text) || READ_ONLY.test(text) || NESTED_NEGATIVE.test(text) || RESTRICTION.test(text)) return true;
  if (/如果|若|除非|只有|仅当|仅在|才(?:能|可)|可否|能否|准许|\b(?:if|unless|until|may I|am I allowed|are you allowed|authorized to)\b/i.test(text)) return true;
  const actions = claims(text, direction === "en" ? "zh" : "en");
  if (actions.size && CONDITION.test(text)) return true;
  for (const entries of actions.values()) {
    if (entries.some(({ kind, gate, question }) => kind || gate || question)) return true;
  }
  return false;
}

function mismatch() {
  throw new Error("BILINGUAL_CONSTRAINT_MISMATCH");
}

function agrees(source, target) {
  if (source.question !== target.question) return false;
  if (source.gate !== target.gate) return false;
  if (source.explicitGate && !target.necessary && target.gate === "approved") return false;
  if (source.gate && !source.kind && target.kind === "required") return false;
  if (["success", "failure", "conditional"].includes(source.gate) && source.necessary !== target.necessary) return false;
  if (source.kind === target.kind) return true;
  if (source.kind === "possible") return target.capability && target.kind === "allowed";
  if (source.kind === "allowed" && target.kind === "possible") return source.capability;
  if (source.kind) return !target.kind && (source.question || (source.gate && source.kind === "allowed"));
  return !["forbidden", "unperformed", "not-requested", "not-prohibited"].includes(target.kind);
}

export function checkRestrictions(source, result, direction) {
  const language = direction === "en" ? "zh" : "en";
  const partial = /(?:并非|不是)所有|并不都|\bnot (?:all|every)\b/i;
  if (partial.test(source)) {
    if (!partial.test(result) && !/有些|部分|\bsome\b/i.test(result)) mismatch();
    if (partial.test(result) && ((FAIL.test(source) && !FAIL.test(result)) || (PASS.test(source) && !PASS.test(result)))) mismatch();
  }
  if (/本地|\blocal(?:ly)?\b/i.test(source) && !/本地|\blocal(?:ly)?\b/i.test(result)) mismatch();
  const localOnly = /(?:只|仅)(?:能|允许|可以)?(?:在)?本地|\bonly (?:\w+ )?locally\b|\blocally only\b|\bonly local\b/i;
  if (localOnly.test(source) && !localOnly.test(result)) mismatch();
  const firstPerson = /我(?:的|来|先|明确)?(?:确认|批准|授权|同意|允许)|\b(?:my (?:approval|permission|confirmation|consent|authorization|go-ahead)|I (?:have |will |explicitly )?(?:confirm(?:ed)?|approved?|agreed?))\b/i;
  const secondPerson = /你(?:的|来|先|明确)?(?:确认|批准|授权|同意|允许)|\b(?:your (?:approval|permission|confirmation|consent|authorization|go-ahead)|you (?:have |will |explicitly )?(?:confirm(?:ed)?|approved?|agreed?))\b/i;
  const expected = claims(source, language);
  if (expected.size && firstPerson.test(source) && !firstPerson.test(result)) mismatch();
  if (expected.size && secondPerson.test(source) && !secondPerson.test(result)) mismatch();
  const actual = claims(result, direction);
  for (const [action, entries] of expected) {
    const candidates = actual.get(action) ?? [];
    for (const entry of entries) {
      if (!entry.kind && !entry.gate && !entry.question && !candidates.length) continue;
      if (action === EDIT && !candidates.length && entry.kind === "forbidden" && !entry.gate && /\b(?:unchanged|untouched|as is)\b/i.test(result)) continue;
      const index = candidates.findIndex((candidate) => agrees(entry, candidate));
      if (index < 0) mismatch();
      candidates.splice(index, 1);
    }
    if (entries.some((entry) => entry.kind === "forbidden") && candidates.some((entry) => entry.kind === "allowed")) mismatch();
  }
  if (READ_ONLY.test(source)) {
    if (!/仅|只|限于|\b(?:only|just|solely|exclusively|limit\w*|read-only)\b/i.test(result)) mismatch();
    for (const extra of actual.values()) {
      if (extra.some(({ kind }) => !["forbidden", "unperformed", "not-requested"].includes(kind))) mismatch();
    }
  }
  if (APPROVAL.test(source) && /等(?:待)?|未经|批准后|确认后|\b(?:wait|approval|confirmation|permission)\b/i.test(source)
    && !APPROVAL.test(result)) mismatch();
}
