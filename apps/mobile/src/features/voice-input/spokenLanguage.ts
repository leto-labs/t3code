import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { mobilePreferencesAtom } from "../../state/preferences";

/** What the user speaks on calls and dictates in, "auto" unless they chose a language. */
export const spokenLanguageAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return (AsyncResult.isSuccess(preferences) && preferences.value.speechLanguage) || "auto";
});
