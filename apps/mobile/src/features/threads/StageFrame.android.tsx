import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useHardwareBack } from "../../lib/backHandler";
import { appAtomRegistry } from "../../state/atom-registry";
import { Inspector } from "../layout/AdaptiveWorkspaceLayout";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/adaptive-workspace-context";
import { isCoveredAtom } from "./BehindStage.shared";
import type { StageFrameProps } from "./StageFrame.types";

export const usesStageColumn = true;

/** The Stage beside the thread where the window has a column for it, and else a page over it. */
export function StageFrame(props: StageFrameProps) {
  useHardwareBack(true, () => {
    props.onClose();
    return true;
  });
  return useWorkspacePaneState().fileInspector.supported ? (
    <StageColumn {...props} />
  ) : (
    <StagePage {...props} />
  );
}

/**
 * In the window, unlike a sheet, so that nothing covers a call's dock below it. The thread stays
 * where it was underneath.
 */
function StagePage(props: StageFrameProps) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the keyboard and screen readers leave the thread below this page
  useLayoutEffect(() => {
    void KeyboardController.dismiss();
    appAtomRegistry.set(isCoveredAtom, true);
    return () => appAtomRegistry.set(isCoveredAtom, false);
  }, []);
  const { top } = useSafeAreaInsets();
  if (props.isCompact)
    return (
      <View
        collapsable={false}
        className="absolute inset-0 z-10 bg-sheet-solid"
        style={{ paddingTop: top }}
      >
        {props.children}
      </View>
    );
  return (
    <View collapsable={false} className="absolute inset-0 z-10 bg-header">
      <AppBar embedded title={props.title} subtitle={props.subtitle} onBack={props.onClose} />
      <StageBody>{props.children}</StageBody>
    </View>
  );
}

function StageColumn(props: StageFrameProps) {
  const { showInspector } = useAdaptiveWorkspaceLayout();
  const isShown = useWorkspacePaneState().panes.auxiliaryPaneVisible;
  const wasShown = useRef(false);
  const onColumn = useEffectEvent((isColumnShown: boolean) => {
    if (!isColumnShown && wasShown.current) props.onClose();
    wasShown.current = isColumnShown;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the workspace's column with the Stage
  useEffect(() => showInspector(), [showInspector]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the user can close the column from its own bar
  useEffect(() => onColumn(isShown), [isShown]);
  return (
    <Inspector
      content={{
        active: "stage",
        panes: [
          {
            key: "stage",
            render: () => (
              <View className="flex-1 bg-header">
                <AppBar title={props.title} subtitle={props.subtitle} />
                <StageBody>{props.children}</StageBody>
              </View>
            ),
          },
        ],
      }}
    />
  );
}

function StageBody({ children }: { readonly children: ReactNode }) {
  // None during a call, whose dock is below.
  const { bottom } = useSafeAreaInsets();
  return (
    <ScreenContent>
      <View className="min-h-0 flex-1" style={{ marginBottom: bottom }}>
        {children}
      </View>
    </ScreenContent>
  );
}
