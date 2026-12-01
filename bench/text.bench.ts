import { test } from "vite-plus/test";
import { buildRequest, candidateLabels } from "../src/review.js";
import { splitUtf8 } from "../src/text.js";

const source = Array.from({ length: 5_000 }, (_, index) => {
  const suffix = index % 7 === 0 ? "\u{1F642}" : "";
  return `const value_${index} = "${index}${suffix}";\n`;
}).join("");

test("split source into 64 KiB parts", async ({ bench }) => {
  await bench("chunking", () => {
    splitUtf8(source, 64 * 1024, 8);
  }).run();
});

test("parse and build a 32-item backlog ranking request", async ({ bench }) => {
  const issues = Array.from({ length: 32 }, (_, number) => ({
    number,
    title: `Issue ${number}`,
  }));
  const context = {
    repository: "cntryl/example",
    base: "HEAD",
    head: "WORKTREE",
    diff: [],
    files: [
      {
        path: "issues.json",
        content: JSON.stringify(issues),
        truncated: false,
        part: 1,
        parts: 1,
      },
    ],
    contracts: [],
  };

  await bench("ranking request", () => {
    candidateLabels(context.files);
    buildRequest("prioritize", "ranking", context, "jev-latest");
  }).run();
});
