import { useAtomValue } from "@effect/atom-react";
import { liveVoiceAccountAvailability } from "@t3tools/client-runtime/live-voice-accounts";
import type { LiveVoiceHandoffConfig } from "@t3tools/contracts/liveVoice";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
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
  readonly large: boolean;
}) {
  const gt = useGT();
  const canStart = useAtomValue(liveVoiceStartPermission(props.environmentId));
  const call = useMobileLiveVoice();
  const { scale } = useAndroidControlSizing();
  if (call !== null) return null;
  const { settings, providers } = props.config;
  const engine = liveVoiceEngine(props.config);
  const account = liveVoiceAccountAvailability(providers, settings, props.projectId, engine);
  if (account === "unavailable") return null;

  const label = gt`Start a voice call`;
  const signInHint =
    account === "signed-out" ? gt`Sign in to Codex in Settings to start a call` : undefined;
  const disabled = props.disabled || !canStart || signInHint !== undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={signInHint}
      accessibilityState={{ disabled }}
      className="size-[44px] shrink-0 items-center justify-center active:opacity-70"
      style={disabled ? { opacity: 0.4 } : undefined}
      disabled={disabled && signInHint === undefined}
      onPress={() => {
        if (signInHint !== undefined) {
          Dialog.alert(label, signInHint);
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
    >
      <SymbolView
        name="phone"
        size={Math.round((props.large ? 24 : 20) * scale)}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    </Pressable>
  );
}
