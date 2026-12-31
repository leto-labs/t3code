import {
  stageDiagramReveal,
  stageDiagramZoomed,
  type StageDiagramScroll,
} from "@t3tools/client-runtime/stage/diagram";
import { STAGE_SCALE, stepStageScale, type StageDiagramItem } from "@t3tools/contracts/stage";
import { T, useGT, Var } from "gt-react-native";
import {
  type ReactNode,
  Suspense,
  use,
  useDeferredValue,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  PixelRatio,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  useWindowDimensions,
  View,
} from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import { SvgXml } from "react-native-svg";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { IconButton } from "../../components/ui/IconButton";
import { focusMermaidSvg, mermaidNodeBounds, mermaidSvgForNative } from "../../lib/mermaidSvg";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { diagramColors, loadDiagram } from "../../native/MermaidCodeBlock";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { StageItemName } from "./StageTabs";

const PADDING = 16;
/** A wide diagram scrolls sideways rather than shrink past this, where labels stop being readable. */
const SMALLEST_SCALE = 0.6;
/**
 * Android draws all of an SVG into one bitmap, and shows none that is much larger than this or has
 * a side longer than a texture. Past either, the drawing is stretched and a little soft, which only a
 * very large diagram gets to.
 */
const MAX_DRAWN_PIXELS = 16_000_000;
const MAX_DRAWN_SIDE = 8192;

interface StageDiagramProps {
  readonly item: StageDiagramItem;
  readonly scale: number;
  /** How much of its lower edge something else covers. It is drawn in the middle of what is left. */
  readonly coveredBottom: number;
  /** What lies over the end of the drawing. */
  readonly captions: ReactNode;
  /** Beside its zoom, where nothing else on the page has it. */
  readonly name: string | null;
  readonly onScale: (scale: number) => void;
}

/**
 * A Mermaid diagram on the Stage. `sketch` changes nothing here: react-native-svg implements neither
 * filter that web roughens the lines with.
 */
export function StageDiagram(props: StageDiagramProps) {
  const { scale, onScale } = props;
  /**
   * The scale that fits this device, from when all of it is fitted into the pane until it is zoomed.
   * It keeps to what was covered then, or when the pane last changed its size, as captions come and go.
   */
  const [fit, setFit] = useState<{ readonly scale: number; readonly covered: number } | null>(null);
  const [shared, setShared] = useState(scale);
  if (shared !== scale) {
    setShared(scale);
    setFit(null);
  }
  const shown = fit?.scale ?? scale;
  return (
    <View className="min-h-0 flex-1">
      <DiagramZoom
        name={props.name}
        scale={shown}
        onScale={(next) => {
          setFit(null);
          if (next !== scale) onScale(next);
        }}
        onFit={() => setFit({ scale: shown, covered: props.coveredBottom })}
      />
      <View className="min-h-0 flex-1">
        <Suspense
          fallback={
            <View className="flex-1 items-center justify-center">
              <AppActivityIndicator />
            </View>
          }
        >
          <DrawnDiagram
            {...props}
            scale={shown}
            fitCovered={fit?.covered ?? null}
            onFitted={(fitted) =>
              setFit((previous) =>
                previous && previous.scale !== fitted ? { ...previous, scale: fitted } : previous,
              )
            }
            onResize={() =>
              setFit((previous) => previous && { ...previous, covered: props.coveredBottom })
            }
          />
        </Suspense>
        {props.captions}
      </View>
    </View>
  );
}

