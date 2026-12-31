import { STAGE_DIAGRAM_DIMMED_OPACITY } from "@t3tools/client-runtime/stage/diagram";
import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { scrollPages } from "@t3tools/shared/scrollPages";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "./LiveVoiceCaptions.css";
import { fakeTimers, render } from "../../../test/render";

import StageDiagram from "./StageDiagram";
import { captureStage } from "./stageScreenshot";
import { measureStageViewport } from "./stageViewport";

const FLOW = "flowchart LR\n A[Read] --> B[Check]\n B -->|ok| C[Write]\n C --- D[Done]";
const EXTENDED = FLOW.replace("LR", "TD") + "\n D --> E[New]";

const pane = ({
  scale = 1,
  height = 320,
  width = 700,
  onScale = () => undefined,
  ...item
}: Pick<StageDiagramItem, "source" | "highlightNodes" | "sketch"> & {
  readonly scale?: number;
  readonly height?: number;
  readonly width?: number;
  readonly onScale?: (scale: number) => void;
}) => (
  <div data-stage-pane="1" data-stage-item="diagram" style={{ width, height }}>
    <div style={{ display: "flex", height: "100%" }}>
      <StageDiagram {...item} scale={scale} onScale={onScale} onDraw={() => undefined} />
    </div>
  </div>
);

const pixelsOf = async (jpeg: string) => {
  const image = new Image();
  image.src = `data:image/jpeg;base64,${jpeg}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
};

const parts = (svg: SVGSVGElement) =>
  Object.fromEntries(
    [...svg.querySelectorAll<SVGElement>(".pele-node,.pele-edge,.pele-edge-label")].map((part) => [
      `${part.classList[0]}:${part.dataset.id}`,
      Number(getComputedStyle(part).opacity),
    ]),
  );

it("lights the nodes an agent names in the drawing that is there, without moving anything", async () => {
  await using screen = await render(pane({ source: FLOW }));
  const drawing = () => screen.container.querySelector<SVGSVGElement>("svg.pele")!;
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  expect(drawing().dataset.stageDiagram).toBeDefined();
  const svg = drawing();
  const boxes = () =>
    [...svg.querySelectorAll("rect,path,text")].map((shape) => {
      const { x, y, width, height } = shape.getBoundingClientRect();
      return [x, y, width, height];
    });
  const before = boxes();
  expect(new Set(Object.values(parts(svg)))).toEqual(new Set([1]));
  const edges = svg.querySelector(".pele-edges")!;
  using animate = vi.spyOn(Element.prototype, "animate");
  expect(getComputedStyle(edges).filter).toBe("none");
  await screen.rerender(pane({ source: FLOW, sketch: true }));
  expect(getComputedStyle(edges).filter).toContain(`#${svg.dataset.stageDiagram}`);
  expect(getComputedStyle(edges.querySelector("path")!).filter).toBe("none");
  expect(getComputedStyle(svg.querySelector("text")!).filter).toBe("none");

  await screen.rerender(pane({ source: FLOW, highlightNodes: ["A", "B", "gone"] }));
  await vi.waitFor(() =>
    expect(parts(svg)).toEqual({
      "pele-edge:L_A_B_0": 1,
      "pele-edge:L_B_C_0": STAGE_DIAGRAM_DIMMED_OPACITY,
      "pele-edge:L_C_D_0": STAGE_DIAGRAM_DIMMED_OPACITY,
      "pele-edge-label:L_B_C_0": STAGE_DIAGRAM_DIMMED_OPACITY,
      "pele-node:A": 1,
      "pele-node:B": 1,
      "pele-node:C": STAGE_DIAGRAM_DIMMED_OPACITY,
      "pele-node:D": STAGE_DIAGRAM_DIMMED_OPACITY,
    }),
  );
  const stroke = (id: string) =>
    getComputedStyle(svg.querySelector(`.pele-node[data-id="${id}"] rect`)!).stroke;
  expect(stroke("A")).not.toBe(stroke("C"));
  expect(drawing()).toBe(svg);
  expect(boxes()).toEqual(before);
  expect(animate).not.toHaveBeenCalled();

  // Ids that name nothing here fade nothing.
  await screen.rerender(pane({ source: FLOW, highlightNodes: ["Read"], sketch: false }));
  await vi.waitFor(() => expect(new Set(Object.values(parts(svg)))).toEqual(new Set([1])));
  expect(getComputedStyle(edges).filter).toBe("none");
  expect(drawing()).toBe(svg);

  // What an edge joins is not in its id: the author can choose it, and these two share theirs.
  const shared = "flowchart LR\n A_B --> C\n A --> B_C\n A named@--> C";
  await screen.rerender(pane({ source: shared, highlightNodes: ["A", "B_C", "C"] }));
  await vi.waitFor(() =>
    expect(
      [...drawing().querySelectorAll(".pele-edge")].map((part) => getComputedStyle(part).opacity),
    ).toEqual([`${STAGE_DIAGRAM_DIMMED_OPACITY}`, "1", "1"]),
  );

  // Another source is drawn into the same pane, with the highlight it came with.
  const view = screen.container.querySelector("[data-stage-diagram-view]");
  animate.mockClear();
  await screen.rerender(pane({ source: "sequenceDiagram\n A->>B: hi", highlightNodes: ["B"] }));
  await vi.waitFor(() =>
    expect(parts(drawing())).toMatchObject({
      "pele-node:A": STAGE_DIAGRAM_DIMMED_OPACITY,
      "pele-node:B": 1,
    }),
  );
  expect(screen.container.querySelector("[data-stage-diagram-view]")).toBe(view);
  expect(animate).not.toHaveBeenCalled();
  expect(measureStageViewport(screen.container, null)?.panes[0]).toMatchObject({ loaded: true });
});

