import {
  STAGE_DIAGRAM_PARTS,
  stageDiagramFocus,
  type StageDiagramEdge,
  type StageDiagramPart,
} from "@t3tools/client-runtime/stage/diagram";

const TAG = /<(\/?)([\w:]+)((?:"[^"]*"|[^">])*)>/g;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"' };
const attribute = (attributes: string, name: string) =>
  new RegExp(`\\s${name}="([^"]*)"`)
    .exec(attributes)?.[1]
    ?.replace(/&(amp|lt|gt|quot);/g, (_match, entity: string) => ENTITIES[entity]!);

/**
 * Lights the nodes an agent names on the Stage and fades the rest, as web does with a stylesheet.
 * Only attributes change, so everything stays where it is.
 */
export function focusMermaidSvg(
  svg: string,
  edges: readonly StageDiagramEdge[],
  highlightNodes: readonly string[] | undefined,
  accent: { readonly stroke: string; readonly fill: string },
): string {
  if (!highlightNodes?.length) return svg;
  const partOf = (attributes: string): StageDiagramPart["part"] | undefined => {
    const name = attribute(attributes, "class")?.split(" ")[0];
    return STAGE_DIAGRAM_PARTS.find((part) => part === name);
  };
  const lit = stageDiagramFocus(
    [...svg.matchAll(TAG)].flatMap(([, close, , attributes = ""]) => {
      const part = close ? undefined : partOf(attributes);
      return part ? [{ part, id: attribute(attributes, "data-id") ?? "" }] : [];
    }),
    edges,
    highlightNodes,
  );
  if (!lit) return svg;
  let passed = 0;
  let depth = 0;
  /** How deep the shapes of the lit node being read are. */
  let shapes = -1;
  return svg.replace(TAG, (tag: string, close: string, name: string, attributes: string) => {
    if (close) {
      depth -= 1;
      if (depth < shapes) shapes = -1;
      return tag;
    }
    const part = partOf(attributes);
    const isLit = part && lit[passed++];
    const isShape = depth === shapes && /^(?:rect|circle|ellipse|polygon|path)$/.test(name);
    if (!attributes.endsWith("/")) depth += 1;
    if (isLit && (part === "pele-node" || part === "pele-cluster")) shapes = depth;
    if (part && !isLit) return `<${name} opacity="0.38"${attributes}>`;
    if (!isShape) return tag;
    const filled = attribute(attributes, "fill") !== "none";
    const rest = attributes
      .replace(
        filled ? /\s(?:stroke|stroke-width|fill)="[^"]*"/g : /\s(?:stroke|stroke-width)="[^"]*"/g,
        "",
      )
      // What a diagram's own classDef sets.
      .replace(/(?<=[";])(?:stroke|stroke-width|fill):[^;"]*;?/g, "");
    return `<${name}${filled ? ` fill="${accent.fill}"` : ""} stroke="${accent.stroke}" stroke-width="2"${rest}>`;
  });
}

/**
 * react-native-svg applies neither the CSS custom properties Pele colors with
 * nor CSS-only geometry such as `rx` in a style, so both become attributes.
 * `theme` sets `--pele-*` values; the rest keep Pele's fallbacks.
 */
export function mermaidSvgForNative(svg: string, theme: Readonly<Record<string, string>>): string {
  const rootTag = /^<svg\b[^>]*>/.exec(svg)?.[0];
  if (!rootTag) return svg;
  const declared = styleDeclarations(/\sstyle="([^"]*)"/.exec(rootTag)?.[1] ?? "");
  const resolve = (value: string, depth = 0): string =>
    depth > 8
      ? value
      : value.replace(
          /var\((--[\w-]+)(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g,
          (_match, name: string, fallback: string | undefined) =>
            resolve(theme[name] ?? declared.get(name) ?? fallback ?? "", depth + 1),
        );

  const fontSize = /(\d+(?:\.\d+)?)px/.exec(declared.get("font") ?? "")?.[1] ?? "16";
  const fontFamily = resolve(declared.get("font-family") ?? "sans-serif").replaceAll('"', "'");
  const root = resolve(rootTag.replace(/\sstyle="[^"]*"/, "")).replace(
    />$/,
    ` font-family="${fontFamily}" font-size="${fontSize}">`,
  );
  const body = svg
    .slice(rootTag.length)
    .replace(/\sstyle="([^"]*)"/g, (_match, style: string) =>
      [...styleDeclarations(style)]
        .map(([name, value]) => ` ${name}="${resolve(value).replace(/^(-?[\d.]+)px$/, "$1")}"`)
        .join(""),
    );
  // Attribute values only: a label's text can itself read `var(--…)`.
  return (
    root +
    body.replace(
      /(\s[\w:-]+=")([^"]*)"/g,
      (_match, prefix: string, value: string) => `${prefix}${resolve(value)}"`,
    )
  );
}

/** Fills the diagram's viewBox, so an exported image reads on any background. */
export function withDiagramBackground(svg: string, color: string): string {
  const rootTag = /^<svg\b[^>]*>/.exec(svg)?.[0];
  const box = /\sviewBox="([^"]*)"/
    .exec(rootTag ?? "")?.[1]
    ?.trim()
    .split(/[\s,]+/);
  if (!rootTag || box?.length !== 4) return svg;
  const [x, y, width, height] = box;
  return `${rootTag}<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${color}"/>${svg.slice(rootTag.length)}`;
}

function styleDeclarations(style: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon > 0) {
      declarations.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
    }
  }
  return declarations;
}
