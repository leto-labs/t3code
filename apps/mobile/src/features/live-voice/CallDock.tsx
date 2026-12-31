import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect, useLayoutEffect } from "react";
import { type LayoutChangeEvent, Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { KeyboardController, KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeInDown } from "react-native-reanimated";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { useQuietThreadShellSelector } from "../../state/entities";
import { childThreadApprovalsAtom } from "../../state/threads";
import { useSoftKeyboardShowing } from "../keyboard/useSoftKeyboardShowing";
import { CallMeter } from "./CallMeter";
import { LiveVoiceCaptionsMenu } from "./LiveVoiceCaptions";
import { areControlsOpenAtom, type CallPlace, setCallPlace, useIsOnTop } from "./callPlace";
import {
  type ActiveCall,
  callLiveRegion,
  CallStatusText,
  isCallConnected,
  useCallStatus,
} from "./callStatus";
import {
  canMuteMicrophone,
  endCall,
  isStreamingCall,
  setLiveVoiceRepliesMuted,
  showCalledThread,
  useLiveVoiceBlocksDictation,
  useLiveVoiceCaptionsSize,
  useLiveVoiceRepliesMuted,
  useMobileLiveVoice,
} from "./liveVoice";

const STRIP_HEIGHT = 32;
const CONTROL_HEIGHT = 64;
const RESUME_HEIGHT = 56;
/** With the slop of its symbols, which ends short of the buttons below, 48 high to the touch. */
const SWITCHER_HEIGHT = 40;
const SWITCHER_SLOP = { top: 3, bottom: 11 };
/** As far as a finger moves without meaning to. */
const SWIPE_DISTANCE = 12;

type DockPlace = CallPlace | "away";

/** Away from the call's thread the controls take a tab bar's place, so they close behind the user. */
const isOpenAwayAtom = Atom.make(false).pipe(Atom.keepAlive);
const setOpenAway = (isOpen: boolean) => appAtomRegistry.set(isOpenAwayAtom, isOpen);

export function useIsCallDockOpenAway(): boolean {
  const isOpenAway = useAtomValue(isOpenAwayAtom);
  return useLiveVoiceBlocksDictation() && isOpenAway;
}

/** Whether Chat has a card up that waits for an answer, from the thread's agent or one below it. */
function useIsChatWaiting(target: ActiveCall["target"]): boolean {
  const isAsking = useQuietThreadShellSelector(
    target,
    (thread) => thread !== null && (thread.hasPendingApprovals || thread.hasPendingUserInput),
  );
  return useAtomValue(childThreadApprovalsAtom(target)).length > 0 || isAsking;
}

function WaitingDot({ className }: { readonly className?: string }) {
  return <View className={cn("h-2 w-2 rounded-full bg-warning-foreground", className)} />;
}

/** For what is there but cannot be used now. Its symbol has the full colour below this. */
const DIMMED = { opacity: 0.4 };

const swipe = (onSwipe: (isUp: boolean) => void) =>
  Gesture.Pan()
    .runOnJS(true)
    .activeOffsetY([-SWIPE_DISTANCE, SWIPE_DISTANCE])
    .onEnd(({ translationY }) => onSwipe(translationY < 0));

/**
 * The one way back for a call whose sound went to a phone call or another app. It is above the
 * controls in every view, and in the strip while they are put away.
 */
function ResumeButton({ active }: { readonly active: ActiveCall }) {
  const gt = useGT();
  const isMuted = active.view.microphoneMuted;
  const reason = gt`Paused by a phone call or another app`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[
        gt`Resume call`,
        reason,
        isMuted ? gt({ context: "microphone state" })`Muted` : null,
      ]
        .filter((part) => part !== null)
        .join(". ")}
      accessibilityLiveRegion="polite"
      className="min-w-0 flex-1 flex-row items-center justify-center gap-3 rounded-full bg-foreground px-5 py-1.5 active:opacity-70"
      style={{ minHeight: RESUME_HEIGHT }}
      onPress={() => void active.call.resume()}
    >
      <SymbolView name="play.fill" size={22} tintColorClassName="accent-screen" type="monochrome" />
      <View className="min-w-0 shrink">
        <AppText className="text-base font-t3-semibold text-screen" numberOfLines={1}>
          {gt({ context: "resume a held call" })`Resume`}
        </AppText>
        <AppText className="text-xs text-screen/80" numberOfLines={3}>
          {reason}
        </AppText>
      </View>
      {isMuted ? (
        <SymbolView
          name="mic.slash"
          size={18}
          tintColorClassName="accent-screen"
          type="monochrome"
        />
      ) : null}
    </Pressable>
  );
}