it("glides matching nodes from their old positions and fades additions without overriding Pele's transforms", async () => {
  await using screen = await render(pane({ source: FLOW }));
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  const node = () => screen.container.querySelector<SVGElement>('.pele-node[data-id="A"]')!;
  const before = node().getBoundingClientRect();
  expect(screen.container.getAnimations({ subtree: true })).toHaveLength(0);
  await screen.rerender(pane({ source: EXTENDED }));
  const moved = node();
  const [glide] = moved.getAnimations();
  expect(glide?.effect?.getTiming().duration).toBe(180);
  glide!.pause();
  glide!.currentTime = 0;
  expect(moved.getBoundingClientRect().x).toBeCloseTo(before.x, 0);
  expect(moved.getBoundingClientRect().y).toBeCloseTo(before.y, 0);
  const start = document.elementFromPoint(
    before.x + before.width / 2,
    before.y + before.height / 2,
  );
  expect(start?.closest(".pele-node")).toBe(moved);
  const added = screen.container.querySelectorAll<SVGElement>(
    '.pele-node[data-id="E"],.pele-edge[data-id="L_D_E_0"]',
  );
  expect(added).toHaveLength(2);
  for (const part of added) expect(part.getAnimations()[0]?.effect?.getTiming().duration).toBe(160);
  glide!.play();
  await vi.waitFor(() => expect(screen.container.getAnimations({ subtree: true })).toHaveLength(0));
  expect(moved.getBoundingClientRect().y).not.toBeCloseTo(before.y, 0);
  for (const part of [moved, ...added]) {
    expect(part.style.transform).toBe("");
    expect(part.style.translate).toBe("");
    expect(part.style.opacity).toBe("");
    expect(getComputedStyle(part).translate).toBe("none");
    expect(getComputedStyle(part).opacity).toBe("1");
  }
});

