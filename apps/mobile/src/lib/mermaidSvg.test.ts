import { stageDiagramEdges } from "@t3tools/client-runtime/stage/diagram";
import { parse, render } from "pele";
import { describe, expect, it } from "vite-plus/test";

import {
  focusMermaidSvg,
  mermaidNodeBounds,
  mermaidSvgForNative,
  withDiagramBackground,
} from "./mermaidSvg";

describe("mermaidSvgForNative", () => {
  it("turns Pele's CSS variables and styles into attributes react-native-svg draws", () => {
    const { svg } = render(
      'flowchart LR\n  A[Client] -->|ws| B(Server)\n  B --> C["var(--pele-fg)"]',
      {
        links: false,
        images: false,
      },
    );

    const native = mermaidSvgForNative(svg, {
      "--pele-fg": "#111111",
      "--pele-line": "#222222",
      "--pele-font": "Helvetica",
    });

    expect(native).not.toMatch(/="[^"]*var\(|style=/);
    // A label that reads like a variable keeps its text.
    expect(native).toContain(">var(--pele-fg)<");
    expect(native).toMatch(
      /^<svg[^>]* fill="#111111"[^>]* font-family="Helvetica" font-size="16">/,
    );
    expect(native).toContain('stroke="#222222"');
    // Colors the theme leaves out keep Pele's fallback, and the corner radius becomes geometry.
    expect(native).toContain('fill="#f3f3f3"');
    expect(native).toMatch(/<rect[^>]* rx="4"/);
    // The exported image fills the viewBox before anything else draws.
    expect(withDiagramBackground(native, "#fafafa")).toMatch(
      /^<svg[^>]*><rect x="0" y="0" width="\d+(\.\d+)?" height="\d+(\.\d+)?" fill="#fafafa"\/>/,
    );
  });
});

describe("focusMermaidSvg", () => {
  const accent = { stroke: "#ff9900", fill: "#ff990030" };
  const options = { links: false, images: false };

  it("lights the named nodes and the edges between them, and moves nothing", () => {
    const source =
      'flowchart LR\n A["a &amp; b > c"]:::x --> B[(Store)]\n B -->|no| C\n classDef x fill:#f9f,stroke:#333';
    const { svg } = render(source, options);
    const focused = focusMermaidSvg(svg, stageDiagramEdges(parse(source)), ["A", "B"], accent);
    const native = mermaidSvgForNative(focused, {});
    const group = (part: string, id: string) =>
      new RegExp(`<g[^>]* class="${part}\\b[^>]* data-id="${id}".*?</g>`).exec(native)![0];
    const fades = (part: string, id: string) => group(part, id).startsWith('<g opacity="0.6" ');
    expect(["A", "B", "C"].map((id) => fades("pele-node", id))).toEqual([false, false, true]);
    expect(["L_A_B_0", "L_B_C_0"].map((id) => fades("pele-edge", id))).toEqual([false, true]);
    expect(fades("pele-edge-label", "L_B_C_0")).toBe(true);
    const paint = (id: string) =>
      [...group("pele-node", id).matchAll(/<(?:rect|path)[^>]*>/g)].map(([shape]) => [
        shape.match(/ fill="[^"]*"/g),
        shape.match(/ stroke="[^"]*"/g),
      ]);
    // Its own class colored it, and a shape that is only a line is not filled.
    const [fill, stroke] = [[` fill="${accent.fill}"`], [` stroke="${accent.stroke}"`]];
    expect(paint("A")).toEqual([[fill, stroke]]);
    expect(paint("B")).toEqual([
      [fill, stroke],
      [[' fill="none"'], stroke],
    ]);
    expect(paint("C")[0]![1]).not.toEqual(stroke);
    const geometry = (source: string) =>
      source.match(/\s(?:d|x|y|width|height|transform)="[^"]*"/g);
    expect(geometry(focused)).toEqual(geometry(svg));
  });

  it("fades nothing for nodes that are not drawn", () => {
    const { svg } = render("flowchart LR\n A --> B", options);
    expect(focusMermaidSvg(svg, [], ["gone"], accent)).toBe(svg);
    expect(focusMermaidSvg(svg, [], [], accent)).toBe(svg);
  });

  /** The edges and labels left lit, each as what is written on it or, without words, as its id. */
  const litEdges = (source: string, highlightNodes: readonly string[]) => {
    const { svg } = render(source, { ...options, autoDirection: false });
    const focused = focusMermaidSvg(svg, stageDiagramEdges(parse(source)), highlightNodes, accent);
    const drawn = [
      ...focused.matchAll(
        /<(?:g|path)( opacity="0.6")? class="(pele-edge(?:-label)?)[ "].*?data-id="([^"]*)"/g,
      ),
    ];
    return drawn.flatMap(([, faded, part, id], index) =>
      faded ? [] : [`${part === "pele-edge" ? "edge" : "label"} ${id}#${index}`],
    );
  };

  it.each([
    [
      "an edge with an id of its own",
      "flowchart LR\n A check@--> B\n B --> C",
      ["A", "B"],
      ["edge check#0"],
    ],
    [
      "messages of a sequence, also after a note",
      "sequenceDiagram\n A->>B: hi\n Note over A: x\n B-->>A: yo\n B->>C: on",
      ["A", "B"],
      ["edge i0#0", "edge i2#1", "label i0#3", "label i2#4"],
    ],
    [
      "transitions, also inside another state",
      "stateDiagram-v2\n foo --> bar\n state deep {\n  a --> b\n  b --> c\n }\n bar --> deep",
      ["a", "b", "foo", "bar"],
      ["edge edge0#0", "edge edge1#1"],
    ],
    [
      "the first of two edges with one id",
      "flowchart LR\n A_B --> C\n A --> B_C",
      ["A_B", "C"],
      ["edge L_A_B_C_0#0"],
    ],
    [
      "the second of them",
      "flowchart LR\n A_B --> C\n A --> B_C",
      ["A", "B_C"],
      ["edge L_A_B_C_0#1"],
    ],
    [
      "the label of the one that has it",
      "flowchart LR\n A_B --> C\n A -->|why| B_C",
      ["A", "B_C"],
      ["edge L_A_B_C_0#1", "label L_A_B_C_0#2"],
    ],
    [
      "neither when a hidden edge comes first",
      "flowchart LR\n A_B ~~~ C\n A --> B_C",
      ["A_B", "C"],
      [],
    ],
    [
      "and what is drawn then",
      "flowchart LR\n A_B ~~~ C\n A --> B_C",
      ["A", "B_C"],
      ["edge L_A_B_C_0#0"],
    ],
    [
      "relations of classes",
      "classDiagram\n Foo --> Baz_Q\n Foo_Baz --> Q",
      ["Foo_Baz", "Q"],
      ["edge id_Foo_Baz_Q_2#1"],
    ],
    [
      "relations of entities",
      "erDiagram\n USER ||--o{ POST-IT : writes\n POST-IT ||--|| TAG : has",
      ["USER", "POST-IT"],
      ["edge id_entity-USER-0_entity-POST-IT-1_0#0", "label id_entity-USER-0_entity-POST-IT-1_0#2"],
    ],
    [
      "services whose names have dashes",
      "architecture-beta\n service a-b(server)[W]\n service c(server)[X]\n service a(server)[Y]\n service b-c(server)[Z]\n a-b:L -- R:c\n a:L -- R:b-c",
      ["a", "b-c"],
      ["edge a-b-c#1"],
    ],
  ])("lights %s", (_name, source, highlightNodes, expected) => {
    expect(litEdges(source, highlightNodes)).toEqual(expected);
  });
});

