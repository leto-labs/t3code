import { readAloudSpeech } from "@t3tools/shared/read-aloud";

// Says a reply that is still being written as Read Aloud says a finished one. Each finished
// sentence or block is parsed alone. Where to cut depends only on text that has already arrived,
// never on how it was split into deltas.
export interface SpokenTextFilter {
  /** Takes the next delta and returns what can be said now, which may be nothing. */
  readonly push: (delta: string) => string;
  /** Returns what was still held back, once the reply is complete. */
  readonly end: () => string;
}

/** A sentence longer than this is said up to a space where no link or code is open. */
const LONG_SENTENCE = 300;
/** Text past this length is said at the next space even inside a link, which may never close. */
const MAX_HELD = 600;
/** After this many looks at whether an open link or code has closed, look less often. */
const MAX_TRIES = 5;
const RETRY_AFTER = 40;
/** Parsing one endless word can take seconds. */
const MAX_PARSED = 10_000;
/** No word is this long. Unfinished image data is, and would be read out letter by letter. */
const UNSPEAKABLE = /[\x21-\x7e]{200,}/g;

const MARKERS = String.raw`(?:[ \t]|>|(?:[-+*]|\d{1,9}[.)])[ \t])*`;
/** The start of a line that more characters could still turn into another kind of block. */
const UNDECIDED = new RegExp(
  `^${MARKERS}(?:[-+*]|\\d{1,9}[.)]?|\`{1,2}|~{1,2}|#{1,6}|<!?-?|<[a-z]{1,8})?$`,
  "i",
);
const FENCE = new RegExp(`^${MARKERS}(\`{3,}(?=[^\`\\n]*(?:\\n|$))|~{3,})`);
const RAW_HTML = new RegExp(`^${MARKERS}<(?:(pre|script|style|textarea)(?![\\w-])|!--)`, "i");
/** The start of a line up to its first character that is not in a tag. */
const LEADING_TAGS = /^[ \t]*(?:<[^>]*>[ \t]*)+[^<\s]/;
const QUOTE = /^[ \t]*> ?/;
const RULE = /^[-*_=|: \t]*$/;
const UNDECIDED_BLOCK = /^[ \t]*(?:#{1,6}|\d{1,9}[.)]?|`{1,2}|~{1,2}|\+|<(?:!-?|\/?[a-z\d]*))$/i;
const LIST_ITEM = /^[ \t>]*(?:[-+*]|\d{1,9}[.)])\s/;
const HEADING = new RegExp(`^${MARKERS}#{1,6}\\s`);

