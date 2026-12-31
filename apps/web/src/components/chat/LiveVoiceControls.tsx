import type { LiveVoiceCallView, LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import {
  CaptionsIcon,
  EarIcon,
  EarOffIcon,
  EllipsisIcon,
  MicIcon,
  MicOffIcon,
  PauseIcon,
  PhoneIcon,
  PhoneOffIcon,
  PlayIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { memo, useEffect, type ReactNode } from "react";

import {
  liveVoiceCalls,
  startLiveVoiceCall,
  useLiveVoiceActivity,
  useLiveVoiceRepliesMuted,
  useLiveVoiceWorkingSince,
} from "../../state/liveVoice";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { useLargeLiveVoiceCaptions } from "./LiveVoiceCaptions";
import { VOICE_LEVEL_PILL_METER } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import "./LiveVoiceControls.css";
import { VoiceLevelPill } from "./VoiceLevelPill";

function VoiceButton(props: {
  readonly label: string;
  /** Said under the label, in the tooltip only. */
  readonly hint?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  /** Dims the button and says why in its tooltip, which a natively disabled one never opens. */
  readonly unavailableReason?: string | null;
  /** Only for a button that stays on until it is pressed again. */
  readonly pressed?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const unavailableReason = props.unavailableReason ?? undefined;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={props.variant ?? "ghost"}
          size={props.size ?? "icon-sm"}
          aria-label={props.label}
          aria-description={unavailableReason}
          disabled={props.disabled}
          aria-disabled={unavailableReason !== undefined || undefined}
          aria-pressed={props.pressed}
          data-pressed={props.pressed ? "" : undefined}
          onPointerDown={(event) => event.preventDefault()}
          onClick={unavailableReason === undefined ? props.onClick : undefined}
          className="shrink-0"
        />
      }
      label={
        <>
          <div>{props.label}</div>
          {props.hint === undefined ? null : <div>{props.hint}</div>}
        </>
      }
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}

export interface LiveVoiceStartButtonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  /** The composer's current run settings, for the call's first handoff. */
  readonly handoffConfig: LiveVoiceHandoffConfig;
  /** Null when a call can start. */
  readonly unavailableReason: string | null;
  /** Only the symbol, where the word does not fit. */
  readonly compact: boolean;
  /** Launches a draft's thread the way its first message would. */
  readonly onEnsureThread: (() => Promise<void>) | undefined;
}

/** Starts a call. A pill with its name tells it from the bare dictation mic beside it. */
export const LiveVoiceStartButton = memo(function LiveVoiceStartButton(
  props: LiveVoiceStartButtonProps,
) {
  const gt = useGT();
  const startCall = () => {
    if (props.threadId === null) return;
    startLiveVoiceCall({
      environmentId: props.environmentId,
      threadId: props.threadId,
      handoffConfig: props.handoffConfig,
      ...(props.onEnsureThread === undefined ? {} : { ensureThread: props.onEnsureThread }),
    });
  };
  return (
    <VoiceButton
      label={gt`Start call`}
      hint={props.unavailableReason ?? gt`Handoffs use composer settings`}
      variant="secondary"
      size={props.compact ? "icon-sm-pill" : "sm-pill"}
      unavailableReason={props.unavailableReason}
      onClick={startCall}
    >
      {/* As bright as the mic's symbol. */}
      <PhoneIcon className="text-muted-foreground" />
      {props.compact ? null : gt({ context: "verb, starts a voice call" })`Call`}
    </VoiceButton>
  );
});

/** Keeps a call's next handoff on the run settings the composer shows. */
export function useLiveVoiceHandoffConfig(
  target: LiveVoiceTarget | null,
  config: LiveVoiceHandoffConfig,
  /** The same with the permission mode that the composer shows, for streaming calls. */
  shown: LiveVoiceHandoffConfig,
): void {
  const environmentId = target?.environmentId;
  const threadId = target?.threadId;
  const configKey = JSON.stringify([config, shown]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sends composer run settings to the server for the next handoff.
  useEffect(() => {
    if (environmentId === undefined || threadId === undefined) return;
    const [picked, compatible] = JSON.parse(configKey) as LiveVoiceHandoffConfig[];
    return liveVoiceCalls.configure({ environmentId, threadId }, picked!, compatible);
  }, [environmentId, threadId, configKey]);
}

/** Draws outside React, so the microphone's levels never re-render the composer. */
function CallLevel({ target }: { readonly target: LiveVoiceTarget }) {
  return (
    <VoiceLevelLine
      subscribe={(listener) => liveVoiceCalls.subscribeLevel(target, listener)}
      history={liveVoiceCalls.getLevels(target)}
      fadeEdges="symmetric"
      className={cn(VOICE_LEVEL_PILL_METER, "min-w-0 flex-1")}
    />
  );
}

/** Codex makes the voice of the other calls, and nothing here can keep it from doing so. */
const isStreaming = (call: LiveVoiceCallView) => call.takesText === false;

/**
 * Always there while the call is live, and as wide in both states. Below a Stage on a phone, only the
 * button beside the capsule has room to show it.
 */
function MicrophoneState(props: { readonly target: LiveVoiceTarget; readonly isMuted: boolean }) {
  const gt = useGT();
  return (
    <span className="flex w-24 shrink-0 items-center gap-2 in-data-live-voice-dock:max-sm:hidden">
      {props.isMuted ? (
        <>
          <MicOffIcon aria-hidden className="size-4 shrink-0 text-destructive-foreground" />
          <span className="truncate text-sm font-medium text-destructive-foreground">
            {gt({ context: "microphone state" })`Muted`}
          </span>
        </>
      ) : (
        <>
          <MicIcon aria-hidden className="size-4 shrink-0 text-primary" />
          <span className="sr-only">{gt`Microphone on`}</span>
          <CallLevel target={props.target} />
        </>
      )}
    </span>
  );
}

/** Written outside React, once a second. */
function WorkingTime({ target }: { readonly target: LiveVoiceTarget }) {
  const m = useMessages();
  const since = useLiveVoiceWorkingSince(target);
  if (since === undefined) return null;
  return (
    <span className="tabular-nums">
      {" · "}
      <span ref={tickTextContent((now) => formatWholeSecondsDuration(now - since, m), true)} />
    </span>
  );
}

/** One width for all of them, so the capsule keeps its size through a turn. */
function CallActivity(props: {
  readonly target: LiveVoiceTarget;
  readonly call: LiveVoiceCallView;
}) {
  const gt = useGT();
  const { call, target } = props;
  const activity = useLiveVoiceActivity(target);
  const isMuted = useLiveVoiceRepliesMuted()[0] && isStreaming(call);
  const SpeakingIcon = isMuted ? VolumeXIcon : Volume2Icon;
  const ListeningIcon = call.microphoneMuted ? EarOffIcon : EarIcon;
  const Icon =
    activity === "speaking" ? SpeakingIcon : activity === "thinking" ? EllipsisIcon : ListeningIcon;
  return (
    <span
      data-live-voice-activity={activity}
      className="flex w-38 min-w-0 items-center gap-2 in-data-live-voice-dock:max-sm:w-26"
    >
      <Icon
        aria-hidden
        className={cn(
          "size-4 shrink-0 in-data-live-voice-dock:max-sm:hidden",
          activity === "speaking" ? "text-primary" : "text-muted-foreground",
        )}
      />
      <span
        className={cn(
          "truncate text-sm",
          activity === "speaking"
            ? "font-medium"
            : activity === "thinking"
              ? "text-foreground/80"
              : "text-muted-foreground",
        )}
      >
        {activity === "thinking" ? (
          <>
            {gt({ context: "voice call status" })`Working`}
            <WorkingTime target={target} />
          </>
        ) : activity === "speaking" ? (
          isMuted ? (
            gt({ context: "voice call status" })`Answering`
          ) : (
            gt({ context: "voice call status" })`Speaking`
          )
        ) : call.microphoneMuted ? (
          gt({ context: "voice call status" })`Not listening`
        ) : (
          gt({ context: "voice call status" })`Listening`
        )}
      </span>
    </span>
  );
}

/** The held capsule itself resumes the call. */
export function LiveVoicePill(props: {
  readonly target: LiveVoiceTarget;
  readonly call: LiveVoiceCallView;
  /** The name of the Codex account the call runs on, once the server has chosen it. */
  readonly account: string | null;
}) {
  const gt = useGT();
  const { target, call, account } = props;
  if (call.state === "stopping") return null;
  const connecting = call.state === "starting" || call.reconnecting;
  const held = call.state === "held";
  const holdStatus = held ? (
    <>
      {gt`On hold`}
      {connecting ? <> · {gt({ context: "voice call status" })`Connecting`}</> : null}
    </>
  ) : null;
  const announcement = (
    <span className="sr-only" role="status">
      {holdStatus ?? (call.microphoneMuted ? gt`Microphone muted` : null)}
    </span>
  );
  if (held) {
    return (
      <>
        {announcement}
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="secondary"
              size="sm-pill"
              aria-label={gt`Resume call`}
              aria-description={gt`On hold`}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => liveVoiceCalls.setHeld(target, false)}
              className="pointer-events-auto shrink-0"
            />
          }
          label={
            <>
              <div>{gt({ context: "verb, resumes a voice call on hold" })`Resume`}</div>
              <div>{gt`Turns your microphone and speaker back on`}</div>
              {account === null ? null : <div>{gt`Calling on ${{ account }}`}</div>}
            </>
          }
        >
          {connecting ? <Spinner aria-hidden size="sm" tone="muted" /> : <PlayIcon aria-hidden />}
          {holdStatus}
        </SharedTooltipTrigger>
      </>
    );
  }
  const pill = (
    <VoiceLevelPill
      role="group"
      aria-label={gt`Voice call`}
      className="pointer-events-auto max-w-full min-w-0 gap-1.5 px-3"
    >
      {connecting && !call.microphoneMuted ? null : (
        <>
          <MicrophoneState target={target} isMuted={call.microphoneMuted} />
          <span
            aria-hidden
            className="mx-0.5 h-3.5 w-px shrink-0 bg-border in-data-live-voice-dock:max-sm:hidden"
          />
        </>
      )}
      {connecting ? (
        <>
          <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
          <span role="status" className="truncate text-sm text-muted-foreground">
            {gt({ context: "voice call status" })`Connecting`}
          </span>
        </>
      ) : (
        <CallActivity target={target} call={call} />
      )}
    </VoiceLevelPill>
  );
  return (
    <>
      {announcement}
      {account === null ? (
        pill
      ) : (
        <SharedTooltipTrigger render={pill} label={gt`Calling on ${{ account }}`} />
      )}
    </>
  );
}

