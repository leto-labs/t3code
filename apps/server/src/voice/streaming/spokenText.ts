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
/** Characters looked at past a cut inside unspaced text, to find where its words end. */
const LOOK_AHEAD = 64;
/** Read Aloud calls itself for each nested quote and list, and runs out of stack. */
const MAX_MARKERS = 64;
/** No word is this long. Unfinished image data is, and would be read out letter by letter. */
const MAX_WORD = 200;
const UNSPEAKABLE = new RegExp(`[\\x21-\\x7e]{${MAX_WORD},}`, "g");

const MARKERS = String.raw`(?:[ \t]|>|(?:[-+*]|\d{1,9}[.)])[ \t])*`;
const LEADING_MARKERS = new RegExp(`^${MARKERS}`);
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
const LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]{1,4}/;
const HEADING = new RegExp(`^${MARKERS}#{1,6}\\s`);

/** The end of a sentence, tried on the last few characters before a space. */
const SENTENCE = /[.!?…。！？]["'”’)\]）」』*_~`]*$/;
/** A full-width end needs no space after it, only the end of its marks. */
const FULL_WIDTH = /[。！？]["'”’）」』*_~`]*$/;
const FULL_WIDTH_MARK = /[。！？"'”’）」』*_~`]/;
const ABBREVIATION = /(?:^|[\s("'“*_])(?:Mr|Mrs|Ms|Dr|Prof|vs|e\.g|i\.e)\.$/i;
const LOOK_BEHIND = 12;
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

const segmenters = (["word", "grapheme"] as const).map(
  (granularity) => new Intl.Segmenter(undefined, { granularity }),
);

/** The last end of a word, or else a character, in unspaced text such as Thai; 0 in ASCII. */
function unspacedCut(text: string) {
  let end = 0;
  if (!/[^\0-\x7f]/.test(text)) return end;
  for (const segmenter of segmenters) {
    for (const { index } of segmenter.segment(text)) {
      if (index > text.length - LOOK_AHEAD) break;
      if (/[^\0-\x7f]/.test(text.slice(Math.max(index - 1, 0), index + 1))) end = index;
    }
    if (end) break;
  }
  return end;
}

/** The column after `indent`, whose tabs reach to the next multiple of four. */
const widthOf = (indent: string) =>
  [...indent].reduce((width, space) => width + (space === "\t" ? 4 - (width % 4) : 1), 0);

const CODE_SPAN = /(`+)[^]*?[^`]\1(?!`)/g;

/** What Read Aloud says for `markdown`, which follows `context` that was already said. */
function speak(markdown: string, midLine: boolean, cutShort: boolean, context = "") {
  const source = markdown
    .replace(NOT_HTML, (match, _code, bracket) =>
      bracket ? "\\<" : match.startsWith("[^") ? "" : match,
    )
    .trim()
    .replace(LEADING_MARKERS, (markers) => (markers.length > MAX_MARKERS ? "" : markers));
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
  /** How far a list indents its text. After a blank line, four more columns make code. */
  let indent = 0;
  let afterBlank = true;
  /** The next character to look at for a cut: none before it is one. */
  let from = 0;
  /** Where a link or code was still open, and how far not to look again. */
  let open = { at: 0, until: 0, tries: 0 };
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
    open = { at: 0, until: 0, tries: 0 };
    return "";
  };
  const cut = (length: number, cutShort = false, gap = " ") => {
    const said = speak(text.slice(0, length), midLine, cutShort);
    consume(length);
    if (!midLine) heading = false;
    return said && said + (midLine ? gap : "\n");
  };

  /** Skips or says a line that is no paragraph. Returns undefined to wait, or false for words. */
  const block = (): string | undefined | false => {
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
    const skipLine = () =>
      whole ? consume(lineEnd === -1 ? text.length : lineEnd + 1) : undefined;
    if (fence) {
      if (fence.quoted && (/^[ \t]*[^>\s]/.test(line) || (whole && !line.trim()))) {
        fence = undefined;
        return "";
      }
      if (whole && fence.close.test(line)) fence = undefined;
      return skipLine();
    }
    if (!whole && UNDECIDED.test(line)) return undefined;
    const mark = FENCE.exec(line)?.[1];
    if (mark) {
      if (whole) {
        fence = {
          close: new RegExp(`^[ \\t>]*${mark.charAt(0)}{${mark.length},}[ \\t]*$`),
          quoted: line.trimStart().startsWith(">"),
        };
        table = "";
      }
      return skipLine();
    }
    const raw = RAW_HTML.exec(line);
    if (raw) {
      rawHtmlEnd = raw[1] ? new RegExp(`</${raw[1]}>`, "i") : /-->/;
      return consume(raw[0].length);
    }
    if (!line.trim()) {
      table = "";
      html = false;
      afterBlank = true;
      return skipLine();
    }
    const width = widthOf(/^[ \t]*/.exec(line)?.[0] ?? "");
    if (afterBlank && width >= indent + 4) return skipLine();
    if (afterBlank) indent = Math.min(indent, width);
    afterBlank = false;
    const item = LIST_ITEM.exec(line)?.[0];
    if (item) indent = widthOf(item);
    if (html) return skipLine();
    const row = /^[ \t]*\|/.test(line);
    // A row is a line with cells, or else a long paragraph right under the table.
    if (
      (!row && BLOCK.test(line)) ||
      (line.length > MAX_HELD && !line.slice(0, MAX_HELD).includes("|"))
    )
      table = "";
    if (table) {
      if (!whole) return undefined;
      const said = speak(line, false, false, table);
      skipLine();
      return said && `${said}\n`;
    }
    if (/^[ \t]*<[a-z!/]/i.test(line)) {
      const start = LEADING_TAGS.exec(line)?.[0] ?? line;
      if (start === line && !whole && line.length <= MAX_HELD) return undefined;
      // Read Aloud skips a block of HTML, but says a paragraph that starts with a tag.
      html = start.length <= MAX_HELD && !speak(start, false, false);
      if (html) return skipLine();
    }
    quoted = QUOTE.test(line);
    heading = HEADING.test(line);
    from = LEADING_MARKERS.exec(line)?.[0].length ?? 0;
    return false;
  };

  /** Whether `from` ends a sentence, or a part of a long one. */
  const endsSentence = (character: string) => {
    const before = text.slice(Math.max(0, from - LOOK_BEHIND), from);
    if (!/\s/.test(character))
      return (
        FULL_WIDTH_MARK.test(before.slice(-1)) &&
        !FULL_WIDTH_MARK.test(character) &&
        FULL_WIDTH.test(before)
      );
    if (character !== "\n" && from >= LONG_SENTENCE) return true;
    return SENTENCE.test(before) && !ABBREVIATION.test(before);
  };

  /** Whether the text up to `from` can be said without what follows. */
  const isClosed = () => {
    if (from > MAX_HELD) return true;
    // A table's header may be this line, so its cells stay together until the rule under it.
    const row = !midLine && text.slice(0, from).includes("|");
    if (!row && from >= open.until && !OPEN.test(speak(text.slice(0, from), midLine, true)))
      return true;
    if (!row && from >= open.until && ++open.tries > MAX_TRIES) open.until = from + RETRY_AFTER;
    open.at = from;
    return false;
  };

  /** Says the next sentence, or undefined to wait for its end. */
  const sentence = (): string | undefined => {
    for (; from < text.length; from++) {
      const character = text.charAt(from);
      if (from !== open.at && endsSentence(character) && isClosed()) return cut(from, true);
      if (character === "\n") return line();
      if (from < MAX_HELD + LOOK_AHEAD) continue;
      const end = unspacedCut(text.slice(0, from));
      if (end) return cut(end, true, "");
      // An endless word is image data or an address, which is never said, so keep only its start.
      if (/[^\x21-\x7e]/.test(text.slice(from - MAX_WORD, from))) continue;
      text = text.slice(0, from - LOOK_AHEAD) + text.slice(from);
      from -= LOOK_AHEAD;
    }
    return undefined;
  };

  /** Ends a line at `from`: the next one shows whether the sentence goes on. */
  const line = (): string | undefined => {
    const header = text.slice(0, from);
    const end = from + 1;
    if (RULE.test(header)) return consume(end);
    const nextEnd = text.indexOf("\n", end);
    const nextLine = nextEnd === -1 ? text.slice(end) : text.slice(end, nextEnd);
    const nextText = quoted ? nextLine.replace(QUOTE, "") : nextLine;
    if (nextEnd === -1 && !final && (RULE.test(nextText) || UNDECIDED_BLOCK.test(nextText)))
      return undefined;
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
      (!quoted && QUOTE.test(nextLine)) ||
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
      const skipped = (!midLine && from === 0) || rawHtmlEnd || fence ? block() : false;
      const piece = skipped === false ? sentence() : skipped;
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
