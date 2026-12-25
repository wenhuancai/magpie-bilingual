import { test } from "node:test";
import assert from "node:assert/strict";
import { configuration } from "../src/config.mjs";
import { finalTranslation, translationMessages } from "../src/dsh-prompt.mjs";
import { createTranslator } from "../src/translator.mjs";
import { sections, translationInput, translationResponse } from "./fixtures/translation.mjs";

const settings = await configuration({ gateway: "http://127.0.0.1:3425", translator: { model: "fixture", retries: 0 } });

for (const [direction, source, expected, terms] of [
  ["en", "检查未跟踪文件。", "Check untracked files.", "未跟踪文件 → untracked file"],
  ["zh", "Check the exit code.", "检查退出码。", "exit code → 退出码"],
]) {
  test(direction + " uses a compact coding prompt with only the relevant terminology", async () => {
    const translate = createTranslator(settings, async () => "fixture", async (_url, init) => {
      const { messages } = JSON.parse(init.body);
      assert.deepEqual(messages.map(({ role }) => role), ["system", "user"]);
      assert.ok(Buffer.byteLength(messages[0].content) < 2000);
      assert.match(messages[0].content, /Codex/);
      assert.match(messages[0].content, /<translation>[\s\S]*<review>[\s\S]*<final>/);
      assert.deepEqual(translationInput(messages), { source, terms: "Terms: " + terms });
      return translationResponse("=", expected, "OK");
    });
    assert.equal(await translate(source, direction, AbortSignal.timeout(2000)), expected);
  });
}

test("examples follow the current fragment and leave the review protocol intact", () => {
  const system = (direction, source) => translationMessages(direction, { source })[0].content;
  const greeting = system("en", "你好");
  assert.ok(Buffer.byteLength(greeting) < 800);
  assert.doesNotMatch(greeting, /不得不提交|确认后才能部署|继续/);
  assert.match(system("en", "提交吧"), /Keep commit, push, merge and deploy separate/);
  assert.match(system("en", "好的，继续"), /继续 → Continue/);
  assert.match(system("en", "不是让你不要提交。"), /nested negatives/);
  assert.match(system("en", "等我确认再推送。"), /who approves/);
  assert.match(system("zh", "I will run it."), /plans, attempts and results/);
  assert.match(system("zh", "Do not deploy unless approved."), /negation scope[\s\S]*approval owner/);
  assert.match(greeting, /<translation>[\s\S]*<review>[\s\S]*<final>/);
});

test("context and parameter errors do not resend an identical prompt", async () => {
  const config = { ...settings, translator: { ...settings.translator, retries: 2 } };
  for (const status of [400, 413, 422]) {
    let calls = 0;
    const translate = createTranslator(config, async () => "fixture", async () => {
      calls++;
      return Response.json({ error: { message: "context_length_exceeded" } }, { status });
    });
    await assert.rejects(translate("你好", "en", AbortSignal.timeout(2000)), new RegExp("HTTP_" + status));
    assert.equal(calls, 1);
  }
});

test("accepting the draft requires explicit approval and still checks its meaning", async () => {
  assert.throws(() => finalTranslation(sections("=", "Draft", "Fix the permission")), /INVALID_REVIEW/);
  const translate = createTranslator(settings, async () => "fixture", async () => translationResponse("=", "Push.", "OK"));
  await assert.rejects(translate("禁止推送。", "en", AbortSignal.timeout(2000)), /CONSTRAINT_MISMATCH/);
});

test("DSH framing accepts escaped delimiter lines and rejects incomplete or contradictory records", () => {
  const escaped = "Title\n\\<review>\n\\\\</final>";
  const xml = sections(escaped);
  assert.equal(finalTranslation("\x60\x60\x60xml\n" + xml + "\n\x60\x60\x60"), "Title\n<review>\n\\</final>");
  assert.equal(finalTranslation(sections("Hello").replaceAll("\n", "\r\n")), "Hello");
  for (const invalid of [xml + xml, xml.slice(1), xml.slice(0, -1), sections("other", "draft", "- [Terminology: pending] test"),
    sections("final", ""), sections("final", "draft", ""), sections("final", "draft", "- 无修正"), sections("final", "draft", "<final>")]) {
    assert.throws(() => finalTranslation(invalid), /INVALID_REVIEW/);
  }
});

test("closed code fences protect only code and leave following permissions for review", async () => {
  for (const block of ["说明：~~~js\nsecret\n~~~", "~~~js\r\n// secret\r\n~~~", "  ~~~js\n// secret\n  ~~~", "~~~\n~~~", "~~~js\n// secret\n~~~~"]) {
    for (const fence of [block, block.replaceAll("~", "\x60")]) {
      const translate = createTranslator(settings, async () => "fixture", async (_url, init) => {
        const { source } = translationInput(JSON.parse(init.body).messages);
        assert.doesNotMatch(source, /secret/);
        assert.match(source, /不要提交/);
        return translationResponse(source.replace("示例", "Example").replace("说明：", "Note: ").replace("不要提交。", "Do not commit."));
      });
      const result = await translate("示例\n" + fence + "\n不要提交。", "en", AbortSignal.timeout(2000));
      assert.equal(result, "Example\n" + fence.replace("说明：", "Note: ") + "\nDo not commit.");
    }
  }
});

test("fenced blocks keep their order and section even when all tokens survive", async () => {
  const input = "# 甲\n~~~js\n// a\n~~~\n# 乙\n~~~js\n// b\n~~~";
  for (const pattern of ["# One\nB\n# Two\nA", "# One\nA\nB\n# Two"]) {
    const translate = createTranslator(settings, async () => "fixture", async (_url, init) => {
      const { source } = translationInput(JSON.parse(init.body).messages);
      const [first, second] = source.match(/__BP_\w+__/g);
      return translationResponse(pattern.replace(/[AB]/g, (letter) => letter === "A" ? first : second));
    });
    await assert.rejects(translate(input, "en", AbortSignal.timeout(1000)), /MARKDOWN_MISMATCH/);
  }
});
