import type { CodeViewItem, File as FileInstance, FileDiff, PostRenderPhase } from "@pierre/diffs";
import { mergeStageFolds, type StageLineRange } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type SyntheticEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { CALL_OVERLAY_ROOM } from "~/components/chat/callOverlayRoom";
import { StyledDiffCodeView } from "~/components/diffs/StyledDiffCodeView";
import { cn } from "~/lib/utils";
import { useClientSettings } from "~/hooks/useSettings";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useDiffThemeName } from "~/lib/diffRendering";
import { isElementOfAnyWindow } from "~/lib/ownerWindow";
import { PREFERRED_HIGHLIGHTER } from "~/lib/syntaxHighlighting";

import { foldedFileDiff } from "./foldedFileDiff";
import foldedSourceCss from "./foldedSource.css?inline";
import readOnlySourceCss from "./readOnlySourcePreview.css?inline";
import {
  FILE_LINK_REVEAL_UNSAFE_CSS,
  isScopedSelectAllEvent,
  SourceFoldRow,
} from "./fileSurfaceChrome";
import {
  type FileSelectionPlacement,
  type FileLineSelectionRange,
  FileSelectionToolbar,
  type ResolvedFileSelection,
  resolveMountedLineSelectionPlacement,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import {
  fileRows,
  isEditableOrSearchTarget,
  isEditableTarget,
  SourceSelection,
} from "./sourceSelection";

export interface ReadOnlySourceQuoteSelection {
  readonly startLine: number;
  readonly endLine: number;
  readonly contents: string;
}

const READ_ONLY_SOURCE_UNSAFE_CSS =
  FILE_LINK_REVEAL_UNSAFE_CSS + "\n" + readOnlySourceCss + "\n" + foldedSourceCss;

/** What Pierre renders the source with: the file or, once it had folds, a diff of it with itself. */
export type SourceInstance = FileInstance<unknown, undefined> | FileDiff<unknown, undefined>;
export type SourcePostRender = (
  container: HTMLElement,
  instance: SourceInstance,
  phase: PostRenderPhase,
) => unknown;

const NO_FOLDS: readonly StageLineRange[] = [];
const holdsFolds = (folds: readonly StageLineRange[], held: readonly StageLineRange[]) =>
  held.every(({ startLine, endLine }) =>
    folds.some((fold) => fold.startLine === startLine && fold.endLine === endLine),
  );

export default function ReadOnlySourcePreview(props: {
  readonly name: string;
  readonly text: string;
  readonly cacheKey?: string;
  readonly onPostRender?: SourcePostRender | undefined;
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
  /** Files with more lines than this render without highlighting; omitted keeps Pierre's limit. */
  readonly tokenizeMaxLength?: number;
  /** Lines to collapse. Whoever sets them takes one out to open it, as `onExpandFold` asks for. */
  readonly foldedRanges?: readonly StageLineRange[] | undefined;
  readonly onExpandFold?: ((startLine: number) => void) | undefined;
  /** Called when all of the file is folded away, which leaves no source to render. */
  readonly onFoldedAway?: (() => void) | undefined;
  readonly onRangeChange?: ((range: FileLineSelectionRange | null) => void) | undefined;
  readonly onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  const { text, onPostRender, onQuoteSelection } = props;
  const folds = mergeStageFolds(props.foldedRanges ?? NO_FOLDS);
  const gt = useGT();
  // The viewer opens folds in the drawing it has, which keeps the line the reader is at in place.
  // It cannot close them or open one in part, so any other change of folds is a new drawing.
  const [drawing, setDrawing] = useState({ id: 0, folds, closed: folds });
  if (folds.length !== drawing.closed.length || !holdsFolds(drawing.closed, folds)) {
    setDrawing(
      holdsFolds(drawing.closed, folds)
        ? { ...drawing, closed: folds }
        : { id: drawing.id + 1, folds, closed: folds },
    );
  }
  const folded =
    drawing.folds.length > 0
      ? foldedFileDiff({ name: props.name, text, cacheKey: props.cacheKey }, drawing.folds)
      : null;
  const isClosed = (gap: StageLineRange) =>
    drawing.closed.some(({ startLine }) => startLine === gap.startLine);
  const foldedAway = folded?.diff === null ? folded.gaps.find((gap) => gap && isClosed(gap)) : null;
  const wrapper = useRef<HTMLDivElement>(null);
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  const [selection] = useState(() => new SourceSelection());
  const file = fileRows(text);
  const rows = folded
    ? {
        ...file,
        sameRun: (first: number, last: number) =>
          !folded.gaps.some(
            (gap) => gap && isClosed(gap) && first < gap.startLine && last >= gap.startLine,
          ),
      }
    : file;
  const openedGaps = useRef<{ readonly instance: object; readonly gaps: Set<number> } | null>(null);
  const viewer = useRef<FileDiff<unknown, undefined> | null>(null);
  const openGaps = useEffectEvent(() => {
    const instance = viewer.current;
    if (!instance || !folded) return;
    if (openedGaps.current?.instance !== instance)
      openedGaps.current = { instance, gaps: new Set() };
    const { gaps } = openedGaps.current;
    for (const [index, gap] of folded.gaps.entries()) {
      if (!gap || isClosed(gap) || gaps.has(index)) continue;
      gaps.add(index);
      instance.expandHunk(index, "both", gap.endLine - gap.startLine + 1);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the viewer owns which gaps it has open, so a fold that was opened here or on another client is opened in it
  useEffect(() => openGaps());
  // CodeView only re-renders a reused item when its version changes; bump it as streaming or
  // refreshed files update text without remounting and losing scroll position.
  const [sourceRevision, setSourceRevision] = useState({
    text: props.text,
    cacheKey: props.cacheKey,
    version: 0,
  });
  if (sourceRevision.text !== props.text || sourceRevision.cacheKey !== props.cacheKey) {
    setSourceRevision({
      text: props.text,
      cacheKey: props.cacheKey,
      version: sourceRevision.version + 1,
    });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the document's selection, which only it reports
  useEffect(() => {
    const root = () => wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const sync = () => {
      const shadowRoot = root();
      if (shadowRoot) selection.sync(shadowRoot, rows);
    };
    // A drag that autoscrolls is usually released outside the preview.
    const release = (event: PointerEvent) => {
      const shadowRoot = root();
      if (shadowRoot) selection.release(event, shadowRoot, rows);
    };
    // The preview's own document: a thread pop-out is another one.
    const doc = wrapper.current?.ownerDocument ?? document;
    const view = doc.defaultView ?? window;
    const element = wrapper.current;
    const allowCopy = (event: Event) => selection.allowCopy(event);
    element?.addEventListener("beforecopy", allowCopy);
    doc.addEventListener("selectionchange", sync);
    view.addEventListener("pointerup", release, true);
    view.addEventListener("pointercancel", release, true);
    return () => {
      element?.removeEventListener("beforecopy", allowCopy);
      doc.removeEventListener("selectionchange", sync);
      view.removeEventListener("pointerup", release, true);
      view.removeEventListener("pointercancel", release, true);
    };
  }, [selection, rows]);
  const copySelection = (event: ClipboardEvent<HTMLDivElement>) => {
    if (isEditableOrSearchTarget(event.nativeEvent)) return;
    const root =
      (isElementOfAnyWindow(event.target)
        ? event.target.closest("diffs-container")?.shadowRoot
        : undefined) ?? wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const copied = root ? selection.copy(root, rows) : undefined;
    if (copied === undefined) return;
    event.clipboardData.setData("text/plain", copied);
    event.preventDefault();
  };
  const selectAllSource = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isScopedSelectAllEvent(event) || isEditableTarget(event.nativeEvent)) return;
    event.preventDefault();
    const root = wrapper.current?.querySelector("diffs-container")?.shadowRoot;
    const pre = root?.querySelector("pre");
    if (!root || !pre || pre.childNodes.length === 0) return;
    selection.selectAll(root, pre, rows);
  };
  const drawSelection = (
    node: HTMLElement,
    instance: FileInstance<unknown, undefined> | FileDiff<unknown, undefined>,
    phase: PostRenderPhase,
  ) => {
    if (phase !== "unmount" && node.shadowRoot) {
      selection.render(node.shadowRoot, rows);
      labelFolds(node.shadowRoot);
    }
    viewer.current = phase === "unmount" || "file" in instance ? null : instance;
    if (phase === "mount") openGaps();
    return onPostRender?.(node, instance, phase);
  };
  const labelFolds = (root: ShadowRoot) => {
    for (const row of root.querySelectorAll<HTMLElement>("[data-gutter] [data-expand-index]")) {
      const gap = folded?.gaps[Number(row.dataset.expandIndex)];
      const button = row.querySelector<HTMLElement>("[data-expand-button]");
      const content = row.querySelector<HTMLElement>("[data-separator-content]");
      if (!gap || !button || !content) continue;
      const count = gap.endLine - gap.startLine + 1;
      const label = gt`Expand folded lines (${{ count }})`;
      button.tabIndex = 0;
      button.ariaLabel = label;
      content.dataset.foldLabel = label;
    }
  };
  const { onExpandFold } = props;
  /** Opens the fold an event is on, in place of the viewer, which would not tell anyone. */
  const expandFold = (event: SyntheticEvent, on: string) => {
    if (!onExpandFold || !folded?.diff) return;
    const path = event.nativeEvent.composedPath().filter(isElementOfAnyWindow);
    if (!path.some((element) => element.matches(on))) return;
    const row = path.find((element) => element.matches("[data-expand-index]"));
    const gap = folded.gaps[Number(row?.getAttribute("data-expand-index") ?? -1)];
    if (!gap) return;
    event.preventDefault();
    event.stopPropagation();
    onExpandFold(gap.startLine);
  };
  const source: CodeViewItem<unknown> = folded?.diff
    ? { id: "source", type: "diff", version: sourceRevision.version, fileDiff: folded.diff }
    : {
        id: "source",
        type: "file",
        version: sourceRevision.version,
        file: {
          name: props.name,
          contents: props.text,
          ...(props.cacheKey ? { cacheKey: props.cacheKey } : {}),
        },
      };
  const items = [source];
  const resolveQuoteSelection = (): ResolvedFileSelection | null => {
    if (!scrollContainer) return null;
    const shadowRoot = scrollContainer.querySelector("diffs-container")?.shadowRoot;
    if (!shadowRoot) return null;
    const range = selection.selectedLineRange(shadowRoot, rows);
    if (!range) return null;
    const bounds = scrollContainer.getBoundingClientRect();
    let placement: FileSelectionPlacement | null = null;
    const browserSelection = scrollContainer.ownerDocument.defaultView?.getSelection();
    let composedRange: StaticRange | undefined;
    try {
      composedRange = browserSelection?.getComposedRanges({ shadowRoots: [shadowRoot] })[0];
    } catch {
      composedRange = undefined;
    }
    if (
      composedRange &&
      shadowRoot.contains(composedRange.startContainer) &&
      shadowRoot.contains(composedRange.endContainer)
    ) {
      const domRange = scrollContainer.ownerDocument.createRange();
      try {
        domRange.setStart(composedRange.startContainer, composedRange.startOffset);
        domRange.setEnd(composedRange.endContainer, composedRange.endOffset);
        placement = resolveVisibleSelectionPlacement(bounds, Array.from(domRange.getClientRects()));
      } catch {
        placement = null;
      }
    }
    const resolvedPlacement =
      placement ?? resolveMountedLineSelectionPlacement(shadowRoot, bounds, range);
    return resolvedPlacement ? { range, placement: resolvedPlacement } : null;
  };
  return (
    <div
      ref={wrapper}
      className="contents"
      aria-keyshortcuts="Space Shift+Space"
      data-stage-folds={
        folded
          ? JSON.stringify(
              folded.gaps.flatMap((gap) =>
                gap && isClosed(gap) ? [{ startLine: gap.startLine, endLine: gap.endLine }] : [],
              ),
            )
          : undefined
      }
      onCopy={copySelection}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") expandFold(event, "[data-expand-button]");
        else selectAllSource(event);
      }}
      onClickCapture={(event) => expandFold(event, "[data-expand-button],[data-separator-content]")}
      onPointerDown={(event) => {
        if (isElementOfAnyWindow(event.target) && event.target.closest("[data-search-panel]")) {
          return;
        }
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        selection.press(event.nativeEvent, root ?? undefined, rows);
      }}
      // Scrolling unmounts rows, and a selection made in the same task has not been reported yet.
      onScrollCapture={(event) => {
        const root = event.currentTarget.querySelector("diffs-container")?.shadowRoot;
        if (root) selection.sync(root, rows);
      }}
    >
      {foldedAway ? (
        <div className="min-h-0 flex-1 overflow-auto bg-background font-mono">
          <SourceFoldRow
            ref={() => props.onFoldedAway?.()}
            count={foldedAway.endLine - foldedAway.startLine + 1}
            gutterWidth="7ch"
            onExpand={() => onExpandFold?.(foldedAway.startLine)}
          />
        </div>
      ) : (
        <div
          // Not keyed on the text: a file that grows or finishes downloading keeps its scroll position.
          key={`${props.name}:${resolvedTheme}:${drawing.id}`}
          className="contents"
        >
          <StyledDiffCodeView<unknown>
            // Mounts after the diff worker pool is ready, which can be after this component commits.
            containerRef={setScrollContainer}
            className={cn(
              "file-preview-virtualizer min-h-0 flex-1 overflow-auto",
              CALL_OVERLAY_ROOM,
            )}
            items={items}
            unsafeCSSExtra={READ_ONLY_SOURCE_UNSAFE_CSS}
            keepsDiffSelection={false}
            options={{
              disableFileHeader: true,
              diffStyle: "unified",
              diffIndicators: "none",
              hunkSeparators: "line-info-basic",
              // Folds open whole, however long, and one of a single line is still a fold.
              expansionLineCount: Number.MAX_SAFE_INTEGER,
              collapsedContextThreshold: 0,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              preferredHighlighter: PREFERRED_HIGHLIGHTER,
              ...(props.tokenizeMaxLength === undefined
                ? {}
                : { tokenizeMaxLength: props.tokenizeMaxLength }),
              themeType: resolvedTheme,
              onPostRender: drawSelection,
            }}
          />
        </div>
      )}
      {onQuoteSelection && !foldedAway ? (
        <FileSelectionToolbar
          container={scrollContainer}
          resetKey={`${props.name}:${resolvedTheme}:${sourceRevision.version}`}
          resolveSelection={resolveQuoteSelection}
          onRangeChange={props.onRangeChange}
          onQuote={(range) => {
            onQuoteSelection({ ...range, contents: text });
            selection.clear();
            scrollContainer?.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}
