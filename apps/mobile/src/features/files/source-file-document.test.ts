import { expect, it } from "vite-plus/test";
import {
  foldedSourceLines,
  prepareSourceFileDocument,
  quotedSourceTokens,
  selectableSourceHtml,
} from "./source-file-document";

const style = {
  foreground: "#000000",
  selection: "#3366ff",
  fontSize: 14,
  rowHeight: 24,
  wordBreak: true,
  longLineNote: `Too "long" & <hidden>`,
};

it("preserves source whitespace and markup as literal selectable text", () => {
  const source = prepareSourceFileDocument(
    "\n\tlead\r\n<script>alert(1)</script> &amp; > 😀\u00a0end\n",
  );
  const html = selectableSourceHtml(source.contents, style);
  const page = new DOMParser().parseFromString(html, "text/html");

  expect(page.querySelector("script")).toBeNull();
  expect(page.body.textContent).toBe("\n\tlead\n<script>alert(1)</script> &amp; > 😀\u00a0end\n");
  expect(page.getElementById("L2")?.textContent).toBe("\tlead");

  const long = `<b>${"x".repeat(100_000)}\nend`;
  const longPage = new DOMParser().parseFromString(selectableSourceHtml(long, style), "text/html");
  expect(longPage.body.textContent).toBe(long);
  expect(longPage.querySelector("[role=note]")?.getAttribute("aria-label")).toBe(
    style.longLineNote,
  );
});

it("folds a whole file into one row, with or without a final newline", () => {
  const rows = (contents: string, endLine: number) =>
    foldedSourceLines(prepareSourceFileDocument(contents).lines, [{ startLine: 1, endLine }]).count;
  expect(rows("a\nb\nc\n", 3)).toBe(1);
  expect(rows("a\nb\nc", 3)).toBe(1);
  expect(rows("a\nb\nc\n", 2)).toBe(2);
  expect(rows("a\nb\n\n", 2)).toBe(2);
});

it("cuts a line's tokens where quoted code starts and ends", () => {
  const token = (content: string, color: string) => ({ content, color, fontStyle: null });
  const line = "self.sum.checked_sub(&old)?";
  const tokens = [token("self.sum", "red"), token(".checked_sub", "blue"), token("(&old)?", "red")];
  const shown = (quotes: Parameters<typeof quotedSourceTokens>[2]) =>
    quotedSourceTokens(line, tokens, quotes).map(({ content, color, quoted }) =>
      quoted ? `[${content}]${color}` : content,
    );
  expect(shown([{ start: 5, end: 26 }])).toEqual([
    "self.",
    "[sum]red",
    "[.checked_sub]blue",
    "[(&old)]red",
    "?",
  ]);
  expect(shown([])).toEqual(tokens.map(({ content }) => content));
  // Quotes that touch or overlap cut a token once, or the line would get a space where they meet.
  const written = (code: string, quotes: Parameters<typeof quotedSourceTokens>[2]) =>
    quotedSourceTokens(code, [token(code, "red")], quotes).map(({ content }) => content);
  expect(
    written("foobar", [
      { start: 0, end: 3 },
      { start: 3, end: 6 },
    ]),
  ).toEqual(["foo", "bar"]);
  for (const code of ["foobar", "", " a  b "])
    for (let a = 0; a <= code.length; a++)
      for (let b = a; b <= code.length; b++) {
        const parts = written(code, [
          { start: a, end: b },
          { start: b, end: code.length },
          { start: 0, end: b },
        ]);
        expect(parts.join(""), `${code} ${a} ${b}`).toBe(code);
        expect(parts).not.toContain("");
      }
  // Before its highlighting has loaded, a line is one token.
  expect(quotedSourceTokens(line, null, [{ start: 0, end: 4 }])).toMatchObject([
    { content: "self", quoted: true },
    { content: ".sum.checked_sub(&old)?", quoted: false },
  ]);
});
