const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const fileName = path.resolve(__dirname, "../src/store/image-conversations.ts");
const compiled = ts.transpileModule(fs.readFileSync(fileName, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName,
}).outputText;

function loadStore(httpRequest) {
  const store = {};
  new Function("exports", "require", compiled)(store, (id) => {
    assert.equal(id, "@/lib/request");
    return { httpRequest };
  });
  return store;
}

test("hydration preserves supported image submission sources only", async () => {
  const images = ["server", "client", "invalid", undefined].map((submissionSource, id) => ({
    id: String(id), status: "loading", submissionSource,
  }));
  const store = loadStore(async () => ({ conversation: { id: "a", turns: [{ images }] } }));
  const conversation = await store.getImageConversation("a");
  assert.deepEqual(conversation.turns[0].images.map((image) => image.submissionSource),
    ["server", "client", undefined, undefined]);
});

test("model-only PATCH and create-only POST keep the wire contract and defaults", async () => {
  const calls = [];
  const store = loadStore(async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(JSON.stringify(options.body)) });
  });
  await store.patchImageConversationTurns("a/b", [], "now");
  assert.equal(calls.length, 0);
  await store.patchImageConversationTurns("a/b", [], "now", [], { model: "new", allowCreateTurns: false });
  await store.patchImageConversationTurns("a/b", [{ id: "turn" }], "now");
  await store.saveImageConversation({ id: "new" }, { createOnly: true });
  await store.saveImageConversation({ id: "legacy" });
  assert.deepEqual(calls, [
    { url: "/api/image-conversations/a%2Fb/turns", method: "PATCH",
      body: { turns: [], delete_turn_ids: [], updatedAt: "now", model: "new", allow_create_turns: false } },
    { url: "/api/image-conversations/a%2Fb/turns", method: "PATCH",
      body: { turns: [{ id: "turn" }], delete_turn_ids: [], updatedAt: "now" } },
    { url: "/api/image-conversations", method: "POST", body: { conversations: [{ id: "new" }], create_only: true } },
    { url: "/api/image-conversations", method: "POST", body: { conversations: [{ id: "legacy" }], create_only: false } },
  ]);
});
