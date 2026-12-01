import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";
import { askJev, resolveApiKey } from "./jev.js";

test("askJev rejects when the configured deadline expires", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "TimeoutError"));
      });
    });
  };

  try {
    await assert.rejects(
      askJev(
        {
          model: "jev-latest",
          state: {},
          questions: {
            defect: {
              type: "noul",
              instructions: "Does a defect exist?",
            },
          },
        },
        "test-key",
        10,
      ),
      /timed out after 10 ms/,
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("environment API key takes precedence over the config file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "jev-key-"));
  const keyFile = path.join(directory, "jev.key");
  await writeFile(keyFile, "file-key\n");
  const previous = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = "environment-key";

  try {
    assert.equal(await resolveApiKey(keyFile), "environment-key");
  } finally {
    if (previous === undefined) {
      delete process.env.TYPESAFE_API_KEY;
    } else {
      process.env.TYPESAFE_API_KEY = previous;
    }
  }
});

test("API key resolution falls back to the config file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "jev-key-"));
  const keyFile = path.join(directory, "jev.key");
  await writeFile(keyFile, "file-key\n");
  const previous = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;

  try {
    assert.equal(await resolveApiKey(keyFile), "file-key");
  } finally {
    if (previous !== undefined) {
      process.env.TYPESAFE_API_KEY = previous;
    }
  }
});
