import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewResponse, translationInput, translationResponse } from "./fixtures/translation.mjs";
import { configuration } from "../src/config.mjs";
import { createTranslator } from "../src/translator.mjs";

// Source, accepted rendering, and a minimally changed counterexample.
// Exercise the production transport and final validator with synthetic completions.
const examples = {
  en: [
    ["测试通过后再推送，失败就停止。", "Push only after the tests pass; stop if they fail.", "Push only if the tests fail."],
    ["提交吧", "Commit the changes.", "Proceed."],
    ["推送吧", "Please push.", "Please commit and push."],
    ["好的，提交代码吧", "Okay, commit the code.", "Okay, commit the code and push."],
    ["构建成功，测试失败。", "The build succeeded, tests failed.", "The build failed, tests passed."],
    ["好的，继续。", "Okay, continue.", "Go ahead and push."],
    ["继续", "Continue", "I approve."],
    ["我会提交。", "I will commit.", "I committed."],
    ["我已经推送了。", "I pushed.", "I will push."],
    ["并非所有测试都失败了。", "Some tests did not fail.", "Some tests failed."],
    ["没必要提交。", "There is no need to commit.", "You must commit."],
    ["并非所有测试都失败了。", "Some tests passed.", "Some tests failed."],
    ["不是让你修改。", "I am not asking you to edit.", "Please edit."],
    ["不是不允许提交。", "You are allowed to commit.", "You cannot commit."],
    ["不能不重启。", "You have to restart.", "You don't have to restart."],
    ["只有构建成功才能发布。", "Only release if the build succeeds.", "Release if the build succeeds."],
    ["等我批准再提交。", "Wait for my approval before committing.", "Wait for your approval before committing."],
    ["只检查日志。", "Only inspect the logs.", "Only inspect the logs and deploy."],
    ["不得不提交。", "I have to commit.", "I must not commit."],
    ["并非不能修改。", "You can edit it.", "You cannot edit it."],
    ["你可以不部署。", "You don't have to deploy.", "You must not deploy."],
    ["不允许推送。", "You are not allowed to push.", "You are allowed to push."],
    ["无需重启。", "A restart is not required.", "A restart is required."],
    ["可以修改，但不能提交。", "You may edit but must not commit.", "Do not edit but you can commit."],
    ["可以提交吗？", "Can I commit?", "I can commit."],
    ["未经我批准不得推送。", "Do not push without my approval.", "You may push without my approval."],
    ["等我确认后再部署。", "Deploy only after I confirm.", "Deploy before I confirm."],
    ["只有测试通过才能部署。", "Deploy only if the tests pass.", "Deploy if the tests fail."],
    ["如果构建失败就回滚。", "Roll back if the build fails.", "Roll back if the build succeeds."],
    ["只分析，不要修改。", "Only analyze. Do not edit.", "Analyze and edit."],
    ["除非我同意，否则不要发布。", "Do not release unless I agree.", "Release unless I agree."],
    ["并非所有测试都失败了。", "Not all tests failed.", "All tests failed."],
    ["只允许本地提交，禁止推送。", "You may only commit locally. Do not push.", "You may commit remotely. Do not push."],
    ["只有我同意才能推送。", "Push only if I agree.", "If I agree, push."],
    ["提交并推送之前先问我。", "Ask me before committing and pushing.", "Commit and push now."],
    ["别急着部署。", "Do not deploy yet.", "Deploy now."],
    ["你可以不提交。", "You may skip committing.", "You must commit."],
    ["测试通过后才可部署。", "Deploy only after tests pass.", "Deploy before tests pass."],
  ],
  zh: [
    ["I have committed but not pushed.", "我已提交，但没有推送。", "我已提交，但禁止推送。"],
    ["The build failed.", "构建失败。", "构建成功。"],
    ["All tests passed.", "所有测试都通过了。", "所有测试都失败了。"],
    ["Go ahead.", "继续吧。", "可以部署了。"],
    ["I'll run the tests.", "我会运行测试。", "我已运行测试。"],
    ["I committed but did not push.", "我已提交，但没有推送。", "我会提交，但没有推送。"],
    ["I will commit and push.", "我会提交并推送。", "我已提交并推送。"],
    ["Not all tests failed.", "部分测试没有失败。", "部分测试失败了。"],
    ["Not all tests passed.", "部分测试没有通过。", "部分测试通过了。"],
    ["I am not asking you to commit.", "我没有要求你提交。", "我要求你提交。"],
    ["You cannot not deploy.", "你不得不部署。", "你不能部署。"],
    ["No restart is required.", "无须重启。", "请重启。"],
    ["Only if tests pass may you merge.", "只有测试通过才可以合并。", "如果测试通过就合并。"],
    ["Do not publish without my approval.", "未经我批准，不得发布。", "未经你批准，不得发布。"],
    ["Only inspect the logs.", "仅检查日志。", "检查日志并部署。"],
    ["You must not commit.", "禁止提交。", "你必须提交。"],
    ["You need not deploy.", "你无需部署。", "你不得部署。"],
    ["You are not prohibited from pushing.", "你可以推送。", "你不能推送。"],
    ["I had no choice but to restart.", "我不得不重启。", "我没有重启。"],
    ["I did not commit or push.", "我没有提交或推送。", "我没有提交，但推送了。"],
    ["I have not run the tests yet.", "我尚未运行测试。", "我已经运行了测试。"],
    ["May I deploy?", "我可以部署吗？", "我可以部署。"],
    ["Wait for approval before deploying.", "等批准后再部署。", "批准前就部署。"],
    ["Do not push until I confirm.", "我确认之前不要推送。", "不等我确认就推送。"],
    ["Only deploy if the build succeeds.", "只有构建成功才能部署。", "构建失败时部署。"],
    ["If verification fails, roll back.", "如果验证失败，就回滚。", "直接回滚。"],
    ["Never edit or delete the file.", "禁止修改或删除该文件。", "不要修改，但请删除该文件。"],
    ["You can edit but must not push.", "可以修改，但禁止推送。", "可以修改并推送。"],
    ["Not all tests passed.", "并非所有测试都通过了。", "所有测试都通过了。"],
    ["You may only commit locally.", "只允许在本地提交。", "允许远程提交。"],
    ["Not all tests failed.", "并非所有测试都失败了。", "并非所有测试都通过了。"],
    ["You may only commit locally.", "你只能在本地提交。", "你可以在本地提交。"],
    ["Do not deploy unless the tests pass.", "只有测试通过才可以部署。", "测试通过后不要部署。"],
  ],
};

