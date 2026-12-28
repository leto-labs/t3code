const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** Each word, with where it ends in `text`. */
export const spokenWords = (
  text: string,
): ReadonlyArray<{ readonly word: string; readonly end: number }> =>
  Array.from(segmenter.segment(text)).flatMap(({ index, isWordLike, segment }) =>
    isWordLike === true
      ? [
          {
            word: segment.normalize("NFKC").replaceAll("’", "'").toLowerCase(),
            end: index + segment.length,
          },
        ]
      : [],
  );
export const wordsOf = (text: string): ReadonlyArray<string> =>
  spokenWords(text).map(({ word }) => word);

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const NEGATIONS = words(
  "no not never none nothing nobody neither nor without cannot stop don't dont won't can't",
);
export const isNegation = (word: string): boolean => NEGATIONS.has(word) || word.endsWith("n't");

/** Words that carry a sentence without saying anything of their own. */
const FILLER = words(
  "a about after again also am an and any are as at be been being by can could did do does " +
    "each for from get gets got had has have he her here him his how i i'd i'll i'm i've if in " +
    "into is it it's its just let's like may me more my now on or our out over she should " +
    "so than that that's the their them then there there's these they they're this those to " +
    "too up us was we we're were what what's when where which while who will with would yeah " +
    "yes you you're your sure okay ok well right very really actually basically",
);
/**
 * A summary that adds one of these can change what the answer says: how something ended, how far
 * it got, or the opposite of it.
 */
const TELLING =
  /^(?:fail|error|broke|crash|block|reject|refus|cancel|abort|skip|miss|succe|pass|fix|complet|finish|done$|works?$|worked|working|ready|green$|red$|stuck|pend|wait|partial|partly|almost|nearly|except|unless|still$|yet$|only$|instead|old|new$|same$|different|enabl|disabl|allow|den(?:y|ie)|add|remov|delet|creat|increas|decreas|higher|lower|less|fewer|faster|slower|better|worse|true$|false$|open|clos|start|safe|valid|first$|last$|before$|off$)/;
const NUMBER =
  /\d|^(?:eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|half|once|twice|both|several|few|all|some|most)$/;
const OPPOSITE = /^(?:un|in|dis|non|mis|re)/;

