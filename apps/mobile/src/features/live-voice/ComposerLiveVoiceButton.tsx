import { useAtomValue } from "@effect/atom-react";
import { liveVoiceAccountAvailability } from "@t3tools/client-runtime/live-voice-accounts";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { ComposerActionButton } from "../../components/ComposerToolbar";
import * as Dialog from "../../components/ui/Dialog";
import {
  liveVoiceEngine,
  liveVoiceStartPermission,
  startCall,
  useMobileLiveVoice,
} from "./liveVoice";

export function ComposerLiveVoiceButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly config: ServerConfig;
  readonly handoffConfig: LiveVoiceHandoffConfig;
  /** The mode the composer shows, for streaming calls. */
  readonly shownRuntimeMode: LiveVoiceHandoffConfig["runtimeMode"];
  readonly disabled: boolean;
  /** Why a call cannot start now, or null. */
  readonly unavailableReason: string | null;
  readonly large: boolean;
}) {
  const gt = useGT();
  const canStart = useAtomValue(liveVoiceStartPermission(props.environmentId));
  const call = useMobileLiveVoice();
  if (call !== null) return null;
  const { settings, providers } = props.config;
  const engine = liveVoiceEngine(props.config);
  const account = liveVoiceAccountAvailability(providers, settings, props.projectId, engine);
  if (account === "unavailable") return null;

  const label = gt`Start call`;
  const reason =
    props.unavailableReason ??
    (!canStart
      ? gt`You can't start calls in this environment`
      : account === "signed-out"
        ? gt`Sign in to Codex in Settings to start a call`
        : undefined);
  return (
    <View className="ml-1">
      <ComposerActionButton
        size={props.large ? "large" : "regular"}
        variant="neutral"
        icon="phone"
        accessibilityLabel={label}
        disabled={props.disabled}
        unavailableReason={reason}
        onPress={() => {
          if (reason !== undefined) {
            Dialog.alert(label, reason);
            return;
          }
          void startCall({
            environmentId: props.environmentId,
            threadId: props.threadId,
            title: props.title,
            handoffConfig:
              engine === "streaming"
                ? { ...props.handoffConfig, runtimeMode: props.shownRuntimeMode }
                : props.handoffConfig,
          });
        }}
      />
    </View>
  );
}
