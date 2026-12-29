const DIGITS = "zero one two three four five six seven eight nine".split(" ");
const SPOKEN_DIGIT = new RegExp(`\\b(?:${DIGITS.join("|")})\\b`, "gu");

export const normalizeSpokenDigits = (text: string): string =>
  text.replace(SPOKEN_DIGIT, (word) => String(DIGITS.indexOf(word)));
