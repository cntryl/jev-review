import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JevReviewError } from "./error.js";
import type { JevRequest, JevResponse } from "./types.js";

const endpoint = "https://api.typesafe.ai/v1/systemone";

export async function resolveApiKey(apiKeyFile?: string): Promise<string> {
  if (process.env.TYPESAFE_API_KEY?.trim()) {
    return process.env.TYPESAFE_API_KEY.trim();
  }
  const file = apiKeyFile ?? path.join(os.homedir(), ".config", "typesafe", "jev.key");
  try {
    return (await readFile(file, "utf8")).trim();
  } catch (error) {
    throw new JevReviewError(`no TYPESAFE_API_KEY and unable to read key file '${file}'`, {
      cause: error,
    });
  }
}

export async function askJev(
  request: JevRequest,
  apiKey: string,
  timeoutMs = 120_000,
): Promise<JevResponse> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        "TypeSafe-Danger-Zone-Long-Context": "true",
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new JevReviewError(`TypeSafe request timed out after ${timeoutMs} ms`, {
        cause: error,
      });
    }
    throw new JevReviewError("TypeSafe request failed", { cause: error });
  }
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 2_000);
    throw new JevReviewError(`TypeSafe returned HTTP ${response.status}: ${detail}`);
  }
  const body = (await response.json()) as Partial<JevResponse>;
  if (!body.model || !body.answers || typeof body.answers !== "object") {
    throw new JevReviewError("TypeSafe returned an invalid System One response");
  }
  return body as JevResponse;
}
