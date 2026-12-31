import { stageQuoteOnLine } from "@t3tools/client-runtime/stage";
import { mergeStageFolds, type StageLineRange, type StageMark } from "@t3tools/contracts/stage";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useGT } from "gt-react-native";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentType } from "react";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  Text as NativeText,
  useWindowDimensions,
  View,
} from "react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { WebView } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { LoadingStrip } from "../../components/ui/LoadingStrip";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import {
  type NativeReviewDiffViewProps,
  resolveNativeReviewDiffView,
} from "../diffs/nativeReviewDiffSurface";
import { createNativeReviewDiffTheme } from "../review/nativeReviewDiffAdapter";
import { renderVisibleWhitespace } from "../review/reviewDiffRendering";
import type { HighlightedToken } from "../../lib/highlights";
import { cn } from "../../lib/cn";
import type { ResolvedMobileCodeSurface } from "../../lib/appearancePreferences";
import { useAppearanceCodeSurface } from "../settings/appearance/useAppearanceCodeSurface";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import {
  buildNativeSourceRows,
  buildNativeSourceTokens,
  NATIVE_SOURCE_CONTENT_WIDTH,
  nativeSourceHighlightColors,
  nativeSourceRowId,
} from "./nativeSourceFileAdapter";
import { SourceText } from "@t3tools/mobile-source-text";

import {
  boundedSelectableSourceTokens,
  foldedSourceLines,
  type MarkedSourceToken,
  quotedSourceTokens,
  prepareSourceFileDocument,
  selectableSourceHtml,
} from "./source-file-document";
import { sourceHighlightAtom } from "./sourceHighlightingState";

interface SourceFileSurfaceProps {
  readonly contents: string;
  readonly path: string;
  readonly embedded?: boolean;
  /** How much of its lower edge something else covers. Its last lines can scroll clear of that. */
  readonly coveredBottom?: number;
  readonly onExpandFold?: ((line: number) => void) | undefined;
  readonly foldedRanges?: readonly StageLineRange[] | undefined;
  readonly initialLine?: number | null;
  /** What the Stage marks. Its quotes are painted in the rows of `selectedRowIds`. */
  readonly marks?: readonly StageMark[] | undefined;
  /** Fades the rows that are not in `selectedRowIds`, if any are. */
  readonly dimOthers?: boolean | undefined;
  readonly headerInsetTop?: number;
  readonly selectable?: boolean;
  /** The rows to mark, none if it is empty. Without it, the initial line. */
  readonly selectedRowIds?: ReadonlyArray<string> | undefined;
  readonly onPressLine?: (input: {
    readonly rowId: string;
    readonly gesture: "tap" | "longPress";
  }) => void;
  readonly onRefresh?: () => Promise<void> | void;
}

type SourceHighlightStatus = "highlighting" | "ready" | "error";

