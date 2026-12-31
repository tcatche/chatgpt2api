const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const fileName = path.resolve(__dirname, "../src/app/image/image-activity.ts");
const compiled = ts.transpileModule(fs.readFileSync(fileName, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName,
}).outputText;
const activity = {};
new Function("exports", compiled)(activity);
const { deleteErrorsByImageIds, deriveTurnStatus, isLiveTurnImage, retryReason } = activity;

function makeTurn(id, images, extra = {}) {
  return {
    id,
    prompt: "红裙少女",
    model: "gpt-image-2",
    mode: "generate",
    referenceImages: [],
    maskImages: [],
    count: images.length,
    size: "1024x1024",
    ratio: "1:1",
    tier: "1k",
    quality: "auto",
    images,
    createdAt: "2026-12-30T00:00:00.000Z",
    status: "error",
    ...extra,
  };
}

test("deleteErrorsByImageIds removes selected errors in mixed turns and preserves untouched turns", () => {
  const untouched = makeTurn("t0", [
    { id: "ok0", status: "success", url: "/images/0.webp" },
  ], { status: "success" });
  const mixed = makeTurn("t1", [
    { id: "ok1", status: "success", url: "/images/1.webp" },
    { id: "err1", status: "error", errorCode: "content_rejected", error: "内容审核未通过" },
    { id: "err2", status: "error", errorCode: "rate_limited", error: "请求限流" },
    { id: "run1", status: "loading", taskStatus: "running" },
  ], { status: "generating" });

  const result = deleteErrorsByImageIds([untouched, mixed], new Set(["err1", "ok1", "run1"]));
  assert.equal(result.removedImages, 1);
  assert.deepEqual(result.deletedTurnIds, []);
  assert.equal(result.turns[0], untouched);
  assert.deepEqual(result.turns[1].images.map((img) => img.id), ["ok1", "err2", "run1"]);
  assert.equal(result.turns[1].count, 3);
  assert.equal(result.turns[1].status, "generating");
});

test("deleteErrorsByImageIds removes pure-error turns and turns left only with deleted placeholders", () => {
  const pureError = makeTurn("t1", [
    { id: "e1", status: "error", errorCode: "content_rejected", error: "内容审核未通过" },
    { id: "e2", status: "error", errorCode: "content_rejected", error: "内容审核未通过" },
  ]);
  const withRemovedPlaceholder = makeTurn("t2", [
    { id: "rm1", status: "error", removed: true, error: "图片已在图片管理中删除" },
    { id: "rm2", status: "error", error: "图片已删除" },
    { id: "e3", status: "error", errorCode: "content_rejected", error: "内容审核未通过" },
  ]);
  const deletedResultsTurn = makeTurn("t3", [
    { id: "e4", status: "error", errorCode: "content_rejected", error: "内容审核未通过" },
  ], { resultsDeleted: true });

  const result = deleteErrorsByImageIds(
    [pureError, withRemovedPlaceholder, deletedResultsTurn],
    new Set(["e1", "e2", "e3", "e4", "rm1", "rm2"]),
  );

  assert.equal(result.removedImages, 3);
  assert.deepEqual(result.deletedTurnIds, ["t1", "t2"]);
  assert.deepEqual(result.turns, [deletedResultsTurn]);
});

test("deriveTurnStatus ignores removed placeholders when computing remaining status", () => {
  assert.equal(isLiveTurnImage({ id: "a", status: "error", removed: true, error: "图片已在图片管理中删除" }), false);
  assert.equal(isLiveTurnImage({ id: "b", status: "error", error: "图片已删除" }), false);
  assert.equal(isLiveTurnImage({ id: "c", status: "error", error: "内容审核未通过" }), true);

  const derived = deriveTurnStatus({
    status: "error",
    images: [
      { id: "ok", status: "success", url: "/images/ok.webp" },
      { id: "rm", status: "error", removed: true, error: "图片已在图片管理中删除" },
    ],
  });
  assert.deepEqual(derived, { status: "success", error: undefined });
});

test("retryReason classifies frequency limit text as rate_limited even if historically tagged content_rejected", () => {
  const msg = "抱歉，这次暂时无法生成图片。系统触发了图像生成频率限制，需要等待约 **1 小时**后才能再次尝试。";
  const t = makeTurn("t_rate", [
    { id: "e1", status: "error", error: msg },
    { id: "e2", status: "error", errorCode: "content_rejected", error: msg },
    { id: "e3", status: "error", errorCode: "content_rejected", error: "参考图被拒绝" },
  ]);
  assert.equal(retryReason(t, t.images[0]), "rate_limited");
  assert.equal(retryReason(t, t.images[1]), "rate_limited");
  assert.equal(retryReason(t, t.images[2]), "content_rejected");
});
