import {
  stageDiagramFocus,
  type StageDiagramEdge,
  STAGE_DIAGRAM_PARTS,
} from "@t3tools/client-runtime/stage/diagram";
import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import type { DiagramType } from "pele/lazy";
import { useDeferredValue, useId, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { MermaidDiagram } from "./MermaidDiagram";
import { STAGE_DIAGRAM_ANIMATION } from "./stageScreenshot";

const SVG = "http://www.w3.org/2000/svg";
const PARTS = STAGE_DIAGRAM_PARTS.map((part) => `.${part}`).join(",");
const NODES = ":is(.pele-node,.pele-cluster)";
const SHAPES = ":is(rect,circle,ellipse,polygon,path)";
const MAX_ANIMATED_NODES = 60;
const MAX_ANIMATED_PARTS = 180;

const diagramPart = (element: SVGElement) =>
  STAGE_DIAGRAM_PARTS.find((name) => element.classList.contains(name))!;

function diagramLayout(svg: SVGSVGElement) {
  const view = svg.ownerDocument.defaultView;
  if (!view || view.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const nodes = svg.querySelectorAll<SVGElement>(NODES);
  if (nodes.length > MAX_ANIMATED_NODES) return null;
  const edges = svg.querySelectorAll<SVGElement>(".pele-edge,.pele-edge-label");
  if (nodes.length + edges.length > MAX_ANIMATED_PARTS || !svg.getClientRects().length) return null;
  // Pele repeats participants at both ends of a sequence and can give edges the same id.
  const occurrences = new Map<string, number>();
  return [...nodes, ...edges].map((element) => {
    const part = diagramPart(element);
    const key = `${part}:${element.dataset.id}`;
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const box =
      part === "pele-node" || part === "pele-cluster" ? element.getBoundingClientRect() : null;
    return { element, key: `${occurrence}:${key}`, box };
  });
}

function animateDiagram(svg: SVGSVGElement, previous: Map<string, DOMRect | null>) {
  const layout = diagramLayout(svg);
  if (!layout) return;
  // Pele scales wide diagrams to fit. CSS translate on an SVG group uses its drawing units
  // and composes with the transform attribute Pele uses to position the node.
  const scale = svg.getScreenCTM();
  if (!scale?.a || !scale.d) return;
  const offsets = new Map<Element, { dx: number; dy: number }>();
  for (const { element, key, box } of layout) {
    const before = previous.get(key);
    if (before === undefined) {
      // The underlying opacity may already be dimmed by highlightNodes.
      element.animate([{ opacity: 0 }, {}], { id: STAGE_DIAGRAM_ANIMATION, duration: 160 });
    } else if (before && box) {
      let dx = before.x - box.x;
      let dy = before.y - box.y;
      // Pele nests cards and tasks inside their clusters. Each parent already carries its children.
      for (
        let parent = element.parentElement;
        parent && parent.localName !== "svg";
        parent = parent.parentElement
      ) {
        const offset = offsets.get(parent);
        if (offset) {
          dx -= offset.dx;
          dy -= offset.dy;
        }
      }
      if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) continue;
      offsets.set(element, { dx, dy });
      element.animate(
        { translate: [`${dx / scale.a}px ${dy / scale.d}px`, "0px 0px"] },
        {
          id: STAGE_DIAGRAM_ANIMATION,
          duration: 180,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        },
      );
    }
  }
}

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
      part: diagramPart(element),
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
  const previous = useRef<{
    source: string;
    type: DiagramType;
    layout: Map<string, DOMRect | null>;
  } | null>(null);
  const handleDraw = useStableCallback(
    (svg: SVGSVGElement, drawn: readonly StageDiagramEdge[], type: DiagramType) => {
      edges.current = drawn;
      decorateStageDiagram(svg, id, drawn, { highlightNodes, sketch });
      const before = previous.current;
      previous.current = null;
      if (before?.type === type && before.source !== shownSource) {
        animateDiagram(svg, before.layout);
      }
      onDraw();
      return () => {
        const parts = view.current && svg.isConnected ? diagramLayout(svg) : null;
        if (parts) {
          previous.current = {
            source: shownSource,
            type,
            layout: new Map(parts.map(({ key, box }) => [key, box])),
          };
        }
        for (const animation of svg.getAnimations({ subtree: true })) {
          if (animation.id === STAGE_DIAGRAM_ANIMATION) animation.cancel();
        }
      };
    },
  );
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
      <div className="m-auto w-full [&_.chat-markdown-mermaid]:overflow-visible [&_svg.pele]:overflow-visible">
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
