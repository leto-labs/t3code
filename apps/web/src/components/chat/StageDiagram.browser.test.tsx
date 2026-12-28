import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import StageDiagram from "./StageDiagram";
import { captureStage } from "./stageScreenshot";
import { measureStageViewport } from "./stageViewport";

const FLOW = "flowchart LR\n A[Read] --> B[Check]\n B -->|ok| C[Write]\n C --- D[Done]";
const EXTENDED = FLOW.replace("LR", "TD") + "\n D --> E[New]";

const pane = (item: Pick<StageDiagramItem, "source" | "highlightNodes" | "sketch">) => (
  <div data-stage-pane="1" data-stage-item="diagram" style={{ width: 700, height: 320 }}>
    <div style={{ display: "flex", height: "100%" }}>
      <StageDiagram {...item} onDraw={() => undefined} />
    </div>
  </div>
);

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
      "pele-edge:L_B_C_0": 0.38,
      "pele-edge:L_C_D_0": 0.38,
      "pele-edge-label:L_B_C_0": 0.38,
      "pele-node:A": 1,
      "pele-node:B": 1,
      "pele-node:C": 0.38,
      "pele-node:D": 0.38,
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
    ).toEqual(["0.38", "1", "1"]),
  );

  // Another source is drawn into the same pane, with the highlight it came with.
  const view = screen.container.querySelector("[data-stage-diagram-view]");
  animate.mockClear();
  await screen.rerender(pane({ source: "sequenceDiagram\n A->>B: hi", highlightNodes: ["B"] }));
  await vi.waitFor(() =>
    expect(parts(drawing())).toMatchObject({ "pele-node:A": 0.38, "pele-node:B": 1 }),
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
  const image = new Image();
  image.src = `data:image/jpeg;base64,${capture.screenshot.data}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  const inked: number[] = [];
  const brightness = (pixel: number) => data[pixel]! + data[pixel + 1]! + data[pixel + 2]!;
  for (let pixel = 0; pixel < data.length; pixel += 4)
    if (Math.abs(brightness(pixel) - brightness(0)) > 400) inked.push((pixel / 4) % canvas.width);
  const middle = inked.reduce((sum, x) => sum + x, 0) / inked.length;
  // Text that starts where it should be centered has its middle at the node's right edge.
  expect(Math.abs(middle - (box.left + box.right) / 2 + left)).toBeLessThan(box.width / 10);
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