const HighlightedSourceLine = function HighlightedSourceLine(props: {
  readonly codeSurface: ResolvedMobileCodeSurface;
  readonly index: number;
  readonly line: string;
  readonly tokens: ReadonlyArray<HighlightedToken | MarkedSourceToken> | null;
  readonly highlighted: boolean;
  /** Only quoted tokens are marked, not the whole line. */
  readonly quotes: boolean;
  readonly dimmed: boolean;
  readonly wordBreak: boolean;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
}) {
  const gt = useGT();
  const selectable = props.onPress === undefined && props.onLongPress === undefined;
  const row = (
    <View
      className={cn(
        "flex-row",
        props.highlighted && (props.quotes ? "bg-primary/5" : "bg-primary/20"),
      )}
      style={{ minHeight: props.codeSurface.rowHeight }}
    >
      <NativeText
        className="select-none pr-3 text-right font-mono text-foreground-tertiary"
        style={{
          opacity: props.dimmed ? 0.62 : 1,
          width: props.codeSurface.gutterWidth,
          fontSize: props.codeSurface.lineNumberFontSize,
          lineHeight: props.codeSurface.rowHeight,
        }}
      >
        {props.index + 1}
      </NativeText>
      <NativeText
        selectable={selectable}
        selectionColorClassName={Platform.OS === "android" ? "accent-focus/32" : undefined}
        numberOfLines={props.wordBreak ? undefined : 1}
        className="flex-1 font-mono font-normal text-foreground"
        style={{
          opacity: props.dimmed ? 0.75 : 1,
          fontSize: props.codeSurface.fontSize,
          lineHeight: props.codeSurface.rowHeight,
          minWidth: props.wordBreak ? undefined : 320,
        }}
      >
        {props.tokens && props.tokens.length > 0
          ? (() => {
              let offset = 0;
              return props.tokens.map((token) => {
                const start = offset;
                offset += token.content.length;

                const fontWeight =
                  token.fontStyle !== null && (token.fontStyle & 2) === 2
                    ? ("700" as const)
                    : ("400" as const);
                const fontStyle =
                  token.fontStyle !== null && (token.fontStyle & 1) === 1
                    ? ("italic" as const)
                    : ("normal" as const);

                return (
                  <NativeText
                    key={`${start}:${token.content.length}:${token.color ?? ""}`}
                    selectable={selectable}
                    selectionColorClassName={
                      Platform.OS === "android" ? "accent-focus/32" : undefined
                    }
                    className={"quoted" in token && token.quoted ? "bg-primary/40" : undefined}
                    style={{
                      color: token.color ?? undefined,
                      fontWeight,
                      fontStyle,
                    }}
                  >
                    {token.content.length > 0 ? renderVisibleWhitespace(token.content) : " "}
                  </NativeText>
                );
              });
            })()
          : renderVisibleWhitespace(props.line || " ")}
      </NativeText>
    </View>
  );
  const onPress = props.onPress;
  const onLongPress = props.onLongPress;
  return onPress || onLongPress ? (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      accessibilityActions={[
        ...(onPress ? [{ name: "activate", label: gt`Select line` }] : []),
        ...(onLongPress ? [{ name: "longpress", label: gt`Select line range` }] : []),
      ]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "activate") onPress?.();
        if (event.nativeEvent.actionName === "longpress") onLongPress?.();
      }}
    >
      {row}
    </Pressable>
  ) : (
    row
  );
};

function useSourceFileModel(props: SourceFileSurfaceProps) {
  const { themeAppearance: theme } = useAppearancePreferences();
  const document = prepareSourceFileDocument(props.contents);
  const { contents: normalizedContents, lines, rowsJson } = document;
  const targetIndex =
    props.initialLine !== null && props.initialLine !== undefined && props.initialLine > 0
      ? Math.min(Math.floor(props.initialLine) - 1, Math.max(0, lines.length - 1))
      : null;
  const highlightAtom = sourceHighlightAtom({
    path: props.path,
    contents: normalizedContents,
    theme,
  });
  const highlightResult = useAtomValue(highlightAtom);
  const tokens = AsyncResult.isSuccess(highlightResult) ? highlightResult.value : null;
  const status: SourceHighlightStatus = AsyncResult.isFailure(highlightResult)
    ? "error"
    : AsyncResult.isSuccess(highlightResult)
      ? "ready"
      : "highlighting";

  return { normalizedContents, lines, rowsJson, status, targetIndex, theme, tokens };
}

function SourceHighlightStatusView(props: { readonly status: SourceHighlightStatus }) {
  const gt = useGT();
  if (props.status === "highlighting") {
    return <LoadingStrip />;
  }
  if (props.status === "error") {
    return (
      <View className="border-b border-border bg-card px-4 py-2">
        <Text className="text-2xs font-t3-medium text-foreground-muted">
          {gt`Plain text`.toUpperCase()}
        </Text>
      </View>
    );
  }
  return null;
}

function useSourceFileRefresh(onRefresh: SourceFileSurfaceProps["onRefresh"]) {
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  const handlePullToRefresh = async () => {
    if (!onRefresh) {
      return;
    }
    setIsPullRefreshing(true);
    // RefreshControl only needs the spinner cleared; the caller surfaces its own errors.
    await settlePromise(async () => onRefresh());
    setIsPullRefreshing(false);
  };
  return { isPullRefreshing, handlePullToRefresh };
}

