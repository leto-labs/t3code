/** What Pele draws that `highlightNodes` lights or fades, by the class on its group. */
export const STAGE_DIAGRAM_PARTS = [
  "pele-node",
  "pele-edge",
  "pele-edge-label",
  "pele-cluster",
  "pele-lifeline",
] as const;

/** A participant of a sequence, drawn again below it. Its name is worth seeing above it only. */
export const STAGE_DIAGRAM_FOOTER = "pele-actor-footer";

/** What is not highlighted. Labels keep a contrast of 4.5 to 1 on a light background. */
export const STAGE_DIAGRAM_DIMMED_OPACITY = 0.6;

/** A part of a drawing, with the id Pele gave it. */
export interface StageDiagramPart {
  readonly part: (typeof STAGE_DIAGRAM_PARTS)[number];
  readonly id: string;
}

export interface StageDiagramEdge {
  /** The id it is drawn with. Pele joins node ids for it, so edges between other nodes can share it. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly labeled: boolean;
}

/** The parts of Pele's models that have edges, which it types for each kind of diagram apart. */
interface EdgeModel {
  readonly type: string;
  readonly edges?: readonly {
    readonly id?: string;
    readonly start?: string;
    readonly end?: string;
    readonly text?: string;
    readonly stroke?: string;
    readonly lhsId?: string;
    readonly rhsId?: string;
  }[];
  readonly graph?: { readonly edges?: EdgeModel["edges"] };
  readonly messages?: readonly {
    readonly id: string;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
  }[];
  readonly relations?: readonly {
    readonly id1?: string;
    readonly id2?: string;
    readonly src?: string;
    readonly dst?: string;
  }[];
  readonly notes?: unknown;
  readonly entities?: ReadonlyMap<string, { readonly id: string }>;
  readonly relationships?: readonly { readonly entityA: string; readonly entityB: string }[];
  readonly rels?: readonly { readonly from: string; readonly to: string }[];
}

/**
 * The edges of a parsed diagram, in the order they are drawn, with the ids they are drawn with. What
 * an edge joins is only here: a drawing names it `L_A_B_C_0`, or by the author's own id, or `i3`.
 */
export function stageDiagramEdges(parsed: { readonly type: string }): readonly StageDiagramEdge[] {
  const model = parsed as EdgeModel;
  const edge = (id: string, from: string, to: string, labeled = true): StageDiagramEdge => ({
    id,
    from,
    to,
    labeled,
  });
  switch (model.type) {
    case "sequence":
      return (model.messages ?? []).flatMap(({ id, from, to }) =>
        from === undefined || to === undefined ? [] : [edge(`i${id}`, from, to)],
      );
    case "class": {
      const notes = model.notes as
        | ReadonlyMap<
            string,
            { readonly id: string; readonly class: string | undefined; readonly index: number }
          >
        | undefined;
      return [
        ...[...(notes?.values() ?? [])].flatMap((note) =>
          note.class === undefined ? [] : [edge(`edgeNote${note.index}`, note.id, note.class)],
        ),
        ...(model.relations ?? []).map(({ id1 = "", id2 = "" }, index) =>
          edge(`id_${id1}_${id2}_${index + 1}`, id1, id2),
        ),
      ];
    }
    case "er": {
      const names = new Map([...(model.entities ?? [])].map(([name, { id }]) => [id, name]));
      return (model.relationships ?? []).map(({ entityA, entityB }, index) =>
        edge(
          `id_${entityA}_${entityB}_${index}`,
          names.get(entityA) ?? entityA,
          names.get(entityB) ?? entityB,
        ),
      );
    }
    case "requirement":
      return (model.relations ?? []).map(({ src = "", dst = "" }, index) =>
        edge(`${src}-${dst}-${index}`, src, dst),
      );
    case "architecture":
      return (model.edges ?? []).map(({ lhsId = "", rhsId = "" }) =>
        edge(`${lhsId}-${rhsId}`, lhsId, rhsId),
      );
    case "c4":
      return (model.rels ?? []).map(({ from, to }) => edge(`${from}-${to}`, from, to));
    default:
      // Flowcharts and what is built on them, blocks, and states with those inside other states.
      return (model.graph?.edges ?? model.edges ?? []).flatMap(({ id, start, end, text, stroke }) =>
        id === undefined || start === undefined || end === undefined || stroke === "invisible"
          ? []
          : [edge(id, start, end, text !== "")],
      );
  }
}

/**
 * Whether each part of a drawing stays lit, for parts in the order they are drawn: the nodes and
 * subgraphs named, and edges from one of them to another. Null when none of them is drawn, so a stale
 * or misspelled id never fades it all, and when every node is named, which points at nothing.
 */
export function stageDiagramFocus(
  parts: readonly StageDiagramPart[],
  edges: readonly StageDiagramEdge[],
  highlightNodes: readonly string[] | undefined,
): readonly boolean[] | null {
  const named = new Set(highlightNodes);
  const lit = new Set(
    parts.flatMap(({ part, id }) =>
      (part === "pele-node" || part === "pele-cluster") && named.has(id) ? [id] : [],
    ),
  );
  if (lit.size === 0 || parts.every(({ part, id }) => part !== "pele-node" || lit.has(id)))
    return null;
  const joinsLit = ({ from, to }: StageDiagramEdge) => lit.has(from) && lit.has(to);
  /** The edges drawn as one kind of part under one id, and how many of them have been passed. */
  const sharing = new Map<string, { edges: StageDiagramEdge[]; drawn: number; passed: number }>();
  const isEdge = (part: StageDiagramPart["part"]) =>
    part === "pele-edge" || part === "pele-edge-label";
  for (const { part, id } of parts) {
    if (!isEdge(part)) continue;
    const shared = sharing.get(`${part} ${id}`);
    if (shared) shared.drawn++;
    else sharing.set(`${part} ${id}`, { edges: [], drawn: 1, passed: 0 });
  }
  for (const edge of edges) {
    sharing.get(`pele-edge ${edge.id}`)?.edges.push(edge);
    if (edge.labeled) sharing.get(`pele-edge-label ${edge.id}`)?.edges.push(edge);
  }
  return parts.map(({ part, id }) => {
    if (!isEdge(part)) return lit.has(id);
    const shared = sharing.get(`${part} ${id}`)!;
    const edge = shared.edges[shared.passed++];
    // If the drawing left one out, which is which is unknown, and then all of them have to be lit.
    return shared.edges.length === shared.drawn
      ? edge !== undefined && joinsLit(edge)
      : shared.edges.length > 0 && shared.edges.every(joinsLit);
  });
}

/** One direction of a pane that scrolls over a drawing, and how far it is scrolled. */
export interface StageDiagramScroll {
  readonly pane: number;
  /** The drawing with the margins around it. Not less than the pane. */
  readonly content: number;
  readonly offset: number;
}

const scrolledTo = ({ pane, content }: StageDiagramScroll, offset: number) =>
  Math.min(Math.max(0, content - pane), Math.max(0, offset));

/**
 * Where to scroll when a drawing in the middle of its content gets another size, for the middle of the
 * pane to show the same part of it. For a client whose scroll view cannot be measured and moved at once.
 */
export function stageDiagramZoomed(
  before: StageDiagramScroll & { readonly drawing: number },
  after: StageDiagramScroll & { readonly drawing: number },
): number {
  const from = (before.content - before.drawing) / 2;
  const part = (before.offset + before.pane / 2 - from) / before.drawing;
  return scrolledTo(
    after,
    (after.content - after.drawing) / 2 + part * after.drawing - after.pane / 2,
  );
}

const DIAGRAM_REVEAL_MARGIN = 16;

/**
 * Where to scroll for what is at `from` to `to` in the content: only as far as it takes, so nowhere if
 * it is in view already. The middle of what is larger than the pane goes to the middle.
 */
export function stageDiagramReveal(scroll: StageDiagramScroll, from: number, to: number): number {
  const { pane, offset } = scroll;
  const [last, first] = [from - DIAGRAM_REVEAL_MARGIN, to + DIAGRAM_REVEAL_MARGIN - pane];
  if (first > last) return scrolledTo(scroll, (from + to - pane) / 2);
  // A scroll position is rounded, and what was brought into view has to count as that.
  if (offset > last + 1) return scrolledTo(scroll, last);
  return offset < first - 1 ? scrolledTo(scroll, first) : offset;
}
