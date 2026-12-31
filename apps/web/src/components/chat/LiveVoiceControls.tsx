import type { LiveVoiceCallView, LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EllipsisIcon,
  KeyboardIcon,
  KeyboardOffIcon,
  MicIcon,
  MicOffIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PauseIcon,
  PhoneIcon,
  PhoneOffIcon,
  PlayIcon,
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import {
  liveVoiceCalls,
  setCallPillHidden,
  startLiveVoiceCall,
  useCallPillHidden,
  useLiveVoiceActivity,
  useLiveVoiceRepliesMuted,
  useLiveVoiceWorkingSince,
} from "../../state/liveVoice";
import { tickTextContent } from "~/lib/tickTextContent";
import { cn } from "~/lib/utils";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { LiveVoiceCaptionsButton, LiveVoiceCaptionsSubmenu } from "./LiveVoiceCaptions";
import { VOICE_LEVEL_PILL_METER } from "./VoiceInputPill";
import { VoiceLevelLine } from "./VoiceLevelLine";
import "./LiveVoiceControls.css";
import { VoiceLevelPill } from "./VoiceLevelPill";

function VoiceButton(props: {
  readonly label: string;
  /** Said under the label, in the tooltip only. */
  readonly hint?: string | undefined;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean | undefined;
  /** Dims the button and says why in its tooltip, which a natively disabled one never opens. */
  readonly unavailableReason?: string | null;
  /** Only for a button that stays on until it is pressed again. */
  readonly pressed?: boolean | undefined;
  readonly className?: string | undefined;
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
          size={props.size ?? "icon-xs"}
          aria-label={props.label}
          aria-description={unavailableReason}
          disabled={props.disabled}
          aria-disabled={unavailableReason !== undefined || undefined}
          aria-pressed={props.pressed}
          data-pressed={props.pressed ? "" : undefined}
          onPointerDown={(event) => event.preventDefault()}
          onClick={unavailableReason === undefined ? props.onClick : undefined}
          className={cn("shrink-0", props.className)}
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

/** Codex makes the voice of the other calls, and nothing here can keep it from doing so. */
const isStreaming = (call: LiveVoiceCallView) => call.takesText === false;

interface CallProps {
  readonly target: LiveVoiceTarget;
  readonly call: LiveVoiceCallView;
}

/** What the pill can put out of view, and bring back. Its button stays where it is while it cannot. */
export interface LiveVoicePillToggle {
  readonly isHidden: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}

/** One button for the microphone's state, its level and Mute. */
function MicrophoneButton({ target, call }: CallProps) {
  const gt = useGT();
  const isMuted = call.microphoneMuted;
  const isHeld = call.state === "held";
  return (
    <VoiceButton
      label={gt`Mute microphone`}
      hint={gt`The call goes on without hearing you, also after a hold.`}
      pressed={isMuted}
      size={isHeld ? "icon-xs" : "xs"}
      className={isHeld ? undefined : "min-w-0 flex-1"}
      onClick={() => liveVoiceCalls.setMicrophoneMuted(target, !isMuted)}
    >
      {isMuted ? <MicOffIcon className="text-destructive-foreground" /> : <MicIcon />}
      {isHeld ? null : isMuted ? (
        <span className="truncate text-destructive-foreground">
          {gt({ context: "microphone state" })`Muted`}
        </span>
      ) : (
        // Draws outside React, so the microphone's levels never re-render the composer.
        <VoiceLevelLine
          subscribe={(listener) => liveVoiceCalls.subscribeLevel(target, listener)}
          history={liveVoiceCalls.getLevels(target)}
          fadeEdges="symmetric"
          // Without a width of its own, or its bitmap would push the pill apart.
          className={cn(VOICE_LEVEL_PILL_METER, "h-4 w-0 min-w-5 flex-1")}
        />
      )}
    </VoiceButton>
  );
}

/** Written outside React, once a second. */
function WorkingTime({ target }: { readonly target: LiveVoiceTarget }) {
  const m = useMessages();
  const since = useLiveVoiceWorkingSince(target);
  if (since === undefined) return null;
  return (
    <>
      {" · "}
      <span ref={tickTextContent((now) => formatWholeSecondsDuration(now - since, m), true)} />
    </>
  );
}

/** In the hues the thread list has for a thread that works, and for one with something to say. */
const ACTIVITY_DOT = {
  listening: "bg-muted-foreground/60",
  thinking: "bg-sky-500 dark:bg-sky-300/80",
  speaking: "bg-emerald-500 dark:bg-emerald-300/90",
} as const;

function CallActivity({ target, call }: CallProps) {
  const gt = useGT();
  const activity = useLiveVoiceActivity(target);
  const isMuted = useLiveVoiceRepliesMuted()[0] && isStreaming(call);
  if (call.state === "starting" || call.reconnecting)
    return (
      <>
        <Spinner aria-hidden size="xs" tone="muted" className="shrink-0" />
        <span role="status" className="truncate">
          {gt({ context: "voice call status" })`Connecting`}
        </span>
      </>
    );
  return (
    <>
      <span
        aria-hidden
        data-live-voice-activity={activity}
        className={cn("size-1.5 shrink-0 rounded-full", ACTIVITY_DOT[activity])}
      />
      <span className="truncate">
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
    </>
  );
}

/**
 * As wide as its longest state, in every language, so that nothing in the pill moves through a call.
 * The level takes what a shorter state leaves.
 */
function CallState(props: CallProps & { readonly account: string | null }) {
  const gt = useGT();
  const m = useMessages();
  const { target, call, account } = props;
  const working = gt({ context: "voice call status" })`Working`;
  const states = [
    `${working} · ${formatWholeSecondsDuration(59_000, m)}`,
    gt({ context: "voice call status" })`Listening`,
    gt({ context: "voice call status" })`Not listening`,
    gt({ context: "voice call status" })`Speaking`,
    gt({ context: "voice call status" })`Answering`,
    gt({ context: "voice call status" })`Connecting`,
  ];
  const accountLabel = account === null ? null : gt`Calling on ${{ account }}`;
  const status = (
    <span className="flex min-w-0 items-center gap-1.5 px-1 text-sm text-foreground/70 tabular-nums sm:text-xs">
      <CallActivity target={target} call={call} />
    </span>
  );
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] items-center">
      {states.map((state) => (
        <span
          key={state}
          aria-hidden
          data-state={state}
          className="invisible col-start-1 row-start-1 h-0 overflow-hidden ps-32 text-sm whitespace-nowrap tabular-nums before:content-[attr(data-state)] pointer-coarse:ps-38 sm:text-xs"
        />
      ))}
      <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-0.5">
        <MicrophoneButton target={target} call={call} />
        {call.state === "held" ? (
          <ResumeButton target={target} call={call} accountLabel={accountLabel} />
        ) : (
          <>
            {accountLabel === null ? (
              status
            ) : (
              <SharedTooltipTrigger render={status} label={accountLabel} />
            )}
            <div className={cn("flex", TOUCH_GAP_BEFORE)}>
              <VoiceButton
                label={gt`Hold call`}
                hint={gt`Mutes your microphone and speaker`}
                disabled={call.state !== "active"}
                onClick={() => liveVoiceCalls.setHeld(target, true)}
              >
                <PauseIcon />
              </VoiceButton>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Says that the call is held, and resumes it. */
function ResumeButton(props: CallProps & { readonly accountLabel: string | null }) {
  const gt = useGT();
  const { target, call, accountLabel } = props;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="warning-outline"
          size="xs"
          aria-label={gt`Resume call`}
          aria-description={gt`On hold`}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => liveVoiceCalls.setHeld(target, false)}
          className="min-w-0 flex-1"
        />
      }
      label={
        <>
          <div>{gt({ context: "verb, resumes a voice call on hold" })`Resume`}</div>
          <div>{gt`Turns your microphone and speaker back on`}</div>
          {accountLabel === null ? null : <div>{accountLabel}</div>}
        </>
      }
    >
      {call.reconnecting ? <Spinner aria-hidden size="xs" tone="muted" /> : <PlayIcon />}
      <span className="truncate text-foreground">
        {gt`On hold`}
        {call.reconnecting ? <> · {gt({ context: "voice call status" })`Connecting`}</> : null}
      </span>
    </SharedTooltipTrigger>
  );
}

/** For a finger a button reaches 44 px, whatever its size. Nearer to each other, they would overlap. */
const TOUCH_GAP = "gap-0.5 pointer-coarse:gap-4 pointer-coarse:sm:gap-5";
const TOUCH_GAP_BEFORE = "pointer-coarse:ms-3.5 pointer-coarse:sm:ms-4.5";

interface SecondaryControl {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  /** Only for one that is on or off. */
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly icon: ReactNode;
  readonly onClick: () => void;
}

/** What a narrow pill keeps in its menu. All of them have one place, wherever the pill is. */
function useSecondaryControls({
  call,
  chat,
  composer,
}: LiveVoicePillProps): ReadonlyArray<SecondaryControl | "captions"> {
  const gt = useGT();
  const [isMuted, setMuted] = useLiveVoiceRepliesMuted();
  return [
    ...(isStreaming(call)
      ? [
          {
            key: "replies",
            label: gt`Mute replies`,
            hint: gt`Read the answers instead of hearing them. The call still hears you.`,
            pressed: isMuted,
            icon: isMuted ? <VolumeXIcon /> : <Volume2Icon />,
            onClick: () => setMuted(!isMuted),
          },
        ]
      : []),
    // Only the Stage has captions, and only the chat has a composer.
    chat.isHidden
      ? "captions"
      : {
          key: "composer",
          label: composer.isHidden ? gt`Show composer` : gt`Hide composer`,
          disabled: composer.disabled,
          icon: composer.isHidden ? <KeyboardOffIcon /> : <KeyboardIcon />,
          onClick: composer.onToggle,
        },
    {
      key: "chat",
      label: chat.isHidden ? gt`Show chat` : gt`Hide chat`,
      disabled: chat.disabled,
      icon: chat.isHidden ? <PanelLeftOpenIcon /> : <PanelLeftCloseIcon />,
      onClick: chat.onToggle,
    },
  ];
}

interface LiveVoicePillProps extends CallProps {
  /** The name of the Codex account the call runs on, once the server has chosen it. */
  readonly account: string | null;
  readonly chat: LiveVoicePillToggle;
  readonly composer: LiveVoicePillToggle;
  /** An approval or a question is open, which brings the pill back. */
  readonly awaitsUser: boolean;
  readonly toggleShortcutLabel: string | null;
}

const LINGER_MS = 600;

/**
 * What is left of a pill that was put away, so that nobody has to wonder whether they are heard. The
 * pill shows around it while the mouse is there, and the mark's own place stays the mark's.
 */
function PutAway(props: {
  readonly call: LiveVoiceCallView;
  readonly onBringBack: () => void;
  /** The pill. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { call } = props;
  const [isPeeking, setPeeking] = useState(false);
  const leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
  const { icon, state } =
    call.state === "starting"
      ? {
          icon: <Spinner aria-hidden size="xs" tone="muted" />,
          state: gt({ context: "voice call status" })`Connecting`,
        }
      : call.state === "held"
        ? { icon: <PauseIcon className="text-warning-foreground" />, state: gt`On hold` }
        : call.microphoneMuted
          ? {
              icon: <MicOffIcon className="text-destructive-foreground" />,
              state: gt`Microphone muted`,
            }
          : { icon: <MicIcon />, state: gt`Microphone on` };
  return (
    <div
      data-live-voice-away
      className="relative flex h-8 items-end sm:h-7"
      onPointerEnter={({ pointerType }) => {
        if (pointerType !== "mouse") return;
        clearTimeout(leaving.current);
        // At once, for a click that follows to reach what is under the zone.
        flushSync(() => setPeeking(true));
      }}
      onPointerLeave={() => {
        clearTimeout(leaving.current);
        leaving.current = setTimeout(() => setPeeking(false), LINGER_MS);
      }}
    >
      {/* Only sees the mouse come. */}
      <div
        className={cn(
          "absolute inset-y-0 left-1/2 -ms-12 w-24 pointer-coarse:hidden",
          isPeeking ? "pointer-events-none" : "pointer-events-auto",
        )}
      />
      <div
        className={cn(
          "absolute bottom-0 left-1/2 -ms-[50cqw] flex w-[100cqw] justify-center transition-[visibility,opacity]",
          isPeeking
            ? "visible opacity-100 delay-150 duration-0"
            : "invisible opacity-0 duration-150",
        )}
      >
        {props.children}
      </div>
      <VoiceLevelPill
        className={cn(
          "pointer-events-auto relative h-auto px-0",
          isPeeking
            ? "opacity-0 delay-150"
            : call.state === "held" || call.microphoneMuted
              ? "opacity-100"
              : "opacity-60",
        )}
      >
        <Button
          type="button"
          variant="ghost"
          size="xs-pill"
          aria-label={gt`Show call controls`}
          aria-description={state}
          onClick={props.onBringBack}
          className="w-7 sm:h-6"
        >
          {icon}
        </Button>
      </VoiceLevelPill>
    </div>
  );
}

/** A file that is scrolled to its end stays there when the pill comes, with the room for it below. */
export function keepEndsInView(dock: HTMLElement | null) {
  const views = dock
    ?.closest("[data-preview-panel-mode]")
    ?.querySelectorAll<HTMLElement>(
      "[data-stage-last-row] :is(.file-preview-virtualizer, .diff-render-surface)",
    );
  for (const view of views ?? []) {
    const left = view.scrollHeight - view.clientHeight - view.scrollTop;
    // Padding is a little more than what the pill covers.
    const room = 2 * Number.parseFloat(getComputedStyle(view).scrollPaddingBottom);
    if (view.scrollTop > 0 && left < room) view.scrollTop = view.scrollHeight;
  }
}

/** The pill is a child of the composer, which unfolds on a phone for the focus of any other. */
const NOT_THE_MESSAGE_BOX = { "data-chat-composer-collapsed-controls": "true" };

/** All there is to see and do about a call, above the composer or over the end of the Stage. */
export function LiveVoicePill(props: LiveVoicePillProps) {
  const gt = useGT();
  const { target, call, account } = props;
  const secondary = useSecondaryControls(props);
  const isComposerAway = !props.chat.isHidden && props.composer.isHidden;
  // Neither a lost connection nor a question may go unseen.
  const mustShow = props.awaitsUser || call.reconnecting;
  const isAway = useCallPillHidden(target) && !mustShow;
  const root = useRef<HTMLDivElement>(null);
  if (call.state === "stopping") return null;
  const putAway = {
    label: isAway ? gt`Show call controls` : gt`Hide call controls`,
    icon: isAway ? <ChevronUpIcon /> : <ChevronDownIcon />,
    disabled: mustShow,
    onClick: (isInMenu = false) => {
      const focused = root.current?.ownerDocument.activeElement ?? null;
      // It would go to the message box with the button that has it, and open a phone's keyboard.
      if (isInMenu || root.current?.contains(focused)) root.current?.focus({ preventScroll: true });
      setCallPillHidden(target, !isAway);
    },
  };
  const pill = (
    <VoiceLevelPill
      role="group"
      aria-label={gt`Voice call`}
      // The focus of a hidden composer comes here, or it would go to Mute, for Space to press.
      {...(isComposerAway ? { "data-workspace-focus-default": true, tabIndex: -1 } : {})}
      className={cn(
        "pointer-events-auto max-w-full min-w-0 p-0.5 outline-none [--control-radius:999px] sm:h-7",
        TOUCH_GAP,
      )}
    >
      <CallState target={target} call={call} account={account} />
      <div
        className={cn(
          "hidden items-center @sm/call:flex pointer-coarse:@max-lg/call:hidden",
          TOUCH_GAP,
        )}
      >
        {secondary.map((control) =>
          control === "captions" ? (
            <LiveVoiceCaptionsButton key={control} />
          ) : (
            <VoiceButton
              key={control.key}
              label={control.label}
              hint={control.hint}
              pressed={control.pressed}
              disabled={control.disabled}
              onClick={control.onClick}
            >
              {control.icon}
            </VoiceButton>
          ),
        )}
      </div>
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`More call controls`}
              className="shrink-0 @sm/call:hidden pointer-coarse:@max-lg/call:inline-flex"
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup side="top" align="end" {...NOT_THE_MESSAGE_BOX}>
          {secondary.map((control) =>
            control === "captions" ? (
              <LiveVoiceCaptionsSubmenu key={control} />
            ) : control.pressed === undefined ? (
              <MenuItem key={control.key} disabled={control.disabled} onClick={control.onClick}>
                {control.icon}
                {control.label}
              </MenuItem>
            ) : (
              <MenuCheckboxItem
                key={control.key}
                checked={control.pressed}
                onCheckedChange={control.onClick}
              >
                {control.label}
              </MenuCheckboxItem>
            ),
          )}
          <MenuItem disabled={putAway.disabled} onClick={() => putAway.onClick(true)}>
            {putAway.icon}
            {putAway.label}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <div className="mx-1.5 flex pointer-coarse:mx-0">
        <VoiceButton
          label={gt`End call`}
          variant="destructive"
          onClick={() => void liveVoiceCalls.stop(target)}
        >
          <PhoneOffIcon />
        </VoiceButton>
      </div>
      <div className="hidden @sm/call:flex pointer-coarse:@max-lg/call:hidden">
        <VoiceButton
          label={putAway.label}
          disabled={putAway.disabled}
          onClick={() => putAway.onClick()}
          {...(isAway
            ? {}
            : {
                hint:
                  props.toggleShortcutLabel === null
                    ? gt`Point at its place to see it.`
                    : gt`Point at its place to see it, or press ${{ shortcut: props.toggleShortcutLabel }}.`,
              })}
        >
          {putAway.icon}
        </VoiceButton>
      </div>
    </VoiceLevelPill>
  );
  return (
    <div
      ref={root}
      tabIndex={-1}
      {...NOT_THE_MESSAGE_BOX}
      className="@container/call flex w-full min-w-0 justify-center outline-none"
    >
      <span className="sr-only" role="status">
        {call.state === "held" ? gt`On hold` : call.microphoneMuted ? gt`Microphone muted` : null}
      </span>
      {isAway ? (
        <PutAway call={call} onBringBack={() => putAway.onClick()}>
          {pill}
        </PutAway>
      ) : (
        pill
      )}
    </div>
  );
}