function NativeSourceFileSurface(
  props: SourceFileSurfaceProps & {
    readonly NativeView: ComponentType<NativeReviewDiffViewProps>;
  },
) {
  const { NativeView, onPressLine, onRefresh, selectedRowIds } = props;
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const safeArea = columnMetrics?.safeArea ?? insets;
  const { codeSurface, codeWordBreak, nativeSourceStyle } = useAppearanceCodeSurface();
  const { themeAppearance, themeId } = useAppearancePreferences();
  const appTheme = useUniwindTheme();
  const { width: viewportWidth } = useWindowDimensions();
  const { lines, rowsJson, status, targetIndex, tokens } = useSourceFileModel(props);
  const { isPullRefreshing, handlePullToRefresh } = useSourceFileRefresh(onRefresh);
  const tokensJson = JSON.stringify(buildNativeSourceTokens(tokens));
  const hasSelection = (selectedRowIds?.length ?? 0) > 0;
  const selectedRowIdsJson = JSON.stringify(
    selectedRowIds ?? (targetIndex === null ? [] : [nativeSourceRowId(targetIndex)]),
  );
  const codeTheme = createNativeReviewDiffTheme(themeAppearance, themeId, appTheme);
  const isHighlighted = hasSelection && props.marks !== undefined;
  const themeJson = JSON.stringify(
    isHighlighted ? nativeSourceHighlightColors(codeTheme, appTheme["--color-primary"]) : codeTheme,
  );
  const styleJson = JSON.stringify(nativeSourceStyle);
  const contentWidth = codeWordBreak
    ? Math.max(240, viewportWidth - codeSurface.gutterWidth - 24)
    : NATIVE_SOURCE_CONTENT_WIDTH;

  return (
    <View className="relative flex-1 bg-sheet">
      <SourceHighlightStatusView status={status} />
      <NativeView
        collapsable={false}
        testID="source-native-code-view"
        style={{ flex: 1 }}
        appearanceScheme={themeAppearance}
        contentResetKey={props.path}
        contentWidth={contentWidth}
        contentInsetTop={props.embedded ? 0 : (props.headerInsetTop ?? safeArea.top)}
        contentInsetBottom={
          (props.coveredBottom ?? 0) +
          (props.embedded ? 0 : safeArea.bottom + (hasSelection ? 128 : 8))
        }
        initialRowIndex={targetIndex ?? -1}
        rowHeight={nativeSourceStyle.rowHeight ?? codeSurface.rowHeight}
        rowsJson={
          isHighlighted
            ? JSON.stringify(buildNativeSourceRows(lines, new Set(selectedRowIds)))
            : rowsJson
        }
        selectedRowIdsJson={selectedRowIdsJson}
        styleJson={styleJson}
        themeJson={themeJson}
        tokensJson={tokensJson}
        onPressLine={({ nativeEvent }) => {
          if (nativeEvent.rowId && nativeEvent.gesture) {
            onPressLine?.({ rowId: nativeEvent.rowId, gesture: nativeEvent.gesture });
          }
        }}
        {...(onRefresh
          ? {
              refreshing: isPullRefreshing,
              onPullToRefresh: () => void handlePullToRefresh(),
            }
          : {})}
      />
    </View>
  );
}

