import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JevReviewError } from "./error.js";
import { askJev, resolveApiKey } from "./jev.js";
import type { JevRequest, RequestReceipt, ReviewOptions } from "./types.js";

export const defaultInputTokens = 28_000;
export const defaultContextBytes = 256 * 1024;

export type RequestOptions = Pick<
  ReviewOptions,
  | "dryRun"
  | "estimate"
  | "outputDir"
  | "worktree"
  | "maxRequests"
  | "batchSize"
  | "requestTimeoutMs"
  | "maxContextBytes"
  | "maxInputTokens"
>;

export const requestDependencies = { askJev, resolveApiKey };

export function requestBytes(request: JevRequest): number {
  return Buffer.byteLength(JSON.stringify(request));
}

export function requestBudget(options: RequestOptions): number {
  // Use a serialized UTF-8 byte per input token as a conservative proxy, with
  // headroom for server framing. The service remains authoritative.
  return Math.min(options.maxContextBytes, (options.maxInputTokens ?? defaultInputTokens) - 512);
}

export function packRequests<T>(
  items: T[],
  buildRequest: (items: T[]) => JevRequest,
  budget: number,
  describe: (item: T) => string,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  for (const item of items) {
    const next = [...batch, item];
    if (requestBytes(buildRequest(next)) <= budget) {
      batch = next;
      continue;
    }
    if (requestBytes(buildRequest([item])) > budget) {
      throw new JevReviewError(
        `${describe(item)} exceeds the request budget of ${budget} bytes; supply narrower evidence`,
      );
    }
    batches.push(batch);
    batch = [item];
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function receiptDirectory(options: Pick<RequestOptions, "outputDir" | "worktree">) {
  if (options.outputDir) {
    const directory = path.resolve(options.outputDir);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  }
  const worktree = await realpath(options.worktree ?? process.cwd());
  const temp = await realpath(os.tmpdir());
  if (!within(worktree, temp)) return mkdtemp(path.join(temp, "jev-review-"));
  const cache = path.join(await realpath(os.homedir()), ".cache", "jev-review");
  if (within(worktree, cache))
    throw new JevReviewError("default receipt roots are inside the worktree; use --output");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const resolvedCache = await realpath(cache);
  if (within(worktree, resolvedCache))
    throw new JevReviewError("receipt cache resolves inside the worktree; use --output");
  return mkdtemp(path.join(resolvedCache, "run-"));
}

export function failureCause(message: string): string {
  if (message.includes("max_tokens_exceeded")) return "token_limit";
  if (message.includes("timed out")) return "timeout";
  const status = /HTTP (\d{3})/.exec(message)?.[1];
  if (status) return Number(status) >= 500 ? "http_5xx" : `http_${status}`;
  if (message.includes("key file")) return "credentials";
  if (message.includes("invalid") || message.includes("omitted")) return "invalid_response";
  return "request_error";
}

export async function createRequestRun(
  options: RequestOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
) {
  const outputDir = await receiptDirectory(options);
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  let apiKey: Promise<string> | undefined;
  let remaining = options.maxRequests ?? Infinity;
  const write = async (file: string, data: unknown): Promise<string> => {
    const destination = path.join(outputDir, file);
    await writeFile(destination, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    return destination;
  };
  return {
    get remaining() {
      return remaining;
    },
    writeReport: (name: string, data: unknown) => write(`${name}-${id}-report.json`, data),
    async execute(jobs: { name: string; request: JevRequest }[]): Promise<RequestReceipt[]> {
      const prepared = [];
      for (const { name, request } of jobs) {
        const serialized = JSON.stringify(request);
        const hash = createHash("sha256").update(serialized).digest("hex").slice(0, 12);
        const prefix = `${name}-${id}-${hash}`;
        const requestFile = await write(`${prefix}-request.json`, request);
        prepared.push({
          request,
          prefix,
          requestFile,
          estimatedInputTokens: Buffer.byteLength(serialized),
        });
      }
      const receipts: RequestReceipt[] = [];
      for (let index = 0; index < prepared.length; index += options.batchSize) {
        const batch = prepared.slice(index, index + options.batchSize);
        receipts.push(
          ...(await Promise.all(
            batch.map(
              async ({
                request,
                prefix,
                requestFile,
                estimatedInputTokens,
              }): Promise<RequestReceipt> => {
                const receipt = {
                  requestFile,
                  estimatedInputTokens,
                  responseFile: null,
                  response: null,
                  error: null,
                  sent: false,
                };
                if (remaining === 0)
                  return {
                    ...receipt,
                    status: "skipped",
                    failureCause: "request_budget",
                    error: "request budget exhausted",
                  };
                remaining -= 1;
                if (options.dryRun || options.estimate) return { ...receipt, status: "planned" };
                let response;
                try {
                  apiKey ??= dependencies.resolveApiKey(apiKeyFile);
                  const key = await apiKey;
                  receipt.sent = true;
                  response = await dependencies.askJev(request, key, options.requestTimeoutMs);
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  const errorFile = await write(`${prefix}-error.json`, { error: message });
                  return {
                    ...receipt,
                    status: "failed",
                    failureCause: failureCause(message),
                    error: message,
                    errorFile,
                  };
                }
                const responseFile = await write(`${prefix}-response.json`, response);
                return { ...receipt, responseFile, response, status: "succeeded" };
              },
            ),
          )),
        );
      }
      return receipts;
    },
  };
}

export async function loadSavedRequest(reportPath: string, artifact: string): Promise<JevRequest> {
  const file = path.resolve(path.dirname(reportPath), artifact);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    const local = path.join(path.dirname(reportPath), path.basename(file));
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || local === file) throw error;
    text = await readFile(local, "utf8");
  }
  const raw: unknown = JSON.parse(text);
  if (
    !objectRecord(raw) ||
    typeof raw.model !== "string" ||
    !raw.model.trim() ||
    !objectRecord(raw.state) ||
    !objectRecord(raw.questions) ||
    !Object.keys(raw.questions).length ||
    !Object.values(raw.questions).every((question) => {
      if (!objectRecord(question) || typeof question.instructions !== "string") return false;
      if (question.type === "noul") return true;
      if (question.type === "choice")
        return (
          objectRecord(question.criteria) &&
          Object.values(question.criteria).every((value) => typeof value === "string")
        );
      return (
        question.type === "score" &&
        Array.isArray(question.criteria) &&
        question.criteria.every((value) => typeof value === "string")
      );
    })
  )
    throw new JevReviewError(`invalid saved request payload '${file}'`);
  const hash = /-([0-9a-f]{12})-request\.json$/.exec(file)?.[1];
  if (hash && createHash("sha256").update(JSON.stringify(raw)).digest("hex").slice(0, 12) !== hash)
    throw new JevReviewError(`saved request payload '${file}' does not match its receipt hash`);
  return raw as unknown as JevRequest;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
