import {
  stageDiagramFocus,
  type StageDiagramEdge,
  STAGE_DIAGRAM_DIMMED_OPACITY,
  STAGE_DIAGRAM_FOOTER,
  STAGE_DIAGRAM_PARTS,
} from "@t3tools/client-runtime/stage/diagram";
import type { StageDiagramItem } from "@t3tools/contracts/stage";
import { useGT } from "gt-react";
import { ScanIcon } from "lucide-react";
import type { DiagramType } from "pele/lazy";
import { useDeferredValue, useId, useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ExpandedImageDialog } from "./ExpandedImageDialog";
import { MermaidDiagram } from "./MermaidDiagram";
import { connectStageDiagram } from "./stageDiagramView";
import { STAGE_DIAGRAM_ANIMATION } from "./stageScreenshot";
import { StageZoom } from "./StageZoom";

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
${root} [data-stage-part="dim"] { opacity: ${STAGE_DIAGRAM_DIMMED_OPACITY}; }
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

/**
 * Changes how a drawing looks and never where anything in it is, so nothing in it moves or redraws.
 * Returns the highlighted nodes and subgraphs, for the pane to move to.
 */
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
  const highlighted: SVGElement[] = [];
  for (const [index, element] of elements.entries()) {
    if (lit) element.dataset.stagePart = lit[index] ? "lit" : "dim";
    else delete element.dataset.stagePart;
    if (lit?.[index] && element.matches(NODES) && !element.matches(`.${STAGE_DIAGRAM_FOOTER}`))
      highlighted.push(element);
  }
  return highlighted;
}

