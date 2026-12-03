import { JevReviewError } from "./error.js";
import { requestBytes } from "./requests.js";
import { sourceTexts, splitUtf8 } from "./text.js";
import type {
  ContractSelection,
  JevRequest,
  ReviewContext,
  SectionRange,
  SourceFile,
} from "./types.js";

interface Excerpt {
  source: SourceFile;
  range: SectionRange;
  terms: Set<string>;
}

function words(value: string): Set<string> {
  return new Set(
    value
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[a-z_][a-z_0-9]{2,}/g),
  );
}

function markdownSections(path: string, text: string) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const headings: { index: number; heading: string }[] = [{ index: 0, heading: "" }];
  let fence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (mark && mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = undefined;
      continue;
    }
    if (mark) {
      fence = mark[1];
      continue;
    }
    const atx = /^ {0,3}#{1,6}(?:[ \t]+(.*)|\s*$)/.exec(line);
    const setext =
      index > 0 &&
      /^ {0,3}(?:=+|-+)\s*$/.test(line) &&
      /^ {0,3}\S/.test(lines[index - 1]!) &&
      !/^\s*[#`~>-]/.test(lines[index - 1]!);
    if (!atx && !setext) continue;
    const start = atx ? index : index - 1;
    if (headings.at(-1)!.index === start) headings.pop();
    headings.push({
      index: start,
      heading: atx ? (atx[1] ?? "").replace(/(?:^|\s+)#+\s*$/, "").trim() : lines[start]!.trim(),
    });
  }
  return headings.flatMap(({ index, heading }, offset) => {
    const end = headings[offset + 1]?.index ?? lines.length;
    return index < end
      ? [
          {
            range: { path, heading, startLine: index + 1, endLine: end },
            lines: lines.slice(index, end),
          },
        ]
      : [];
  });
}

export function selectContracts(contracts: SourceFile[], headings: string[], budget: number) {
  const texts = sourceTexts(contracts);
  const sections = [...texts].flatMap(([file, content]) => markdownSections(file, content));
  const limit = Math.floor(budget / 3);
  const files = new Map(contracts.map((file) => [file.path, file]));
  const make = (range: SectionRange, content: string): Excerpt => {
    const file = files.get(range.path)!;
    return {
      range,
      terms: words(`${range.heading} ${content}`),
      source: { path: file.path, content, part: 1, parts: 1, truncated: false, section: range },
    };
  };
  const size = (excerpt: Excerpt) => Buffer.byteLength(JSON.stringify(excerpt.source)) + 1;
  const excerpts = sections.flatMap(({ range, lines }) => {
    const whole = make(range, lines.join(""));
    if (headings.length || size(whole) <= limit) return [whole];
    const pieces: Excerpt[] = [];
    const serializedLines = lines.map((line) => Buffer.byteLength(JSON.stringify(line)) - 2);
    let start = 0;
    while (start < lines.length) {
      let end = start;
      let paragraphEnd = start;
      let contentBytes = 0;
      while (end < lines.length) {
        const overhead = size(
          make(
            { ...range, startLine: range.startLine + start, endLine: range.startLine + end },
            "",
          ),
        );
        const next = contentBytes + serializedLines[end]!;
        if (overhead + next > limit) break;
        contentBytes = next;
        if (!lines[end]!.trim()) paragraphEnd = end + 1;
        end += 1;
      }
      if (end === start) {
        const line = range.startLine + start;
        const span = { ...range, startLine: line, endLine: line };
        const [fragments] = splitUtf8(
          lines[start]!,
          Math.max(4, Math.floor((limit - size(make(span, "")) - 32) / 6)),
          Infinity,
        );
        for (const [index, fragment] of fragments.entries()) {
          pieces.push(make({ ...span, fragment: index + 1 }, fragment));
        }
        start += 1;
        continue;
      }
      if (end < lines.length && paragraphEnd > start) end = paragraphEnd;
      pieces.push(
        make(
          { ...range, startLine: range.startLine + start, endLine: range.startLine + end - 1 },
          lines.slice(start, end).join(""),
        ),
      );
      start = end;
    }
    return pieces;
  });
  const missing = headings.filter(
    (heading) => !sections.some(({ range }) => range.heading === heading),
  );
  if (missing.length)
    throw new JevReviewError(
      `no contract section with exact heading ${missing.map((heading) => JSON.stringify(heading)).join(", ")}`,
    );
  const explicit = excerpts.filter(({ range }) => headings.includes(range.heading));
  const sizes = [...texts].map(([file, content]) => `${file}: ${Buffer.byteLength(content)} bytes`);
  const failure = () =>
    new JevReviewError(
      `contract material cannot fit alongside evidence in the effective ${budget}-byte request budget (${sizes.join("; ")}). Select smaller material with --contract-section.`,
    );
  const fullBytes = Buffer.byteLength(JSON.stringify(contracts));
  const prepare = (scope: ReviewContext, build: (context: ReviewContext) => JevRequest) => {
    if (headings.length)
      return build({ ...scope, contracts: explicit.map(({ source }) => source) });
    const full = build(scope);
    if (fullBytes <= limit || requestBytes(full) <= budget) return full;
    const terms = words(
      [
        scope.focus,
        ...[...scope.diff, ...scope.files].flatMap(({ path, content }) => [path, content]),
      ].join(" "),
    );
    const ranked = excerpts
      .map((excerpt, index) => {
        let score = 0;
        for (const term of excerpt.terms) if (terms.has(term)) score += 1;
        return { excerpt, index, score };
      })
      .sort((a, b) => b.score - a.score || a.index - b.index);
    const selected = new Set<Excerpt>();
    let bytes = 2;
    for (const { excerpt } of ranked) {
      const next = bytes + size(excerpt);
      if (next > limit) continue;
      selected.add(excerpt);
      bytes = next;
    }
    return build({
      ...scope,
      contracts: excerpts.filter((item) => selected.has(item)).map(({ source }) => source),
    });
  };
  const selection = (request: JevRequest): ContractSelection => {
    const used = request.state.contracts as SourceFile[];
    const full = new Set(used.filter(({ section }) => !section).map(({ path }) => path));
    const chosen = new Set(
      used.flatMap(({ section }) => (section ? [JSON.stringify(section)] : [])),
    );
    if (full.size === texts.size && !chosen.size) {
      return { selected: sections.map(({ range }) => range), omitted: [] };
    }
    const selected: SectionRange[] = [];
    const omitted: SectionRange[] = [];
    for (const { range } of excerpts)
      (chosen.has(JSON.stringify(range)) ? selected : omitted).push(range);
    return { selected, omitted };
  };
  return { prepare, selection, failure };
}
