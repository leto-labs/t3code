import { expect, it } from "vite-plus/test";

import {
  stageDiagramEdges,
  stageDiagramFocus,
  stageDiagramReveal,
  stageDiagramZoomed,
} from "./diagram.ts";

const edge = (id: string, from: string, to: string, labeled = false) => ({ id, from, to, labeled });
const nodes = ["A_B", "C", "A", "B_C", "D"].map((id) => ({ part: "pele-node", id }) as const);
const drawn = { part: "pele-edge", id: "L_A_B_C_0" } as const;

it("tells edges that share an id apart by the order they are drawn in", () => {
  const edges = [edge(drawn.id, "A_B", "C"), edge(drawn.id, "A", "B_C", true)];
  const label = { part: "pele-edge-label", id: drawn.id } as const;
  const lit = (parts: readonly (typeof drawn | typeof label)[], ids: readonly string[]) =>
    stageDiagramFocus([...parts, ...nodes], edges, ids)?.slice(0, parts.length);
  expect(lit([drawn, drawn, label], ["A_B", "C"])).toEqual([true, false, false]);
  expect(lit([drawn, drawn, label], ["A", "B_C"])).toEqual([false, true, true]);
  // One of them was left out, and nothing says which, so it is lit only if either would be.
  expect(lit([drawn], ["A", "B_C"])).toEqual([false]);
  expect(lit([drawn], ["A", "B_C", "A_B", "C"])).toEqual([true]);
  // An edge the model does not have joins nothing that is known.
  expect(stageDiagramFocus([drawn, ...nodes], [], ["A", "B_C"])?.[0]).toBe(false);
  expect(stageDiagramFocus([drawn, ...nodes], edges, ["gone"])).toBeNull();
  // All of them together point at nothing.
  const all = nodes.map(({ id }) => id);
  expect(stageDiagramFocus([drawn, ...nodes], edges, all)).toBeNull();
});

it("reads the edges of a model it does not know as none", () => {
  expect(stageDiagramEdges({ type: "pie" })).toEqual([]);
  expect(stageDiagramEdges({ type: "sequence" })).toEqual([]);
});

it("scrolls to what is out of view, and keeps the middle where it was for a new size", () => {
  const at = { pane: 400, content: 1000, offset: 200 };
  expect(stageDiagramReveal(at, 250, 350)).toBe(200);
  // Only as far as it takes, from either side, and then no further.
  expect(stageDiagramReveal(at, 700, 800)).toBe(416);
  expect(stageDiagramReveal({ ...at, offset: 415.5 }, 700, 800)).toBe(415.5);
  expect(stageDiagramReveal({ ...at, offset: 600 }, 300, 400)).toBe(284);
  // Larger than the pane, so its middle goes to the middle.
  expect(stageDiagramReveal(at, 300, 900)).toBe(400);
  expect(stageDiagramReveal(at, 0, 50)).toBe(0);
  expect(stageDiagramReveal(at, 950, 1000)).toBe(600);

  const fits = { pane: 400, content: 400, offset: 0, drawing: 300 };
  const doubled = { pane: 400, content: 632, offset: 0, drawing: 600 };
  expect(stageDiagramZoomed(fits, doubled)).toBe(116);
  // 100 px from the start of the drawing is 200 px from it at twice the size.
  expect(
    stageDiagramZoomed(
      { ...doubled, offset: 0, pane: 232 },
      { pane: 232, content: 1232, offset: 0, drawing: 1200 },
    ),
  ).toBe(100);
  expect(stageDiagramZoomed({ ...doubled, offset: 232 }, fits)).toBe(0);
});
