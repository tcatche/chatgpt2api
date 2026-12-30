const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const fileName = path.resolve(__dirname, "../src/app/image/prompt-task-utils.ts");
const compiled = ts.transpileModule(fs.readFileSync(fileName, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName,
}).outputText;
const utils = {};
new Function("exports", compiled)(utils);
const { getReferenceRunStatus, summarizeExecutionPlan, buildDefaultNewConversationTitle, shouldAutoPollConversation } = utils;

test("reference status compares the recorded revision with the current prompts", () => {
  assert.equal(getReferenceRunStatus(undefined, 2), "unrun");
  assert.equal(getReferenceRunStatus({ prompt_revision: 2 }, 2), "executed");
  assert.equal(getReferenceRunStatus({ prompt_revision: 1 }, 2), "outdated");
});

test("plan counts each existing conversation once and each new target separately", () => {
  const targets = ["a", "a", "b", null, undefined].map(conversation_id => ({ conversation_id }));
  assert.deepEqual(summarizeExecutionPlan(targets, 10, 2), {
    referenceCount: 5, turnCount: 50, imageCount: 100, appendConversationCount: 2, newConversationCount: 2,
    overReferenceLimit: false, overImageLimit: false, warnHeavy: false,
  });
  assert.equal(summarizeExecutionPlan([{}], 101, 1).warnHeavy, true);
});

test("30 references and 3000 images are inclusive and independent limits", () => {
  const targets = Array(30).fill({});
  const exact = summarizeExecutionPlan(targets, 10, 10);
  assert.equal(exact.overReferenceLimit, false);
  assert.equal(exact.overImageLimit, false);
  assert.equal(summarizeExecutionPlan(targets, 11, 10).overImageLimit, true);
  assert.equal(summarizeExecutionPlan([...targets, {}], 1, 1).overReferenceLimit, true);
});

test("new titles strip only the last extension and handle empty names", () => {
  assert.equal(buildDefaultNewConversationTitle(" 夜景 ", "海边.2.png"), "夜景 · 海边.2");
  assert.equal(buildDefaultNewConversationTitle("任务", "照片"), "任务 · 照片");
  assert.equal(buildDefaultNewConversationTitle(" ", ""), "未命名任务 · 参考图");
});

test("only the selected active conversation and unfinished local submissions need fine polling", () => {
  const active = { id: "a", stats: { queued: 1, running: 0 } };
  const hydrated = (submissionSource, extra) => ({
    turns: [{ status: "queued", images: [{ submissionSource, status: "loading", ...extra }] }],
  });
  assert.equal(shouldAutoPollConversation(active, "a"), true);
  assert.equal(shouldAutoPollConversation({ ...active, stats: { queued: 0, running: 0 } }, "a"), false);
  assert.equal(shouldAutoPollConversation(active, null), false);
  assert.equal(shouldAutoPollConversation(active, null, hydrated("client")), true);
  assert.equal(shouldAutoPollConversation(active, null, hydrated(undefined)), true);
  assert.equal(shouldAutoPollConversation(active, null, hydrated("client", { removed: true })), false);
  assert.equal(shouldAutoPollConversation(active, null, hydrated("client", { status: "success" })), false);
  const background = Array.from({ length: 30 }, (_, i) => ({ ...active, id: String(i) }));
  assert.equal(background.filter(s => shouldAutoPollConversation(s, "a", hydrated("server"))).length, 0);
  assert.equal(background.filter(s => shouldAutoPollConversation(s, "5", hydrated("server"))).length, 1);
});
