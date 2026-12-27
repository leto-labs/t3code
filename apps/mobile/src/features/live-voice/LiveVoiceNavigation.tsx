import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { serverEnvironment } from "../../state/server";
import { endCall, rejoinCall, supportsLiveVoice, useMobileLiveVoice } from "./liveVoice";

function CallAction(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly end?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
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

function LiveVoicePill({
  active: { call, view },
}: {
  readonly active: NonNullable<ReturnType<typeof useMobileLiveVoice>>;
}) {
  const gt = useGT();
  const { top } = useSafeAreaInsets();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(call.request.environmentId));
  const account = providers?.find(({ instanceId }) => instanceId === view?.providerInstanceId);
  const status =
    view === null
      ? gt`Call disconnected`
      : view.state === "starting"
        ? gt`Connecting`
        : view.state === "stopping"
          ? gt`Ending call`
          : view.state === "held"
            ? view.replayUnavailable
              ? gt`On hold · No replay`
              : gt`On hold`
            : view.reconnecting
              ? gt`Reconnecting`
              : gt`Call in progress`;
  return (
    <View className="bg-background px-3 pb-1" style={{ paddingTop: top + 4 }}>
      <View className="flex-row items-center gap-2 rounded-full border border-border-subtle bg-subtle px-2">
        <SymbolView name="phone" size={18} tintColorClassName="accent-icon" type="monochrome" />
        <View className="min-w-0 flex-1 pl-1" accessibilityLiveRegion="polite">
          <AppText className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
            {status}
          </AppText>
          <AppText className="text-xs text-foreground-muted" numberOfLines={1}>
            {call.request.title || gt`Untitled thread`}
            {account === undefined ? null : ` · ${resolveProviderInstanceDisplayName(account)}`}
          </AppText>
        </View>
        {view?.state === "active" || view?.state === "held" ? (
          <CallAction
            icon={view.state === "held" ? "play.fill" : "pause.fill"}
            label={view.state === "held" ? gt`Resume call` : gt`Hold call`}
            onPress={() => void call.setHeld(view.state === "active")}
          />
        ) : null}
        {view === null ? (
          <>
            <CallAction
              icon="arrow.clockwise"
              label={gt`Rejoin call`}
              onPress={() => void rejoinCall()}
            />
            <CallAction
              icon="xmark"
              label={gt`Dismiss dropped call`}
              onPress={() => void endCall()}
            />
          </>
        ) : (
          <CallAction icon="phone.down" label={gt`End call`} end onPress={() => void endCall()} />
        )}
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
