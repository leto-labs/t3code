import { NavigationContainerRefContext } from "@react-navigation/native";
import { type ReactNode, useMemo, useState } from "react";
import { View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { NO_KEYBOARD_DOCK, KeyboardDockContext } from "../../components/ui/keyboardDock";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { CallDock, useHasTabBarStrip } from "./CallDock";
import { useCallPlace } from "./callPlace";
import { CallNotificationName } from "./callStatus";
import { CallView } from "./CallView";
import { supportsLiveVoice, useMobileLiveVoice } from "./liveVoice";

/** The app above a call's dock, which takes its own room so that nothing covers it. */
export function LiveVoiceNavigation({ children }: { readonly children: ReactNode }) {
  const active = useMobileLiveVoice();
  const { place, hasStage } = useCallPlace(active?.target);
  const { bottom } = useSafeAreaInsets();
  const hasTabBarStrip = useHasTabBarStrip();
  const isOnCall = active !== null;
  const [stripHeight, setStripHeight] = useState(0);
  const keyboardDock = useMemo(
    () => (isOnCall ? { below: bottom, height: stripHeight } : NO_KEYBOARD_DOCK),
    [isOnCall, bottom, stripHeight],
  );
  if (!supportsLiveVoice) return children;
  const isCallView = active !== null && place === "call";
  return (
    <View className="flex-1 bg-header">
      <View className="flex-1">
        <View
          className="flex-1"
          importantForAccessibility={isCallView ? "no-hide-descendants" : "auto"}
        >
          <KeyboardDockContext value={keyboardDock}>
            <SafeAreaProvider>{children}</SafeAreaProvider>
          </KeyboardDockContext>
        </View>
        {isCallView ? <CallView active={active} /> : null}
      </View>
      {active === null ? null : <CallNotificationName call={active.call} target={active.target} />}
      {active === null || (hasTabBarStrip && place === null) ? null : (
        // Menus ask whether their page is in front, which outside the navigator is always so.
        <NavigationContainerRefContext value={rootNavigationRef}>
          <CallDock
            active={active}
            place={place}
            hasStage={hasStage}
            bottomInset={bottom}
            onStripHeight={setStripHeight}
          />
        </NavigationContainerRefContext>
      )}
    </View>
  );
}
