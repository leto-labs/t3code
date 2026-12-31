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
  /** Hears of a scroll position that shows the same place. */
  readonly onMove: (from: number, to: number) => void;
}

const watched = new WeakMap<HTMLElement, (viewer: Viewer, mounted: boolean) => void>();

const rootOf = (scroller: HTMLElement) =>
  scroller.querySelector("diffs-container")?.shadowRoot ?? null;

/** What wraps lines anew or gives them another height. */
const layoutOf = (scroller: HTMLElement) =>
  `${scroller.clientWidth} ${getComputedStyle(scroller).getPropertyValue("--diffs-line-height")}`;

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
  let scrolling = false;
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
  /** False while the viewer has yet to draw the rows. */
  const putBack = () => {
    const root = rootOf(scroller);
    const first = root?.querySelector(`[data-line="${place?.first}"]`);
    const last = root?.querySelector(`[data-line="${place?.last}"]`);
    if (!place || !first || !last) return false;
    layout = layoutOf(scroller);
    // Or its next render takes the lines for this scroll position from the heights they had.
    viewer.measure();
    const { top } = first.getBoundingClientRect();
    const height = last.getBoundingClientRect().bottom - top;
    offset = Math.min(place.offset, Math.max(0, uncoveredHeight(scroller) - height));
    scroller.scrollTop += top - scroller.getBoundingClientRect().top - offset;
    moved();
    return true;
  };
  scroller.addEventListener(
    "scroll",
    () => {
      if (scroller.scrollTop !== scrollTop && layoutOf(scroller) === layout) scrolling = true;
    },
    { passive: true },
  );
  scroller.addEventListener("scrollend", () => {
    // The viewer draws the rows for its new position in this frame, and shows the old ones until then.
    requestAnimationFrame(() => {
      if (scrolling || layoutOf(scroller) === layout || !putBack()) {
        layout = layoutOf(scroller);
        look();
      }
      scrolling = false;
    });
  });
  const resized = () => {
    if (scroller.clientWidth === 0 || layoutOf(scroller) === layout) return;
    if (place && !scrolling) putBack();
    else {
      layout = layoutOf(scroller);
      look();
    }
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
      // Rows with a new layout are not where the reader had them; the observer puts them back.
      if (!scrolling && layoutOf(scroller) === layout) look();
    });
  };
}

/**
 * Keeps what the reader looks at in a file in place when it gets another width or line height.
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
