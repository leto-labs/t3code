// The Intl polyfill starts with English names only. Required on demand, as only one other language's
// data is ever used.
const NAMES: Readonly<Record<string, () => unknown>> = {
  es: () => require("@formatjs/intl-displaynames/locale-data/es"),
  zh: () => require("@formatjs/intl-displaynames/locale-data/zh"),
  "pt-BR": () => require("@formatjs/intl-displaynames/locale-data/pt"),
  fr: () => require("@formatjs/intl-displaynames/locale-data/fr"),
  de: () => require("@formatjs/intl-displaynames/locale-data/de"),
  ja: () => require("@formatjs/intl-displaynames/locale-data/ja"),
  ko: () => require("@formatjs/intl-displaynames/locale-data/ko"),
  pl: () => require("@formatjs/intl-displaynames/locale-data/pl"),
  ru: () => require("@formatjs/intl-displaynames/locale-data/ru"),
  sv: () => require("@formatjs/intl-displaynames/locale-data/sv"),
};

/** Lets `Intl.DisplayNames` name languages in the app's language. Call it before the first use. */
export const loadLanguageNames = (locale: string) => void NAMES[locale]?.();
