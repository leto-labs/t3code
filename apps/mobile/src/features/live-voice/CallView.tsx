import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { formatModelSlugName } from "@t3tools/shared/model";
import { textDirection } from "@t3tools/shared/textDirection";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { BackHandler, ScrollView, type ScrollViewInstance, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { CallMeter } from "./CallMeter";
import { setCallPlace, threadPlaceKey } from "./callPlace";
import {
  type ActiveCall,
  callLiveRegion,
  CallStatusText,
  isCallConnected,
  MutedBadge,
  useCallStatus,
  useCallThreadName,
} from "./callStatus";
import { useLiveVoiceCaptionsSize } from "./liveVoice";

/** The project, the agent and its model, as far as they are known. */
function useCallSubtitle({ target, view }: ActiveCall): string {
  const thread = useQuietThreadShell(target);
  const project = useProject(
    thread === null ? null : { environmentId: target.environmentId, projectId: thread.projectId },
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(target.environmentId));
  const selection = thread?.modelSelection;
  const provider = providers?.find(
    ({ instanceId }) => instanceId === (view.providerInstanceId ?? selection?.instanceId),
  );
  const model =
    selection &&
    (provider?.models.find(({ slug }) => slug === selection.model)?.name ??
      formatModelSlugName(selection.model));
  return [project?.title, provider && resolveProviderInstanceDisplayName(provider), model]
    .filter(Boolean)
    .join(" · ");
}

const side = (words: string) => (textDirection(words) === "rtl" ? "right" : undefined);

/** Between the call's state and the words that scroll away below it. */
const CAPTIONS_GAP = 16;
/** Strips over the upper edge, since Uniwind's gradient classes draw nothing on Android. */
const CAPTIONS_FADE = [0.9, 0.65, 0.4, 0.15];
const FADE_STRIP_HEIGHT = 3;

/** The last exchange, which stays until there is something new to read. */
function CallCaptions({ call }: ActiveCall) {
  const isLarge = useLiveVoiceCaptionsSize() === "large";
  const [exchange] = useState(() => call.getExchange());
  const shown = useSyncExternalStore(exchange.subscribe, exchange.getSnapshot);
  const scroll = useRef<ScrollViewInstance>(null);
  const isAtEnd = useRef(true);
  const text = isLarge ? "text-3xl" : "text-xl";
  return (
    <View className="flex-1" style={{ marginTop: CAPTIONS_GAP }}>
      <ScrollView
        ref={scroll}
        className="flex-1"
        contentContainerClassName="w-full max-w-[640px] gap-3 self-center px-6 pb-4"
        contentContainerStyle={{ paddingTop: CAPTIONS_FADE.length * FADE_STRIP_HEIGHT }}
        scrollEventThrottle={64}
        onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          isAtEnd.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 24;
        }}
        onContentSizeChange={() => {
          if (isAtEnd.current) scroll.current?.scrollToEnd({ animated: true });
        }}
        onLayout={() => {
          // The controls below take room and give it back. Android scrolls in the old height until the
          // next frame.
          if (isAtEnd.current)
            requestAnimationFrame(() => scroll.current?.scrollToEnd({ animated: false }));
        }}
      >
        {shown.user === "" ? null : (
          <AppText
            className="text-base text-foreground-muted"
            style={{ textAlign: side(shown.user) }}
          >
            {shown.user}
          </AppText>
        )}
        {shown.reply === "" ? null : (
          <AppText className={text} style={{ textAlign: side(shown.reply) }}>
            {shown.reply}
          </AppText>
        )}
      </ScrollView>
      <View pointerEvents="none" className="absolute inset-x-0 top-0">
        {CAPTIONS_FADE.map((opacity) => (
          <View
            key={opacity}
            className="bg-screen"
            style={{ height: FADE_STRIP_HEIGHT, opacity }}
          />
        ))}
      </View>
    </View>
  );
}

/** A call as a screen of its own, over the app and above the dock. */
export function CallView({ active }: { readonly active: ActiveCall }) {
  const gt = useGT();
  const { call, target, view } = active;
  const { top } = useSafeAreaInsets();
  const title = useCallThreadName({ call, target });
  const subtitle = useCallSubtitle(active);
  const status = useCallStatus(active);
  const hasCaptions = useLiveVoiceCaptionsSize() !== "off";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Back leaves this view for the thread, and the keyboard of the thread below it goes
  useEffect(() => {
    void KeyboardController.dismiss();
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setCallPlace(target, "chat");
      return true;
    });
    return () => subscription.remove();
  }, [target]);
  return (
    <View className="absolute inset-0 bg-screen" style={{ paddingTop: top + 28 }}>
      <View className="w-full max-w-[640px] items-center gap-2 self-center px-6">
        <AppText
          accessibilityRole="header"
          className="py-0.5 text-center text-2xl font-t3-bold"
          numberOfLines={2}
        >
          {title}
        </AppText>
        <AppText className="text-center text-sm text-foreground-muted" numberOfLines={2}>
          {subtitle}
        </AppText>
        <View className="mt-4 min-h-8 flex-row items-center justify-center">
          {isCallConnected(active) && !view.microphoneMuted ? (
            <CallMeter call={call} target={target} size="view" />
          ) : view.microphoneMuted ? (
            <MutedBadge />
          ) : null}
        </View>
        <View accessibilityLiveRegion={callLiveRegion(active)} className="min-h-6 items-center">
          {view.state === "held" ? (
            <AppText className="text-center text-lg font-t3-medium">
              {gt`Paused by a phone call or another app`}
            </AppText>
          ) : (
            <CallStatusText active={active} status={status} className="text-lg" />
          )}
        </View>
        {view.reconnecting ? (
          <AppText className="text-center text-sm text-foreground-muted">
            {gt`The call goes on by itself once the connection is back.`}
          </AppText>
        ) : null}
      </View>
      {hasCaptions ? <CallCaptions key={threadPlaceKey(target)} {...active} /> : null}
    </View>
  );
}
