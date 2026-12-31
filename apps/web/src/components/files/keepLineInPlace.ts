import type { PostRenderPhase } from "@pierre/diffs";
import { uncoveredHeight } from "@t3tools/shared/scrollPages";

import { FILE_LINK_REVEAL_ATTRIBUTE } from "./fileSurfaceChrome";

/** The lines the reader looks at, and how far below the scroller's top they start. */
interface Place {
  readonly first: number;
  readonly last: number;
  readonly offset: number;
}

interface Viewer {
  /** Has the viewer measure its rows, if it only does so in its next render. */
  readonly measure: () => void;
  /** Scrolls to a line whose row is not drawn. It does not arrive if the user or a reveal scrolls. */
  readonly bring: (line: number, onDone: (arrived: boolean) => void) => void;
  /** Hears of a scroll position that shows the same place. */
  readonly onMove: (from: number, to: number) => void;
}

const watched = new WeakMap<HTMLElement, (viewer: Viewer, mounted: boolean) => void>();

const rootOf = (scroller: HTMLElement) =>
  scroller.querySelector("diffs-container")?.shadowRoot ?? null;

/** What wraps lines anew, gives them another height, or leaves another room for them. */
const layoutOf = (scroller: HTMLElement) =>
  [
    scroller.clientWidth,
    scroller.clientHeight,
    getComputedStyle(scroller).getPropertyValue("--diffs-line-height"),
  ].join(" ");

/** The marked lines that show in full, or else the first line that does. Null if none wraps. */
function findPlace(scroller: HTMLElement): Place | null {
  const root = rootOf(scroller);
  if (root?.querySelector("pre")?.dataset.overflow !== "wrap") return null;
  const { top } = scroller.getBoundingClientRect();
  const end = top + uncoveredHeight(scroller);
  let first: { line: number; offset: number; marked: boolean } | undefined;
  let last = 0;
  for (const row of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const marked = row.hasAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
    if (first && !marked) continue;
    const box = row.getBoundingClientRect();
    if (box.height === 0 || box.top < top - 1 || box.bottom > end + 1) continue;
    last = Number(row.dataset.line);
    if (!first?.marked) first = { line: last, offset: box.top - top, marked };
  }
  return first ? { first: first.line, last, offset: first.offset } : null;
}

function watch(scroller: HTMLElement, viewer: Viewer) {
  let place: Place | null = null;
  /** Where `place` was put last. It is less than its offset while the rest would be covered. */
  let offset = 0;
  let layout = layoutOf(scroller);
  let scrollTop = scroller.scrollTop;
  /** Who scrolls: the reader or a reveal, or else the viewer, for a layout that is new to it. */
  let scrolling: "reader" | "viewer" | null = null;
  let bringing = false;
  let frame: number | null = null;

  const moved = () => {
    if (scroller.scrollTop === scrollTop) return;
    const from = scrollTop;
    scrollTop = scroller.scrollTop;
    viewer.onMove(from, scrollTop);
  };
  const look = () => {
    const next = findPlace(scroller);
    if (
      next &&
      next.first === place?.first &&
      (next.last === place.last || offset < place.offset) &&
      Math.abs(next.offset - offset) < 2
    ) {
      moved();
      return;
    }
    place = next;
    offset = next?.offset ?? 0;
    scrollTop = scroller.scrollTop;
  };
  /** Takes the layout there is, and what shows in it, for what the reader looks at. */
  const accept = () => {
    layout = layoutOf(scroller);
    look();
  };
  /** Whether it is as this left it. Only then, or where a scroll ends, is what shows what is looked at. */
  const isAsLeft = () => layoutOf(scroller) === layout && scroller.scrollTop === scrollTop;
  const rowOf = (line: number) => rootOf(scroller)?.querySelector(`[data-line="${line}"]`);
  const putBack = () => {
    // Closed, or hidden behind another tab.
    if (scroller.clientWidth === 0 || !rootOf(scroller)) return;
    if (!place) return accept();
    const first = rowOf(place.first);
    if (!first) {
      // The viewer has drawn the new layout before this could, for the lines at the old position.
      if (bringing) return;
      bringing = true;
      viewer.bring(place.first, (arrived) => {
        if (!bringing) return;
        bringing = false;
        if (arrived && place && rowOf(place.first)) putBack();
        else accept();
      });
      return;
    }
    bringing = false;
    layout = layoutOf(scroller);
    // Or its next render takes the lines for this scroll position from the heights they had.
    viewer.measure();
    const { top } = first.getBoundingClientRect();
    // A last row that is not drawn is further away than the pane is high.
    const height = (rowOf(place.last)?.getBoundingClientRect().bottom ?? Infinity) - top;
    offset = Math.min(place.offset, Math.max(0, uncoveredHeight(scroller) - height));
    scroller.scrollTop += top - scroller.getBoundingClientRect().top - offset;
    moved();
  };
  scroller.addEventListener(
    "scroll",
    () => {
      if (scroller.scrollTop === scrollTop || scrolling === "reader") return;
      scrolling = layoutOf(scroller) === layout ? "reader" : "viewer";
    },
    { passive: true },
  );
  scroller.addEventListener("scrollend", () => {
    // The viewer draws the rows for its new position in this frame, and shows the old ones until then.
    requestAnimationFrame(() => {
      if (scrolling === "reader") accept();
      // The new layout can be gone again before the observer hears of it.
      else if (scrolling === "viewer" || layoutOf(scroller) !== layout) putBack();
      scrolling = null;
    });
  });
  const resized = () => {
    if (scroller.clientWidth === 0 || layoutOf(scroller) === layout) return;
    if (scrolling === "reader") accept();
    else putBack();
  };
  let observer: ResizeObserver | null = null;

  return (next: Viewer, mounted: boolean) => {
    viewer = next;
    if (mounted || !observer) {
      observer?.disconnect();
      // oxlint-disable-next-line t3code/no-raw-resize-observer -- sets no state, and has to run after the viewer's own observer, so it must be the newer one
      observer = new ResizeObserver(resized);
      observer.observe(scroller);
      // Another line height changes the size of the rows alone.
      if (scroller.firstElementChild) observer.observe(scroller.firstElementChild);
    }
    frame ??= requestAnimationFrame(() => {
      frame = null;
      if (!scrolling && isAsLeft()) look();
    });
  };
}

/**
 * Keeps what the reader looks at in a file in place when it gets another size or line height.
 * Viewers hold the first line at best, and lines between it and a highlight can grow too. Call it
 * after each of a viewer's renders. Diffs have no highlight, and their viewer holds the first line.
 */
export function keepLineInPlace(
  scroller: HTMLElement,
  phase: PostRenderPhase,
  viewer: Viewer,
): void {
  let rendered = watched.get(scroller);
  if (!rendered) watched.set(scroller, (rendered = watch(scroller, viewer)));
  rendered(viewer, phase === "mount");
}