/** The microphone's state and what is going on, in one line that opens the call's controls. */
function CallStrip(props: {
  readonly active: ActiveCall;
  readonly isOpen: boolean;
  /** Chat shows the card that asks. The other pages hide it. */
  readonly isChat?: boolean;
  readonly paddingBottom?: number;
  readonly onHeight?: (height: number) => void;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { active, onHeight } = props;
  const { view } = active;
  const status = useCallStatus(active);
  const isWaiting = useIsChatWaiting(active.target) && !props.isChat;
  const isConnected = isCallConnected(active);
  const toggle = {
    accessibilityRole: "button",
    accessibilityLabel: [
      gt`Call controls`,
      isWaiting ? gt`Chat, waiting for you` : null,
      view.microphoneMuted ? gt({ context: "microphone state" })`Muted` : null,
      status.words,
    ]
      .filter((part) => part !== null)
      .join(". "),
    accessibilityState: { expanded: props.isOpen },
    onPress: props.onPress,
  } as const;
  const chevron = (
    <>
      {isWaiting ? <WaitingDot /> : null}
      <SymbolView
        name={props.isOpen ? "chevron.down" : "chevron.up"}
        size={18}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    </>
  );
  const measured = {
    onLayout:
      onHeight === undefined
        ? undefined
        : ({ nativeEvent }: LayoutChangeEvent) => onHeight(nativeEvent.layout.height),
  };
  if (view.state === "held")
    return (
      <View style={{ paddingBottom: props.paddingBottom }}>
        <View
          className="w-full max-w-[448px] flex-row items-center self-center py-2 pl-4"
          {...measured}
        >
          <ResumeButton active={active} />
          <Pressable
            {...toggle}
            className="h-12 w-14 flex-row items-center justify-center gap-1.5 active:opacity-70"
          >
            {chevron}
          </Pressable>
        </View>
      </View>
    );
  const isMuted = view.microphoneMuted;
  const microphone = isMuted ? (
    <View className="rounded-full bg-foreground px-2 py-0.5">
      <SymbolView name="mic.slash" size={16} tintColorClassName="accent-screen" type="monochrome" />
    </View>
  ) : (
    <SymbolView
      name="mic"
      size={18}
      tintColorClassName={isConnected ? "accent-primary-text" : "accent-icon-muted"}
      type="monochrome"
    />
  );
  const words = (
    <>
      {isMuted ? (
        <AppText className="text-sm font-t3-semibold" numberOfLines={1}>
          {gt({ context: "microphone state" })`Muted`}
          {status.words === null ? null : " · "}
        </AppText>
      ) : null}
      <View className="min-w-0 shrink">
        <CallStatusText active={active} status={status} className="text-sm" />
      </View>
    </>
  );
  return (
    <Pressable
      {...toggle}
      accessibilityLiveRegion={callLiveRegion(active)}
      className="active:bg-foreground/5"
      style={{ paddingBottom: props.paddingBottom }}
    >
      <View
        className="w-full max-w-[640px] flex-row items-center justify-center gap-2 self-center px-4 py-1"
        style={{ minHeight: STRIP_HEIGHT }}
        {...measured}
      >
        {isConnected ? (
          // Either side of the middle, so that nothing moves when the word on the right changes.
          <>
            <View className="min-w-0 flex-1 flex-row items-center justify-end gap-2">
              {microphone}
              <CallMeter
                key={isMuted ? "muted" : "live"}
                call={active.call}
                target={active.target}
                size="strip"
              />
            </View>
            <View className="min-w-0 flex-1 flex-row items-center pr-8">{words}</View>
          </>
        ) : (
          <View className="min-w-0 shrink flex-row items-center gap-2 px-8">
            {microphone}
            {words}
          </View>
        )}
        <View className="absolute inset-y-0 right-4 flex-row items-center gap-2">{chevron}</View>
      </View>
    </Pressable>
  );
}

interface PillLook {
  readonly icon: AppSymbolName;
  readonly label: string;
  /** Lights up while something is switched off that is on without it. */
  readonly isLit?: boolean;
  readonly isEnd?: boolean;
}

function PillFace(props: PillLook) {
  return (
    <View
      className={cn(
        "items-center justify-center gap-1 rounded-full px-3 py-1.5",
        props.isEnd ? "bg-red-600" : props.isLit ? "bg-foreground" : "bg-foreground/8",
      )}
      style={{ minHeight: CONTROL_HEIGHT }}
    >
      <SymbolView
        name={props.icon}
        size={24}
        tintColorClassName={
          props.isEnd ? "accent-white" : props.isLit ? "accent-screen" : "accent-icon"
        }
        type="monochrome"
      />
      <AppText
        adjustsFontSizeToFit
        minimumFontScale={0.5}
        numberOfLines={1}
        className={cn(
          "text-center text-xs font-t3-medium",
          props.isEnd ? "text-white" : props.isLit ? "text-screen" : "text-foreground",
        )}
      >
        {props.label}
      </AppText>
    </View>
  );
}

function CallPill({
  accessibilityLabel,
  checked,
  disabled = false,
  onPress,
  ...look
}: PillLook & {
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
  /** For a switch, whether what it is named after is on. */
  readonly checked?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={checked === undefined ? "button" : "switch"}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{
        disabled,
        ...(checked === undefined ? {} : { checked }),
      }}
      disabled={disabled}
      className="flex-1 rounded-full active:opacity-70"
      style={disabled ? DIMMED : undefined}
      onPress={onPress}
    >
      <PillFace {...look} />
    </Pressable>
  );
}

