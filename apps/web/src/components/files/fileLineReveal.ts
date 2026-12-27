import type { StageAlignment } from "@t3tools/contracts/stage";

interface LineGeometry {
  readonly top: number;
  readonly height: number;
}

interface FileLineScrollInput {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly viewportTop: number;
  readonly viewportHeight: number;
  readonly fileTop: number;
  readonly estimatedLine: LineGeometry;
  readonly renderedLine?: LineGeometry;
  readonly alignment: StageAlignment;
}

/** How much of the free height is above the line. */
const SPACE_ABOVE: Record<StageAlignment, number> = { top: 0, upper: 0.22, center: 0.5, bottom: 1 };

export const spaceAboveLine = (
  alignment: StageAlignment,
  viewportHeight: number,
  lineHeight: number,
) => Math.max(0, viewportHeight - lineHeight) * SPACE_ABOVE[alignment];

export function resolveFileLineScrollTop(input: FileLineScrollInput): number {
  const lineTop =
    input.renderedLine === undefined
      ? input.fileTop + input.estimatedLine.top
      : input.scrollTop + input.renderedLine.top - input.viewportTop;
  const lineHeight = input.renderedLine?.height ?? input.estimatedLine.height;
  const space = spaceAboveLine(input.alignment, input.viewportHeight, lineHeight);
  return Math.min(
    Math.max(0, lineTop - space),
    Math.max(0, input.scrollHeight - input.viewportHeight),
  );
}
