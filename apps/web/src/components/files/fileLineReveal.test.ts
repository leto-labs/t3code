import { describe, expect, it } from "vite-plus/test";

import { resolveFileLineScrollTop } from "./fileLineReveal";

describe("resolveFileLineScrollTop", () => {
  it.each([
    ["top", 1_350],
    ["upper", 1_266.4],
    ["center", 1_160],
    ["bottom", 970],
  ] as const)("corrects a stale estimate from the rendered line, aligned %s", (alignment, top) => {
    expect(
      resolveFileLineScrollTop({
        alignment,
        scrollTop: 830,
        scrollHeight: 2_000,
        viewportTop: 100,
        viewportHeight: 400,
        fileTop: 20,
        estimatedLine: { top: 1_000, height: 20 },
        renderedLine: { top: 620, height: 20 },
      }),
    ).toBeCloseTo(top);
  });
});
