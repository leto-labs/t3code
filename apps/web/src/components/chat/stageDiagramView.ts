import { stageDiagramReveal } from "@t3tools/client-runtime/stage/diagram";
import { STAGE_SCALE } from "@t3tools/contracts/stage";
import { uncoveredHeight } from "@t3tools/shared/scrollPages";

import { observeResize } from "~/lib/observeResize";
import { STAGE_DIAGRAM_ANIMATION } from "./stageScreenshot";

const ZOOM_MS = 200;
/** Long enough to follow where it goes, which can be several screens away. */
const MOVE_MS = 320;
const DRAG_PX = 4;
/** What stays in the pane of a drawing that is dragged out of it. */
const KEPT_PX = 48;
/** Keeps a fitted drawing off the controls in the corner. */
const FIT_MARGIN_PX = 12;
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
  /** The element in it that is as large as the drawing. The next one is as high as what is covered. */
  canvas: HTMLElement,
  initialScale: number,
  onZoom: (scale: number) => void,
  /** The scale that fits this window, and null once the pane's counts again. */
  onFitScale: (scale: number | null) => void,
  highlighted: () => readonly Element[],
) {
  const win = view.ownerDocument.defaultView!;
  const listening = new AbortController();
  let scale = initialScale;
  /** Of the pane, which a gesture leaves behind until it ends. */
  let shared = initialScale;
  /**
   * The free height it was fitted into, until it is moved or zoomed. It follows the size of the pane,
   * and not the captions, which come and go.
   */
  let fitHeight: number | null = null;
  /** Added around a drawing that was dragged further than it scrolls. */
  let room = { left: 0, top: 0, right: 0, bottom: 0 };
  /** Offsets count from where the drawing starts to scroll without room around it. */
  let drag: (Point & { id: number; offset: Point; end: Point; from: Point; to: Point }) | null =
    null;
  let dragged = false;
  /** Each with the scale it began at. */
  let pinch: { distance: number; from: number; point: Point; held: Point } | null = null;
  let wheel: { end: number; from: number; point: Point; held: Point } | null = null;
  const freeHeight = () => uncoveredHeight(view);
  const coveredHeight = () => view.clientHeight - freeHeight();
  /** Of the pane when it last moved. A call's controls take some of it, and a full window gives some. */
  let height = freeHeight();
  let pannedAt = -Infinity;

  const drawing = () => view.querySelector<SVGSVGElement>("svg[data-stage-diagram]");
  const glides = (svg: SVGSVGElement) =>
    svg.getAnimations().filter(({ id }) => id === STAGE_DIAGRAM_ANIMATION);
  /** Set on the two elements it is for: all of the drawing inherits a variable, which takes 4 times as long. */
  const setScale = (next: number) => {
    scale = next;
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

  const setRoom = (next: typeof room) => {
    room = next;
    canvas.style.padding = `${next.top}px ${next.right}px ${next.bottom}px ${next.left}px`;
  };
  const clearRoom = () => {
    const { scrollLeft, scrollTop } = view;
    const { left, top } = room;
    setRoom({ left: 0, top: 0, right: 0, bottom: 0 });
    view.scrollTo({ left: scrollLeft - left, top: scrollTop - top, behavior: "instant" });
  };
  /** Sizes the drawing for all of it to be in view, which its margins then center. */
  const fit = (room: number) => {
    const svg = drawing();
    const column = canvas.firstElementChild;
    if (!svg?.getClientRects().length || !column) return;
    clearRoom();
    const px = Number.parseFloat;
    const { paddingTop, paddingBottom } = win.getComputedStyle(view);
    // As it is laid out, also in the middle of a glide.
    const { width, height } = win.getComputedStyle(svg);
    const free = room - px(paddingTop) - px(paddingBottom) - 2 * FIT_MARGIN_PX;
    const grown = Math.min(column.getBoundingClientRect().width / px(width), free / px(height));
    if (grown <= 0) return;
    setScale(Math.min(STAGE_SCALE.max, scale * grown));
    fitHeight = room;
    onFitScale(scale);
  };
  const endFit = () => {
    fitHeight = null;
    onFitScale(null);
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

  /** Shows all of a drawing that has the room for it, but not for the margin around it as well. */
  const showWhole = () => {
    const svg = drawing();
    const box = svg?.getBoundingClientRect();
    if (!svg || !box || box.width > view.clientWidth || box.height > freeHeight()) return;
    // The user has it where it is.
    if (Object.values(room).some((side) => side > 0)) return;
    const target = revealing([svg]);
    if (target) view.scrollTo({ ...target, behavior: "instant" });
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
  /** A drawing that was fitted below the smallest scale can be zoomed from there. */
  const clampZoom = (next: number, from: number) =>
    Math.min(STAGE_SCALE.max, Math.max(Math.min(STAGE_SCALE.min, from), next));
  const toPercent = (value: number) => Math.round(value * 100) / 100;
  const endGesture = ({ from, point, held }: { from: number; point: Point; held: Point }) => {
    pinch = null;
    wheel = null;
    if (toPercent(scale) === toPercent(from)) {
      // It has changed nothing, so it says nothing.
      zoomAt(from, point, held);
      if (fitHeight !== null) fit(fitHeight);
      return;
    }
    // One that was fitted below the smallest scale has to come up to it, for the others in the pane.
    zoomAt(Math.max(STAGE_SCALE.min, toPercent(scale)), point, held);
    endFit();
    if (scale !== shared) onZoom(scale);
  };
  const endWheel = () => {
    if (!wheel) return;
    win.clearTimeout(wheel.end);
    endGesture(wheel);
  };

  /** Something else has decided on the zoom since, or the pane is gone. */
  const dropGesture = () => {
    win.clearTimeout(wheel?.end);
    pinch = null;
    wheel = null;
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
    zoomAt(clampZoom(scale * 2 ** (turned * -0.0125), from), point, held);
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
    zoomAt(clampZoom((pinch.from * distance) / pinch.distance, pinch.from), point, pinch.held);
  };

  const handlePointerDown = (event: PointerEvent) => {
    dragged = false;
    // The browser scrolls for a finger, with its own momentum.
    if (event.pointerType === "touch" || event.button !== 0) return;
    if (!drawing()?.getClientRects().length) return;
    takeOver();
    const box = drawing()!.getBoundingClientRect();
    const pane = view.getBoundingClientRect();
    const offset = { x: view.scrollLeft - room.left, y: view.scrollTop - room.top };
    const kept = { x: Math.min(KEPT_PX, box.width), y: Math.min(KEPT_PX, box.height) };
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      offset,
      end: {
        x: view.scrollWidth - view.clientWidth - room.left - room.right,
        y: view.scrollHeight - view.clientHeight - room.top - room.bottom,
      },
      from: {
        x: offset.x + Math.min(0, box.left + kept.x - pane.right),
        y: offset.y + Math.min(0, box.top + kept.y - pane.bottom),
      },
      to: {
        x: offset.x + Math.max(0, box.right - kept.x - pane.left),
        y: offset.y + Math.max(0, box.bottom - kept.y - pane.top),
      },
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
      fitHeight = null;
    }
    const { offset, end, from, to } = drag;
    const left = Math.min(to.x, Math.max(from.x, offset.x - x));
    const top = Math.min(to.y, Math.max(from.y, offset.y - y));
    const scroll = () =>
      view.scrollTo({ left: left + room.left, top: top + room.top, behavior: "instant" });
    setRoom({
      left: Math.max(0, -left),
      top: Math.max(0, -top),
      right: Math.max(0, left - end.x),
      bottom: Math.max(0, top - end.y),
    });
    scroll();
    // With a scrollbar gutter at both edges, Chromium stops that much before `scrollWidth`.
    const short = left + room.left - view.scrollLeft;
    if (short < 1) return;
    setRoom({ ...room, right: room.right + short });
    scroll();
  };

  /** Whether the user has a hand on the drawing. */
  const isHeld = () =>
    (drag !== null && dragged) ||
    pinch !== null ||
    wheel !== null ||
    win.performance.now() - pannedAt < PAN_END_MS;
  let pane = { width: view.clientWidth, height: view.clientHeight };
  // What comes to lie over the end of the pane changes the size of nothing else in it.
  const unobserve = observeResize([view, canvas.nextElementSibling!], () => {
    const isResized = view.clientWidth !== pane.width || view.clientHeight !== pane.height;
    if (freeHeight() === height && !isResized) return;
    pane = { width: view.clientWidth, height: view.clientHeight };
    if (fitHeight !== null && isResized) fitHeight = freeHeight();
    // One that fits has nothing to scroll, so a wheel that turns over it holds nothing.
    if (fitHeight !== null && isResized && !pinch && !wheel) {
      height = fitHeight;
      fit(fitHeight);
    } else if (isHeld()) height = freeHeight();
    else if (freeHeight() !== height) keepingHighlight(showWhole);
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
  view.addEventListener(
    "scroll",
    () => {
      const now = win.performance.now();
      if (now - pannedAt < PAN_END_MS) pannedAt = now;
    },
    { signal, passive: true },
  );
  return {
    /**
     * Sizes a new drawing, which can be the last one for another width. Between the two there was
     * nothing to scroll.
     */
    draw(
      scroll: { readonly left: number; readonly top: number } | undefined,
      isSameSource: boolean,
    ) {
      setScale(scale);
      if (scroll) view.scrollTo({ ...scroll, behavior: "instant" });
      if (pinch || wheel) return;
      if (fitHeight !== null) fit(fitHeight);
      else if (!isSameSource && !isHeld()) {
        clearRoom();
        showWhole();
      }
    },
    fit() {
      dropGesture();
      play(() => fit(freeHeight()));
    },
    play,
    revealing,
    scrollTo: (target: { readonly left: number; readonly top: number }) =>
      view.scrollTo({ ...target, behavior: "instant" }),
    isHeld,
    /** The pane has another scale, from a button, a call, an agent or another client. */
    zoomTo(next: number) {
      dropGesture();
      shared = next;
      endFit();
      zoomToShared();
    },
    dispose() {
      unobserve();
      dropGesture();
      listening.abort();
    },
  };
}
