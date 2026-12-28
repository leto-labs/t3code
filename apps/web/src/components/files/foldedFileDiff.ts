import { mergeStageFolds, type StageLineRange } from "@t3tools/contracts/stage";
import type { FileDiffMetadata } from "@pierre/diffs";

/**
 * A file with folds as a diff of the file with itself. Nothing in it has changed, every run of
 * visible lines is a hunk, and a gap is what the viewer collapses between hunks. So a folded file
 * has the viewer's highlighting, line numbers, selection and expanders. `gaps[n]` is before hunk `n`,
 * or after the last one. There is no diff when all of the file is folded, because that leaves no hunk.
 */
export function foldedFileDiff(
  file: { readonly name: string; readonly text: string; readonly cacheKey?: string | undefined },
  folds: readonly StageLineRange[],
): {
  readonly diff: FileDiffMetadata | null;
  readonly gaps: readonly (StageLineRange | undefined)[];
} {
  const lines = file.text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const gaps: Array<StageLineRange | undefined> = [];
  const hunks: Array<FileDiffMetadata["hunks"][number]> = [];
  let before: StageLineRange | undefined;
  let start = 1;
  const shown = mergeStageFolds(folds)
    .filter(({ startLine }) => startLine <= lines.length)
    .map((fold) => ({ ...fold, endLine: Math.min(fold.endLine, lines.length) }));
  for (const gap of [...shown, undefined]) {
    const count = (gap?.startLine ?? lines.length + 1) - start;
    if (count > 0) {
      const index = start - 1;
      gaps.push(before);
      hunks.push({
        collapsedBefore: before ? before.endLine - before.startLine + 1 : 0,
        additionStart: start,
        additionCount: count,
        additionLines: 0,
        additionLineIndex: index,
        deletionStart: start,
        deletionCount: count,
        deletionLines: 0,
        deletionLineIndex: index,
        hunkContent: [
          { type: "context", lines: count, additionLineIndex: index, deletionLineIndex: index },
        ],
        splitLineStart: index,
        splitLineCount: count,
        unifiedLineStart: index,
        unifiedLineCount: count,
        noEOFCRAdditions: false,
        noEOFCRDeletions: false,
      });
      before = undefined;
    }
    if (gap) {
      before = gap;
      start = gap.endLine + 1;
    }
  }
  if (before) gaps.push(before);
  if (hunks.length === 0) return { diff: null, gaps };
  return {
    gaps,
    diff: {
      name: file.name,
      type: "change",
      hunks,
      isPartial: false,
      splitLineCount: lines.length,
      unifiedLineCount: lines.length,
      additionLines: lines,
      deletionLines: lines,
      additionCharacterCount: file.text.length,
      deletionCharacterCount: file.text.length,
      // The viewer takes diffs with the same key for the same diff, hunks included.
      ...(file.cacheKey === undefined
        ? {}
        : {
            cacheKey: JSON.stringify([file.cacheKey, ...hunks.map((hunk) => hunk.additionStart)]),
          }),
    },
  };
}