function JavaScriptSourceFileSurface(props: SourceFileSurfaceProps) {
  const gt = useGT();
  const { coveredBottom = 0 } = props;
  const usesAutomaticInsets = Platform.OS === "ios" && !props.embedded;
  const insets = useSafeAreaInsets();
  const appTheme = useUniwindTheme();
  const foreground = appTheme["--color-foreground"];
  const { codeSurface, codeWordBreak, monoFontFamily } = useAppearanceCodeSurface();
  const {
    normalizedContents,
    lines,
    status,
    targetIndex: sourceTarget,
    tokens,
  } = useSourceFileModel(props);
  const [expanded, setExpanded] = useState<readonly number[]>([]);
  const [previousFolds, setPreviousFolds] = useState(props.foldedRanges);
  if (previousFolds !== props.foldedRanges) {
    setPreviousFolds(props.foldedRanges);
    setExpanded([]);
  }
  const folded = props.foldedRanges?.length
    ? foldedSourceLines(
        lines,
        mergeStageFolds(props.foldedRanges).filter((range) => !expanded.includes(range.startLine)),
      )
    : null;
  const targetIndex =
    sourceTarget === null || !folded
      ? sourceTarget
      : Math.min(folded.rowAt(sourceTarget + 1), folded.count - 1);
  const selectableTokens = props.selectable ? boundedSelectableSourceTokens(tokens) : null;
  const listRef = useRef<LegendListRef>(null);
  const { isPullRefreshing, handlePullToRefresh } = useSourceFileRefresh(props.onRefresh);
  const refreshControl = props.onRefresh ? (
    <RefreshControl refreshing={isPullRefreshing} onRefresh={() => void handlePullToRefresh()} />
  ) : undefined;

  const usesLineList = !props.selectable;
  // Android lays out a full selectable TextView on the UI thread, which can stall large files.
  const usesWebSelection = props.selectable === true && Platform.OS === "android";
  const usesTextSelection = props.selectable === true && !usesWebSelection;

  const scrollToTarget = useEffectEvent(() => {
    if (targetIndex === null) return;
    void listRef.current?.scrollToIndex({ index: targetIndex, animated: false, viewPosition: 0.3 });
  });
  // Layout effect so a pending jump is cancelled in the commit that swaps the file.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list to the target line and cancels a pending jump when the file changes
  useLayoutEffect(() => {
    if (sourceTarget === null || !usesLineList) return;
    const frame = requestAnimationFrame(() => scrollToTarget());
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Opening another file at the same line index scrolls the remounted list to it.
  }, [props.path, sourceTarget, usesLineList]);

  const { onPressLine, selectedRowIds, marks, dimOthers } = props;
  const selectedRowIdSet = new Set(selectedRowIds ?? []);
  const hasSelection = selectedRowIdSet.size > 0;
  const renderLine = ({ item, index: row }: { item: string; index: number }) => {
    const index = folded ? folded.lineAt(row) - 1 : row;
    const fold = folded?.folds.find((range) => range.startLine === index + 1);
    if (fold) {
      const count = fold.endLine - fold.startLine + 1;
      return (
        <Pressable
          accessibilityRole="button"
          className="flex-row items-center bg-primary/10"
          style={{ height: codeSurface.rowHeight }}
          onPress={() => {
            setExpanded((current) => [...current, fold.startLine]);
            props.onExpandFold?.(fold.startLine);
          }}
        >
          <View
            className="h-full items-end justify-center border-l-2 border-primary bg-primary/20 pr-3"
            style={{ width: codeSurface.gutterWidth }}
          >
            <SymbolView name="chevron.right" size={10} tintColorClassName="accent-foreground" />
          </View>
          <Text className="px-2 text-xs text-foreground-muted">{gt`Expand folded lines (${{ count }})`}</Text>
        </Pressable>
      );
    }
    const rowId = nativeSourceRowId(index);
    const line = index + 1;
    const held = marks?.filter((mark) => mark.startLine <= line && mark.endLine >= line) ?? [];
    const quotes = held.flatMap((mark) => stageQuoteOnLine(mark, line, item) ?? []);
    const highlighted = selectedRowIds ? selectedRowIdSet.has(rowId) : index === sourceTarget;
    const lineTokens = tokens?.[index] ?? null;
    return (
      <HighlightedSourceLine
        codeSurface={codeSurface}
        index={index}
        line={item}
        tokens={quotes.length > 0 ? quotedSourceTokens(item, lineTokens, quotes) : lineTokens}
        highlighted={highlighted}
        quotes={quotes.length > 0 && quotes.length === held.length}
        dimmed={dimOthers === true && hasSelection && !highlighted}
        wordBreak={codeWordBreak}
        onPress={onPressLine ? () => onPressLine({ rowId, gesture: "tap" }) : undefined}
        onLongPress={onPressLine ? () => onPressLine({ rowId, gesture: "longPress" }) : undefined}
      />
    );
  };

  // One native text view permits document-wide selection; virtualized rows cannot.
  const selectableBlock = usesTextSelection ? (
    <SourceText
      selectable
      style={{
        color: foreground,
        fontFamily: monoFontFamily,
        fontSize: codeSurface.fontSize,
        lineHeight: codeSurface.rowHeight,
      }}
    >
      {selectableTokens
        ? lines.map(
            (
              line,
              index,
            ) => /* oxlint-disable react/no-array-index-key -- Source lines and highlight tokens are stateless positions within the loaded file. */ {
                const lineTokens = selectableTokens[index] ?? null;
                const body =
                  lineTokens && lineTokens.length > 0
                    ? lineTokens.map((token, tokenIndex) => (
                        <SourceText
                          key={`${index}:${tokenIndex}`}
                          style={{
                            color: token.color ?? foreground,
                            fontWeight:
                              token.fontStyle !== null && (token.fontStyle & 2) === 2
                                ? "700"
                                : "400",
                            fontStyle:
                              token.fontStyle !== null && (token.fontStyle & 1) === 1
                                ? "italic"
                                : "normal",
                          }}
                        >
                          {token.content}
                        </SourceText>
                      ))
                    : line;
                return (
                  <SourceText key={index}>
                    {body}
                    {index < lines.length - 1 ? "\n" : ""}
                  </SourceText>
                );
              } /* oxlint-enable react/no-array-index-key */,
          )
        : normalizedContents}
    </SourceText>
  ) : null;

  const webSelection = usesWebSelection ? (
    <WebView
      source={{
        html: selectableSourceHtml(normalizedContents, {
          foreground,
          selection: appTheme["--color-focus"],
          fontSize: codeSurface.fontSize,
          rowHeight: codeSurface.rowHeight,
          wordBreak: codeWordBreak,
          longLineNote: gt`This line is too long for screen readers. Disable line wrapping to read it.`,
        }),
      }}
      originWhitelist={["*"]}
      // Android pastes copied HTML as styled text with collapsed whitespace, so copy plain text.
      // Wrapped text reflows once the WebView reaches its final width, so scroll again then.
      injectedJavaScript={`addEventListener("copy",(event)=>{event.clipboardData.setData("text/plain",getSelection().toString());event.preventDefault();});${
        targetIndex === null
          ? ""
          : `const line=document.getElementById("L${targetIndex + 1}");const reveal=()=>line?.scrollIntoView({block:"center"});reveal();addEventListener("resize",reveal,{once:true});`
      }true;`}
      domStorageEnabled={false}
      cacheEnabled={false}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={(request) => request.url === "about:blank"}
      style={{ flex: 1, backgroundColor: "transparent" }}
    />
  ) : null;

  const list = (
    <LegendList
      ref={listRef}
      // An embedded viewer sits inside another screen's scroll surface.
      renderScrollComponent={props.embedded ? undefined : NativeScrollView}
      contentInsetAdjustmentBehavior={usesAutomaticInsets ? "automatic" : "never"}
      automaticallyAdjustsScrollIndicatorInsets={usesAutomaticInsets}
      refreshControl={refreshControl}
      data={
        folded
          ? Array.from({ length: folded.count }, (_, row) => lines[folded.lineAt(row) - 1]!)
          : lines
      }
      maintainVisibleContentPosition
      keyExtractor={(_line, index) => String(folded?.lineAt(index) ?? index + 1)}
      extraData={{
        tokens,
        targetIndex,
        codeSurface,
        codeWordBreak,
        selectedRowIds,
        marks,
        dimOthers,
        onPressLine,
      }}
      estimatedItemSize={codeSurface.rowHeight}
      getFixedItemSize={codeWordBreak ? undefined : () => codeSurface.rowHeight}
      drawDistance={codeSurface.rowHeight * 40}
      recycleItems
      contentContainerStyle={{
        minWidth: codeWordBreak ? undefined : "100%",
        paddingBottom:
          coveredBottom +
          codeSurface.rowHeight +
          (hasSelection ? 128 + (usesAutomaticInsets ? 0 : insets.bottom) : 0),
        paddingTop: 8,
      }}
      renderItem={renderLine}
    />
  );

  const padded = (
    <ScrollView
      refreshControl={refreshControl}
      className="flex-1"
      contentInsetAdjustmentBehavior={usesAutomaticInsets ? "automatic" : "never"}
      automaticallyAdjustsScrollIndicatorInsets={usesAutomaticInsets}
      contentContainerStyle={{
        paddingBottom: coveredBottom + codeSurface.rowHeight,
        paddingHorizontal: 12,
        paddingTop: 8,
      }}
    >
      {selectableBlock}
    </ScrollView>
  );

  return (
    <View className="relative flex-1 bg-sheet">
      {usesWebSelection ? null : <SourceHighlightStatusView status={status} />}
      {usesLineList ? (
        codeWordBreak ? (
          list
        ) : (
          <ScrollView horizontal bounces={false} className="flex-1">
            {list}
          </ScrollView>
        )
      ) : usesWebSelection ? (
        webSelection
      ) : codeWordBreak ? (
        padded
      ) : (
        <ScrollView horizontal bounces={false} className="flex-1">
          {padded}
        </ScrollView>
      )}
    </View>
  );
}

export function SourceFileSurface(props: SourceFileSurfaceProps) {
  const NativeView = resolveNativeReviewDiffView();
  const { codeWordBreak } = useAppearanceCodeSurface();
  // The native view neither folds, fades rows nor marks part of one. The list stays once it was
  // needed, and with it the row the reader is at, also after the last fold opens.
  const needsList =
    !!props.foldedRanges?.length ||
    props.dimOthers === true ||
    props.marks?.some(({ text }) => text !== undefined) === true;
  const [usedList, setUsedList] = useState(false);
  if (needsList && !usedList) setUsedList(true);
  const surface =
    NativeView && !codeWordBreak && !props.selectable && !usedList ? (
      <NativeSourceFileSurface {...props} NativeView={NativeView} />
    ) : (
      <JavaScriptSourceFileSurface {...props} />
    );
  return surface;
}