it("cancels a superseded drawing and captures its replacement at rest", async () => {
  await using screen = await render(pane({ source: FLOW }));
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  await screen.rerender(pane({ source: EXTENDED }));
  const first = screen.container.getAnimations({ subtree: true });
  expect(first.length).toBeGreaterThan(0);
  for (const animation of first) animation.pause();
  await screen.rerender(pane({ source: FLOW + "\n D --> F[Last]" }));
  expect(first.every((animation) => animation.playState === "idle")).toBe(true);
  const last = screen.container.querySelector<SVGElement>('.pele-node[data-id="F"]')!;
  const active = screen.container.getAnimations({ subtree: true });
  for (const animation of active) {
    animation.pause();
    animation.currentTime = 0;
  }
  expect(getComputedStyle(last).opacity).toBe("0");
  const capture = () =>
    captureStage(window, { scope: "pane", pane: 1 }, new AbortController().signal);
  const during = await capture();
  expect(during.kind).toBe("screenshot");
  expect(screen.container.getAnimations({ subtree: true })).toHaveLength(0);
  expect(getComputedStyle(last).opacity).toBe("1");
  expect(during).toEqual(await capture());
});

it("skips source animations for reduced motion and diagrams above either animation budget", async () => {
  await using screen = await render(pane({ source: FLOW }));
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  using animate = vi.spyOn(Element.prototype, "animate");
  {
    const match = window.matchMedia.bind(window);
    using _motion = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        match(query === "(prefers-reduced-motion: reduce)" ? "all" : query),
      );
    await screen.rerender(pane({ source: EXTENDED }));
    expect(screen.container.querySelector('.pele-node[data-id="E"]')).not.toBeNull();
    expect(animate).not.toHaveBeenCalled();
  }
  const large = "flowchart LR\n" + Array.from({ length: 61 }, (_, i) => `N${i}`).join(" --> ");
  await screen.rerender(pane({ source: large }));
  expect(screen.container.querySelectorAll(".pele-node")).toHaveLength(61);
  await screen.rerender(pane({ source: FLOW }));
  const dense = "flowchart LR\n" + Array.from({ length: 90 }, () => "A -->|go| B").join("\n");
  await screen.rerender(pane({ source: dense }));
  expect(screen.container.querySelectorAll(".pele-node")).toHaveLength(2);
  expect(screen.container.querySelectorAll(".pele-edge,.pele-edge-label")).toHaveLength(180);
  expect(animate).not.toHaveBeenCalled();
});

it("keeps labels centered in their nodes in a browser's own capture of the pane", async () => {
  await page.viewport(900, 500);
  const wide = "flowchart LR\n A[A label that fills nearly all of the node it is in]";
  await using screen = await render(pane({ source: wide, sketch: false }));
  await vi.waitFor(() => expect(screen.container.querySelector("svg.pele rect")).not.toBeNull());
  const box = screen.container.querySelector("svg.pele rect")!.getBoundingClientRect();
  const { left } = screen.container.querySelector("[data-stage-pane]")!.getBoundingClientRect();
  const capture = await captureStage(
    window,
    { scope: "pane", pane: 1 },
    new AbortController().signal,
  );
  if (capture.kind !== "screenshot") throw new Error("Missing pane capture");
  const { data, width } = await pixelsOf(capture.screenshot.data);
  const inked: number[] = [];
  const brightness = (pixel: number) => data[pixel]! + data[pixel + 1]! + data[pixel + 2]!;
  for (let pixel = 0; pixel < data.length; pixel += 4)
    if (Math.abs(brightness(pixel) - brightness(0)) > 400) inked.push((pixel / 4) % width);
  const middle = inked.reduce((sum, x) => sum + x, 0) / inked.length;
  // Text that starts where it should be centered has its middle at the node's right edge.
  expect(Math.abs(middle - (box.left + box.right) / 2 + left)).toBeLessThan(box.width / 10);
});

const viewOf = (container: Element) =>
  container.querySelector<HTMLElement>("[data-stage-diagram-view]")!;
const nodeBox = (container: Element, id: string) =>
  container.querySelector(`.pele-node[data-id="${id}"]`)!.getBoundingClientRect();
const middleOf = ({ x, y, width, height }: DOMRect) => ({ x: x + width / 2, y: y + height / 2 });
const settle = (container: Element) => {
  for (const animation of container.getAnimations({ subtree: true })) animation.finish();
};
const ROWS =
  "flowchart TD\n" +
  "ABCDEFGH".split("").join(" --> ") +
  "\n A --> I[Input parts] & J[Join parts] & K[Keep parts] & L[Last part]";

