import { secondTick } from "@t3tools/client-runtime/clock";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAppActive } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { useQuietThreadShell } from "../../state/entities";
import {
  isStreamingCall,
  useLiveVoiceRepliesMuted,
  type useMobileLiveVoice,
  useMobileLiveVoiceActivity,
  useMobileLiveVoiceWorkingSince,
} from "./liveVoice";

export type ActiveCall = NonNullable<ReturnType<typeof useMobileLiveVoice>>;

export const isCallConnected = ({ view }: ActiveCall) =>
  view.state === "active" && !view.reconnecting;

/** Screen readers tell of the connection, and leave the turns of a call to its voices. */
export const callLiveRegion = (active: ActiveCall) => (isCallConnected(active) ? "none" : "polite");

export function useCallThreadName({ call, target }: Pick<ActiveCall, "call" | "target">) {
  const gt = useGT();
  const { environmentId, threadId, title } = call.request;
  const isFirst = target.environmentId === environmentId && target.threadId === threadId;
  // This app can hear of a thread later than of the call's move there.
  return (useQuietThreadShell(target)?.title ?? (isFirst ? title : "")) || gt`Untitled thread`;
}

/** Tells Android's notification the thread's name, whatever the app shows of the call. */
export function CallNotificationName({ call, target }: Pick<ActiveCall, "call" | "target">) {
  const name = useCallThreadName({ call, target });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android's notification of the call shows the thread's name
  useEffect(() => call.setThreadName(name), [call, name]);
  return null;
}

/** What is going on, in words. Null where the badge below says all of it. */
export function useCallStatus(active: ActiveCall) {
  const gt = useGT();
  const activity = useMobileLiveVoiceActivity(active);
  const isMuted = useLiveVoiceRepliesMuted() && isStreamingCall(active.view);
  const { state, reconnecting, microphoneMuted } = active.view;
  if (state === "stopping")
    return { words: gt({ context: "voice call status" })`Ending`, tone: "plain" } as const;
  if (state === "starting")
    return { words: gt({ context: "voice call status" })`Connecting`, tone: "plain" } as const;
  if (reconnecting)
    return { words: gt({ context: "voice call status" })`Reconnecting`, tone: "warning" } as const;
  if (state === "held")
    return { words: gt({ context: "voice call status" })`Paused`, tone: "plain" } as const;
  if (activity === "speaking")
    return {
      words: isMuted
        ? gt({ context: "voice call status" })`Answering`
        : gt({ context: "voice call status" })`Speaking`,
      tone: "accent",
    } as const;
  if (activity === "thinking")
    return {
      words: gt({ context: "voice call status" })`Working`,
      tone: "plain",
      isWorking: true,
    } as const;
  return {
    words: microphoneMuted ? null : gt({ context: "voice call status" })`Listening`,
    tone: "plain",
  } as const;
}

const subscribeNever = () => () => undefined;

/** Undefined where the server does not tell. */
function useWorkingFor(active: ActiveCall): number | undefined {
  const since = useMobileLiveVoiceWorkingSince(active);
  const now = useSyncExternalStore(
    useAppActive() && since !== undefined ? secondTick.subscribe : subscribeNever,
    secondTick.getSnapshot,
  );
  return since === undefined ? undefined : now - since;
}

function WorkingTime(props: ActiveCall) {
  const m = useMessages();
  const duration = useWorkingFor(props);
  return duration === undefined ? null : ` · ${formatWholeSecondsDuration(duration, m)}`;
}

export function CallStatusText(props: {
  readonly active: ActiveCall;
  readonly status: ReturnType<typeof useCallStatus>;
  readonly className: string;
}) {
  const { words, tone } = props.status;
  if (words === null) return null;
  return (
    <AppText
      className={cn(
        "font-t3-medium",
        tone === "accent"
          ? "text-primary-text"
          : tone === "warning"
            ? "text-warning-foreground"
            : "text-foreground",
        props.className,
      )}
      style={{ fontVariant: ["tabular-nums"] }}
      adjustsFontSizeToFit
      minimumFontScale={0.6}
      numberOfLines={1}
    >
      {words}
      {"isWorking" in props.status ? <WorkingTime {...props.active} /> : null}
    </AppText>
  );
}

/** From when on work needs words where there is little room for them. */
const LONG_WORK_MS = 10_000;

function LongWork(props: Parameters<typeof CallStatusText>[0]) {
  const duration = useWorkingFor(props.active) ?? 0;
  return duration < LONG_WORK_MS ? null : <CallStatusText {...props} />;
}

/** Only what the call's buttons cannot show: a call that is not on, and work that takes long. */
export function CallStatusExceptions(props: Parameters<typeof CallStatusText>[0]) {
  if ("isWorking" in props.status) return <LongWork {...props} />;
  if (isCallConnected(props.active)) return null;
  const { state, microphoneMuted } = props.active.view;
  return (
    <View className="flex-row items-center gap-1">
      {/* Resume has the place of the button that shows it. */}
      {state === "held" && microphoneMuted ? (
        <SymbolView name="mic.slash" size={13} tintColorClassName="accent-icon" type="monochrome" />
      ) : null}
      <View className="min-w-0 shrink">
        <CallStatusText {...props} />
      </View>
    </View>
  );
}

/** Says in every view that the other side hears nothing. */
export function MutedBadge() {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-1 rounded-full bg-foreground px-2 py-0.5">
      <SymbolView name="mic.slash" size={13} tintColorClassName="accent-screen" type="monochrome" />
      <AppText className="text-xs font-t3-semibold text-screen" numberOfLines={1}>
        {gt({ context: "microphone state" })`Muted`}
      </AppText>
    </View>
  );
}
