import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { T, useGT, Var } from "gt-react-native";
import { Suspense, use, useDeferredValue } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { SvgXml } from "react-native-svg";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { focusMermaidSvg, mermaidSvgForNative } from "../../lib/mermaidSvg";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { diagramColors, loadDiagram } from "../../native/MermaidCodeBlock";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";

const PADDING = 16;
/** A wide diagram scrolls sideways rather than shrink past this, where labels stop being readable. */
const SMALLEST_SCALE = 0.6;

/**
 * A Mermaid diagram on the Stage. `sketch` changes nothing here: react-native-svg implements neither
 * filter that web roughens the lines with.
 */
export function StageDiagram({ item }: { readonly item: StageDiagramItem }) {
  return (
    <Suspense
      fallback={
        <View className="flex-1 items-center justify-center">
          <AppActivityIndicator />
        </View>
      }
    >
      <DrawnDiagram item={item} />
    </Suspense>
  );
}

function DrawnDiagram({ item }: { readonly item: StageDiagramItem }) {
  const gt = useGT();
  const theme = useUniwindTheme();
  const { monoFontFamily } = useAppearanceCodeSurface();
  const { width: windowWidth } = useWindowDimensions();
  // The last drawing stays until the next one is ready.
  const diagram = use(loadDiagram(useDeferredValue(item.source)));
  if (diagram.status === "error") {
    const message =
      diagram.reason === "load"
        ? gt`The diagram renderer failed to load.`
        : (diagram.message ?? gt`The diagram could not be rendered.`);
    return (
      <ScrollView className="flex-1" contentContainerStyle={{ padding: PADDING }}>
        <Text className="text-sm text-foreground-muted">
          <T>
            Unable to render diagram: <Var>{message}</Var>
          </T>
        </Text>
        <Text selectable className="mt-3 font-mono text-xs text-foreground">
          {item.source}
        </Text>
      </ScrollView>
    );
  }
  const accent = theme["--color-warning-foreground"];
  const svg = mermaidSvgForNative(
    item.highlightNodes
      ? focusMermaidSvg(diagram.svg, diagram.edges(), item.highlightNodes, {
          stroke: accent,
          fill: themeColorWithAlpha(accent, 0.18),
        })
      : diagram.svg,
    diagramColors({
      background: theme["--color-sheet"],
      foreground: theme["--color-foreground"],
      accent: theme["--color-primary"],
      monoFontFamily,
    }),
  );
  const width = Math.min(
    diagram.width,
    Math.max(windowWidth - 2 * PADDING, diagram.width * SMALLEST_SCALE),
  );
  return (
    <ScrollView className="flex-1" contentContainerStyle={{ flexGrow: 1 }}>
      <ScrollView
        horizontal
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: PADDING,
        }}
      >
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={item.title ?? gt`Diagram`}
          style={{ width, aspectRatio: diagram.width / diagram.height }}
        >
          <SvgXml xml={svg} width="100%" height="100%" />
        </View>
      </ScrollView>
    </ScrollView>
  );
}
