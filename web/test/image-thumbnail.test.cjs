const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

function loadThumbnailModule(apiBase = "") {
  const fileName = path.resolve(__dirname, "../src/components/image-thumbnail.tsx");
  const compiled = ts.transpileModule(fs.readFileSync(fileName, "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName,
  }).outputText;
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    if (id === "@/lib/request") {
      return {
        request: {
          getUri: ({ url }) => (apiBase ? `${apiBase.replace(/\/$/, "")}${url}` : url),
        },
      };
    }
    if (id === "@/lib/utils") return { cn: (...v) => v.filter(Boolean).join(" ") };
    return require(id);
  };
  new Function("require", "module", "exports", compiled)(fakeRequire, mod, mod.exports);
  return mod.exports;
}

test("getImageThumbnailUrl prefers explicit server thumbnail path and respects api base", () => {
  const { getImageThumbnailUrl } = loadThumbnailModule("https://api.example.com");
  assert.equal(
    getImageThumbnailUrl("https://cdn.webdav.test/bucket/2026/12/a.webp", "/image-thumbnails/2026/12/a.webp"),
    "https://api.example.com/image-thumbnails/2026/12/a.webp",
  );
  assert.equal(
    getImageThumbnailUrl("https://cdn.webdav.test/bucket/a.webp", "https://other.test/thumb.webp"),
    "https://other.test/thumb.webp",
  );
});

test("getImageThumbnailUrl rewrites /images/ URLs to local /image-thumbnails/ and strips query", () => {
  const { getImageThumbnailUrl } = loadThumbnailModule("");
  assert.equal(
    getImageThumbnailUrl("http://old-host.test/images/2026/12/a.webp?v=1#top"),
    "/image-thumbnails/2026/12/a.webp",
  );
  assert.equal(
    getImageThumbnailUrl("images/inputs/ref.png"),
    "/image-thumbnails/inputs/ref.png",
  );
});

test("getImageThumbnailUrl leaves data, blob, and unknown external URLs unchanged", () => {
  const { getImageThumbnailUrl } = loadThumbnailModule("");
  assert.equal(getImageThumbnailUrl("data:image/png;base64,abc"), "data:image/png;base64,abc");
  assert.equal(getImageThumbnailUrl("blob:http://localhost/1"), "blob:http://localhost/1");
  assert.equal(getImageThumbnailUrl("https://external.test/photo.jpg"), "https://external.test/photo.jpg");
});
