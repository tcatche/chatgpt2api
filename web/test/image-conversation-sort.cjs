const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

function loadSortImageConversations() {
  const filePath = path.resolve(__dirname, "../src/store/image-conversations.ts");
  const source = fs.readFileSync(filePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filePath,
  }).outputText;
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    if (id === "@/lib/request" || id === "@/lib/api") return { request: {}, httpRequest: async () => ({}) };
    if (id === "@/lib/image-cache") return { deleteCachedImageSources: async () => {} };
    throw new Error(`Unexpected import: ${id}`);
  };
  new Function("module", "exports", "require", compiled)(mod, mod.exports, fakeRequire);
  return mod.exports.sortImageConversations;
}

const sortImageConversations = loadSortImageConversations();

function makeSummary(id, overrides = {}) {
  return {
    id,
    title: id,
    model: "gpt-image-2",
    createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    turnCount: 1,
    imageCount: 1,
    failedCount: 0,
    pinned: false,
    cover: "",
    coverUrl: "",
    stats: { queued: 0, running: 0 },
    ...overrides,
  };
}

test("sortImageConversations keeps pinned items first in both updatedAt and createdAt modes", () => {
  const items = [
    makeSummary("old-hot", { createdAt: "2026-12-01T08:00:00Z", updatedAt: "2026-12-28T12:00:00Z", pinned: false }),
    makeSummary("new-quiet", { createdAt: "2026-12-27T08:00:00Z", updatedAt: "2026-12-27T09:00:00Z", pinned: false }),
    makeSummary("pin-old-hot", { createdAt: "2026-12-02T08:00:00Z", updatedAt: "2026-12-28T11:00:00Z", pinned: true }),
    makeSummary("pin-new-quiet", { createdAt: "2026-12-26T08:00:00Z", updatedAt: "2026-12-26T09:00:00Z", pinned: true }),
  ];

  assert.deepEqual(
    sortImageConversations(items, "updatedAt").map((item) => item.id),
    ["pin-old-hot", "pin-new-quiet", "old-hot", "new-quiet"],
  );

  assert.deepEqual(
    sortImageConversations(items, "createdAt").map((item) => item.id),
    ["pin-new-quiet", "pin-old-hot", "new-quiet", "old-hot"],
  );
});

test("sortImageConversations falls back to updatedAt when legacy createdAt is empty", () => {
  const items = [
    makeSummary("legacy", { createdAt: "", updatedAt: "2026-12-28T10:00:00Z" }),
    makeSummary("older", { createdAt: "2026-12-25T10:00:00Z", updatedAt: "2026-12-25T10:00:00Z" }),
  ];
  assert.deepEqual(
    sortImageConversations(items, "createdAt").map((item) => item.id),
    ["legacy", "older"],
  );
});

function assertNewestFirst(older, newer) {
  for (const mode of ["createdAt", "updatedAt"]) {
    const items = [makeSummary("a", { [mode]: older }), makeSummary("b", { [mode]: newer })];
    assert.deepEqual(sortImageConversations(items, mode).map((item) => item.id), ["b", "a"]);
  }
}

test("mixed offsets are compared as instants", () => {
  assertNewestFirst("2026-12-20T10:00:00+08:00", "2026-12-20T03:00:00Z");
});

test("local timestamps with either separator use the local timezone", () => {
  const local = new Date(2026, 11, 20, 10, 0, 0).getTime();
  for (const separator of [" ", "T"]) {
    const text = "2026-12-20" + separator + "10:00:00";
    assertNewestFirst(new Date(local - 1000).toISOString(), text);
    assertNewestFirst(text, new Date(local + 1000).toISOString());
  }
});

test("fractional seconds preserve millisecond order", () => {
  assertNewestFirst("2026-12-20T10:00:00Z", "2026-12-20T10:00:00.500Z");
  assertNewestFirst("2026-12-20T10:00:00.5Z", "2026-12-20T10:00:00.501123Z");
});

test("equal timestamps use a deterministic id tie-breaker", () => {
  const items = [
    makeSummary("b", { updatedAt: "2026-12-20T10:00:00+08:00" }),
    makeSummary("a", { updatedAt: "2026-12-20T02:00:00.000Z" }),
  ];
  for (const order of [items, [...items].reverse()]) {
    assert.deepEqual(sortImageConversations(order).map((item) => item.id), ["a", "b"]);
  }
});