const stemOf = (word: string): string => {
  const base = word.replace(/'s$/, "");
  const stem = base.replace(/(?:ing|ed|es|s)$/, "");
  return stem.length >= 3 ? stem : base;
};

/** How many words after a negation it can be about, within its clause. */
const NEGATION_REACH = 3;

const DIGITS = "zero one two three four five six seven eight nine ten".split(" ");
const DIGIT = new RegExp(`\\b(?:${DIGITS.join("|")})\\b`, "gi");
/** The call says "one-point-two" where an answer has "1.2". */
const withDigits = (text: string): string =>
  text
    .replace(DIGIT, (word) => String(DIGITS.indexOf(word.toLowerCase())))
    .replace(/(\d)[-\s]point[-\s](?=\d)/gi, "$1.");

/** Every word, however it is inflected, with numbers as digits. */
export const stemsOf = (text: string): ReadonlyArray<string> =>
  wordsOf(withDigits(text)).map(stemOf);
/** The ones that say something of their own. */
export const contentStemsOf = (text: string): ReadonlySet<string> =>
  new Set(
    wordsOf(withDigits(text))
      .filter((word) => !FILLER.has(word))
      .map(stemOf),
  );

const JOINING = words("of and while whereas or then so because but however although though");

interface Told {
  readonly word: string;
  readonly stem: string;
  readonly denied: boolean;
  /** Whether an "and" comes before it in its clause. */
  readonly joined: boolean;
  /** Whether it tells how something ended, how far it got or how many there are. */
  readonly telling: boolean;
}
type Clause = ReadonlyArray<Told>;

const senseOf = (stem: string, denied: boolean) => (denied ? `not ${stem}` : stem);

/** The words that matter, by clause. After an outcome, "and" goes on to tell another. */
const clausesOf = (text: string): ReadonlyArray<Clause> =>
  withDigits(text)
    .split(/[,;:!?…—\n]+|\.(?!\d)/u)
    .flatMap((part) => {
      const spoken = wordsOf(part);
      // "No, it is not" answers a question, and that answer has to be the same.
      const [only] = spoken;
      if (only !== undefined && spoken.length === 1 && isNegation(only))
        return [[{ word: only, stem: "no", denied: true, joined: false, telling: true }]];
      const clauses: Array<Array<Told>> = [[]];
      let negatedFor = 0;
      let joined = false;
      for (const word of spoken) {
        const clause = clauses.at(-1)!;
        if (isNegation(word)) negatedFor = NEGATION_REACH;
        else if (JOINING.has(word)) {
          joined = clause.length > 0 && (word === "of" || !clause.some(({ telling }) => telling));
          if (!joined) clauses.push([]);
        } else if (!FILLER.has(word)) {
          const denied = negatedFor > 0;
          const telling = denied || TELLING.test(word) || NUMBER.test(word);
          clause.push({ word, stem: stemOf(word), denied, joined, telling });
          negatedFor -= 1;
          joined = false;
        }
      }
      return clauses;
    })
    .filter((clause) => clause.length > 0);

/**
 * How many words `said` begins with that `clause` has in the same order. Between two of them,
 * `clause` can have one more that tells no outcome.
 */
const wordsInOrder = (said: Clause, clause: Clause): number => {
  const same = (index: number, count: number) => {
    const [original, word] = [clause[index], said[count]];
    return (
      original !== undefined &&
      word !== undefined &&
      original.stem === word.stem &&
      original.denied === word.denied &&
      ((count === 0 && !word.telling) || original.joined === word.joined)
    );
  };
  const counts = clause.map((_, start) => {
    if (!same(start, 0)) return 0;
    let count = 1;
    for (let index = start + 1; count < said.length; index += 1) {
      const between = clause[index];
      if (same(index, count)) count += 1;
      else if (between?.joined !== false || between.telling || !same(index + 1, count)) break;
    }
    return count;
  });
  return Math.max(0, ...counts);
};

/**
 * Whether the answer tells `clause` too, and not only its words: "A failed and B passed" has all of
 * "A passed and B failed". So a clause with an outcome has to be the answer's own. In any other, no
 * word may go on with what the answer says of something else, and half have to follow each other
 * as they do there.
 */
const isToldBy = (answer: ReadonlyArray<Clause>, clause: Clause): boolean => {
  const longest = (said: Clause) =>
    Math.max(0, ...answer.map((original) => wordsInOrder(said, original)));
  if (clause.some(({ telling }) => telling))
    return answer.some(
      (original) =>
        wordsInOrder(clause, original) === clause.length &&
        (clause.length > 1 || original.length === 1),
    );
  let turns = 0;
  for (let rest = clause; rest.length > 0; turns += 1) {
    const count = longest(rest);
    if (longest(rest.slice(count - 1, count + 1)) === 2) return false;
    rest = rest.slice(count);
  }
  return turns <= clause.length / 2 + 1;
};

/** Shorter speech agrees with an answer by chance, so all of it has to be there. */
const PARAPHRASE_MIN_WORDS = 10;
const PARAPHRASE_NEW_WORDS = 0.25;
/** A sentence with more new words than this says something of its own. */
const SENTENCE_NEW_WORDS = 0.5;

/**
 * Whether `speech` only repeats `answer`. Dropping something the answer does not say loses it, so
 * any sign of that is a no: a changed negation, outcome, number or order, or a sentence of new
 * words. Only English can be judged like that. In another language every word has to come from the
 * answer.
 */
export function readsBack(speech: string, answer: string): boolean {
  const original = clausesOf(answer);
  const known = new Set(original.flat().map(({ denied, stem }) => senseOf(stem, denied)));
  const isNew = ({ denied, stem }: Told) => !known.has(senseOf(stem, denied));
  const newWords = (text: string) => {
    const own = new Map(
      clausesOf(text).flatMap((clause) =>
        clause.map((word) => [senseOf(word.stem, word.denied), word] as const),
      ),
    );
    return { all: own.size, unknown: Array.from(own.values()).filter(isNew) };
  };
  const { all, unknown } = newWords(speech);
  if (all < 2) return false;
  for (const { denied, stem, telling, word } of unknown) {
    if (telling || known.has(senseOf(stem, !denied))) return false;
    const opposite = word.replace(OPPOSITE, "");
    if (opposite !== word && known.has(senseOf(stemOf(opposite), denied))) return false;
  }
  if (
    !clausesOf(speech).every((clause) =>
      isToldBy(
        original,
        clause.filter((word) => !isNew(word)),
      ),
    )
  )
    return false;
  if (unknown.length === 0) return true;
  if (all < PARAPHRASE_MIN_WORDS || unknown.length > all * PARAPHRASE_NEW_WORDS) return false;
  const spoken = wordsOf(speech);
  if (spoken.filter((word) => FILLER.has(word)).length < spoken.length / 5) return false;
  return speech.split(/(?<=[.!?…])\s+|[;—]\s*/u).every((sentence) => {
    const own = newWords(sentence);
    return own.unknown.length <= own.all * SENTENCE_NEW_WORDS;
  });
}
