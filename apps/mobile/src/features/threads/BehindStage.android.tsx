import { useAtomValue } from "@effect/atom-react";
import { View } from "react-native";

import { type BehindStageProps, isCoveredAtom } from "./BehindStage.shared";

/** Keeps screen readers off what the Stage's page covers. */
export function BehindStage(props: BehindStageProps) {
  return (
    <View
      className={props.className}
      importantForAccessibility={useAtomValue(isCoveredAtom) ? "no-hide-descendants" : "auto"}
    >
      {props.children}
    </View>
  );
}