it("zooms around what the user looks at and tells a gesture's zoom once, at its end", async () => {
  const onScale = vi.fn();
  await using screen = await render(pane({ source: ROWS, onScale }));
  await expect.element(screen.getByText("H", { exact: true })).toBeVisible();
  const view = viewOf(screen.container);
  const middle = middleOf(view.getBoundingClientRect());
  /** The part of the drawing in the middle of the pane, also in the middle of a glide. */
  const looksAt = () => {
    const box = screen.container.querySelector("svg.pele")!.getBoundingClientRect();
    return { x: (middle.x - box.x) / box.width, y: (middle.y - box.y) / box.height };
  };
  const before = { part: looksAt(), node: nodeBox(screen.container, "C") };
  await screen.rerender(pane({ source: ROWS, onScale, scale: 2 }));
  const [glide] = screen.container.getAnimations({ subtree: true });
  glide!.pause();
  for (const time of [0, 80, 199]) {
    glide!.currentTime = time;
    expect(looksAt().x).toBeCloseTo(before.part.x, 2);
    expect(looksAt().y).toBeCloseTo(before.part.y, 2);
  }
  glide!.currentTime = 0;
  expect(nodeBox(screen.container, "C").width).toBeCloseTo(before.node.width, 0);
  settle(screen.container);
  expect(nodeBox(screen.container, "C").width).toBeCloseTo(2 * before.node.width, 0);
  expect(onScale).not.toHaveBeenCalled();

  // The first notches have too little to scroll to hold the node there, and the last ones enough.
  await screen.rerender(pane({ source: ROWS, onScale, scale: 1 }));
  settle(screen.container);
  const held = middleOf(nodeBox(screen.container, "L"));
  for (let notch = 0; notch < 4; notch++)
    view.dispatchEvent(
      new WheelEvent("wheel", {
        clientX: held.x,
        clientY: held.y,
        deltaY: -100,
        ctrlKey: true,
        cancelable: true,
      }),
    );
  expect(Math.abs(middleOf(nodeBox(screen.container, "L")).x - held.x)).toBeLessThan(2);
  expect(onScale).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(onScale).toHaveBeenCalledExactlyOnceWith(2.25));

  // At the smallest size there is nothing to turn, so what came meanwhile stands.
  onScale.mockClear();
  await screen.rerender(pane({ source: ROWS, onScale, scale: 0.75 }));
  settle(screen.container);
  const smallest = nodeBox(screen.container, "C").width;
  view.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, ctrlKey: true, cancelable: true }));
  await screen.rerender(pane({ source: ROWS, onScale, scale: 1.5 }));
  expect(nodeBox(screen.container, "C").width).toBeCloseTo(smallest, 0);
  await vi.waitFor(() => {
    settle(screen.container);
    expect(nodeBox(screen.container, "C").width).toBeCloseTo(2 * smallest, 0);
  });
  expect(onScale).not.toHaveBeenCalled();
});

