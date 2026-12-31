import { useIsFocused } from "@react-navigation/native";
import { useEffect, useEffectEvent } from "react";
import { View } from "react-native";

import { Sheet } from "../../components/ui/Sheet";
import type { StageFrameProps } from "./StageFrame.types";

export function StageFrame(props: StageFrameProps) {
  const isFocused = useIsFocused();
  const close = useEffectEvent(props.onClose);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a sheet cannot stay under a route that opens over the thread
  useEffect(() => {
    if (!isFocused) close();
  }, [isFocused]);
  if (!isFocused) return null;
  return (
    <Sheet title={props.title} fullHeight onClose={props.onClose} onCloseRequest={props.onClose}>
      <View className="min-h-0 flex-1">{props.children}</View>
    </Sheet>
  );
}

/** Whether a window with an inspector column shows the Stage there. */
export const usesStageColumn = false;