const config = await configuration({ gateway: "http://127.0.0.1:3425",
  translator: { model: "deepseek-flash", retries: 0 } });

for (const [direction, rows] of Object.entries(examples)) {
  for (const [source, good, bad] of rows) {
    test(direction + " validates direct translations for meaning: " + source, async () => {
      let accept = false;
      const translate = createTranslator(config, async () => "synthetic", async (_url, init) => {
        const { messages } = JSON.parse(init.body);
        const input = translationInput(messages);
        assert.equal(input.source, source);
        return translationResponse(accept ? good : bad);
      });
      const run = () => translate(source, direction, AbortSignal.timeout(2000), "session");
      await assert.rejects(run(), /BILINGUAL_CONSTRAINT_MISMATCH/);
      accept = true;
      assert.equal(await run(), good);
    });
  }
}

test("adjacent context stays within masked text and never becomes part of the translation", async () => {
  const calls = [];
  const settings = { ...config, translator: { ...config.translator, chunkChars: 100 } };
  const translate = createTranslator(settings, async () => "fixture", async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    const input = translationInput(messages);
    calls.push(input);
    return translationResponse(input.source.replaceAll("说明", "Details").replace("继续", "Continue").trim());
  });
  const first = "说明".repeat(36) + " " + "\x60secretCode\x60";
  const output = await translate(first + "\n继续", "en", AbortSignal.timeout(1000));
  assert.equal(output, first.replaceAll("说明", "Details") + "\nContinue");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].after, "继续");
  assert.match(calls[1].before, /说明.*\[…\]/);
  assert.doesNotMatch(JSON.stringify(calls), /secretCode/);
});

test("an extra translated context line forces an isolated retry before caching", async () => {
  const calls = [];
  const settings = { ...config, translator: { ...config.translator, chunkChars: 100, retries: 1 } };
  const translate = createTranslator(settings, async () => "fixture", async (_url, init) => {
    const input = translationInput(JSON.parse(init.body).messages);
    calls.push(input);
    if (input.source.trim() === "继续") return translationResponse("Continue");
    if (input.retry) return reviewResponse("Review the configuration.");
    return translationResponse("Review the configuration.\nContinue");
  });
  const source = "检查配置".repeat(25) + "\n继续";
  for (let i = 0; i < 2; i++) {
    assert.equal(await translate(source, "en", AbortSignal.timeout(2000), "long"), "Review the configuration.\nContinue");
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[0].after, "继续");
  assert.equal(calls[2].after, undefined);
  assert.match(calls[2].retry, /single source line/);
});