it("moves to highlighted nodes only when they are out of view and nobody is panning", async () => {
  const shown = (highlightNodes: string[], source = ROWS) =>
    pane({ source, scale: 1.5, highlightNodes });
  await using screen = await render(shown(["A"]));
  await expect.element(screen.getByText("A", { exact: true })).toBeVisible();
  const view = viewOf(screen.container);
  const offset = () => ({ left: view.scrollLeft, top: view.scrollTop });
  const isInView = (id: string) => {
    const [box, frame] = [nodeBox(screen.container, id), view.getBoundingClientRect()];
    return (
      box.top >= frame.top &&
      box.bottom <= frame.bottom &&
      box.left >= frame.left &&
      box.right <= frame.right
    );
  };
  expect(isInView("H")).toBe(false);
  const from = nodeBox(screen.container, "H");
  await screen.rerender(shown(["H"]));
  const [glide] = view.getAnimations({ subtree: true }).filter(({ id }) => id);
  glide!.pause();
  glide!.currentTime = 0;
  expect(nodeBox(screen.container, "H").y).toBeCloseTo(from.y, 0);
  settle(screen.container);
  expect(isInView("H")).toBe(true);

  const there = offset();
  await screen.rerender(shown(["G", "H"]));
  settle(screen.container);
  expect(isInView("G")).toBe(true);
  expect(offset()).toEqual(there);
  // Alone, a zoom around the middle would push it out.
  await screen.rerender(pane({ source: ROWS, scale: 1, highlightNodes: ["L"] }));
  settle(screen.container);
  expect(isInView("L")).toBe(true);
  await screen.rerender(pane({ source: ROWS, scale: 2.25, highlightNodes: ["L"] }));
  settle(screen.container);
  expect(isInView("L")).toBe(true);
  // An agent's step sends the two apart, and the second comes while the first still moves.
  await screen.rerender(pane({ source: ROWS, scale: 1, highlightNodes: ["A"] }));
  settle(screen.container);
  view.scrollTo(0, view.scrollHeight);
  await screen.rerender(pane({ source: ROWS, scale: 1, highlightNodes: ["L"] }));
  await screen.rerender(pane({ source: ROWS, scale: 2.25, highlightNodes: ["L"] }));
  settle(screen.container);
  expect(isInView("L")).toBe(true);
  await screen.rerender(shown(["H"]));

  // A drawing that takes the place of this one starts where it was, and then moves on.
  await screen.rerender(shown(["Z"], ROWS + "\n H --> Y --> Z"));
  settle(screen.container);
  expect(isInView("Z")).toBe(true);
  const last = offset();
  const { x, y } = middleOf(view.getBoundingClientRect());
  const press = { pointerId: 1, buttons: 1, bubbles: true };
  using _capture = vi.spyOn(view, "setPointerCapture").mockImplementation(() => {});
  view.dispatchEvent(new PointerEvent("pointerdown", { ...press, clientX: x, clientY: y }));
  view.dispatchEvent(new PointerEvent("pointermove", { ...press, clientX: x, clientY: y + 40 }));
  expect(offset()).toEqual({ left: last.left, top: last.top - 40 });
  await screen.rerender(shown(["A"], ROWS + "\n H --> Y --> Z"));
  expect(offset()).toEqual({ left: last.left, top: last.top - 40 });
});

it("keeps a highlight in view when a call takes the end of the pane", async () => {
  const shown = (height: number, scale: number) =>
    pane({ source: ROWS, scale, height, highlightNodes: ["H"] });
  await using screen = await render(shown(500, 1.5));
  await vi.waitFor(() => expect(screen.container.querySelector("svg.pele")).not.toBeNull());
  const expectInView = () =>
    vi.waitFor(() => {
      settle(screen.container);
      const { top, bottom } = viewOf(screen.container).getBoundingClientRect();
      const box = nodeBox(screen.container, "H");
      expect(box.top).toBeGreaterThanOrEqual(top);
      expect(box.bottom).toBeLessThanOrEqual(bottom);
    });
  await expectInView();
  await screen.rerender(shown(380, 1.5));
  await expectInView();
  await screen.rerender(shown(260, 2.25));
  await expectInView();

  // Captions can lie over more than all of a low pane. Half of it still counts.
  const view = viewOf(screen.container);
  view.style.scrollPaddingBottom = "300px";
  view.scrollTo({ top: 0, behavior: "instant" });
  await screen.rerender(pane({ source: ROWS, scale: 2.25, height: 260, highlightNodes: ["D"] }));
  await vi.waitFor(() => {
    settle(screen.container);
    const { top } = view.getBoundingClientRect();
    const box = nodeBox(screen.container, "D");
    expect((box.top + box.bottom) / 2 - top).toBeCloseTo(view.clientHeight / 4, -1);
  });
  const { scrollTop } = view;
  expect(scrollPages(screen.container, { direction: "down", pages: 1 })).toBe(true);
  await vi.waitFor(() => expect(view.scrollTop).toBeGreaterThan(scrollTop + 50));
});

