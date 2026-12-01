import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { safeFileName, splitUtf8 } from "./text.js";

test("splitUtf8 preserves multibyte content across bounded parts", () => {
  const [parts, truncated] = splitUtf8("a\u{1F642}b", 5, 4);

  assert.equal(truncated, false);
  assert.equal(parts.join(""), "a\u{1F642}b");
  assert.ok(parts.every((part) => Buffer.byteLength(part) <= 5));
});

test("safeFileName removes receipt path separators", () => {
  assert.equal(safeFileName("../../refs/heads/main"), "refs_heads_main");
});

test("splitUtf8 rejects a byte cap smaller than one character", () => {
  assert.throws(() => splitUtf8("\u{1F642}", 1, 1), /smaller than one UTF-8 character/);
});