/** A sentence's end with a space after it, a full-width one with anything after, or a line's. */
const CUT = /[.!?…]+["'”’)\]*_~`]*(?=\s)|[。！？]+["'”’）」』*_~`]*(?=[^。！？"'”’）」』*_~`])|\n/g;
const ATTRIBUTE = String.raw`\s+(?:[\w:@.-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)|open|checked|disabled|controls|hidden)`;
const ELEMENTS =
  "a|abbr|article|b|big|blockquote|br|caption|center|cite|code|dd|del|details|div|dl|dt|em|figcaption|figure|font|h[1-6]|hr|i|iframe|img|input|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|section|small|source|span|strike|strong|sub|summary|sup|svg|table|tbody|td|tfoot|th|thead|tr|tt|u|ul|var|video";
/** A line that ends the paragraph before it. */
const BLOCK = new RegExp(
  `^[ \\t]*(?:#{1,6}\\s|[-+*]\\s|\\d{1,9}[.)]\\s|\`{3}|~{3}|\\||<(?:!--|\\/?(?:${ELEMENTS})(?![\\w-])))`,
  "i",
);
/** What is said still holds an opening mark that later text could close. */
const OPEN = new RegExp(`\`|\\[[^\\]]*$|\\]\\([^)]*$|<(?:!--|\\/?(?:${ELEMENTS})\\s)[^>]*$`, "i");
/** Code spans, escapes and real HTML, which stay, or a `<` or footnote mark, which does not. */
const NOT_HTML = new RegExp(
  `(\`+)[^]*?[^\`]\\1(?!\`)|\\\\.|<!--|<(?:\\/?(?:${ELEMENTS})(?:${ATTRIBUTE})*\\s*\\/?|[a-z][a-z\\d+.-]+:[^\\s<>]*|[^\\s<>@]+@[^\\s<>]+)>|(<)|\\[\\^[^\\]\\s]+\\]:?`,
  "gi",
);
/** Emphasis marks left over when the sentences between them were parsed apart. */
const STRAY_MARK =
  /(?<![\p{L}\p{N}*_~])(?:\*{1,3}|_{1,3}|~~)(?=[\p{L}\p{N}"'“(])|(?<=[\p{L}\p{N}.,:;!?…。！？"'”)])(?:\*{1,3}|_{1,3}|~~)(?![\p{L}\p{N}*_~])/gu;

const SENTENCE_END = /[.!?…:;。！？]["'”’)\]」』]*$/;

/** Keeps text from the middle of a line from starting a list, heading or quote. */
const MID_LINE = "\u2060 ";

const CODE_SPAN = /(`+)[^]*?[^`]\1(?!`)/g;

/** What Read Aloud says for `markdown`, which follows `context` that was already said. */
function speak(markdown: string, midLine: boolean, cutShort: boolean, context = "") {
  const source = (markdown.length > MAX_PARSED ? markdown.replace(UNSPEAKABLE, "") : markdown)
    .replace(NOT_HTML, (match, _code, bracket) =>
      bracket ? "\\<" : match.startsWith("[^") ? "" : match,
    )
    .trim();
  if (!context && RULE.test(source)) return "";
  const said = context ? readAloudSpeech(context, true).text.length : 0;
  const before = context + (midLine ? MID_LINE : "");
  const { text, sources } = readAloudSpeech(before + source, true);
  const code = [...source.matchAll(CODE_SPAN)].map(({ index, 0: span }) => ({
    start: before.length + index,
    end: before.length + index + span.length,
  }));
  // Read Aloud ends every block with a full stop, which a block that goes on does not need, nor
  // one that has its own before a stray mark.
  const stopped = sources.at(-1) === -1;
  const words = text
    .slice(said, stopped ? -1 : undefined)
    .replace(STRAY_MARK, (mark, at: number) => {
      const from = sources[said + at] ?? -1;
      return code.some(({ start, end }) => from >= start && from < end) ? mark : "";
    })
    .replace(MID_LINE.trim(), "")
    .replace(UNSPEAKABLE, "")
    .trim();
  return stopped && !cutShort && words && !SENTENCE_END.test(words) ? `${words}.` : words;
}

export function makeSpokenTextFilter(): SpokenTextFilter {
  /** Text not said yet. It starts at a line's start unless `midLine`. */
  let text = "";
  let final = false;
  let midLine = false;
  let heading = false;
  let quoted = false;
  /** Indented lines belong to a list, or after a blank line are code. */
  let list = false;
  let afterBlank = true;
  /** Where to look for the next cut: everything before it was tried. */
  let from = 0;
  /** Text up to here still had a link or code open. */
  let openUntil = 0;
  let tries = 0;
  /** The header and rule of the current table, which each row needs to be parsed. */
  let table = "";
  let fence: { readonly close: RegExp; readonly quoted: boolean } | undefined;
  let rawHtmlEnd: RegExp | undefined;
  /** In a block of HTML, which lasts until a blank line. */
  let html = false;

  const consume = (length: number) => {
    midLine = text.charAt(length - 1) !== "\n";
    text = text.slice(length);
    from = 0;
    openUntil = 0;
    tries = 0;
    return "";
  };
  const cut = (length: number, cutShort = false) => {
    const said = speak(text.slice(0, length), midLine, cutShort);
    consume(length);
    if (!midLine) heading = false;
    return said && said + (midLine ? " " : "\n");
  };

  /** What the next piece says, or undefined when it needs more text. */
  const next = (): string | undefined => {
    if (rawHtmlEnd) {
      const end = rawHtmlEnd.exec(text);
      if (end) {
        rawHtmlEnd = undefined;
        return consume(end.index + end[0].length);
      }
      text = text.slice(-16);
      return undefined;
    }
    const lineEnd = text.indexOf("\n");
    const line = lineEnd === -1 ? text : text.slice(0, lineEnd);
    const whole = lineEnd !== -1 || final;
    const lineLength = lineEnd === -1 ? text.length : lineEnd + 1;
    if (fence) {
      if (fence.quoted && (/^[ \t]*[^>\s]/.test(line) || (whole && !line.trim()))) {
        fence = undefined;
        return "";
      }
      if (!whole) return undefined;
      if (fence.close.test(line)) fence = undefined;
      return consume(lineLength);
    }
    if (!midLine && from === 0) {
      if (!whole && UNDECIDED.test(line)) return undefined;
      const mark = FENCE.exec(line)?.[1];
      if (mark) {
        if (!whole) return undefined;
        fence = {
          close: new RegExp(`^[ \\t>]*${mark.charAt(0)}{${mark.length},}[ \\t]*$`),
          quoted: line.trimStart().startsWith(">"),
        };
        table = "";
        return consume(lineLength);
      }
      const raw = RAW_HTML.exec(line);
      if (raw) {
        rawHtmlEnd = raw[1] ? new RegExp(`</${raw[1]}>`, "i") : /-->/;
        return consume(raw[0].length);
      }
      if (!line.trim()) {
        if (!whole) return undefined;
        table = "";
        html = false;
        afterBlank = true;
        return consume(lineLength);
      }
      if (!list && afterBlank && /^(?: {4}| {0,3}\t)/.test(line))
        return whole ? consume(lineLength) : undefined;
      if (LIST_ITEM.test(line)) list = true;
      else if (afterBlank && /^\S/.test(line)) list = false;
      afterBlank = false;
      if (html) return whole ? consume(lineLength) : undefined;
      if (table && !UNDECIDED_BLOCK.test(line) && BLOCK.test(line) && !/^[ \t]*\|/.test(line))
        table = "";
      if (table) {
        if (!whole) return undefined;
        const said = speak(line, false, false, table);
        consume(lineLength);
        return said && `${said}\n`;
      }
      if (/^[ \t]*<[a-z!/]/i.test(line)) {
        const start = LEADING_TAGS.exec(line)?.[0] ?? line;
        if (start === line && !whole && line.length <= MAX_HELD) return undefined;
        // Read Aloud skips a block of HTML, but says a paragraph that starts with a tag.
        html = start.length <= MAX_HELD && !speak(start, false, false);
        if (html) return whole ? consume(lineLength) : "";
      }
      quoted = QUOTE.test(line);
      heading = HEADING.test(line);
      from = new RegExp(`^${MARKERS}`).exec(line)?.[0].length ?? 0;
    }
    CUT.lastIndex = from;
    const found = CUT.exec(text);
    const at = found ? found.index : text.length;
    const space = text.slice(0, at).slice(Math.max(from, LONG_SENTENCE)).search(/[ \t]/);
    if (space !== -1 || (found && found[0] !== "\n")) {
      const end =
        space === -1 ? at + (found?.[0].length ?? 0) : Math.max(from, LONG_SENTENCE) + space;
      from = end + (space === -1 ? 0 : 1);
      // A table's header may be this line, so its cells stay together until the rule under it.
      const row = !midLine && text.slice(0, end).includes("|");
      if (end > MAX_HELD) return cut(end, true);
      if (row || end < openUntil) return "";
      if (!OPEN.test(speak(text.slice(0, end), midLine, true))) return cut(end, true);
      if (++tries > MAX_TRIES) openUntil = end + RETRY_AFTER;
      return "";
    }
    if (!found) {
      // Only marks at the very end can still become a cut.
      let end = text.length;
      while (end > from && /[^\s\p{L}\p{N}]/u.test(text.charAt(end - 1))) end--;
      from = end;
      return undefined;
    }
    const end = at + 1;
    if (RULE.test(text.slice(0, at))) return consume(end);
    const nextEnd = text.indexOf("\n", end);
    const nextLine = nextEnd === -1 ? text.slice(end) : text.slice(end, nextEnd);
    const nextWhole = nextEnd !== -1 || final;
    const requoted = QUOTE.test(nextLine);
    const nextText = quoted ? nextLine.replace(QUOTE, "") : nextLine;
    if (!nextWhole && (RULE.test(nextText) || UNDECIDED_BLOCK.test(nextText))) return undefined;
    const header = text.slice(0, at);
    if (!midLine && header.includes("|") && nextLine.includes("-") && RULE.test(nextLine)) {
      table = `${header}\n${nextLine}\n`;
      const said = speak(table, false, false);
      consume(nextEnd === -1 ? text.length : nextEnd + 1);
      return said && `${said}\n`;
    }
    if (
      heading ||
      RULE.test(nextText) ||
      BLOCK.test(`${nextText}\n`) ||
      (requoted && !quoted) ||
      /(?: {2}|\\)$/.test(header)
    )
      return cut(end);
    // The sentence goes on, so its lines are joined; Read Aloud would end one at each.
    text = `${header} ${text.slice(end + nextLine.length - nextText.length)}`;
    from = end;
    return "";
  };

  const run = () => {
    let said = "";
    while (text) {
      const piece = next();
      if (piece === undefined) break;
      said += piece;
    }
    return said;
  };
  return {
    push: (delta) => {
      text += delta.replaceAll("\r", "");
      return run();
    },
    end: () => {
      final = true;
      const said = run();
      return rawHtmlEnd || fence || !text ? said : said + cut(text.length);
    },
  };
}