/** A Mermaid diagram that fills a Stage pane. Another highlight changes the drawing in place. */
export default function StageDiagram({
  source,
  highlightNodes,
  sketch,
  scale,
  onScale,
  isAlone,
  onAlone,
  onDraw,
}: Pick<StageDiagramItem, "source" | "highlightNodes" | "sketch"> & {
  /** How much larger it is drawn than fits the pane. */
  readonly scale: number;
  readonly onScale: (scale: number) => void;
  readonly isAlone?: boolean | undefined;
  readonly onAlone?: ((alone: boolean) => void) | undefined;
  /** Called once the pane shows another drawing. */
  readonly onDraw: () => void;
}) {
  const gt = useGT();
  const id = `stage-diagram-${useId().replace(/[^\w-]/g, "")}`;
  const view = useRef<HTMLDivElement>(null);
  const edges = useRef<readonly StageDiagramEdge[]>([]);
  const lit = useRef<readonly SVGElement[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [expandHost, setExpandHost] = useState<HTMLElement | null>(null);
  /** Of this window alone, once the diagram was fitted to the pane. */
  const [ownScale, setOwnScale] = useState<number | null>(null);
  // The last drawing stays while the parts another kind of diagram needs are loaded.
  const shownSource = useDeferredValue(source);
  const previous = useRef<{
    source: string;
    type: DiagramType;
    layout: Map<string, DOMRect | null> | null;
    scroll: { left: number; top: number };
  } | null>(null);
  const viewer = useRef<ReturnType<typeof connectStageDiagram> | null>(null);
  const highlight = highlightNodes?.join("\n") ?? "";
  /** The highlight the pane has moved to. The user may have moved on from it since. */
  const revealed = useRef("");
  const zoomed = useStableCallback(onScale);
  const handleDraw = useStableCallback(
    (svg: SVGSVGElement, drawn: readonly StageDiagramEdge[], type: DiagramType) => {
      edges.current = drawn;
      lit.current = decorateStageDiagram(svg, id, drawn, { highlightNodes, sketch });
      const before = previous.current;
      previous.current = null;
      const canvas = svg.closest<HTMLElement>("[data-stage-diagram-canvas]")!;
      const shown = (viewer.current ??= connectStageDiagram(
        canvas.parentElement!,
        canvas,
        scale,
        zoomed,
        setOwnScale,
        () => lit.current,
      ));
      const redrawn = before?.source === shownSource;
      shown.draw(before?.scroll, redrawn);
      const target = redrawn || shown.isHeld() ? null : shown.revealing(lit.current);
      if (!redrawn) revealed.current = highlight;
      if (before?.layout && before.type === type && !redrawn) animateDiagram(svg, before.layout);
      if (target && before) shown.play(() => shown.scrollTo(target));
      else if (target) shown.scrollTo(target);
      onDraw();
      return () => {
        if (view.current && svg.isConnected) {
          const parts = diagramLayout(svg);
          previous.current = {
            source: shownSource,
            type,
            layout: parts && new Map(parts.map(({ key, box }) => [key, box])),
            scroll: { left: view.current.scrollLeft, top: view.current.scrollTop },
          };
        }
        for (const animation of svg.getAnimations({ subtree: true })) {
          if (animation.id === STAGE_DIAGRAM_ANIMATION) animation.cancel();
        }
      };
    },
  );
  // Before a new highlight, which is then looked for at the new size.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the drawing is zoomed around what is in view, which only the DOM knows
  useLayoutEffect(() => viewer.current?.zoomTo(scale), [scale]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the SVG is Pele's, so a new highlight is applied to it rather than rendered
  useLayoutEffect(() => {
    const svg = view.current?.querySelector<SVGSVGElement>("svg.pele");
    if (!svg) return;
    lit.current = decorateStageDiagram(svg, id, edges.current, { highlightNodes, sketch });
    const shown = viewer.current;
    if (highlight === revealed.current || !shown) return;
    revealed.current = highlight;
    if (shown.isHeld()) return;
    shown.play(() => {
      const target = shown.revealing(lit.current);
      if (target) shown.scrollTo(target);
    });
  }, [id, highlight, highlightNodes, sketch]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a drawing connects it, and the pane that goes away disconnects it
  useLayoutEffect(
    () => () => {
      viewer.current?.dispose();
      viewer.current = null;
    },
    [],
  );
  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col">
      <div
        // In the corner of a pane with room for it, and otherwise above the diagram, which it would cover.
        className="flex shrink-0 items-center justify-end px-1 pt-1 pointer-coarse:gap-4 pointer-coarse:px-2.5 pointer-coarse:pt-2.5 pointer-fine:@md:absolute pointer-fine:@md:top-1 pointer-fine:@md:right-3 pointer-fine:@md:z-10 pointer-fine:@md:rounded-md pointer-fine:@md:bg-background/80 pointer-fine:@md:p-0"
      >
        <StageZoom
          scale={ownScale ?? scale}
          onScale={(next) => {
            if (ownScale === null) onScale(next);
            else viewer.current?.zoomOwn(next);
          }}
          onReset={ownScale === null ? undefined : () => viewer.current?.zoomTo(scale)}
          isAlone={isAlone}
          onAlone={onAlone}
        />
        <SharedTooltipTrigger
          label={gt`Fit diagram`}
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Fit diagram`}
              onClick={() => viewer.current?.fit()}
            />
          }
        >
          <ScanIcon />
        </SharedTooltipTrigger>
        <span ref={setExpandHost} className="contents" />
      </div>
      <div
        ref={view}
        data-stage-diagram-view
        // Before the zoom buttons, which Space would press for everyone on the Stage.
        data-workspace-focus-default
        tabIndex={-1}
        aria-keyshortcuts="Space Shift+Space"
        className="@container group/diagram scrollbar-gutter-both flex min-h-0 flex-1 touch-pan-x touch-pan-y overflow-auto overscroll-contain p-6 outline-none"
      >
        <div
          data-stage-diagram-canvas
          className={cn(
            "box-content flex min-h-full self-start w-full shrink-0 flex-col justify-center has-[svg.pele]:cursor-grab group-data-panning/diagram:cursor-grabbing! [&_.chat-markdown-mermaid]:overflow-visible [&_svg.pele]:shrink-0 [&_svg.pele]:origin-top-left [&_svg.pele]:overflow-visible",
          )}
        >
          {/* As wide as at scale 1: some kinds of diagram are laid out for the width they get. */}
          <div className="w-[100cqi]">
            <MermaidDiagram
              source={shownSource}
              onExpand={setExpanded}
              expandHost={expandHost}
              onDraw={handleDraw}
            />
          </div>
        </div>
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
