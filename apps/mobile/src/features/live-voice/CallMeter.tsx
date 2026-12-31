import { useEffect } from "react";
import { useSharedValue } from "react-native-reanimated";

import { CompactVoiceWaveform } from "../voice-input/ComposerDictationControl";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "../voice-input/voiceInputMetering";
import type { ActiveCall } from "./callStatus";

/** How loud the microphone is. An older app cannot tell. */
export function CallMeter({ call, target }: Pick<ActiveCall, "call" | "target">) {
  const levels = useSharedValue<readonly number[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the call's microphone samples outside React
  useEffect(
    () =>
      call.subscribeLevel(target, () =>
        levels.set(Array.from(call.getLevels(target)).slice(-VOICE_WAVEFORM_SAMPLE_COUNT)),
      ),
    [call, levels, target],
  );
  return call.hasMeter ? <CompactVoiceWaveform audioLevels={levels} /> : null;
}
