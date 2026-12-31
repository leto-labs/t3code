import type { StageActionResult, StageNavigation, StagePaneIndex } from "@t3tools/contracts/stage";
import { htmlRenderScrollMessage } from "@t3tools/shared/htmlRender";
import { type PageScroll, scrollPages } from "@t3tools/shared/scrollPages";

import { postMessageFrom } from "../files/BrowserDocumentFrame";

/** A page without our script, such as a PDF, never answers. */
const PAGE_ANSWER_MS = 1_000;
let requests = 0;

/** A page of another origin scrolls itself, and says whether it did. */
function scrollFrame(view: Window, page: Window, target: PageScroll) {
  const id = `t3-scroll-${++requests}`;
  return new Promise<boolean>((resolve) => {
    const signal = AbortSignal.timeout(PAGE_ANSWER_MS);
    signal.addEventListener("abort", () => resolve(false));
    const listen = ({ data, source }: MessageEvent) => {
      if (source === page && data?.id === id) resolve(data.result?.moved === true);
    };
    view.addEventListener("message", listen, { signal });
    postMessageFrom(view, page, htmlRenderScrollMessage(id, target));
  });
}

export async function scrollStagePane(
  view: Window,
  index: StagePaneIndex,
  target: Extract<StageNavigation, { direction: string }>,
): Promise<StageActionResult> {
  const pane = view.document.querySelector(`[data-stage-pane="${index}"]`);
  if (!pane?.clientHeight) return { kind: "error", reason: "missing-pane" };
  const page = pane.querySelector<HTMLIFrameElement>("iframe:not([inert], [inert] *)");
  const moved =
    scrollPages(
      pane,
      target,
      // A table counts in rows of any height, and turns a wheel's pixels into those itself.
      (element, deltaY) =>
        !element.dispatchEvent(new WheelEvent("wheel", { deltaY, cancelable: true })),
    ) ??
    (page?.contentWindow && (await scrollFrame(view, page.contentWindow, target)));
  return moved
    ? { kind: "scroll", direction: target.direction, pane: index }
    : { kind: "error", reason: "at-end" };
}
