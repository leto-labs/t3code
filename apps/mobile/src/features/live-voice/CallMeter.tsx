import { useEffect } from "react";
import { View } from "react-native";
import { useSharedValue } from "react-native-reanimated";

import { CompactVoiceWaveform, VoiceWaveform } from "../voice-input/ComposerDictationControl";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "../voice-input/voiceInputMetering";
import type { ActiveCall } from "./callStatus";

/** How loud the microphone is. An older app cannot tell. */
export function CallMeter({
  call,
  target,
  size,
}: Pick<ActiveCall, "call" | "target"> & { readonly size: "strip" | "view" }) {
  const levels = useSharedValue<readonly number[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the call's microphone samples outside React
  useEffect(
    () =>
      call.subscribeLevel(target, () =>
        levels.set(Array.from(call.getLevels(target)).slice(-VOICE_WAVEFORM_SAMPLE_COUNT)),
      ),
    [call, levels, target],
  );
  if (!call.hasMeter) return null;
  return size === "strip" ? (
    <CompactVoiceWaveform audioLevels={levels} />
  ) : (
    <View className="h-8 w-40 flex-row items-center">
      <VoiceWaveform audioLevels={levels} />
    </View>
  );
}