it("shows a diagram whole above a call's captions, and moves a taller one no further than its node", async () => {
  const shown = (node: string, height: number, room = 200) => (
    <div data-preview-panel-mode="inline" style={{ ["--captions-room" as string]: `${room}px` }}>
      <span data-live-voice-captions-at-end />
      <div data-stage-last-row>{pane({ source: ROWS, height, highlightNodes: [node] })}</div>
    </div>
  );
  await using screen = await render(shown("A", 1000));
  await vi.waitFor(() => expect(screen.container.querySelector("svg.pele")).not.toBeNull());
  const view = viewOf(screen.container);
  const box = (id: string) => {
    settle(screen.container);
    const { top, bottom } = nodeBox(screen.container, id);
    return {
      top: top - view.getBoundingClientRect().top,
      bottom: bottom - view.getBoundingClientRect().top,
    };
  };
  const first = box("A");
  expect(first.top).toBeGreaterThan(0);
  expect(box("H").bottom).toBeLessThan(view.clientHeight - 200);
  await screen.rerender(shown("H", 1000));
  expect(box("A")).toEqual(first);

  await screen.rerender(shown("H", 700));
  await vi.waitFor(() => expect(box("H").bottom).toBeCloseTo(view.clientHeight - 200 - 16, -0.5));
  await screen.rerender(shown("H", 700, 300));
  await vi.waitFor(() => expect(box("H").bottom).toBeCloseTo(view.clientHeight - 300 - 16, -0.5));
});

it("keeps the size of a fitted diagram as captions change, until its pane does", async () => {
  const shown = (room: number, height = 700, node = "A") => (
    <div data-preview-panel-mode="inline" style={{ ["--captions-room" as string]: `${room}px` }}>
      {room > 0 ? <span data-live-voice-captions-at-end /> : null}
      <div data-stage-last-row>{pane({ source: ROWS, height, highlightNodes: [node] })}</div>
    </div>
  );
  await using screen = await render(shown(100));
  await vi.waitFor(() => expect(screen.container.querySelector("svg.pele")).not.toBeNull());
  const view = viewOf(screen.container);
  const drawing = () => {
    settle(screen.container);
    return screen.container.querySelector("svg.pele")!.getBoundingClientRect();
  };
  await screen.getByRole("button", { name: "Fit diagram" }).click();
  const { height } = drawing();
  expect(height).toBeLessThan(view.clientHeight - 100);
  // Larger, with a step to a node that is now below them, moved away, and off.
  await screen.rerender(shown(300));
  await screen.rerender(shown(300, 700, "H"));
  await vi.waitFor(() => {
    settle(screen.container);
    const { bottom } = nodeBox(screen.container, "H");
    expect(bottom).toBeLessThanOrEqual(view.getBoundingClientRect().bottom - 300);
  });
  expect(drawing().height).toBeCloseTo(height, 0);
  await screen.rerender(shown(0));
  // It is in the middle of the whole pane then.
  await vi.waitFor(() =>
    expect(middleOf(drawing()).y).toBeCloseTo(middleOf(view.getBoundingClientRect()).y, -0.5),
  );
  expect(drawing().height).toBeCloseTo(height, 0);

  await screen.rerender(shown(0, 500));
  await vi.waitFor(() => expect(drawing().height).toBeLessThan(500));
  expect(drawing().height).toBeGreaterThan(400);
});

