import { secondTick } from "@t3tools/client-runtime/clock";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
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

/** What is going on, in words. Null where the badges below say all of it. */
export function useCallStatus(active: ActiveCall) {
  const gt = useGT();
  const activity = useMobileLiveVoiceActivity(active);
  const isMuted = useLiveVoiceRepliesMuted() && isStreamingCall(active.view);
  const { state, reconnecting, microphoneMuted } = active.view;
  if (state === "stopping") return { words: gt`Ending call`, tone: "plain" } as const;
  if (state === "starting") return { words: gt`Connecting`, tone: "plain" } as const;
  if (reconnecting) return { words: gt`Reconnecting`, tone: "warning" } as const;
  if (state === "held") return { words: null, tone: "plain" } as const;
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

function WorkingTime(props: ActiveCall) {
  const m = useMessages();
  const since = useMobileLiveVoiceWorkingSince(props);
  const now = useSyncExternalStore(
    useAppActive() && since !== undefined ? secondTick.subscribe : subscribeNever,
    secondTick.getSnapshot,
  );
  return since === undefined ? null : ` · ${formatWholeSecondsDuration(now - since, m)}`;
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
      numberOfLines={1}
    >
      {words}
      {"isWorking" in props.status ? <WorkingTime {...props.active} /> : null}
    </AppText>
  );
}

function CallBadge(props: { readonly icon: AppSymbolName; readonly label: string }) {
  return (
    <View className="flex-row items-center gap-1 rounded-full bg-foreground px-2 py-0.5">
      <SymbolView
        name={props.icon}
        size={13}
        tintColorClassName="accent-screen"
        type="monochrome"
      />
      <AppText className="text-xs font-t3-semibold text-screen" numberOfLines={1}>
        {props.label}
      </AppText>
    </View>
  );
}

/** Says in every view that the other side hears nothing. */
export function CallBadges({ view }: Pick<ActiveCall, "view">) {
  const gt = useGT();
  return (
    <>
      {view.state === "held" ? <CallBadge icon="pause.fill" label={gt`On hold`} /> : null}
      {view.microphoneMuted ? (
        <CallBadge icon="mic.slash" label={gt({ context: "microphone state" })`Muted`} />
      ) : null}
    </>
  );
}
