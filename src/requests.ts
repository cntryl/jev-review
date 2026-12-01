import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { JevReviewError } from "./error.js";
import { askJev, resolveApiKey } from "./jev.js";
import type { JevRequest, RequestReceipt, ReviewOptions } from "./types.js";

export const defaultInputTokens = 28_000;
export const defaultContextBytes = 256 * 1024;

export type RequestOptions = Pick<
  ReviewOptions,
  "dryRun" | "outputDir" | "batchSize" | "requestTimeoutMs" | "maxContextBytes" | "maxInputTokens"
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

export async function createRequestRun(
  options: RequestOptions,
  apiKeyFile?: string,
  dependencies = requestDependencies,
) {
  const outputDir = path.resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  let apiKey: Promise<string> | undefined;
  const write = async (file: string, data: unknown): Promise<string> => {
    const destination = path.join(outputDir, file);
    await writeFile(destination, `${JSON.stringify(data, null, 2)}\n`);
    return destination;
  };
  return {
    writeReport: (name: string, data: unknown) => write(`${name}-${id}-report.json`, data),
    async execute(jobs: { name: string; request: JevRequest }[]): Promise<RequestReceipt[]> {
      const prepared = [];
      for (const { name, request } of jobs) {
        const hash = createHash("sha256")
          .update(JSON.stringify(request))
          .digest("hex")
          .slice(0, 12);
        const prefix = `${name}-${id}-${hash}`;
        const requestFile = await write(`${prefix}-request.json`, request);
        prepared.push({ request, prefix, requestFile });
      }
      const receipts: RequestReceipt[] = [];
      for (let index = 0; index < prepared.length; index += options.batchSize) {
        const batch = prepared.slice(index, index + options.batchSize);
        receipts.push(
          ...(await Promise.all(
            batch.map(async ({ request, prefix, requestFile }) => {
              if (options.dryRun)
                return { requestFile, responseFile: null, response: null, error: null };
              try {
                apiKey ??= dependencies.resolveApiKey(apiKeyFile);
                const response = await dependencies.askJev(
                  request,
                  await apiKey,
                  options.requestTimeoutMs,
                );
                const responseFile = await write(`${prefix}-response.json`, response);
                return { requestFile, responseFile, response, error: null };
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const errorFile = await write(`${prefix}-error.json`, { error: message });
                return {
                  requestFile,
                  responseFile: null,
                  response: null,
                  error: message,
                  errorFile,
                };
              }
            }),
          )),
        );
      }
      return receipts;
    },
  };
}
