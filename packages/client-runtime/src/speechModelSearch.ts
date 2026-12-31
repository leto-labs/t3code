import type { EnvironmentSpeechModel } from "@t3tools/contracts/speech";
import { foldSearchText } from "@t3tools/shared/path";

const languageNames = new Map<string, Intl.DisplayNames>();

export function speechLanguageLabel(code: string, locale: string): string {
  // Hermes builds without Intl.DisplayNames fall back to the code.
  if (typeof Intl.DisplayNames !== "function") return code.toUpperCase();
  let names = languageNames.get(locale);
  if (!names) {
    names = new Intl.DisplayNames([locale], { type: "language" });
    languageNames.set(locale, names);
  }
  return names.of(code) ?? code.toUpperCase();
}

const collators = new Map<string, Intl.Collator>();

export function compareLanguageLabels(left: string, right: string, locale: string): number {
  let collator = collators.get(locale);
  if (!collator) {
    collator = new Intl.Collator(locale);
    collators.set(locale, collator);
  }
  return collator.compare(speechLanguageLabel(left, locale), speechLanguageLabel(right, locale));
}

export function speechModelMatchesSearch(
  model: Pick<EnvironmentSpeechModel, "name" | "description" | "languages">,
  search: string,
  locale: string,
): boolean {
  const query = foldSearchText(search.trim());
  if (!query) return true;
  return foldSearchText(
    [
      model.name,
      model.description,
      ...model.languages.flatMap((code) => [code, speechLanguageLabel(code, locale)]),
    ].join(" "),
  ).includes(query);
}
