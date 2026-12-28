import { expect, it } from "vite-plus/test";

import { stageDiagramEdges, stageDiagramFocus } from "./diagram.ts";

const edge = (id: string, from: string, to: string, labeled = false) => ({ id, from, to, labeled });
const nodes = ["A_B", "C", "A", "B_C"].map((id) => ({ part: "pele-node", id }) as const);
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
});

it("reads the edges of a model it does not know as none", () => {
  expect(stageDiagramEdges({ type: "pie" })).toEqual([]);
  expect(stageDiagramEdges({ type: "sequence" })).toEqual([]);
});
