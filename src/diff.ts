import path from "node:path";
import type { DiffHunk, Location, SourceFile } from "./types.js";

const gitPathEscapes: Record<string, string> = {
  a: "\u0007",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};

function decodeGitPath(value: string): string | undefined {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"') || value.length < 2) return undefined;
  const chunks = value.slice(1, -1).split(/\\([0-3][0-7]{2}|[abfnrtv"\\])/g);
  const bytes: Buffer[] = [];
  for (const [index, chunk] of chunks.entries()) {
    if (index % 2 === 0) {
      if (/["\\]/.test(chunk)) return undefined;
      bytes.push(Buffer.from(chunk));
    } else if (chunk.length === 3) {
      bytes.push(Buffer.from([Number.parseInt(chunk, 8)]));
    } else {
      bytes.push(Buffer.from(gitPathEscapes[chunk]!));
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(bytes));
  } catch {
    return undefined;
  }
}

export function patchPaths(section: string): { file?: string; previous?: string } {
  const endOfHeader = section.search(/^(?:@@|GIT binary patch)/m);
  const headers = endOfHeader < 0 ? section : section.slice(0, endOfHeader);
  const gitHeader = /^diff --git (.+)$/m.exec(headers)?.[1];
  const pair =
    gitHeader && /^("(?:[^"\\]|\\.)*"|a\/.+?) ("(?:[^"\\]|\\.)*"|b\/.+)$/.exec(gitHeader);
  const oldHeader = /^--- (.+)$/m.exec(headers)?.[1];
  const newHeader = /^\+\+\+ (.+)$/m.exec(headers)?.[1];
  const decode = (raw: string | undefined, prefix: string): string | undefined => {
    if (!raw) return undefined;
    const value = decodeGitPath(raw.split("\t", 1)[0]!);
    if (!value || value === "/dev/null") return undefined;
    const file = path.posix.normalize(
      value.startsWith(prefix) ? value.slice(prefix.length) : value,
    );
    return file &&
      file !== "." &&
      !file.includes("\0") &&
      !path.posix.isAbsolute(file) &&
      !file.split("/").includes("..")
      ? file
      : undefined;
  };
  return {
    file:
      newHeader !== undefined
        ? decode(newHeader, "b/")
        : (decode(/^(?:rename|copy) to (.+)$/m.exec(headers)?.[1], "") ??
          (/^deleted file mode /m.test(headers) ? undefined : decode(pair?.[2], "b/"))),
    previous:
      oldHeader !== undefined
        ? decode(oldHeader, "a/")
        : (decode(/^(?:rename|copy) from (.+)$/m.exec(headers)?.[1], "") ??
          (/^new file mode /m.test(headers) ? undefined : decode(pair?.[1], "a/"))),
  };
}

export const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface IndexedHunk {
  hunk: DiffHunk;
  source: SourceFile;
}

export function indexPatch(parts: SourceFile[]): { parts: SourceFile[]; hunks: IndexedHunk[] } {
  const byPath = new Map<string, SourceFile[]>();
  for (const part of parts) {
    const samePath = byPath.get(part.path) ?? [];
    samePath.push(part);
    byPath.set(part.path, samePath);
  }
  const slices: SourceFile[] = [];
  const hunks: IndexedHunk[] = [];
  for (const samePath of byPath.values()) {
    const first = samePath[0]!;
    const raw = samePath.map(({ content }) => content).join("");
    // Preserve file and binary headers, and keep a stable hunk identity through splitting.
    const blocks = raw.split(/(?=^diff --git )/m);
    const fileSlices: SourceFile[] = [];
    for (const [blockIndex, block] of blocks.entries()) {
      const sections = block.split(/(?=^@@ -)/m);
      let prefix = sections[0]?.startsWith("@@ -") ? "" : sections.shift()!;
      const { file, previous } = patchPaths(block);
      if (!sections.length) {
        if (blocks.length === 1) fileSlices.push(...samePath);
        else fileSlices.push({ ...first, content: prefix });
        continue;
      }
      for (const [sectionIndex, section] of sections.entries()) {
        const cut = Boolean(
          samePath.at(-1)?.truncated &&
          blockIndex === blocks.length - 1 &&
          sectionIndex === sections.length - 1,
        );
        const hunk = changedLines(
          section,
          first.path,
          previous,
          file,
          hunks.length + 1,
          prefix.length,
          cut,
        );
        const source = { ...first, content: prefix + section, hunkId: hunk?.id, truncated: false };
        fileSlices.push(source);
        if (hunk) hunks.push({ hunk, source });
        prefix = "";
      }
    }
    const last = fileSlices.at(-1);
    if (last && samePath.at(-1)?.truncated) last.truncated = true;
    for (const [index, slice] of fileSlices.entries()) {
      if (slice.hunkId) {
        slice.part = index + 1;
        slice.parts = fileSlices.length + Number(Boolean(last?.truncated));
      }
    }
    slices.push(...fileSlices);
  }
  return { parts: slices, hunks };
}

function changedLines(
  section: string,
  label: string,
  previous: string | undefined,
  file: string | undefined,
  ordinal: number,
  prefixLength: number,
  cut: boolean,
): DiffHunk | undefined {
  const [header, ...rows] = section.split("\n");
  const match = hunkHeader.exec(header ?? "");
  if (!match) return;
  let oldLine = Number(match[1]);
  let newLine = Number(match[3]);
  const oldEnd = oldLine + Number(match[2] ?? 1);
  const newEnd = newLine + Number(match[4] ?? 1);
  const hunk: DiffHunk = {
    id: ordinal,
    path: label,
    header: header!,
    oldPath: previous ?? label,
    newPath: file ?? label,
    changed: [],
    lines: [],
  };
  let offset = prefixLength + header!.length + 1;
  for (const [index, line] of rows.entries()) {
    if ((oldLine >= oldEnd && newLine >= newEnd) || (cut && index === rows.length - 1)) break;
    const end = offset + line.length;
    if (line.startsWith("-") && oldLine < oldEnd) {
      hunk.lines.push(["old", oldLine++, offset, end]);
    } else if (line.startsWith("+") && newLine < newEnd) {
      hunk.lines.push(["new", newLine++, offset, end]);
    } else if (line.startsWith(" ") && oldLine < oldEnd && newLine < newEnd) {
      oldLine += 1;
      newLine += 1;
    } else if (!line.startsWith("\\ No newline at end of file")) {
      break;
    }
    offset = end + 1;
  }
  hunk.changed = locationsInRange(hunk, 0, Infinity);
  return hunk;
}

function locationsInRange(hunk: DiffHunk, start: number, end: number): Location[] {
  const bySide: Record<Location["side"], Location[]> = { old: [], new: [] };
  for (const [side, line, from, to] of hunk.lines) {
    if (from < start || to > end) continue;
    const ranges = bySide[side];
    const last = ranges.at(-1);
    if (last && last.endLine + 1 === line) last.endLine = line;
    else
      ranges.push({
        path: side === "old" ? hunk.oldPath : hunk.newPath,
        side,
        startLine: line,
        endLine: line,
      });
  }
  return [...bySide.old, ...bySide.new];
}

export function fragmentLocations(source: SourceFile, hunk: DiffHunk): Location[] {
  const start = source.patchOffset ?? 0;
  return locationsInRange(hunk, start, start + source.content.length);
}

export function excerptForLocation(source: SourceFile, target: Location): SourceFile {
  const lines = source.content.split("\n");
  const header = lines.findIndex((line) => line.startsWith("@@ -"));
  if (header < 0) return source;
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(lines[header]!);
  if (!match) return source;
  let oldLine = Number(match[1]);
  let newLine = Number(match[2]);
  const excerpt: string[] = [];
  for (const line of lines.slice(header + 1)) {
    const prefix = line[0];
    if (prefix !== " " && prefix !== "+" && prefix !== "-") continue;
    const number = target.side === "old" ? oldLine : newLine;
    if (number >= target.startLine - 2 && number <= target.endLine + 2) excerpt.push(line);
    if (prefix !== "+") oldLine += 1;
    if (prefix !== "-") newLine += 1;
  }
  return {
    ...source,
    content: `${lines[header]}\nExcerpt around ${target.side} lines ${target.startLine}-${target.endLine}:\n${excerpt.join("\n")}\n`,
  };
}
