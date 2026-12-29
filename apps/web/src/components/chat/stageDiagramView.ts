import { stageDiagramReveal } from "@t3tools/client-runtime/stage/diagram";
import { clampStageScale } from "@t3tools/contracts/stage";

import { observeResize } from "~/lib/observeResize";
import { STAGE_DIAGRAM_ANIMATION } from "./stageScreenshot";

const ZOOM_MS = 200;
/** Long enough to follow where it goes, which can be several screens away. */
const MOVE_MS = 320;
const DRAG_PX = 4;
/** A wheel does not say when it stops, and neither does a scroll that goes on after a flick. */
const WHEEL_END_MS = 200;
const PAN_END_MS = 150;

interface Point {
  readonly x: number;
  readonly y: number;
}

const middle = ({ left, top, width, height }: DOMRect): Point => ({
  x: left + width / 2,
  y: top + height / 2,
});

/**
 * Zoom and movement of the drawing in a pane that scrolls. It is always laid out at the size it is
 * shown at, so it stays sharp and the browser can scroll all of it. A change is made at once and
 * then played from what was in view. Until a gesture ends, nobody else hears of its zoom.
 */
export function connectStageDiagram(
  view: HTMLElement,
  /** The element in it that is as large as the drawing. */
  canvas: HTMLElement,
  initialScale: number,
  onZoom: (scale: number) => void,
  highlighted: () => readonly Element[],
) {
  const win = view.ownerDocument.defaultView!;
  const listening = new AbortController();
  let scale = initialScale;
  /** Of the Stage, which a gesture leaves behind until it ends. */
  let shared = initialScale;
  let drag: (Point & { id: number; left: number; top: number }) | null = null;
  let dragged = false;
  /** Each with the scale it began at. */
  let pinch: { distance: number; from: number; point: Point; held: Point } | null = null;
  let wheel: { end: number; from: number; point: Point; held: Point } | null = null;
  /** Large captions lie over the end of the pane. */
  const coveredHeight = () =>
    Number.parseFloat(win.getComputedStyle(view).scrollPaddingBottom) || 0;
  const freeHeight = () => view.clientHeight - coveredHeight();
  /** Of the pane when it last moved. A call's controls take some of it, and a full window gives some. */
  let height = freeHeight();
  let pannedAt = -Infinity;

  const drawing = () => view.querySelector<SVGSVGElement>("svg[data-stage-diagram]");
  const glides = (svg: SVGSVGElement) =>
    svg.getAnimations().filter(({ id }) => id === STAGE_DIAGRAM_ANIMATION);
  /** Set on the two elements it is for: all of the drawing inherits a variable, which takes 4 times as long. */
  const setScale = (next: number) => {
    scale = next;
    view.toggleAttribute("data-zoomed", next > 1);
    const svg = drawing();
    if (!svg) return;
    const width = `min(${svg.width.baseVal.value}px, 100cqi) * ${next}`;
    svg.style.maxWidth = "none";
    svg.style.width = `calc(${width})`;
    canvas.style.width = `max(100%, ${width})`;
  };
  /** The part of the drawing at a point on screen, which is the same part at every size. */
  const partAt = (point: Point): Point => {
    const box = drawing()?.getBoundingClientRect();
    if (!box?.width || !box.height) return { x: 0.5, y: 0.5 };
    return { x: (point.x - box.left) / box.width, y: (point.y - box.top) / box.height };
  };
  const zoomAt = (next: number, point: Point, held: Point) => {
    setScale(next);
    const box = drawing()?.getBoundingClientRect();
    if (!box) return;
    view.scrollLeft += box.left + held.x * box.width - point.x;
    view.scrollTop += box.top + held.y * box.height - point.y;
  };

  /**
   * Plays a change from what is in view now, also when that is the middle of another one. The change
   * finds the drawing at rest.
   */
  const play = (change: () => void, duration = MOVE_MS) => {
    const svg = drawing();
    const from = svg?.getBoundingClientRect();
    if (svg) for (const glide of glides(svg)) glide.cancel();
    change();
    const to = svg?.getBoundingClientRect();
    if (!svg || !from?.width || !to?.width) return;
    if (win.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const x = from.left - to.left;
    const y = from.top - to.top;
    const size = from.width / to.width;
    if (Math.abs(x) < 1 && Math.abs(y) < 1 && Math.abs(size - 1) < 0.001) return;
    svg.animate(
      { transform: [`translate(${x}px, ${y}px) scale(${size})`, "translate(0px, 0px) scale(1)"] },
      {
        id: STAGE_DIAGRAM_ANIMATION,
        duration,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );
  };
  /** Leaves the drawing where a glide has brought it, for the user to go on from there. */
  const takeOver = () => {
    const svg = drawing();
    const running = svg ? glides(svg) : [];
    if (running.length === 0) return;
    const point = middle(view.getBoundingClientRect());
    const held = partAt(point);
    for (const glide of running) glide.cancel();
    zoomAt(scale, point, held);
  };

  /** Where to scroll to have these in view. Measured now, so before anything on them glides. */
  const revealing = (parts: readonly Element[], paneHeight = freeHeight()) => {
    const pane = view.getBoundingClientRect();
    const boxes = parts
      .map((part) => part.getBoundingClientRect())
      .filter(({ width }) => width > 0);
    if (boxes.length === 0) return null;
    const { scrollLeft, scrollTop } = view;
    const x = scrollLeft - pane.left;
    const y = scrollTop - pane.top;
    return {
      left: stageDiagramReveal(
        { pane: view.clientWidth, content: view.scrollWidth, offset: scrollLeft },
        x + Math.min(...boxes.map(({ left }) => left)),
        x + Math.max(...boxes.map(({ right }) => right)),
      ),
      top: stageDiagramReveal(
        { pane: paneHeight, content: view.scrollHeight - coveredHeight(), offset: scrollTop },
        y + Math.min(...boxes.map(({ top }) => top)),
        y + Math.max(...boxes.map(({ bottom }) => bottom)),
      ),
    };
  };

  /** Makes a change, and moves on only for what was highlighted in view before it to stay there. */
  const keepingHighlight = (change: () => void) => {
    const { scrollLeft, scrollTop } = view;
    const resting = revealing(highlighted(), height);
    height = freeHeight();
    change();
    if (resting?.left !== scrollLeft || resting.top !== scrollTop) return;
    const target = revealing(highlighted());
    if (target) view.scrollTo({ ...target, behavior: "instant" });
  };
  /** Zooms around the middle of the pane. */
  const zoomToShared = () => {
    if (shared === scale) return;
    const point = middle(view.getBoundingClientRect());
    play(() => keepingHighlight(() => zoomAt(shared, point, partAt(point))), ZOOM_MS);
  };
  const toPercent = (value: number) => Math.round(value * 100) / 100;
  const endGesture = ({ from, point, held }: { from: number; point: Point; held: Point }) => {
    pinch = null;
    wheel = null;
    if (toPercent(scale) === toPercent(from)) {
      // It has changed nothing, so it says nothing, and what came meanwhile applies now.
      zoomAt(from, point, held);
      zoomToShared();
      return;
    }
    zoomAt(toPercent(scale), point, held);
    if (scale !== shared) onZoom(scale);
  };
  const endWheel = () => {
    if (!wheel) return;
    win.clearTimeout(wheel.end);
    endGesture(wheel);
  };

  const handleWheel = (event: WheelEvent) => {
    takeOver();
    if (!event.ctrlKey && !event.metaKey) {
      pannedAt = win.performance.now();
      return;
    }
    event.preventDefault();
    const unit = event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : view.clientHeight;
    // One notch of a mouse wheel is a hundred pixels, and a pinch on a trackpad only a few at a time.
    const turned = Math.min(24, Math.max(-24, event.deltaY * unit));
    const at = { x: event.clientX, y: event.clientY };
    const moved = !wheel || Math.hypot(at.x - wheel.point.x, at.y - wheel.point.y) > DRAG_PX;
    // Kept over the whole gesture: at its start there can be too little to scroll to hold it there.
    const { point, held } = wheel && !moved ? wheel : { point: at, held: partAt(at) };
    const from = wheel?.from ?? scale;
    zoomAt(clampStageScale(scale * 2 ** (turned * -0.0125)), point, held);
    win.clearTimeout(wheel?.end);
    wheel = { end: win.setTimeout(endWheel, WHEEL_END_MS), from, point, held };
  };

  const handleTouch = (event: TouchEvent) => {
    const [first, second] = event.touches;
    if (!first || !second) {
      if (event.type === "touchmove") pannedAt = win.performance.now();
      if (event.type === "touchstart") takeOver();
      if (pinch) endGesture(pinch);
      return;
    }
    // Two fingers scroll otherwise, against the zoom.
    if (event.type === "touchstart" && event.cancelable) event.preventDefault();
    const point = {
      x: (first.clientX + second.clientX) / 2,
      y: (first.clientY + second.clientY) / 2,
    };
    const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
    if (!pinch) {
      endWheel();
      takeOver();
      pinch = { distance: Math.max(1, distance), from: scale, point, held: partAt(point) };
      return;
    }
    pinch.point = point;
    zoomAt(clampStageScale((pinch.from * distance) / pinch.distance), point, pinch.held);
  };

  const handlePointerDown = (event: PointerEvent) => {
    dragged = false;
    const scrolls =
      drawing()?.getClientRects().length &&
      (view.scrollWidth > view.clientWidth || view.scrollHeight > view.clientHeight);
    // The browser scrolls for a finger, with its own momentum.
    if (event.pointerType === "touch" || event.button !== 0 || !scrolls) return;
    takeOver();
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: view.scrollLeft,
      top: view.scrollTop,
    };
  };
  const endDrag = () => {
    drag = null;
    view.removeAttribute("data-panning");
  };
  const handlePointerMove = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    if (event.buttons === 0) return endDrag();
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if (!dragged) {
      if (Math.hypot(x, y) < DRAG_PX) return;
      dragged = true;
      view.setPointerCapture(event.pointerId);
      view.setAttribute("data-panning", "");
    }
    view.scrollTo({ left: drag.left - x, top: drag.top - y, behavior: "instant" });
  };
  const handleClick = (event: MouseEvent) => {
    if (!dragged) return;
    dragged = false;
    event.preventDefault();
    event.stopPropagation();
  };

  /** Whether the user has a hand on the drawing. */
  const isHeld = () =>
    (drag !== null && dragged) ||
    pinch !== null ||
    wheel !== null ||
    win.performance.now() - pannedAt < PAN_END_MS;
  const unobserve = observeResize(view, () => {
    if (isHeld()) height = freeHeight();
    else if (freeHeight() !== height) keepingHighlight(() => {});
  });
  const { signal } = listening;
  view.addEventListener("wheel", handleWheel, { signal, passive: false });
  view.addEventListener("touchstart", handleTouch, { signal, passive: false });
  view.addEventListener("touchmove", handleTouch, { signal, passive: true });
  view.addEventListener("touchend", handleTouch, { signal });
  view.addEventListener("touchcancel", handleTouch, { signal });
  view.addEventListener("pointerdown", handlePointerDown, { signal });
  view.addEventListener("pointermove", handlePointerMove, { signal });
  view.addEventListener("pointerup", endDrag, { signal });
  view.addEventListener("pointercancel", endDrag, { signal });
  view.addEventListener("click", handleClick, { signal, capture: true });
  view.addEventListener(
    "scroll",
    () => {
      const now = win.performance.now();
      if (now - pannedAt < PAN_END_MS) pannedAt = now;
    },
    { signal, passive: true },
  );
  return {
    /** Sizes a new drawing. Between it and the last one there was nothing to scroll. */
    draw(scroll: { readonly left: number; readonly top: number } | undefined) {
      setScale(scale);
      if (scroll) view.scrollTo({ ...scroll, behavior: "instant" });
    },
    play,
    revealing,
    scrollTo: (target: { readonly left: number; readonly top: number }) =>
      view.scrollTo({ ...target, behavior: "instant" }),
    isHeld,
    /** The Stage has another scale, from a button, a call, an agent or another client. */
    zoomTo(next: number) {
      shared = next;
      if (!pinch && !wheel) zoomToShared();
    },
    dispose() {
      unobserve();
      endWheel();
      listening.abort();
    },
  };
}
