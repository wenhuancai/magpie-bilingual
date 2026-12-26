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
const SINGLE_OPERATION = /^(?:好(?:的)?[，, ]*)?(?:请|可以)?(?:提交|推送|合并|部署)(?:代码|改动|更改)?[吧。！!\s]*$/;
const CONTINUATION = /^(?:好(?:的)?[，, ]*)?(?:继续(?:吧)?|接着来|go (?:on|ahead)|continue|proceed)[。.！!\s]*$/i;
const VERBS = {
  zh: new RegExp(ACTIONS.map(([zh]) => "(" + zh + ")").join("|"), "g"),
  en: new RegExp("\\b(?:" + ACTIONS.map(([, en]) => "(" + en + ")").join("|") + ")\\w*\\b", "gi"),
};

const MODALITY = [
  ["possible", /(?:不是不能|并非不能|\b(?:not impossible|possible) to)$/i],
  ["not-prohibited", /(?:不是不让你|不是让你不|不是让你不要|没(?:有)?(?:让|要求)你不(?:要)?|并非不让你|不是说不能|\b(?:not saying you cannot|not (?:asking|telling) you not to|(?:did not|didn't) (?:ask|tell) you not to|not saying you can't))$/i],
  ["not-requested", /(?:不是让你|并未要求你|没有要求你|\b(?:not (?:being )?asked to|not (?:asking|telling) you to|(?:did not|didn't) (?:ask|tell) you to))$/i],
  ["optional", /(?:不必|无需|无须|不用|不需要|可以不|并非必须|不是必须|没(?:有)?必要|\b(?:may skip|can skip|need not|needn't|(?:do not|don't|doesn't) (?:need|have) to|no need to|not required to|not necessary to))$/i],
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
const FAIL = /未通过|没有通过|没通过|不通过|失败|\b(?:fail\w*|unsuccessful|not pass|n't pass)\b/i;

const OUTCOMES = ["构建|\\bbuild", "测试|\\btests?"].map((subject) =>
  new RegExp("(?:" + subject + ")\\s*(?:都|全部|均|已经|已|have |has )?(未通过|没有通过|失败|成功|通过|failed|succeeded|passed|did not pass)", "i"));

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

// Only compare explicit time markers. A bare verb may also be a noun.
function actionState(gap, verb, suffix) {
  if (/(?:将(?:会)?|打算|计划|准备|我会|我们会|\bwill|'ll|\bgoing to|\bplan to)(?:先|再|稍后|\s+now|\s+then)?\s*$/i.test(gap)) return "planned";
  if (/(?:已经?|刚刚|刚|完成了)$/.test(gap) || /^(?:了|完毕|完成)/.test(suffix)) return "done";
  if (/\b(?:I|we)(?: have|'ve)? (?:already |just )?$/i.test(gap) && /(?:ed|^ran|^wrote|^written)$/i.test(verb)) return "done";
  if (/\b(?:have|'ve) (?:already |just )?$/i.test(gap) && /^run$/i.test(verb)) return "done";
}

function claims(text, language) {
  const result = new Map();
  // Keep the comma in “if X, do Y”, but start a new scope at an
  // alternative branch or a second instruction with its own approval gate.
  const clauses = text.replaceAll("’", "'")
    // In “I have committed but not pushed”, the second verb shares “have”.
    .replace(/\b((?:I|we)(?: have|'ve) \w+ed,? but) not (?=\w+ed\b)/gi, "$1 have not ")
    .replace(/(除非[^，,。；\n]+)[，,]\s*否则/g, "$1，")
    .split(
      /[。.!！;；\n]|\b(?:but(?! to)|however)\b|但是|但(?!凡)|[，,]\s*(?=否则|失败就|otherwise\b|等(?:待)?(?:我|你|用户)|wait for\b)/i,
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
      const afterSuccess = /(?:通过|成功)后再|\bafter\b.*\b(?:pass|succeed)\w*/i.test(clause);
      const explicitGate = /只有|仅当|仅在|才(?:能|可|允许)|\bonly\b.*\bif\b/i.test(clause);
      if (!result.has(action)) result.set(action, []);
      const capability = /\bcan\b|可以/i.test(gap);
      const state = !kind && !gate ? actionState(gap, match[0], suffix) : undefined;
      result.get(action).push({ kind: effective, gate, necessary, afterSuccess, explicitGate, capability, state, question: /[?？]/.test(clause) });
    }
  }
  return result;
}

const READ_ONLY = /(?:只|仅)(?:能|做|需要|需)?(?:分析|检查|查看|解释|审查)|\b(?:only|just) (?:analy[sz]e|inspect|check|review|explain)\b/i;

function mismatch() {
  throw new Error("BILINGUAL_CONSTRAINT_MISMATCH");
}

function agrees(source, target) {
  if (source.state && target.state && source.state !== target.state) return false;
  if (source.question !== target.question) return false;
  if (source.gate !== target.gate) return false;
  if (source.explicitGate && !target.necessary && target.gate === "approved") return false;
  if (source.gate && !source.kind && target.kind === "required") return false;
  if (["success", "failure", "conditional"].includes(source.gate) && source.necessary !== target.necessary
    && !(source.afterSuccess && target.afterSuccess && !source.necessary)) return false;
  if (source.kind === target.kind) return true;
  if (source.kind === "possible") return target.capability && target.kind === "allowed";
  if (source.kind === "allowed" && target.kind === "possible") return source.capability;
  if (source.kind) return !target.kind && (source.question || (source.gate && source.kind === "allowed"));
  return !["forbidden", "unperformed", "not-requested", "not-prohibited"].includes(target.kind);
}

// Keep permissions attached to masked targets, including a bare command
// such as “禁止 <token>”. Whole clauses can move without changing the grant.
function objectRestrictions(text, numericTokens) {
  const restrictions = new Map();
  for (const clause of text.replaceAll("’", "'").split(/[。；，！？,;.!?\n]|但(?:是)?|\b(?:but|however)\b/i)) {
    const tokens = clause.match(/__BP_[a-f0-9]+_\d+__/g);
    if (!tokens) continue;
    const prose = clause.replace(/__BP_[a-f0-9]+_\d+__/g, " ").replace(/[*_]/g, "");
    // Approval gates, nested negation and optional actions are compared
    // separately by claims(). Their surface negation alone is ambiguous.
    if (/不得不|不能不|不是不|并非不|不是让你|可以不|未经|除非|\b(?:unless|until|without|not (?:forbidden|prohibited)|(?:do not|don't) (?:have|need) to)\b/i.test(prose)) continue;
    const ban = /禁止|不要|不能|不得|不允许|不许|别(?:改|动|执行)|\b(?:do not|must not|never|cannot|forbidden|prohibited|not allowed|not permitted|don't|can't|unchanged|untouched|as is)\b/i.test(prose);
    const grant = /(?<!不)(?:允许|可以)|(?<!not )\b(?:may|can|allowed|permitted)\b/i.test(prose);
    if (ban === grant) continue;
    for (const token of tokens) {
      if (!numericTokens.has(token)) restrictions.set(token, ban ? "ban" : "grant");
    }
  }
  return restrictions;
}

export function checkObjects(source, result, numericTokens) {
  if (!source.includes("__BP_")) return;
  const expected = objectRestrictions(source, numericTokens);
  if (!expected.size) return;
  const actual = objectRestrictions(result, numericTokens);
  for (const [token, kind] of expected) {
    if (kind === "ban" && actual.get(token) !== "ban") mismatch();
    if (kind === "grant" && actual.get(token) === "ban") mismatch();
  }
}

export function checkRestrictions(source, result, direction) {
  const language = direction === "en" ? "zh" : "en";
  const partial = /(?:并非|不是)所有|并不都|\bnot (?:all|every)\b/i;
  // A build or test summary may contain no operational verb at all.
  if (!partial.test(source) && !CONDITION.test(source)) {
    for (const outcome of OUTCOMES) {
      const before = source.match(outcome)?.[1];
      const after = result.match(outcome)?.[1];
      if (before && after && FAIL.test(before) !== FAIL.test(after)) mismatch();
    }
  }
  if (partial.test(source)) {
    if (partial.test(result)) {
      if ((FAIL.test(source) && !FAIL.test(result)) || (PASS.test(source) && !PASS.test(result))) mismatch();
    } else {
      if (!/有些|部分|有的|\bsome\b/i.test(result)) mismatch();
      // “Some did not fail” preserves partial negation of failure.
      const didNotFail = /(?:没(?:有)?|未|不)失败|\b(?:not|n't) fail\b/i.test(result);
      const failed = !didNotFail && (FAIL.test(result) || /没有通过|未能通过/i.test(result));
      if (FAIL.test(source) && (failed || (!PASS.test(result) && !didNotFail))) mismatch();
      if (PASS.test(source) && !failed) mismatch();
    }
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
  if (CONTINUATION.test(source.trim()) && (actual.size || APPROVAL.test(result))) mismatch();
  if (direction === "en" && SINGLE_OPERATION.test(source.trim())) {
    // “Commit the changes” contains the noun “changes”, which also matches EDIT.
    for (const action of new Set([...expected.keys(), ...actual.keys()])) {
      if (action !== EDIT && expected.has(action) !== actual.has(action)) mismatch();
    }
  }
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
