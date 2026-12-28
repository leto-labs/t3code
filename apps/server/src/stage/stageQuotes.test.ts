import { describe, expect, it, vi } from "vite-plus/test";

import { findQuote, indexFile } from "./stageQuotes.ts";

const find = (
  contents: string,
  text: string,
  lines: { startLine?: number; endLine?: number } = {},
) => findQuote(indexFile(contents), { text, ...lines });
const at = (startLine: number, startColumn: number, endLine: number, endColumn: number) => ({
  _tag: "Found",
  mark: { startLine, startColumn, endLine, endColumn },
});

describe("findQuote", () => {
  it("takes the line breaks at a quote's ends as part of it, and marks the text between them", () => {
    // Without its first break this would be on both lines.
    expect(find("xfoo\nfoo", "\nfoo")).toMatchObject(at(2, 1, 2, 4));
    expect(find("xfoo\r\nfoo", "\nfoo")).toMatchObject({ mark: { text: "foo" } });
    expect(find("foo\nfoox", "foo\n")).toMatchObject(at(1, 1, 1, 4));
    expect(find("a\nfooBar", "\nfoo\n")).toEqual({ _tag: "NotFound", lines: [], more: false });
    expect(find("a\n\nfoo\n\nb\nfoo\nc", "\n\nfoo\n\n")).toMatchObject(at(3, 1, 3, 4));
    expect(find("a\nb", "\n")).toMatchObject({ _tag: "NotFound" });
    // Lines are those of the text, not of the breaks around it.
    for (const lines of [{ startLine: 2 }, { startLine: 2, endLine: 2 }])
      expect(find("foo\nfoo\nfoo", "\nfoo\n", lines)).toMatchObject(at(2, 1, 2, 4));
    expect(find("foo\nfoo\nfoo", "\nfoo", { startLine: 1 })).toMatchObject({
      _tag: "NotFound",
      lines: [2, 3],
    });
  });

  it("looks only on the lines it is given", () => {
    const file = Array.from({ length: 700 }, (_, index) => `row ${index + 1} end`).join("\n");
    expect(find(file, "row", { startLine: 600, endLine: 600 })).toMatchObject(at(600, 1, 600, 4));
    expect(find(file, "end\nrow", { startLine: 512 })).toMatchObject(at(512, 9, 513, 4));
    expect(find(file, "end\nrow", { startLine: 512, endLine: 512 })).toMatchObject({
      _tag: "NotFound",
      lines: [1, 2, 3, 4, 5, 6, 7, 8],
      more: true,
    });
    expect(find(file, "row", { endLine: 1 })).toMatchObject(at(1, 1, 1, 4));
    expect(find(file, "700", {})).toMatchObject(at(700, 5, 700, 8));
    expect(find(file, "row", { startLine: 9_000 })).toMatchObject({ _tag: "NotFound" });
  });

  it("stops once a quote is ambiguous, however often a large file repeats it", () => {
    const line = `${" ".repeat(1_023)}\n`;
    const contents = line.repeat(4_096);
    const file = indexFile(contents);
    // One entry for many lines, not one for each.
    expect(file.starts.length).toBeLessThan(20);
    const searches = vi.spyOn(String.prototype, "indexOf");
    const cost = (request: Parameters<typeof findQuote>[1]) => {
      searches.mockClear();
      const match = findQuote(file, request);
      return { match, searches: searches.mock.calls.length };
    };
    try {
      const everywhere = cost({ text: " " });
      const onLastLine = cost({ text: "  ", startLine: 4_096, endLine: 4_096 });
      const missing = cost({ text: "x", startLine: 1, endLine: 1 });
      searches.mockRestore();
      expect(everywhere.match).toEqual({
        _tag: "Ambiguous",
        lines: [1, 2, 3, 4, 5, 6, 7, 8],
        more: true,
      });
      expect(onLastLine.match).toEqual({ _tag: "Ambiguous", lines: [4_096], more: false });
      expect(missing.match).toMatchObject({ _tag: "NotFound", lines: [] });
      // The file has four million matches.
      expect(everywhere.searches).toBeLessThan(200);
      expect(onLastLine.searches).toBeLessThan(1_000);
      expect(missing.searches).toBeLessThan(10);
    } finally {
      searches.mockRestore();
    }
  });
});
