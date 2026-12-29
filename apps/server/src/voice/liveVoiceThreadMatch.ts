import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import { normalizeSpokenDigits } from "./liveVoiceSpokenNumbers.ts";

export interface NamedThread {
  readonly title: string;
  readonly project: string | null;
  readonly settled: boolean;
}

export type ThreadMatch<Thread> =
  | { readonly type: "match"; readonly thread: Thread }
  | { readonly type: "unsure"; readonly candidate: Thread }
  /** Best first, for the user to choose from. */
  | { readonly type: "ambiguous"; readonly candidates: ReadonlyArray<Thread> }
  | { readonly type: "none" };

/** Few enough for a call to read out. */
const MAX_CANDIDATES = 4;

/** Words around a name in "switch to the Markets RS thread". */
const FILLER = new Set(
  "a an the my our this that one to on in of for about with and please switch go move back over thread threads chat conversation project session".split(
    " ",
  ),
);

/** What people say before they come to it: "All right, let's switch to …". */
const LEAD_IN =
  /^(?:(?:al+ ?right|okay|ok|let['’]?s|let us|hey|actually|please|so|now|well|um+|uh+|yeah|yes|and|then|just|(?:can|could|would|will) (?:you|we)|go ahead and)[\s,.!?;:—-]+)+/iu;
const CALLER = "(?: (?:(?:the|this) call|me|us))?";
const SWITCH_PREFIX = new RegExp(
  `^(?:(?:switch|move|take|bring|return)${CALLER}|go|get)(?: back)?(?: over)? (?:to|two)\\s+`,
  "iu",
);
/** Asks for a thread by the word itself, so nothing else can be meant. */
const SAYS_THREAD = /^switch\b|\b(?:the|this) call\b|\b(?:thread|project|conversation|session)\b/iu;

const PLACE = "(?:thread|project|chat|conversation|session)";
const PREVIOUS = new RegExp(
  [
    `(?:switch|move|take|bring)${CALLER} back(?: there)?`,
    `(?:(?:switch|move|take|bring|return|go|get)${CALLER} )?(?:back )?(?:to )?(?:(?:the|my|our|that) )?(?:previous|last|prior) ${PLACE}(?: (?:i|we) (?:was|were) (?:on|in))?`,
    `(?:switch|move|take|bring|return|go|get)${CALLER} back to (?:the )?(?:previous|last|prior)(?: one)?`,
  ]
    .map((ask) => `^(?:${ask})(?: (?:again|now|please|before))*$`)
    .join("|"),
  "u",
);

export const withoutLeadIn = (text: string): string =>
  text
    .trim()
    .replace(LEAD_IN, "")
    // Speech recognition writes "Switch back." as one word.
    .replace(/^switchback\b/iu, "switch back");

/** Whether the user means the thread the call was on before, without naming it. */
export const asksForPreviousThread = (text: string): boolean =>
  PREVIOUS.test(
    withoutLeadIn(text)
      .toLowerCase()
      .replace(/[\s\p{P}]+/gu, " ")
      .trim(),
  );

/** Begins like a request to move the call, which is then worth looking up. */
const MOVES = /^(?:switch|move|take|bring|return|go|get)\b/iu;
export const mayMoveCall = (text: string): boolean =>
  asksForPreviousThread(text) || MOVES.test(withoutLeadIn(text));

const JOINT = /[\s,;.!?]+(?:and then|and|then)\s+|[,;.!?]\s+/giu;
const POLITE = /^(?:please|thanks|thank you|now)\W*$/iu;
/** Each cut costs a search. Nobody says more names than that before they come to the point. */
const MAX_CUTS = 3;

/**
 * "Switch to Markets RS and check the fees", cut wherever the second request can begin. The longest
 * name comes first, since a thread can be called "Search and replace".
 */
export const cutAfterSwitch = (
  text: string,
): ReadonlyArray<{ readonly said: string; readonly more: string }> =>
  Array.from(text.matchAll(JOINT), (joint) => ({
    said: text.slice(0, joint.index),
    more: text.slice(joint.index + joint[0].length).trim(),
  }))
    .filter(({ said, more }) => mayMoveCall(said) && /\p{L}/u.test(more) && !POLITE.test(more))
    .slice(-MAX_CUTS)
    .toReversed();

/** What the Stage has too, so "switch to the diff" is about no thread. */
const STAGE_WORDS = new Set(
  "stage diff pane panes tab tabs file files line lines diagram sidebar page row rows column columns screen split view panel layout full half first second third next last other".split(
    " ",
  ),
);

/**
 * Whether a request is only to move the call to a thread it names, clear enough to act on without
 * asking a model. `openOnStage` is what the user can also switch to.
 */
export function asksForNamedThread(text: string, openOnStage: ReadonlyArray<string>): boolean {
  const request = withoutLeadIn(text);
  if (!SWITCH_PREFIX.test(request) || !SAYS_THREAD.test(request)) return false;
  const words = wordsOf(request.replace(SWITCH_PREFIX, ""))
    .filter((word) => !FILLER.has(word))
    .map(normalizeSpokenDigits);
  if (words.every((word) => STAGE_WORDS.has(word) || /^\d+$/u.test(word))) return false;
  return (
    /\b(?:thread|project|conversation|session)\b/iu.test(request) ||
    matchThread(
      request,
      openOnStage.map((title) => ({ title, project: null, settled: false })),
      () => false,
    ).type === "none"
  );
}

const wordsOf = (text: string): ReadonlyArray<string> =>
  normalizeSearchText(text)
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((word) => word !== "");

/** A thread can be named with nothing but such words, like "The project". */
const namingWords = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const naming = words.filter((word) => !FILLER.has(word));
  return naming.length > 0 ? naming : words;
};

/** Speech says "T3 code" for "t3code", and "markets RS" for "markets-rs". */
const joined = (words: ReadonlyArray<string>) => words.join("");

/** Whether words of the name that follow each other spell `whole`. */
const spells = (words: ReadonlyArray<string>, whole: string): boolean =>
  words.some((_, start) => {
    let spelled = "";
    for (let end = start; end < words.length && spelled.length < whole.length; end += 1)
      spelled += words[end]!;
    return spelled === whole;
  });

/** Whether one letter was heard wrong, left out or added. */
const isMisheard = (heard: string, word: string): boolean => {
  if (Math.min(heard.length, word.length) < 5 || Math.abs(heard.length - word.length) > 1)
    return false;
  let start = 0;
  while (start < heard.length && heard[start] === word[start]) start += 1;
  let end = 0;
  while (
    end < Math.min(heard.length, word.length) - start &&
    heard[heard.length - 1 - end] === word[word.length - 1 - end]
  )
    end += 1;
  return Math.max(heard.length, word.length) - start - end <= 1;
};

const isLike = (heard: string, word: string): boolean =>
  heard === word ||
  (heard.length >= 3 && word.startsWith(heard)) ||
  (word.length >= 4 && heard.startsWith(word)) ||
  isMisheard(heard, word);

/**
 * The thread someone names aloud, or the ones they could mean. `threads` come most recent first.
 * A wrong thread would get the user's next request, so only a single best match is taken. A thread
 * that was put away counts only when no open one fits.
 */
export function matchThread<Thread extends NamedThread>(
  query: string,
  threads: ReadonlyArray<Thread>,
  /** The thread they are on, which they do not mean when another one fits as well. */
  isCurrent: (thread: Thread) => boolean,
  exactTitleOnly = false,
): ThreadMatch<Thread> {
  interface Known {
    readonly thread: Thread;
    readonly names: ReadonlyArray<ReadonlyArray<string>>;
    readonly words: ReadonlyArray<string>;
    readonly isTitle: boolean;
    readonly isProject: boolean;
  }
  const request = withoutLeadIn(query);
  const titles = threads.map((thread) => ({
    thread,
    names: [
      wordsOf(thread.title).map(normalizeSpokenDigits),
      wordsOf(thread.project ?? "").map(normalizeSpokenDigits),
    ] as const,
  }));
  // Keep "Demo one" numeric even if the only numbered demo is "Demo 2".
  const beforeNumber = (word: string | undefined) =>
    word !== undefined &&
    !FILLER.has(word) &&
    titles.some(({ names }) =>
      names.some((name) =>
        name.some((part, index) => part === word && /^\d+$/u.test(name[index + 1] ?? "")),
      ),
    );
  // A name can begin with such words itself, like "Now playing".
  const heard = namingWords(
    wordsOf(SWITCH_PREFIX.test(request) ? request.replace(SWITCH_PREFIX, "") : query).map(
      (word, index, words) =>
        word === "one" && !beforeNumber(words[index - 1]) ? word : normalizeSpokenDigits(word),
    ),
  );
  if (heard.length === 0) return { type: "none" };
  const whole = joined(heard);
  const numbers = heard.filter((word) => /^\d+$/u.test(word));
  const known = titles
    .map(({ thread, names }): Known => ({
      thread,
      names,
      words: names.flat(),
      isTitle: joined(namingWords(names[0])) === whole,
      isProject: joined(namingWords(names[1])) === whole,
    }))
    .filter(
      ({ isTitle, isProject, names }) =>
        isTitle ||
        isProject ||
        names.some((name) => numbers.every((number) => name.includes(number))),
    );
  const choose = (
    found: ReadonlyArray<{ readonly thread: Thread }>,
  ): ThreadMatch<Thread> | null => {
    const all = found.map(({ thread }) => thread);
    const others = all.filter((thread) => !isCurrent(thread));
    const matches = others.length > 0 ? others : all;
    const [first] = matches;
    if (first === undefined) return null;
    return matches.length === 1
      ? { type: "match", thread: first }
      : { type: "ambiguous", candidates: matches.slice(0, MAX_CANDIDATES) };
  };
  if (exactTitleOnly)
    return (
      choose(known.filter(({ isTitle, thread }) => isTitle && !thread.settled)) ??
      choose(known.filter(({ isTitle }) => isTitle)) ?? { type: "none" }
    );
  const chooseFrom = (known: ReadonlyArray<Known>): ThreadMatch<Thread> | null => {
    const titled = known.filter(({ isTitle }) => isTitle);
    const inProject = known.filter(({ isProject }) => isProject);
    const [only] = titled;
    // A project's threads often include one with the project's own name.
    if (
      only !== undefined &&
      titled.length === 1 &&
      inProject.every(({ thread }) => thread.project === only.thread.project)
    )
      return { type: "match", thread: only.thread };
    return (
      choose(known.filter(({ isTitle, isProject }) => isTitle || isProject)) ??
      choose(
        known.filter(
          ({ words, names }) =>
            heard.every((word) => words.includes(word)) ||
            names.some((name) => spells(name, whole)),
        ),
      ) ??
      choose(
        known.filter(({ words }) =>
          heard.every((word) => words.some((known) => isLike(word, known))),
        ),
      )
    );
  };
  const chosen =
    chooseFrom(known.filter(({ thread }) => !thread.settled)) ??
    chooseFrom(known.filter(({ thread }) => thread.settled));
  if (chosen !== null) return chosen;
  // Only part of what they said fits, which is worth asking about but not acting on.
  const partly = known
    .map(({ thread, words }) => ({
      thread,
      count: heard.filter((word) => words.some((known) => isLike(word, known))).length,
    }))
    .filter(({ count, thread }) => count >= heard.length / 2 && !isCurrent(thread))
    .toSorted(
      (left, right) =>
        right.count - left.count || Number(left.thread.settled) - Number(right.thread.settled),
    )
    .slice(0, MAX_CANDIDATES)
    .map(({ thread }) => thread);
  if (partly.length === 1) return { type: "unsure", candidate: partly[0]! };
  return partly.length === 0 ? { type: "none" } : { type: "ambiguous", candidates: partly };
}
