import type { SourceFile } from "./types.js";

export function sourceTexts(files: SourceFile[]): Map<string, string> {
  const documents = new Map<string, string>();
  for (const file of files) {
    documents.set(file.path, (documents.get(file.path) ?? "") + file.content);
  }
  return documents;
}

export function jsonRows(text: string): unknown[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object" && "items" in value && Array.isArray(value.items))
    return value.items;
  return null;
}

export function splitUtf8(value: string, maxBytes: number, maxParts: number): [string[], boolean] {
  if (maxBytes <= 0 || maxParts <= 0) {
    throw new RangeError("chunk byte limits must be positive");
  }
  if (Buffer.byteLength(value) <= maxBytes) {
    return [[value], false];
  }
  const bytes = Buffer.from(value);
  const parts: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    let end = Math.min(offset + maxBytes, bytes.length);
    if (end < bytes.length) {
      while (end > offset && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
        end -= 1;
      }
    }
    if (end === offset) {
      throw new RangeError("chunk byte limit is smaller than one UTF-8 character");
    }
    parts.push(bytes.subarray(offset, end).toString("utf8"));
    offset = end;
    if (parts.length === maxParts && offset < bytes.length) {
      return [parts, true];
    }
  }
  return [parts, false];
}

export function safeFileName(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+/, "")
    .replace(/_+$/, "");
}

export function slugCommit(value: string): string {
  return safeFileName(value).slice(0, 40) || "working-tree";
}
