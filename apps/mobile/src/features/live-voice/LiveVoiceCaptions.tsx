import type { LiveVoiceTarget } from "@t3tools/client-runtime/live-voice";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import {
  isStreamingCall,
  LIVE_VOICE_CAPTIONS_SIZES,
  setLiveVoiceCaptionsSize,
  useLiveVoiceCaptionsSize,
  useLiveVoiceRepliesMuted,
  useMobileLiveVoice,
  useMobileLiveVoiceCaptions,
} from "./liveVoice";

/**
 * The last lines of what is being said, for a view that covers the thread. As wide as its parent,
 * which also places it. Nothing without words.
 */
export function LiveVoiceCaptions({ target }: { readonly target: LiveVoiceTarget }) {
  const view = useMobileLiveVoice()?.view;
  const isMuted = useLiveVoiceRepliesMuted() && view !== undefined && isStreamingCall(view);
  const captions = useMobileLiveVoiceCaptions(target);
  const size = useLiveVoiceCaptionsSize();
  /** What the user said that has no room above the reply to it. */
  const [crowdedOut, setCrowdedOut] = useState("");
  if (captions === null || size === "off") return null;
  const { reply } = captions;
  const user = reply !== "" && captions.user === crowdedOut ? "" : captions.user;
  if (user === "" && reply === "") return null;
  const isLarge = size === "large";
  const lines = isMuted ? 4 : isLarge ? 3 : 2;
  // Android's largest font sizes stretch letters more than lines, so large ones get the next line height.
  const look = cn(
    "text-foreground",
    isLarge ? "text-2xl leading-[var(--text-3xl--line-height)]" : "text-base",
  );
  const textAlign = textDirection(reply || user) === "rtl" ? ("right" as const) : undefined;
  const words = (
    <>
      <Text className={cn(look, "text-foreground-muted")}>{user}</Text>
      {user !== "" && reply !== "" ? "\n" : null}
      {reply}
    </>
  );
  return (
    <View pointerEvents="none" className="border-t border-border bg-sheet-solid px-4 py-2">
      <View className="overflow-hidden">
        {/*
         * Only makes the box as high as the lines it has, at any font size. A maximum height would cut
         * the words themselves to their first lines, since React Native measures text within it.
         */}
        <Text
          accessibilityElementsHidden
          importantForAccessibility="no"
          numberOfLines={lines}
          className={cn(look, "opacity-0")}
        >
          {words}
        </Text>
        <Text
          className={cn(look, "absolute inset-x-0 bottom-0")}
          style={{ textAlign }}
          onTextLayout={({ nativeEvent }) => {
            if (user !== "" && reply !== "" && nativeEvent.lines.length > lines)
              setCrowdedOut(user);
          }}
        >
          {words}
        </Text>
      </View>
    </View>
  );
}

/** A letter grows with the size of the words. */
const SYMBOLS = { off: "captions.off", normal: "letter.small", large: "letter.large" } as const;

/** Turns the captions of voice calls on this phone off and on, and sets their size. Wraps its button. */
export function LiveVoiceCaptionsMenu({
  children,
  className,
  clearAbove,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly clearAbove: number;
}) {
  const gt = useGT();
  const size = useLiveVoiceCaptionsSize();
  const labels = {
    off: gt({ context: "no captions of a voice call" })`Off`,
    normal: gt({ context: "size of the captions of a voice call" })`Normal`,
    large: gt({ context: "size of the captions of a voice call" })`Large`,
  };
  return (
    <Menu
      accessible
      accessibilityRole="button"
      className={className}
      clearAbove={clearAbove}
      isRaised
      accessibilityLabel={`${gt`Captions`}, ${labels[size]}`}
      title={gt`Captions`}
      actions={LIVE_VOICE_CAPTIONS_SIZES.map((id) => ({
        id,
        title: labels[id],
        image: SYMBOLS[id],
        state: id === size ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) => {
        const chosen = LIVE_VOICE_CAPTIONS_SIZES.find((id) => id === nativeEvent.event);
        if (chosen) setLiveVoiceCaptionsSize(chosen);
      }}
    >
      {children}
    </Menu>
  );
}
