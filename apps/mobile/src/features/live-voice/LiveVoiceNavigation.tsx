import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT } from "gt-react-native";
import { useEffect, type ReactNode } from "react";
import { useSharedValue } from "react-native-reanimated";
import { Pressable, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "../voice-input/voiceInputMetering";
import { CompactVoiceWaveform } from "../voice-input/ComposerDictationControl";
import {
  endCall,
  isStreamingCall,
  setLiveVoiceRepliesMuted,
  supportsLiveVoice,
  useLiveVoiceRepliesMuted,
  useMobileLiveVoice,
  useMobileLiveVoiceActivity,
} from "./liveVoice";

function CallAction(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly end?: boolean;
  /** Only for a button that stays on until it is pressed again. */
  readonly pressed?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={props.pressed === undefined ? undefined : { checked: props.pressed }}
      className="size-11 shrink-0 items-center justify-center rounded-full active:bg-subtle-strong"
      onPress={props.onPress}
    >
      <SymbolView
        name={props.icon}
        size={18}
        tintColorClassName={props.end ? "accent-danger-foreground" : "accent-icon"}
        type="monochrome"
      />
    </Pressable>
  );
}

function CallWaveform({
  call,
  target,
}: Pick<NonNullable<ReturnType<typeof useMobileLiveVoice>>, "call" | "target">) {
  const levels = useSharedValue<readonly number[]>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the call's microphone samples outside React
  useEffect(
    () =>
      call.subscribeLevel(target, () =>
        levels.set(Array.from(call.getLevels(target)).slice(-VOICE_WAVEFORM_SAMPLE_COUNT)),
      ),
    [call, levels, target],
  );
  return call.hasMeter ? (
    <CompactVoiceWaveform audioLevels={levels} />
  ) : (
    <SymbolView name="waveform" size={18} tintColorClassName="accent-icon" type="monochrome" />
  );
}

/** All three are equally wide, so the title beside them stays where it is. */
function CallActivity(props: NonNullable<ReturnType<typeof useMobileLiveVoice>>) {
  const gt = useGT();
  const activity = useMobileLiveVoiceActivity(props);
  const isMuted = useLiveVoiceRepliesMuted() && isStreamingCall(props.view);
  const status =
    activity === "speaking"
      ? isMuted
        ? gt({ context: "voice call status" })`Answering`
        : gt({ context: "voice call status" })`Speaking`
      : activity === "thinking"
        ? gt({ context: "voice call status" })`Thinking`
        : gt({ context: "voice call status" })`Listening`;
  return (
    <View
      accessible
      accessibilityLabel={gt`Voice call`}
      accessibilityValue={{ text: status }}
      className="w-10 items-center"
    >
      {activity === "listening" ? (
        <CallWaveform call={props.call} target={props.target} />
      ) : activity === "thinking" ? (
        <SymbolView
          name="ellipsis"
          size={18}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      ) : (
        <SymbolView
          name={isMuted ? "speaker.slash" : "speaker.wave.2"}
          size={18}
          tintColorClassName="accent-primary-text"
          type="monochrome"
        />
      )}
    </View>
  );
}

function LiveVoicePill({
  active: { call, target, view },
}: {
  readonly active: NonNullable<ReturnType<typeof useMobileLiveVoice>>;
}) {
  const gt = useGT();
  const isMuted = useLiveVoiceRepliesMuted();
  const { top } = useSafeAreaInsets();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(target.environmentId));
  const account = providers?.find(({ instanceId }) => instanceId === view?.providerInstanceId);
  const title = useQuietThreadShell(target)?.title ?? call.request.title;
  const status =
    view.state === "stopping"
      ? gt`Ending call`
      : view.state === "starting" || view.reconnecting
        ? gt`Connecting`
        : null;
  return (
    <View className="bg-background px-3 pb-1" style={{ paddingTop: top + 4 }}>
      <View className="flex-row items-center gap-2 rounded-full border border-border-subtle bg-subtle px-2">
        {view.state === "held" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLiveRegion="polite"
            accessibilityLabel={`${gt`On hold`}. ${gt`Resume call`}`}
            className="min-h-11 shrink-0 flex-row items-center gap-1.5 rounded-full px-2 active:bg-subtle-strong"
            onPress={() => void call.setHeld(false)}
          >
            <SymbolView
              name="play.fill"
              size={16}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
            <AppText className="text-sm font-t3-medium text-foreground">{gt`On hold`}</AppText>
          </Pressable>
        ) : status === null ? (
          <CallActivity call={call} target={target} view={view} />
        ) : (
          <SymbolView name="phone" size={18} tintColorClassName="accent-icon" type="monochrome" />
        )}
        <View className="min-w-0 flex-1 pl-1" accessibilityLiveRegion="polite">
          {status ? (
            <AppText className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
              {status}
            </AppText>
          ) : null}
          <AppText className="text-xs text-foreground-muted" numberOfLines={1}>
            {title || gt`Untitled thread`}
            {account === undefined ? null : ` · ${resolveProviderInstanceDisplayName(account)}`}
          </AppText>
        </View>
        {isStreamingCall(view) && view.state !== "stopping" ? (
          <CallAction
            icon={isMuted ? "speaker.slash" : "speaker.wave.2"}
            label={gt`Mute replies`}
            pressed={isMuted}
            onPress={() => setLiveVoiceRepliesMuted(!isMuted)}
          />
        ) : null}
        {view.state === "active" ? (
          <CallAction
            icon="pause.fill"
            label={gt`Hold call`}
            onPress={() => void call.setHeld(true)}
          />
        ) : null}
        <CallAction icon="phone.down" label={gt`End call`} end onPress={() => void endCall()} />
      </View>
    </View>
  );
}

export function LiveVoiceNavigation({ children }: { readonly children: ReactNode }) {
  const active = useMobileLiveVoice();
  if (!supportsLiveVoice) return children;
  return (
    <>
      {active === null ? null : <LiveVoicePill active={active} />}
      <SafeAreaProvider>{children}</SafeAreaProvider>
    </>
  );
}
