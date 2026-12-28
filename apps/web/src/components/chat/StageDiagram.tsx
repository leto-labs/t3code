import {
  stageDiagramFocus,
  type StageDiagramEdge,
  STAGE_DIAGRAM_PARTS,
} from "@t3tools/client-runtime/stage/diagram";
import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import { useDeferredValue, useId, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { MermaidDiagram } from "./MermaidDiagram";

const SVG = "http://www.w3.org/2000/svg";
const PARTS = STAGE_DIAGRAM_PARTS.map((part) => `.${part}`).join(",");
const NODES = ":is(.pele-node,.pele-cluster)";
const SHAPES = ":is(rect,circle,ellipse,polygon,path)";

/**
 * Rules for one drawing. They live in its SVG, so the image it expands to has them too. The wobble
 * is on the edges as one group, because a straight line of its own has no height for a filter to
 * work in, and on shapes but not on text, which it would blur.
 */
const diagramCss = (id: string) => {
  const root = `[data-stage-diagram="${id}"]`;
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a stylesheet
  return `
${root} :is(${PARTS}) { transition: opacity 160ms ease-out; }
${root} [data-stage-part="dim"] { opacity: 0.38; }
${root} [data-stage-part="lit"]${NODES} > ${SHAPES} {
  /* A diagram's own classDef is inline on the shape. */
  stroke: var(--pele-focus) !important;
  stroke-width: 2px !important;
}
${root} [data-stage-part="lit"]${NODES} > ${SHAPES}:not([fill="none"]) {
  fill: color-mix(in srgb, var(--pele-focus) 18%, var(--pele-bg)) !important;
}
${root}[data-stage-sketch] :is(.pele-edges, .pele-lifelines, ${NODES} > ${SHAPES}) {
  filter: url("#${id}");
}
/* The filter moves whole pixels, so a hairline would come out with gaps. */
${root}[data-stage-sketch] :is(.pele-edges, .pele-lifelines, ${NODES}:not([data-stage-part="lit"]) > ${SHAPES}) {
  stroke-width: 1.6px;
}
@media (prefers-reduced-motion: reduce) {
  ${root} :is(${PARTS}) { transition: none; }
}`;
};

/** Noise in the diagram's own units, so it stays the same drawing at every size. */
function addSketchFilter(svg: SVGSVGElement, id: string) {
  const { width, height } = svg.viewBox.baseVal;
  const add = (parent: Element, name: string, attributes: Record<string, string | number>) => {
    const element = svg.ownerDocument.createElementNS(SVG, name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    parent.append(element);
    return element;
  };
  const filter = add(svg, "filter", {
    id,
    // Not the box of what is drawn, which for a straight line is empty. Groups can be moved within
    // the diagram, so this reaches as far to each side as they can.
    filterUnits: "userSpaceOnUse",
    x: -width - 8,
    y: -height - 8,
    width: 2 * width + 16,
    height: 2 * height + 16,
    "color-interpolation-filters": "sRGB",
  });
  add(filter, "feTurbulence", {
    type: "fractalNoise",
    baseFrequency: 0.018,
    numOctaves: 1,
    seed: 4,
    result: "noise",
  });
  add(filter, "feDisplacementMap", {
    in: "SourceGraphic",
    in2: "noise",
    scale: 7,
    xChannelSelector: "R",
    yChannelSelector: "G",
  });
}

/** Changes how a drawing looks and never where anything in it is, so nothing moves or redraws. */
function decorateStageDiagram(
  svg: SVGSVGElement,
  id: string,
  edges: readonly StageDiagramEdge[],
  { highlightNodes, sketch = false }: Pick<StageDiagramItem, "highlightNodes" | "sketch">,
) {
  if (svg.dataset.stageDiagram !== id) {
    svg.dataset.stageDiagram = id;
    addSketchFilter(svg, id);
    const style = svg.ownerDocument.createElementNS(SVG, "style");
    style.textContent = diagramCss(id);
    svg.append(style);
  }
  svg.toggleAttribute("data-stage-sketch", sketch);
  const elements = [...svg.querySelectorAll<SVGElement>(PARTS)];
  const lit = stageDiagramFocus(
    elements.map((element) => ({
      part: STAGE_DIAGRAM_PARTS.find((name) => element.classList.contains(name))!,
      id: element.dataset.id ?? "",
    })),
    edges,
    highlightNodes,
  );
  for (const [index, element] of elements.entries()) {
    if (lit) element.dataset.stagePart = lit[index] ? "lit" : "dim";
    else delete element.dataset.stagePart;
  }
}

/** A Mermaid diagram that fills a Stage pane. Another highlight changes the drawing in place. */
export default function StageDiagram({
  source,
  highlightNodes,
  sketch,
  onDraw,
}: Pick<StageDiagramItem, "source" | "highlightNodes" | "sketch"> & {
  /** Called once the pane shows another drawing. */
  readonly onDraw: () => void;
}) {
  const gt = useGT();
  const id = `stage-diagram-${useId().replace(/[^\w-]/g, "")}`;
  const view = useRef<HTMLDivElement>(null);
  const edges = useRef<readonly StageDiagramEdge[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  // The last drawing stays while the parts another kind of diagram needs are loaded.
  const shownSource = useDeferredValue(source);
  const handleDraw = useStableCallback((svg: SVGSVGElement, drawn: readonly StageDiagramEdge[]) => {
    edges.current = drawn;
    decorateStageDiagram(svg, id, drawn, { highlightNodes, sketch });
    onDraw();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the SVG is Pele's, so a new highlight is applied to it rather than rendered
  useLayoutEffect(() => {
    const svg = view.current?.querySelector<SVGSVGElement>("svg.pele");
    if (svg) decorateStageDiagram(svg, id, edges.current, { highlightNodes, sketch });
  }, [id, highlightNodes, sketch]);
  return (
    <div
      ref={view}
      data-stage-diagram-view
      tabIndex={-1}
      aria-keyshortcuts="Space Shift+Space"
      className="scrollbar-gutter-both flex min-h-0 flex-1 overflow-auto p-6 outline-none"
    >
      <div className="m-auto w-full">
        <MermaidDiagram source={shownSource} onExpand={setExpanded} onDraw={handleDraw} />
      </div>
      {expanded ? (
        <ExpandedImageDialog
          preview={{ images: [{ src: expanded, name: gt`Mermaid diagram` }], index: 0 }}
          onClose={() => setExpanded(null)}
        />
      ) : null}
    </div>
  );
}
