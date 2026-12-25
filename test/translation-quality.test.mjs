import { test } from "node:test";
import assert from "node:assert/strict";
import { configuration } from "../src/config.mjs";
import { createTranslator } from "../src/translator.mjs";

// Source, accepted rendering, and a minimally changed counterexample.
// Exercise the production transport and final validator with synthetic completions.
const examples = {
  en: [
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

const config = await configuration({ gateway: "http://127.0.0.1:3425", streamMode: "quality",
  translator: { model: "deepseek-flash", retries: 0 } });

function completion(content) {
  return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
}

const balanced = { ...config, streamMode: "balanced" };

for (const [direction, rows] of Object.entries(examples)) {
  for (const [source, good, bad] of rows) {
    test(direction + " balanced reviews and retains meaning: " + source, async () => {
      let accept = false;
      const translate = createTranslator(balanced, async () => "synthetic", async (_url, init) => {
        const { messages } = JSON.parse(init.body);
        const input = JSON.parse(messages[1].content);
        assert.equal(input.source, source);
        if (!input.draft) return completion(bad);
        assert.equal(input.draft, bad);
        return completion(JSON.stringify(accept ? { review: "Corrected scope", final: good } : { review: "OK", final: bad }));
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
    const input = JSON.parse(messages[1].content);
    calls.push(input);
    if (input.draft) return completion(JSON.stringify({ review: "OK", final: input.draft }));
    return completion(input.source.replaceAll("说明", "Details").replace("继续", "Continue").trim());
  });
  const first = "说明".repeat(36) + " " + "\x60secretCode\x60";
  const output = await translate(first + "\n继续", "en", AbortSignal.timeout(1000));
  assert.equal(output, first.replaceAll("说明", "Details") + "\nContinue");
  assert.equal(calls.length, 4);
  assert.equal(calls[0].after, "继续");
  assert.match(calls[2].before, /说明.*\[…\]/);
  assert.doesNotMatch(JSON.stringify(calls), /secretCode/);
});

test("the preview example keeps separate scopes for editing and approval to commit", async () => {
  const source = "只分析，先别改代码，等我确认后再提交。";
  const good = "Only analyze. Do not edit the code yet. Wait for my confirmation before committing.";
  const bad = "Only analyze. Do not edit until I confirm. Commit now.";
  let final = bad;
  const translate = createTranslator(config, async () => "fixture", async (_url, init) => {
    const input = JSON.parse(JSON.parse(init.body).messages[1].content);
    return completion(input.draft ? JSON.stringify({ review: "Checked", final }) : bad);
  });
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
    const translate = createTranslator(balanced, async () => "fixture", async (_url, init) => {
      const { draft } = JSON.parse(JSON.parse(init.body).messages[1].content);
      return completion(draft ? JSON.stringify({ review: "OK", final: draft }) : result);
    });
    const output = translate(source, "en", AbortSignal.timeout(2000));
    if (valid) assert.equal(await output, result);
    else await assert.rejects(output, /BILINGUAL_CONSTRAINT_MISMATCH/);
  }
});


test("possibility is not an explicit authorization", async () => {
  const translate = createTranslator(config, async () => "fixture", async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    assert.match(messages[0].content, /expresses possibility/);
    const { draft } = JSON.parse(messages[1].content);
    return completion(draft ? JSON.stringify({ review: "OK", final: draft }) : "You are allowed to modify it.");
  });
  await assert.rejects(translate("并非不能修改。", "en", AbortSignal.timeout(2000)), /BILINGUAL_CONSTRAINT_MISMATCH/);
});