it("finds where highlighted nodes are drawn, for the Stage to scroll to them", () => {
  const options = { links: false, images: false, autoDirection: false };
  const bounds = (source: string, ids: readonly string[]) => {
    const { svg, width, height } = render(source, options);
    const box = mermaidNodeBounds(svg, ids);
    if (!box) return null;
    return [box.left * width, box.top * height, box.right * width, box.bottom * height].map(
      Math.round,
    );
  };
  const flow = "flowchart LR\n A[Read] --> B{Ok} --> C((Go))";
  const { width, height } = render(flow, options);
  // Pele leaves 8 px around a drawing, which all three nodes together fill to the next whole pixel.
  expect(bounds(flow, ["A"])![0]).toBe(8);
  const [left, top, right, bottom] = bounds(flow, ["A", "B", "C"])!;
  expect([left, top]).toEqual([8, 8]);
  expect(Math.abs(right! - (width - 8))).toBeLessThanOrEqual(1);
  expect(Math.abs(bottom! - (height - 8))).toBeLessThanOrEqual(1);
  // A card's place is within its column, and a sequence has each participant at both ends.
  const [columnLeft, , , columnBottom] = bounds(
    "kanban\n todo[Todo]\n  a[Read]\n done[Done]\n  c[Write]",
    ["done"],
  )!;
  const card = bounds("kanban\n todo[Todo]\n  a[Read]\n done[Done]\n  c[Write]", ["c"])!;
  expect(card[0]).toBeGreaterThan(columnLeft!);
  expect(card[3]).toBeLessThan(columnBottom!);
  const sequence = "sequenceDiagram\n A->>B: hi\n B-->>A: yo";
  expect(bounds(sequence, ["A"])![3]).toBeLessThan(render(sequence, options).height / 2);
  expect(bounds(flow, ["gone"])).toBeNull();
});