/**
 * For a finger a button reaches 44 px, whatever its size. Nearer to each other, End would get taps
 * that were meant for Hold.
 */
export const LIVE_VOICE_TOUCH_GAP = "pointer-coarse:gap-3 pointer-coarse:sm:gap-4";

/** Only for where the Stage hides the chat, which has no captions. */
export function LargeCaptionsButton() {
  const gt = useGT();
  const [isLarge, setLarge] = useLargeLiveVoiceCaptions();
  return (
    <VoiceButton label={gt`Large captions`} pressed={isLarge} onClick={() => setLarge(!isLarge)}>
      <CaptionsIcon />
    </VoiceButton>
  );
}

/** Hold and End, where dictation has its Stop, and what to mute: the user, or a streaming call. */
export function LiveVoiceCallControls(props: {
  readonly target: LiveVoiceTarget;
  readonly call: LiveVoiceCallView;
}) {
  const gt = useGT();
  const [isMuted, setMuted] = useLiveVoiceRepliesMuted();
  const { target, call } = props;
  return (
    <>
      <VoiceButton
        label={gt`Mute microphone`}
        hint={gt`The call goes on without hearing you, also after a hold.`}
        pressed={call.microphoneMuted}
        disabled={call.state === "stopping"}
        onClick={() => liveVoiceCalls.setMicrophoneMuted(target, !call.microphoneMuted)}
      >
        {call.microphoneMuted ? (
          <MicOffIcon className="text-destructive-foreground" />
        ) : (
          <MicIcon />
        )}
      </VoiceButton>
      {isStreaming(call) ? (
        <VoiceButton
          label={gt`Mute replies`}
          hint={gt`Read the answers instead of hearing them. The call still hears you.`}
          pressed={isMuted}
          onClick={() => setMuted(!isMuted)}
        >
          {isMuted ? <VolumeXIcon /> : <Volume2Icon />}
        </VoiceButton>
      ) : null}
      {call.state === "active" ? (
        <VoiceButton
          label={gt`Hold call`}
          hint={gt`Mutes your microphone and speaker`}
          onClick={() => liveVoiceCalls.setHeld(target, true)}
        >
          <PauseIcon />
        </VoiceButton>
      ) : null}
      <VoiceButton
        label={gt`End call`}
        variant="destructive"
        size="icon-sm-pill"
        disabled={call.state === "stopping"}
        onClick={() => void liveVoiceCalls.stop(target)}
      >
        <PhoneOffIcon />
      </VoiceButton>
    </>
  );
}