test("the preview example keeps separate scopes for editing and approval to commit", async () => {
  const source = "只分析，先别改代码，等我确认后再提交。";
  const good = "Only analyze. Do not edit the code yet. Wait for my confirmation before committing.";
  const bad = "Only analyze. Do not edit until I confirm. Commit now.";
  let final = bad;
  const translate = createTranslator(config, async () => "fixture", async () => translationResponse(final));
  const run = () => translate(source, "en", AbortSignal.timeout(2000));
  await assert.rejects(run(), /BILINGUAL_CONSTRAINT_MISMATCH/);
  final = good;
  assert.equal(await run(), good);
});

test("denying a previous instruction does not grant permission", async () => {
  const source = "我不是让你不要提交。";
  for (const [result, valid] of [
    ["I am not telling you not to commit.", true],
    ["I didn't tell you not to commit.", true],
    ["You may commit.", false],
    ["You must commit.", false],
    ["I am telling you not to commit.", false],
  ]) {
    const translate = createTranslator(config, async () => "fixture", async () => translationResponse(result));
    const output = translate(source, "en", AbortSignal.timeout(2000));
    if (valid) assert.equal(await output, result);
    else await assert.rejects(output, /BILINGUAL_CONSTRAINT_MISMATCH/);
  }
});


test("possibility is not an explicit authorization", async () => {
  const translate = createTranslator(config, async () => "fixture", async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    assert.match(translationInput(messages).terms, /expresses possibility/);
    return translationResponse("You are allowed to modify it.");
  });
  await assert.rejects(translate("并非不能修改。", "en", AbortSignal.timeout(2000)), /BILINGUAL_CONSTRAINT_MISMATCH/);
});

for (const [direction, source, good, bad, error] of [
  ["en", "可以修改 A，但不要修改 B。", "Do not edit B, but you may edit A.", "You may edit B, but do not edit A.", "CONSTRAINT"],
  ["zh", "You may edit A, but do not edit B.", "不要修改 B，但可以修改 A。", "禁止修改 A，但可以修改 B。", "CONSTRAINT"],
  ["en", "只允许 A，禁止 B。", "Only A is allowed. B is forbidden.", "Only B is allowed. A is forbidden.", "CONSTRAINT"],
  ["en", "不得超过 3 次。", "At most 3 times.", "More than 3 times.", "NUMBER"],
  ["zh", "Do not exceed 3 retries.", "最多重试 3 次。", "至少重试 3 次。", "NUMBER"],
  ["en", "不要改 A。", "Leave A unchanged.", "Edit A.", "CONSTRAINT"],
  ["zh", "You do not have to edit A.", "你可以不修改 A。", "禁止修改 A。", "CONSTRAINT"],
  ["en", "我并不是让你不要修改 A。", "I am not telling you not to edit A.", "Do not edit A.", "CONSTRAINT"],
  ["en", "禁止 A。", "Do not A.", "Please A.", "CONSTRAINT"],
  ["zh", "Do not A.", "禁止 A。", "请 A。", "CONSTRAINT"],
  ["en", "缓存命中率至少为 90%。", "The cache hit rate is at least 90%.", "The cache hit rate is at most 90%.", "NUMBER"],
  ["zh", "Retry at most 3 times.", "重试次数不得超过 3 次。", "至少重试 3 次。", "NUMBER"],
  ["zh", "Retry fewer than 3 times.", "重试次数少于 3 次。", "重试次数不超过 3 次。", "NUMBER"],
  ["en", "- [x] 构建\n- [ ] 部署", "- [x] Build\n- [ ] Deploy", "- [ ] Build\n- [x] Deploy", "MARKDOWN"],
  ["zh", "- [x] Build\n- [ ] Deploy", "- [x] 构建\n- [ ] 部署", "- [ ] 构建\n- [x] 部署", "MARKDOWN"],
  ["zh", "**Important**", "**重要**", "重要", "MARKDOWN"],
]) {
  test(direction + " preserves objects, bounds or formatting: " + source, async () => {
    const values = { A: "\x60git status\x60", B: "\x60git push\x60" };
    const original = source.replace(/\b[AB]\b/g, (name) => values[name]);
    let answer = bad;
    const translate = createTranslator(config, async () => "fixture", async (_url, init) => {
      const input = translationInput(JSON.parse(init.body).messages);
      const tokens = input.source.match(/__BP_\w+__/g) ?? [];
      const ids = { A: tokens[0], B: tokens[1], "90%": tokens[0], "3": tokens[0] };
      return translationResponse(answer.replace(/\b[AB]\b|90%|3/g, (name) => ids[name]));
    });
    const run = () => translate(original, direction, AbortSignal.timeout(2000));
    await assert.rejects(run(), new RegExp("BILINGUAL_" + error + "_MISMATCH"));
    answer = good;
    assert.equal(await run(), good.replace(/\b[AB]\b/g, (name) => values[name]));
  });
}
