import { JevReviewError } from "./error.js";
import { packRequests, requestBytes } from "./requests.js";
import { jsonRows, splitUtf8 } from "./text.js";
import type { JevRequest, ReviewContext, SourceFile } from "./types.js";

type EvidencePart = { kind: "diff" | "files"; source: SourceFile };

export function sliceReviewContext(
  context: ReviewContext,
  build: (context: ReviewContext) => JevRequest,
  budget: number,
  structured: boolean,
): ReviewContext[] {
  const contentBytes = [...context.diff, ...context.files, ...context.contracts].reduce(
    (total, { content }) => total + Buffer.byteLength(content),
    0,
  );
  if (contentBytes <= budget && requestBytes(build(context)) <= budget) return [context];
  const scoped = (groups: EvidencePart[][]): ReviewContext => {
    const diff: SourceFile[] = [];
    const files: SourceFile[] = [];
    for (const { kind, source } of groups.flat()) {
      if (kind === "diff") diff.push(source);
      else files.push(source);
    }
    return { ...context, diff, files };
  };
  if (requestBytes(build(scoped([]))) > budget) {
    throw new JevReviewError(
      `shared review context exceeds the request budget of ${budget} bytes; supply narrower contracts`,
    );
  }
  const byPath = new Map<string, EvidencePart[]>();
  for (const kind of ["diff", "files"] as const) {
    for (const source of context[kind]) {
      const group = byPath.get(source.path) ?? [];
      group.push({ kind, source });
      byPath.set(source.path, group);
    }
  }
  const buildGroups = (groups: EvidencePart[][]) => build(scoped(groups));
  const groups: EvidencePart[][] = [];
  for (const group of byPath.values()) {
    if (requestBytes(buildGroups([group])) <= budget) {
      groups.push(group);
      continue;
    }
    const original = group[0]!.source;
    const rows =
      structured && group.every(({ kind }) => kind === "files")
        ? jsonRows(group.map(({ source }) => source.content).join(""))
        : null;
    if (rows?.length) {
      const largestRange = `${rows.length}-${rows.length}`;
      const evidence = (items: unknown[], range: string): EvidencePart[] => [
        {
          kind: "files",
          source: {
            ...original,
            path: `${original.path}#items=${range}`,
            originalPath: original.originalPath ?? original.path,
            content: JSON.stringify(items),
            part: 1,
            parts: 1,
          },
        },
      ];
      const batches = packRequests(
        rows,
        (items) => buildGroups([evidence(items, largestRange)]),
        budget,
        () => `a record in '${original.path}'`,
      );
      let start = 1;
      for (const items of batches) {
        groups.push(evidence(items, `${start}-${start + items.length - 1}`));
        start += items.length;
      }
      continue;
    }
    for (const part of group) {
      if (requestBytes(buildGroups([[part]])) <= budget) {
        groups.push([part]);
        continue;
      }
      const fragments: string[] = [];
      const fragment = (content: string): void => {
        const candidate = { ...part, source: { ...part.source, content } };
        if (requestBytes(buildGroups([[candidate]])) <= budget - 64) {
          fragments.push(content);
          return;
        }
        if (Buffer.byteLength(content) <= 4) {
          throw new JevReviewError(
            `evidence for '${part.source.path}' cannot fit with the shared contracts`,
          );
        }
        const [halves] = splitUtf8(
          content,
          Math.max(4, Math.floor(Buffer.byteLength(content) / 2)),
          Infinity,
        );
        for (const half of halves) fragment(half);
      };
      fragment(part.source.content);
      let offset = part.source.patchOffset ?? 0;
      for (const [index, content] of fragments.entries()) {
        groups.push([
          {
            ...part,
            source: {
              ...part.source,
              content,
              fragment: index + 1,
              fragments: fragments.length,
              ...(part.source.hunkId ? { patchOffset: offset } : {}),
              truncated: part.source.truncated && index === fragments.length - 1,
            },
          },
        ]);
        offset += content.length;
      }
    }
  }
  return packRequests(
    groups,
    buildGroups,
    budget,
    (group) => `evidence for '${group[0]?.source.path}'`,
  ).map(scoped);
}