/** Beside the diagram, which on a phone has no corner to spare. */
function DiagramZoom({
  name,
  scale,
  onScale,
  onFit,
}: Pick<StageDiagramProps, "name" | "scale" | "onScale"> & { readonly onFit: () => void }) {
  const gt = useGT();
  const percent = Math.round(scale * 100);
  return (
    <View className="shrink-0 flex-row items-center justify-end px-1">
      {name === null ? null : <StageItemName name={name} className="flex-1 pl-3" />}
      <IconButton
        icon="minus"
        accessibilityLabel={gt`Zoom out`}
        disabled={scale <= STAGE_SCALE.min}
        onPress={() => onScale(stepStageScale(scale, "out"))}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Reset zoom (${{ percent }}%)`}
        accessibilityState={{ disabled: scale === 1 }}
        disabled={scale === 1}
        onPress={() => onScale(1)}
        className="min-h-11 min-w-14 items-center justify-center"
      >
        <Text className="text-xs text-foreground-muted">{percent}%</Text>
      </Pressable>
      <IconButton
        icon="plus"
        accessibilityLabel={gt`Zoom in`}
        disabled={scale >= STAGE_SCALE.max}
        onPress={() => onScale(stepStageScale(scale, "in"))}
      />
      <IconButton
        icon="arrow.down.right.and.arrow.up.left"
        accessibilityLabel={gt`Fit diagram`}
        onPress={onFit}
      />
    </View>
  );
}

interface DiagramView {
  readonly x: StageDiagramScroll & { readonly drawing: number };
  readonly y: StageDiagramScroll & { readonly drawing: number };
}

const NOWHERE = { pane: 0, content: 0, offset: 0, drawing: 0 };

function DrawnDiagram({
  item,
  scale,
  coveredBottom,
  fitCovered,
  onFitted,
  onResize,
}: StageDiagramProps & {
  /** Draws all of it into what this leaves of the pane instead of at `scale`. */
  readonly fitCovered: number | null;
  /** Is told what scale that is. */
  readonly onFitted: (scale: number) => void;
  readonly onResize: () => void;
}) {
  const gt = useGT();
  const theme = useUniwindTheme();
  const { monoFontFamily } = useAppearanceCodeSurface();
  const { width: windowWidth } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  // The last drawing stays until the next one is ready.
  const diagram = use(loadDiagram(useDeferredValue(item.source)));
  const rows = useRef<ScrollViewInstance>(null);
  const columns = useRef<ScrollViewInstance>(null);
  const [pane, setPane] = useState<{ width: number; height: number } | null>(null);
  const shown = useRef<DiagramView>({ x: NOWHERE, y: NOWHERE });
  /** Where a new size is to be scrolled to, once the scroll views have it. */
  const pending = useRef<{ x?: number; y?: number }>({});
  const revealed = useRef("");
  /** The axes a finger moves, and those that go on after a flick. */
  const moving = useRef(new Set<string>());

  const fitted =
    diagram.status === "ready"
      ? Math.min(diagram.width, Math.max(windowWidth - 2 * PADDING, diagram.width * SMALLEST_SCALE))
      : 0;
  const freeOf = (covered: number) => (pane ? Math.max(pane.height / 2, pane.height - covered) : 0);
  const freeHeight = freeOf(coveredBottom);
  const fitScale =
    fitCovered !== null && pane && diagram.status === "ready"
      ? Math.min(
          STAGE_SCALE.max,
          (pane.width - 2 * PADDING) / fitted,
          ((freeOf(fitCovered) - 2 * PADDING) * diagram.width) / diagram.height / fitted,
        )
      : null;
  const width = fitted * (fitScale ?? scale);
  const height = diagram.status === "ready" ? (width * diagram.height) / diagram.width : 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the scale that fits comes from the measured pane, and the controls above it show it
  useLayoutEffect(() => {
    if (fitScale !== null) onFitted(fitScale);
  }, [fitScale, onFitted]);
  const drawnSvg = diagram.status === "ready" ? diagram.svg : null;
  const accent = theme["--color-warning-foreground"];
  const focusedSvg =
    diagram.status === "ready"
      ? focusMermaidSvg(diagram.svg, diagram.edges(), item.highlightNodes, {
          stroke: accent,
          fill: themeColorWithAlpha(accent, 0.18),
        })
      : null;
  // Ids that light nothing up are no place to go to either.
  const highlight = focusedSvg === drawnSvg ? "" : (item.highlightNodes?.join("\n") ?? "");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native views for a new size or highlight
  useLayoutEffect(() => {
    if (!pane || !drawnSvg || width === 0) return;
    const before = shown.current;
    const along = (size: number, drawing: number, offset: number) => ({
      pane: size,
      content: Math.max(size, drawing + 2 * PADDING),
      drawing,
      offset,
    });
    const next = {
      x: along(pane.width, width, before.x.offset),
      y: along(freeHeight, height, before.y.offset),
    };
    const isFirst = before.x.drawing === 0;
    const isZoomed = before.x.drawing !== width || before.y.drawing !== height;
    const isResized = isZoomed || before.y.pane !== freeHeight;
    let [x, y] = [before.x.offset, before.y.offset];
    if (!isFirst && isZoomed) {
      x = stageDiagramZoomed(before.x, next.x);
      y = stageDiagramZoomed(before.y, next.y);
    }
    const bounds = highlight === "" ? null : mermaidNodeBounds(drawnSvg, highlight.split("\n"));
    const reveal = (at: DiagramView["x"], offset: number, from: number, to: number) => {
      const start = (at.content - at.drawing) / 2;
      return stageDiagramReveal(
        { ...at, offset },
        start + from * at.drawing,
        start + to * at.drawing,
      );
    };
    const isNew = highlight !== revealed.current;
    // What was in view before a zoom or the captions stays in view, and what is new comes into view.
    const wasInView =
      bounds !== null &&
      !isFirst &&
      reveal(before.x, before.x.offset, bounds.left, bounds.right) === before.x.offset &&
      reveal(before.y, before.y.offset, bounds.top, bounds.bottom) === before.y.offset;
    if (bounds && moving.current.size === 0 && (isNew || (isResized && wasInView))) {
      x = reveal(next.x, x, bounds.left, bounds.right);
      y = reveal(next.y, y, bounds.top, bounds.bottom);
    }
    revealed.current = highlight;
    shown.current = { x: { ...next.x, offset: x }, y: { ...next.y, offset: y } };
    if (x === before.x.offset && y === before.y.offset) return;
    const animated = !isZoomed && !reducedMotion;
    pending.current = isZoomed ? { x, y } : {};
    columns.current?.scrollTo({ x, animated });
    rows.current?.scrollTo({ y, animated });
  }, [pane, freeHeight, drawnSvg, width, height, highlight, reducedMotion]);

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
  const svg = mermaidSvgForNative(
    focusedSvg ?? diagram.svg,
    diagramColors({
      background: theme["--color-sheet"],
      foreground: theme["--color-foreground"],
      accent: theme["--color-primary"],
      monoFontFamily,
    }),
  );
  const density = PixelRatio.get();
  const stretch = Math.max(
    1,
    Math.sqrt((width * height * density ** 2) / MAX_DRAWN_PIXELS),
    (Math.max(width, height) * density) / MAX_DRAWN_SIDE,
  );
  const followHand = (axis: "x" | "y") => ({
    onScrollBeginDrag: () => {
      // A finger that stops a flick can end it without a word.
      moving.current.delete(`${axis} flick`);
      moving.current.add(axis);
    },
    onScrollEndDrag: () => void moving.current.delete(axis),
    onMomentumScrollBegin: () => void moving.current.add(`${axis} flick`),
    onMomentumScrollEnd: () => void moving.current.delete(`${axis} flick`),
  });
  return (
    <ScrollView
      ref={rows}
      className="flex-1"
      contentContainerStyle={{
        flexGrow: 1,
        paddingBottom: coveredBottom,
      }}
      scrollEventThrottle={16}
      onLayout={({ nativeEvent: { layout } }) => {
        if (pane?.width === layout.width && pane.height === layout.height) return;
        setPane({ width: layout.width, height: layout.height });
        onResize();
      }}
      onContentSizeChange={() => {
        const { y } = pending.current;
        if (y === undefined) return;
        delete pending.current.y;
        rows.current?.scrollTo({ y, animated: false });
      }}
      onScroll={({ nativeEvent }) => {
        const { y } = shown.current;
        shown.current = {
          ...shown.current,
          y: { ...y, offset: Math.max(0, nativeEvent.contentOffset.y) },
        };
      }}
      {...followHand("y")}
    >
      <ScrollView
        ref={columns}
        horizontal
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: PADDING,
        }}
        scrollEventThrottle={16}
        onContentSizeChange={() => {
          const { x } = pending.current;
          if (x === undefined) return;
          delete pending.current.x;
          columns.current?.scrollTo({ x, animated: false });
        }}
        onScroll={({ nativeEvent }) => {
          const { x } = shown.current;
          shown.current = {
            ...shown.current,
            x: { ...x, offset: Math.max(0, nativeEvent.contentOffset.x) },
          };
        }}
        {...followHand("x")}
      >
        <View
          accessible
          accessibilityRole="image"
          accessibilityLabel={item.title ?? gt`Diagram`}
          style={{ width, height }}
        >
          <View
            style={{
              width: width / stretch,
              height: height / stretch,
              transform: [{ scale: stretch }],
              transformOrigin: "top left",
            }}
          >
            <SvgXml xml={svg} width="100%" height="100%" />
          </View>
        </View>
      </ScrollView>
    </ScrollView>
  );
}
