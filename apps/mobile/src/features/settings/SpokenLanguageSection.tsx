import { useAtomValue } from "@effect/atom-react";
import {
  compareLanguageLabels,
  speechLanguageLabel,
} from "@t3tools/client-runtime/speech-model-search";
import { cloudSpeechLanguages } from "@t3tools/shared/speech";
import { useGT, useLocale } from "gt-react-native";

import { loadLanguageNames } from "../../i18n/languageNames";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { supportsLiveVoice } from "../live-voice/liveVoice";
import { spokenLanguageAtom } from "../voice-input/spokenLanguage";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

function spokenLanguages(locale: string) {
  loadLanguageNames(locale);
  return [...cloudSpeechLanguages.languages]
    .sort((left, right) => compareLanguageLabels(left, right, locale))
    .map((code) => ({ code, name: speechLanguageLabel(code, locale) }));
}

/** One choice for calls and for dictation on an environment, kept on this device. */
export function SpokenLanguageSection() {
  const gt = useGT();
  const locale = useLocale();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const chosen = useAtomValue(spokenLanguageAtom);
  const languages = spokenLanguages(locale);
  const automatic = gt`Automatic`;
  return (
    <SettingsSection
      footer={`${gt`If you talk to T3 Code in one language, choose it here. Keep Automatic if you mix languages.`} ${
        supportsLiveVoice
          ? gt`Used from your next Streaming call, and for dictation on an environment. Codex Live and dictation on this device don't use it.`
          : gt`Used for dictation on an environment. Dictation on this device doesn't use it.`
      }`}
    >
      <SettingsSelectRow
        label={gt`Spoken language`}
        value={languages.find(({ code }) => code === chosen)?.name ?? automatic}
        actions={[
          { id: "auto", title: automatic, state: chosen === "auto" ? "on" : "off" },
          ...languages.map(({ code, name }) => ({
            id: code,
            title: name,
            state: code === chosen ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(speechLanguage) => void savePreferences({ speechLanguage })}
      />
    </SettingsSection>
  );
}
