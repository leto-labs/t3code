import type { LiveVoiceCallView, LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { MicIcon, PauseIcon, PhoneIcon, PhoneOffIcon } from "lucide-react";
import { useGT } from "gt-react";
import { memo, useEffect, type ReactNode } from "react";

import { liveVoiceCalls, startLiveVoiceCall } from "../../state/liveVoice";
import { cn } from "~/lib/utils";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { VOICE_LEVEL_PILL_METER } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import { VoiceLevelPill } from "./VoiceLevelPill";

function VoiceButton(props: {
  readonly label: string;
  /** Said under the label, in the tooltip only. */
  readonly hint?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={props.variant ?? "ghost"}
          size={props.size ?? "icon-sm"}
          aria-label={props.label}
          disabled={props.disabled}
          onPointerDown={(event) => event.preventDefault()}
          onClick={props.onClick}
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
  /** Launches a draft's thread the way its first message would. */
  readonly onEnsureThread: (() => Promise<void>) | undefined;
}

/** Starts a call. It sits beside the dictation mic and looks like it. */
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
      label={props.unavailableReason ?? gt`Start call`}
      {...(props.unavailableReason === null ? { hint: gt`Handoffs use composer settings` } : {})}
      disabled={props.unavailableReason !== null}
      onClick={startCall}
    >
      <PhoneIcon />
    </VoiceButton>
  );
});

/** Keeps a call's next handoff on the run settings the composer shows. */
export function useLiveVoiceHandoffConfig(
  target: LiveVoiceTarget | null,
  config: LiveVoiceHandoffConfig,
): void {
  const environmentId = target?.environmentId;
  const threadId = target?.threadId;
  const configKey = JSON.stringify(config);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sends composer run settings to the server for the next handoff.
  useEffect(() => {
    if (environmentId === undefined || threadId === undefined) return;
    liveVoiceCalls.configure(
      { environmentId, threadId },
      JSON.parse(configKey) as LiveVoiceHandoffConfig,
    );
  }, [environmentId, threadId, configKey]);
}

/** Draws outside React, so the microphone's levels never re-render the composer. */
function CallLevel({ target }: { readonly target: LiveVoiceTarget }) {
  return (
    <VoiceLevelLine
      subscribe={(listener) => liveVoiceCalls.subscribeLevel(target, listener)}
      history={liveVoiceCalls.getLevels(target)}
      fadeEdges="symmetric"
      className={cn(VOICE_LEVEL_PILL_METER, "-ms-2 w-32")}
    />
  );
}

/** A call's state, in the capsule dictation uses. Its controls sit in the composer. */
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
  const held = !connecting && call.state === "held";
  const pill = (
    <VoiceLevelPill
      role="group"
      aria-label={gt`Voice call`}
      className="pointer-events-auto max-w-full gap-1.5 px-3"
    >
      {connecting ? (
        <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
      ) : held ? (
        <PauseIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      ) : (
        <CallLevel target={target} />
      )}
      {connecting || held ? (
        <span
          role="status"
          className={cn(
            "truncate text-sm",
            held ? "font-medium text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {connecting ? gt({ context: "voice call status" })`Connecting` : gt`On hold`}
        </span>
      ) : null}
    </VoiceLevelPill>
  );
  return account === null ? (
    pill
  ) : (
    <SharedTooltipTrigger render={pill} label={gt`Calling on ${{ account }}`} />
  );
}

/** Hold or Resume, and End, where dictation has its Stop. */
export function LiveVoiceCallControls(props: {
  readonly target: LiveVoiceTarget;
  readonly call: LiveVoiceCallView;
}) {
  const gt = useGT();
  const { target, call } = props;
  return (
    <>
      {call.state === "held" ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="secondary"
              size="sm-pill"
              aria-label={gt`Resume call`}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => liveVoiceCalls.setHeld(target, false)}
              className="shrink-0"
            />
          }
          label={gt`Turns your microphone and speaker back on`}
        >
          <MicIcon aria-hidden />
          {gt({ context: "verb, resumes a voice call on hold" })`Resume`}
        </SharedTooltipTrigger>
      ) : call.state === "active" ? (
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
