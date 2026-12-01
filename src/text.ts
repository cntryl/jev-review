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