function PlaceSwitcher(props: {
  readonly target: ActiveCall["target"];
  readonly place: DockPlace;
  readonly hasStage: boolean;
  readonly onSelect: (place: CallPlace) => void;
}) {
  const gt = useGT();
  const isChatWaiting = useIsChatWaiting(props.target);
  const places = [
    {
      place: "call",
      icon: "phone",
      label:
        props.place === "away"
          ? gt`Back to the call`
          : gt({ context: "view of a voice call" })`Call`,
    },
    {
      place: "stage",
      icon: "rectangle.inset.filled.and.person.filled",
      label: gt`Stage`,
    },
    {
      place: "chat",
      icon: "bubble.left",
      label: isChatWaiting
        ? gt`Chat, waiting for you`
        : gt({ context: "view of a voice call" })`Chat`,
    },
  ] as const;
  return (
    <View
      accessibilityRole="tablist"
      className="flex-row gap-3 rounded-full bg-foreground/5 p-[3px]"
      style={{ height: SWITCHER_HEIGHT }}
    >
      {places.map(({ place, icon, label }) => {
        const isSelected = place === props.place;
        const isDisabled = place === "stage" && !props.hasStage;
        return (
          <Pressable
            key={place}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected: isSelected, disabled: isDisabled }}
            disabled={isDisabled}
            hitSlop={SWITCHER_SLOP}
            className={cn(
              "flex-1 items-center justify-center rounded-full active:opacity-70",
              isSelected && "bg-foreground/15",
            )}
            style={isDisabled ? DIMMED : undefined}
            onPress={() => props.onSelect(place)}
          >
            <SymbolView name={icon} size={20} tintColorClassName="accent-icon" type="monochrome" />
            {place === "chat" && isChatWaiting ? (
              <WaitingDot className="absolute top-1 translate-x-3.5" />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/** Each control keeps its place. One that cannot be used now is dimmed there. */
function CallControls({ active }: { readonly active: ActiveCall }) {
  const gt = useGT();
  const { call, view } = active;
  const captions = useLiveVoiceCaptionsSize();
  const isStreaming = isStreamingCall(view);
  const areRepliesMuted = useLiveVoiceRepliesMuted() && isStreaming;
  const isHeld = view.state === "held";
  const isLeaving = view.state === "stopping";
  return (
    <View className="flex-row gap-2">
      <CallPill
        icon={view.microphoneMuted ? "mic.slash" : "mic"}
        label={
          view.microphoneMuted
            ? gt({ context: "turn the microphone of a call back on" })`Unmute`
            : gt({ context: "turn off the microphone of a call" })`Mute`
        }
        accessibilityLabel={gt`Microphone`}
        checked={!view.microphoneMuted && !isHeld}
        isLit={view.microphoneMuted}
        disabled={!canMuteMicrophone(view) || isHeld || isLeaving}
        onPress={() => call.setMicrophoneMuted(!view.microphoneMuted)}
      />
      <LiveVoiceCaptionsMenu className="flex-1 rounded-full active:opacity-70">
        <PillFace
          icon={captions === "off" ? "captions.off" : "captions.bubble"}
          label={gt`Captions`}
          isLit={captions === "off"}
        />
      </LiveVoiceCaptionsMenu>
      <CallPill
        icon={areRepliesMuted ? "speaker.slash" : "speaker.wave.2"}
        label={gt({ context: "the voice of a call's replies" })`Replies`}
        accessibilityLabel={gt`Mute replies`}
        checked={areRepliesMuted}
        isLit={areRepliesMuted}
        disabled={!isStreaming || isLeaving}
        onPress={() => setLiveVoiceRepliesMuted(!areRepliesMuted)}
      />
      <CallPill
        icon="phone.down"
        label={gt({ context: "end a call" })`End`}
        accessibilityLabel={gt`End call`}
        isEnd
        onPress={() => void endCall()}
      />
    </View>
  );
}

/** The one set of controls of a call, below every page. It rides on the keyboard. */
export function CallDock(props: {
  readonly active: ActiveCall;
  /** Null away from the call's thread. The controls open there too, whatever that page allows. */
  readonly place: CallPlace | null;
  readonly hasStage: boolean;
  readonly bottomInset: number;
  /** Tells how much of the keyboard's upper edge the strip takes, which grows with the font. */
  readonly onStripHeight: (height: number) => void;
}) {
  const { active, bottomInset } = props;
  const place = props.place ?? "away";
  const isKeyboardShowing = useSoftKeyboardShowing();
  const isAway = place === "away";
  const isChosenOpen = useAtomValue(isAway ? isOpenAwayAtom : areControlsOpenAtom);
  // The keyboard takes the controls' room for as long as it is there.
  const isOpen = place === "call" || (isChosenOpen && !isKeyboardShowing);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the controls close behind the user, for the tab bar inside the navigator too
  useEffect(() => {
    if (isAway) return () => setOpenAway(false);
  }, [isAway]);

  const setOpen = (next: boolean) => {
    if (place === "call") return;
    if (next) void KeyboardController.dismiss();
    appAtomRegistry.set(isAway ? isOpenAwayAtom : areControlsOpenAtom, next);
  };
  const goTo = (next: CallPlace) => {
    setCallPlace(active.target, next);
    if (isAway) showCalledThread(active.target);
  };
  return (
    <KeyboardStickyView offset={{ closed: 0, opened: bottomInset }}>
      <GestureDetector gesture={swipe(setOpen)}>
        <View collapsable={false} className="border-t border-header-border bg-header">
          {place === "call" ? (
            <View className="w-full max-w-[448px] flex-row self-center px-4 py-1.5">
              {active.view.state === "held" ? <ResumeButton active={active} /> : null}
            </View>
          ) : (
            <CallStrip
              active={active}
              isOpen={isOpen}
              isChat={place === "chat"}
              {...(isOpen ? {} : { paddingBottom: bottomInset })}
              onHeight={props.onStripHeight}
              onPress={() => setOpen(!isOpen)}
            />
          )}
          {isOpen ? (
            <Animated.View
              entering={FadeInDown.duration(160)}
              className="w-full max-w-[448px] gap-3 self-center px-4"
              style={{ paddingBottom: bottomInset + 8 }}
            >
              <PlaceSwitcher
                target={active.target}
                place={place}
                hasStage={props.hasStage}
                onSelect={goTo}
              />
              <CallControls active={active} />
            </Animated.View>
          ) : null}
        </View>
      </GestureDetector>
    </KeyboardStickyView>
  );
}

/** One tab bar can take over from another before that one is gone. */
const tabBarStripsAtom = Atom.make(0).pipe(Atom.keepAlive);

/** Whether the tab bar on screen has the strip above it, in place of the dock below the app. */
export const useHasTabBarStrip = () => useAtomValue(tabBarStripsAtom) > 0;

/** The strip of a call, where a tab bar ends the screen. The open controls take the place of both. */
export function TabBarCallStrip(): ReactNode {
  const active = useMobileLiveVoice();
  const isShown = useIsOnTop() && active !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the dock outside the navigator gives way to this strip in the same frame
  useLayoutEffect(() => {
    if (!isShown) return;
    appAtomRegistry.update(tabBarStripsAtom, (count) => count + 1);
    return () => appAtomRegistry.update(tabBarStripsAtom, (count) => count - 1);
  }, [isShown]);
  if (!isShown) return null;
  return (
    <GestureDetector gesture={swipe(setOpenAway)}>
      <View collapsable={false} className="border-t border-header-border">
        <CallStrip active={active} isOpen={false} onPress={() => setOpenAway(true)} />
      </View>
    </GestureDetector>
  );
}