it("fits all of a diagram until the user moves it, and moves one that fits", async () => {
  const onScale = vi.fn();
  const shown = (size: { height: number; width: number }, scale = 1) =>
    pane({ source: ROWS, scale, onScale, ...size });
  await using screen = await render(shown({ width: 700, height: 320 }));
  await expect.element(screen.getByText("H", { exact: true })).toBeVisible();
  const view = viewOf(screen.container);
  const drawing = () => screen.container.querySelector("svg.pele")!.getBoundingClientRect();
  const expectFitted = () =>
    vi.waitFor(() => {
      settle(screen.container);
      const [box, frame] = [drawing(), view.getBoundingClientRect()];
      expect(box.top).toBeGreaterThan(frame.top);
      expect(box.bottom).toBeLessThan(frame.bottom);
      expect(box.left).toBeGreaterThan(frame.left);
      expect(box.right).toBeLessThan(frame.right);
      // As large as fits.
      expect(Math.min(box.left - frame.left, box.top - frame.top)).toBeLessThan(50);
      expect(Math.abs(middleOf(box).x - middleOf(frame).x)).toBeLessThan(2);
      expect(Math.abs(middleOf(box).y - middleOf(frame).y)).toBeLessThan(2);
      expect(view.scrollHeight).toBe(view.clientHeight);
      expect(view.scrollWidth).toBe(view.clientWidth);
    });
  expect(drawing().height).toBeGreaterThan(320);
  await screen.getByRole("button", { name: "Fit diagram" }).click();
  await expectFitted();
  for (const size of [
    { width: 700, height: 500 },
    { width: 260, height: 500 },
  ]) {
    await screen.rerender(shown(size));
    await expectFitted();
  }

  // Nothing of it is out of view, and it moves all the same, but never out of reach.
  using _capture = vi.spyOn(view, "setPointerCapture").mockImplementation(() => {});
  const drag = (x: number, y: number) => {
    const press = { pointerId: 1, buttons: 1, bubbles: true };
    const at = middleOf(view.getBoundingClientRect());
    for (const [type, dx, dy] of [
      ["pointerdown", 0, 0],
      ["pointermove", x, y],
      ["pointerup", x, y],
    ] as const)
      view.dispatchEvent(
        new PointerEvent(type, { ...press, clientX: at.x + dx, clientY: at.y + dy }),
      );
  };
  for (const [x, y] of [
    [60, 90],
    [-110, -130],
  ] as const) {
    const before = drawing();
    drag(x, y);
    expect(drawing().x - before.x).toBeCloseTo(x, 0);
    expect(drawing().y - before.y).toBeCloseTo(y, 0);
  }
  drag(5_000, 5_000);
  const frame = view.getBoundingClientRect();
  expect(drawing().left).toBeLessThan(frame.right);
  expect(drawing().top).toBeLessThan(frame.bottom);
  const own = drawing().width;
  await screen.rerender(shown({ width: 260, height: 400 }));
  expect(drawing().width).toBeCloseTo(own, 0);

  // What fits here is for this window alone, and a step from there is the zoom of the pane.
  expect(onScale).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Zoom in" }).click();
  settle(screen.container);
  expect(drawing().width).toBeGreaterThan(own);
  expect(onScale).toHaveBeenCalledOnce();
  await screen.rerender(shown({ width: 700, height: 320 }));
  await screen.getByRole("button", { name: "Fit diagram" }).click();
  await expectFitted();
  await screen.rerender(shown({ width: 700, height: 320 }, 1.5));
  settle(screen.container);
  expect(drawing().height).toBeGreaterThan(320);
});

it("zooms its pane on from a fit, and publishes no gesture that something overtook", async () => {
  const onScale = vi.fn();
  const shown = (scale: number, height = 320) => pane({ source: ROWS, scale, height, onScale });
  await using screen = await render(shown(1.8));
  await expect.element(screen.getByText("H", { exact: true })).toBeVisible();
  const view = viewOf(screen.container);
  const click = (name: string | RegExp) => screen.getByRole("button", { name }).click();
  const turnWheel = (ctrlKey: boolean) =>
    view.dispatchEvent(new WheelEvent("wheel", { deltaY: -20, ctrlKey, cancelable: true }));
  const percent = (value: number) =>
    expect.element(screen.getByRole("button", { name: `Reset zoom (${value}%)` })).toBeVisible();

  await click("Fit diagram");
  expect(onScale).not.toHaveBeenCalled();
  await click("Zoom in");
  expect(onScale).toHaveBeenCalledExactlyOnceWith(0.75);
  await screen.rerender(shown(0.75));
  await percent(75);
  // It fits at less than 75 percent, so this step comes to the scale that the pane still has.
  await click("Fit diagram");
  await click("Zoom in");
  await percent(75);
  expect(onScale).toHaveBeenCalledOnce();
  await click("Fit diagram");
  await click(/^Reset zoom/);
  expect(onScale).toHaveBeenLastCalledWith(1);
  await screen.rerender(shown(1.8));
  onScale.mockClear();

  await click("Fit diagram");
  turnWheel(false);
  await screen.rerender(shown(1.8, 500));
  await vi.waitFor(() => {
    settle(screen.container);
    const height = screen.container.querySelector("svg.pele")!.getBoundingClientRect().height;
    expect(height).toBeGreaterThan(400);
    expect(height).toBeLessThan(500);
  });

  await screen.rerender(shown(1));
  settle(screen.container);
  using _timers = fakeTimers();
  turnWheel(true);
  await screen.rerender(shown(1.5));
  vi.advanceTimersByTime(1_000);
  expect(onScale).not.toHaveBeenCalled();
  turnWheel(true);
  await screen.rerender(<div />);
  vi.advanceTimersByTime(1_000);
  expect(onScale).not.toHaveBeenCalled();
});

