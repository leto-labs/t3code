import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { cn } from "../../lib/cn";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "../voice-input/voiceInputMetering";
import { CompactVoiceWaveform, VoiceWaveform } from "../voice-input/VoiceWaveform";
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

/** So few that the noise of a quiet room moves nothing. */
const FILL_STEPS = 8;
/** Bridges the gaps between the syllables. */
const FILL_SAMPLES = 4;
const FILL_TIMING = {
  duration: 160,
  easing: Easing.out(Easing.quad),
  reduceMotion: ReduceMotion.System,
} as const;

/** The same for the button that mutes the microphone: fills it from below as the voice gets louder. */
export function CallLevelFill({
  call,
  target,
  className,
}: Pick<ActiveCall, "call" | "target"> & { readonly className: string }) {
  const level = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the call's microphone samples outside React
  useEffect(
    () =>
      call.subscribeLevel(target, () => {
        const loudest = Math.max(...call.getLevels(target).slice(-FILL_SAMPLES));
        level.set(Math.floor(loudest * FILL_STEPS) / FILL_STEPS);
      }),
    [call, level, target],
  );
  const height = useAnimatedStyle(() => ({
    transform: [{ scaleY: withTiming(level.get(), FILL_TIMING) }],
  }));
  if (!call.hasMeter) return null;
  return (
    <Animated.View
      pointerEvents="none"
      className={cn("absolute inset-0", className)}
      style={[{ transformOrigin: "bottom" }, height]}
    />
  );
}
