import {
  STAGE_CAPTURE_MAX_BASE64,
  STAGE_CAPTURE_MAX_EDGE,
  type StageActionResult,
  type StageCaptureTarget,
  type StageScreenshot,
} from "@t3tools/contracts/stage";

// The SVG runs as an image. Copy layout and paint only, never scripts, URLs or form values.
const paint =
  `display position inset box-sizing width height min-width min-height max-width max-height
margin padding border border-radius box-shadow background-color color opacity visibility overflow
font line-height letter-spacing white-space text-align text-overflow text-decoration text-transform
word-break overflow-wrap direction tab-size vertical-align list-style flex flex-direction flex-wrap
align-items align-self justify-content gap grid-template-columns grid-template-rows grid-column grid-row
transform transform-origin translate z-index fill stroke stroke-width object-fit`.split(/\s+/);

export function xmlCaptureText(text: string) {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

function snapshot(view: Window, root: HTMLElement) {
  const doc = view.document;
  let nodes = 0;
  let omittedFrames = 0;
  function copy(node: Element): Element | null {
    if (++nodes > 12000) throw new Error("Stage capture too large");
    if (node.matches("script,style,link,meta,noscript,template,object,embed,source")) return null;
    const style = view.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return null;
    const frame = node.matches("iframe,webview");
    if (frame) omittedFrames++;
    const placeholder = frame || node.matches("input,textarea,select,video,canvas,img");
    const clone =
      placeholder || node.localName.includes("-")
        ? doc.createElement("div")
        : doc.createElementNS(node.namespaceURI, node.localName);
    const css = paint
      .map((key) => {
        const value = style.getPropertyValue(key);
        return value && !value.includes("url(") ? key + ":" + value : "";
      })
      .join(";");
    clone.setAttribute("style", css);
    if (node.namespaceURI === "http://www.w3.org/2000/svg") {
      for (const key of [
        "viewBox",
        "d",
        "points",
        "x",
        "y",
        "x1",
        "x2",
        "y1",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
      ]) {
        const value = node.getAttribute(key);
        if (value) clone.setAttribute(key, value);
      }
    }
    if (placeholder) return clone;
    for (const child of (node.shadowRoot ?? node).childNodes) {
      if (child.nodeType === Node.TEXT_NODE) clone.append(xmlCaptureText(child.textContent ?? ""));
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const part = copy(child as Element);
        if (!part) continue;
        if (node.scrollTop || node.scrollLeft)
          part.setAttribute(
            "style",
            part.getAttribute("style") + `;translate:${-node.scrollLeft}px ${-node.scrollTop}px`,
          );
        clone.append(part);
      }
    }
    return clone;
  }
  const cloned = copy(root);
  if (!cloned) throw new Error("Hidden Stage");
  cloned.setAttribute(
    "style",
    cloned.getAttribute("style") + ";margin:0;position:relative;inset:auto;transform:none",
  );
  return { markup: new XMLSerializer().serializeToString(cloned), omittedFrames };
}

async function browserCapture(
  view: Window,
  root: HTMLElement,
  width: number,
  height: number,
  signal: AbortSignal,
) {
  const { markup, omittedFrames } = snapshot(view, root);
  if (markup.length > 12_000_000) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`;
  const image = view.document.createElement("img");
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  signal.throwIfAborted();
  const canvas = view.document.createElement("canvas");
  const ratio = Math.min(1, STAGE_CAPTURE_MAX_EDGE / Math.max(width, height));
  for (const factor of [1, 0.75, 0.5]) {
    canvas.width = Math.max(1, Math.round(width * ratio * factor));
    canvas.height = Math.max(1, Math.round(height * ratio * factor));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = view.getComputedStyle(view.document.body).backgroundColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
    if (data && data.length <= STAGE_CAPTURE_MAX_BASE64) {
      const screenshot: StageScreenshot = {
        mimeType: "image/jpeg",
        data,
        width: canvas.width,
        height: canvas.height,
      };
      return { screenshot, omittedFrames };
    }
  }
  return null;
}

export async function captureStage(
  view: Window,
  target: StageCaptureTarget,
  signal: AbortSignal,
): Promise<StageActionResult> {
  const doc = view.document;
  if (signal.aborted || doc.hidden || doc.querySelector('input[type="password"]'))
    return { kind: "error", reason: "unavailable" };
  const pane =
    target.scope === "pane"
      ? doc.querySelector<HTMLElement>(`[data-stage-pane="${target.pane}"]`)
      : null;
  const itemId = pane?.dataset.stageItem;
  const bounds = pane?.getBoundingClientRect();
  const x = Math.max(0, Math.round(bounds?.left ?? 0));
  const y = Math.max(0, Math.round(bounds?.top ?? 0));
  const width = Math.min(view.innerWidth, Math.round(bounds?.right ?? view.innerWidth)) - x;
  const height = Math.min(view.innerHeight, Math.round(bounds?.bottom ?? view.innerHeight)) - y;
  if ((target.scope === "pane" && !itemId) || width <= 0 || height <= 0)
    return { kind: "error", reason: "missing-pane" };
  const native = view === window && view.desktopBridge?.captureStage;
  const result = native
    ? { screenshot: await native({ x, y, width, height }), omittedFrames: 0 }
    : await browserCapture(view, pane ?? doc.body, width, height, signal);
  if (
    !result?.screenshot ||
    signal.aborted ||
    doc.hidden ||
    (pane && (!pane.isConnected || itemId !== pane.dataset.stageItem))
  )
    return { kind: "error", reason: "capture-failed" };
  return {
    kind: "screenshot",
    screenshot: result.screenshot,
    ...(itemId ? { itemId } : {}),
    ...(result.omittedFrames ? { omittedFrames: result.omittedFrames } : {}),
  };
}
