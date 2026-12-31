import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { secondTick } from "@t3tools/client-runtime/clock";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { useSharedValue } from "react-native-reanimated";
import { Pressable, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { useAppActive } from "../../lib/appState";
import { useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { VOICE_WAVEFORM_SAMPLE_COUNT } from "../voice-input/voiceInputMetering";
import { CompactVoiceWaveform } from "../voice-input/ComposerDictationControl";
import {
  canMuteMicrophone,
  endCall,
  isStreamingCall,
  setLiveVoiceRepliesMuted,
  supportsLiveVoice,
  useLiveVoiceRepliesMuted,
  useMobileLiveVoice,
  useMobileLiveVoiceActivity,
  useMobileLiveVoiceWorkingSince,
} from "./liveVoice";

type ActiveCall = NonNullable<ReturnType<typeof useMobileLiveVoice>>;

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

function CallWaveform({ call, target }: Pick<ActiveCall, "call" | "target">) {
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

/** What the call hears, always in one place, which also turns it off and on. */
function Microphone({ call, target, view }: ActiveCall) {
  const gt = useGT();
  const isMuted = view.microphoneMuted;
  const isLive = view.state === "active" && !view.reconnecting && !isMuted;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={gt`Microphone`}
      accessibilityState={{ checked: !isMuted, disabled: !canMuteMicrophone(view) }}
      disabled={!canMuteMicrophone(view)}
      className="size-11 shrink-0 items-center justify-center gap-0.5 rounded-full active:bg-subtle-strong"
      onPress={() => call.setMicrophoneMuted(!isMuted)}
    >
      <SymbolView
        name={isMuted ? "mic.slash" : "mic"}
        size={18}
        tintColorClassName={
          isMuted
            ? "accent-danger-foreground"
            : isLive
              ? "accent-primary-text"
              : "accent-icon-muted"
        }
        type="monochrome"
      />
      <View className="h-3.5 items-center justify-center">
        {isMuted ? (
          <AppText
            className="text-3xs font-t3-medium text-danger-foreground"
            maxFontSizeMultiplier={1}
            numberOfLines={1}
          >
            {gt({ context: "microphone state" })`Muted`}
          </AppText>
        ) : isLive ? (
          <CallWaveform call={call} target={target} />
        ) : null}
      </View>
    </Pressable>
  );
}

const subscribeNever = () => () => undefined;

function WorkingTime(props: ActiveCall) {
  const m = useMessages();
  const since = useMobileLiveVoiceWorkingSince(props);
  const now = useSyncExternalStore(
    useAppActive() && since !== undefined ? secondTick.subscribe : subscribeNever,
    secondTick.getSnapshot,
  );
  return since === undefined ? null : ` · ${formatWholeSecondsDuration(now - since, m)}`;
}

/** One line in every state, so that nothing beside it moves. */
function CallActivity(props: ActiveCall) {
  const gt = useGT();
  const activity = useMobileLiveVoiceActivity(props);
  const isMuted = useLiveVoiceRepliesMuted() && isStreamingCall(props.view);
  const status =
    activity === "speaking"
      ? isMuted
        ? gt({ context: "voice call status" })`Answering`
        : gt({ context: "voice call status" })`Speaking`
      : activity === "thinking"
        ? gt({ context: "voice call status" })`Working`
        : props.view.microphoneMuted
          ? gt({ context: "voice call status" })`Not listening`
          : gt({ context: "voice call status" })`Listening`;
  return (
    <AppText
      className={
        activity === "speaking"
          ? "text-sm font-t3-medium text-primary-text"
          : "text-sm font-t3-medium text-foreground"
      }
      style={{ fontVariant: ["tabular-nums"] }}
      numberOfLines={1}
    >
      {status}
      {activity === "thinking" ? <WorkingTime {...props} /> : null}
    </AppText>
  );
}

/** The name of the call's thread, which Android's notification shows too. */
function useCallThreadName({ call, target }: Pick<ActiveCall, "call" | "target">) {
  const gt = useGT();
  const { environmentId, threadId, title } = call.request;
  const isFirst = target.environmentId === environmentId && target.threadId === threadId;
  // This app can hear of a thread later than of the call's move there.
  const name =
    (useQuietThreadShell(target)?.title ?? (isFirst ? title : "")) || gt`Untitled thread`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android's notification of the call shows the thread's name
  useEffect(() => call.setThreadName(name), [call, name]);
  return name;
}

function LiveVoicePill({ active: { call, target, view } }: { readonly active: ActiveCall }) {
  const gt = useGT();
  const isMuted = useLiveVoiceRepliesMuted();
  const { top } = useSafeAreaInsets();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(target.environmentId));
  const account = providers?.find(({ instanceId }) => instanceId === view?.providerInstanceId);
  const title = useCallThreadName({ call, target });
  const status =
    view.state === "stopping"
      ? gt`Ending call`
      : view.state === "starting" || view.reconnecting
        ? gt`Connecting`
        : null;
  return (
    <View className="bg-background px-3 pb-1" style={{ paddingTop: top + 4 }}>
      <View className="flex-row items-center gap-2 rounded-full border border-border-subtle bg-subtle px-2">
        {view.state === "stopping" ? (
          <SymbolView name="phone" size={18} tintColorClassName="accent-icon" type="monochrome" />
        ) : (
          <Microphone call={call} target={target} view={view} />
        )}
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
        ) : null}
        <View className="min-w-0 flex-1">
          {status !== null ? (
            <AppText
              accessibilityLiveRegion="polite"
              className="text-sm font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {status}
            </AppText>
          ) : view.state === "active" ? (
            <CallActivity call={call} target={target} view={view} />
          ) : null}
          <AppText className="text-xs text-foreground-muted" numberOfLines={1}>
            {title}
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
