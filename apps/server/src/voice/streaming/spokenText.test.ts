import { expect, it } from "@effect/vitest";
import { makeSpokenTextFilter } from "./spokenText.ts";

const speak = (...deltas: ReadonlyArray<string>) => {
  const filter = makeSpokenTextFilter();
  return (deltas.map(filter.push).join("") + filter.end()).trim();
};

it.each([
  ["emphasis", "Say **bold**, _it_ and ~~old~~.", "Say bold, it and old."],
  ["emphasis over sentences", "**One. Two.** Three", "One. Two. Three."],
  [
    "code and links",
    "Run `a_b(**x)`, see [the _docs_](https://x.com/a_(b)).",
    "Run a_b(**x), see the docs.",
  ],
  [
    "comparisons",
    "If x<y and y>z, continue. Use Array<string>.",
    "If x<y and y>z, continue. Use Array<string>.",
  ],
  ["indexes and products", "Compute x*y or A[0][i].", "Compute x*y or A[0][i]."],
  [
    "a link that never closes",
    "Hi! [OK][Next, stop it. Do it now.\nAlso redo it.",
    "Hi! [OK][Next, stop it. Do it now. Also redo it.",
  ],
  ["URLs", "See https://x.com/a/b?c=1. 𝒜http://x.com test", "See x.com. 𝒜 x.com test."],
  ["HTML", '<b class="a>b">Hi</b> <!-- a > b -->you\n\n<svg/>\n\nBye', "Hi you.\nBye."],
  ["raw HTML", "a\n<pre>\nİ\n\nb</pre>Hello", "a.\nHello."],
  [
    "blocks",
    "# Title\n- one\n- [x] two\n  1. three\n\n> four\n> five. six\n> seven\n>\n> - eight",
    "Title.\none.\ntwo.\nthree.\nfour five. six seven.\neight.",
  ],
  ["wrapped lines", "one\ntwo\n\nthree\n---\nfour. - 5", "one two.\nthree.\nfour. - 5."],
  ["fences", "a\n````md\n```\nb. c\n```\n~~~\n````\nd", "a.\nd."],
  ["fences in lists and quotes", "1. a\n   ~~~\n   b\n   ~~~\n\n> ```\n> c\n> ```\n> d", "a.\nd."],
  ["an unclosed fence", "a\n```\nb\n\nc", "a."],
  [
    "code in a list",
    "- Item\n\n      echo secret\n\n  \tAfter.\n\n1. a\n\n    - b",
    "Item.\nAfter. a.\nb.",
  ],
  [
    "abbreviations",
    "Ask Dr. Li (e.g. today). No. Then go.",
    "Ask Dr. Li (e.g. today). No. Then go.",
  ],
  ["indented code", "a\n\n    b\n\n- c\n\n    d", "a.\nc.\nd."],
  ["tables", "| a | b |\n|---|:-:|\n| 1. x | 2 |\n\nc", "a, b.\n1. x, 2.\nc."],
  [
    "a list after a table",
    "A | B\n---|---\n1|2\n- IMPORTANT\n- next",
    "A, B.\n1, 2.\nIMPORTANT.\nnext.",
  ],
  ["full-width sentences", "你好。**再见**！好", "你好。 再见！ 好."],
])("says %s as Read Aloud does, wherever the deltas are cut", (_, markdown, words) => {
  expect(speak(markdown)).toBe(words);
  expect(speak(...markdown.split(""))).toBe(words);
  for (let at = 0; at <= markdown.length; at++)
    expect(speak(markdown.slice(0, at), markdown.slice(at))).toBe(words);
});

it("says a sentence as soon as the space after it arrives", () => {
  const filter = makeSpokenTextFilter();
  expect(filter.push("The **tests** pass.")).toBe("");
  expect(filter.push(" Next")).toBe("The tests pass. ");
  expect(filter.push(", [open. it](https://x.c")).toBe("");
  expect(filter.push("om). Then")).toBe("Next, open. it. ");
  expect(filter.push(" Mr. Li")).toBe("");
  expect(filter.push(" left. ")).toBe("Then Mr. Li left. ");
});

it("never reads out image data, and holds back only so much text", () => {
  const data = "iVBORw0K".repeat(625);
  expect(speak(`See ![diagram](data:image/png;base64,${data}) here.`)).toBe("See here.");
  expect(speak(`See ![diagram](data:image/png;base64,${data}`)).toBe("See.");
  const words = "word ".repeat(1_000);
  const filter = makeSpokenTextFilter();
  const said = filter.push(`[${words}`);
  expect(words.length - said.length).toBeLessThan(700);
  expect((said + filter.end()).trim()).toBe(`[${words.trim()}.`);
});

it("says unspaced text in pieces that end between words", () => {
  const thai = "สวัสดีครับผมชื่อสมชาย".repeat(100);
  const filter = makeSpokenTextFilter();
  const pieces = thai.split("").map(filter.push).filter(Boolean);
  const words = new Set(
    [...new Intl.Segmenter("th", { granularity: "word" }).segment(thai)].map(({ index }) => index),
  );
  let at = 0;
  for (const piece of pieces) {
    expect(piece.length).toBeLessThanOrEqual(600);
    at += piece.length;
    expect(words.has(at)).toBe(true);
  }
  expect(thai.length - at).toBeLessThan(700);
  expect(pieces.join("") + filter.end()).toBe(`${thai}. `);
  const word = "𐐀é".repeat(250);
  expect(speak(...word.split(""), " next")).toBe(`${word} next.`);
  const family = "👩‍👩‍👧".repeat(200);
  expect(speak(...family.split(""))).toBe(`${family}.`);
});

// Dots once took longer than a test may, and quotes and lists overflowed the parser's stack.
it("gets through endless marks", () => {
  for (const mark of [".", "。", ">", "1. ", "- ", "*", "`", "[", "<", "_", "(", "|"])
    expect(() => speak(...mark.repeat(5_000).match(/.{1,40}/gsu)!)).not.toThrow();
});