it("captures what a zoomed pane shows once it is still", async () => {
  await page.viewport(900, 500);
  await using screen = await render(pane({ source: ROWS }));
  await expect.element(screen.getByText("H", { exact: true })).toBeVisible();
  await screen.rerender(pane({ source: ROWS, scale: 2.25, highlightNodes: ["H"] }));
  for (const animation of screen.container.getAnimations({ subtree: true })) animation.pause();
  const capture = await captureStage(
    window,
    { scope: "pane", pane: 1 },
    new AbortController().signal,
  );
  if (capture.kind !== "screenshot") throw new Error("Missing pane capture");
  const box = nodeBox(screen.container, "H");
  const frame = screen.container.querySelector("[data-stage-pane]")!.getBoundingClientRect();
  const { data, width, height } = await pixelsOf(capture.screenshot.data);
  /** Only the highlight is orange. */
  const orange: Array<{ x: number; y: number }> = [];
  for (let pixel = 0; pixel < data.length; pixel += 4)
    if (data[pixel]! > 200 && data[pixel + 2]! < 90)
      orange.push({ x: (pixel / 4) % width, y: Math.floor(pixel / 4 / width) });
  expect([width, height]).toEqual([frame.width, frame.height]);
  const xs = orange.map(({ x }) => x);
  const ys = orange.map(({ y }) => y);
  const seen = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const sides = [box.left, box.top, box.right, box.bottom];
  for (const [index, side] of sides.entries()) {
    const origin = index % 2 === 0 ? frame.left : frame.top;
    // The copy has no scrollbars, nor the room for them.
    expect(Math.abs(seen[index]! - (side - origin))).toBeLessThan(12);
  }
});

it("reports syntax errors and recovers without animating a hidden drawing", async () => {
  await using screen = await render(pane({ source: FLOW }));
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  await screen.rerender(pane({ source: "flowchart LR\n A -->" }));
  await expect.element(screen.getByText(/^Unable to render diagram/)).toBeVisible();
  expect(measureStageViewport(screen.container, null)?.panes[0]).toMatchObject({ loaded: false });
  using animate = vi.spyOn(Element.prototype, "animate");
  await screen.rerender(pane({ source: EXTENDED }));
  await expect.element(screen.getByText("New", { exact: true })).toBeVisible();
  expect(animate).not.toHaveBeenCalled();
});

it("starts kanban cards at their old positions when columns shift and a card changes columns", async () => {
  const source = "kanban\n  todo[Todo]\n    a[Read]\n    b[Check]\n  done[Done]\n    c[Write]";
  await using screen = await render(pane({ source }));
  await expect.element(screen.getByText("Read", { exact: true })).toBeVisible();
  const box = (id: string) =>
    screen.container.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect();
  const before = ["todo", "a", "b"].map((id) => ({ id, rect: box(id) }));
  await screen.rerender(
    pane({ source: "kanban\n  done[Done]\n    c[Write]\n    b[Check]\n  todo[Todo]\n    a[Read]" }),
  );
  const animations = screen.container.getAnimations({ subtree: true });
  expect(animations.length).toBeGreaterThan(0);
  for (const animation of animations) {
    animation.pause();
    animation.currentTime = 0;
  }
  for (const { id, rect } of before) {
    expect(Math.abs(box(id).x - rect.x)).toBeLessThan(2);
    expect(Math.abs(box(id).y - rect.y)).toBeLessThan(2);
  }
});
