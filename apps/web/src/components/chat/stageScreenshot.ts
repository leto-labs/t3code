import {
  STAGE_CAPTURE_MAX_BASE64,
  STAGE_CAPTURE_MAX_EDGE,
  StagePaneIndex,
  type StageActionResult,
  type StageCaptureTarget,
  type StageScreenshot,
} from "@t3tools/contracts/stage";

export const STAGE_DIAGRAM_ANIMATION = "stage-diagram-update";

// The SVG runs as an image. Copy layout and paint only, never scripts, URLs or form values.
const paint =
  `display position inset box-sizing width height min-width min-height max-width max-height
margin padding border border-radius box-shadow background-color color opacity visibility overflow
font line-height letter-spacing white-space text-align text-anchor text-overflow text-decoration text-transform
word-break overflow-wrap direction tab-size vertical-align list-style flex flex-direction flex-wrap
align-items align-self justify-content gap grid-template-columns grid-template-rows grid-column grid-row
transform transform-origin translate z-index fill fill-opacity stroke stroke-width stroke-dasharray
object-fit order zoom`.split(/\s+/);

export function xmlCaptureText(text: string) {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

/** Text painted through the CSS Highlight API, of which a copy of the elements would have nothing. */
function highlightedText(view: Window & typeof globalThis) {
  const highlighted = new Map<Node, { name: string; start: number; end: number }[]>();
  const add = (text: Node, range: Range, name: string) => {
    const start = text === range.startContainer ? range.startOffset : 0;
    const end = text === range.endContainer ? range.endOffset : (text.nodeValue?.length ?? 0);
    if (start >= end || !range.intersectsNode(text)) return;
    const parts = highlighted.get(text) ?? [];
    highlighted.set(text, parts);
    parts.push({ name, start, end });
  };
  for (const [name, highlight] of view.CSS?.highlights ?? []) {
    for (const range of highlight) {
      if (!(range instanceof view.Range)) continue;
      const within = range.commonAncestorContainer;
      if (within.nodeType === Node.TEXT_NODE) add(within, range, name);
      const texts = view.document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) add(texts.currentNode, range, name);
    }
  }
  return highlighted;
}

function snapshot(view: Window & typeof globalThis, root: HTMLElement) {
  const doc = view.document;
  const highlighted = highlightedText(view);
  /** Adds an element's text to its copy, with what is highlighted in it as elements of their own. */
  function copyText(text: Node, element: Element, clone: Element) {
    const value = text.nodeValue ?? "";
    const parts = highlighted.get(text) ?? [];
    const cuts = [
      ...new Set([0, ...parts.flatMap(({ start, end }) => [start, end]), value.length]),
    ].sort((a, b) => a - b);
    for (const [index, start] of cuts.entries()) {
      let copied: Node = doc.createTextNode(xmlCaptureText(value.slice(start, cuts[index + 1])));
      if (start === value.length) break;
      // The browser paints a highlight once, also where its ranges overlap.
      const names = parts.flatMap((part) =>
        start >= part.start && start < part.end ? part.name : [],
      );
      for (const name of new Set(names)) {
        const style = view.getComputedStyle(element, `::highlight(${view.CSS.escape(name)})`);
        if (!style.backgroundColor) continue;
        const painted = doc.createElement("span");
        painted.setAttribute(
          "style",
          // Not the color, which an engine reports as inherited: the text keeps that of its token.
          `background-color:${style.backgroundColor};text-decoration:${style.textDecoration}`,
        );
        painted.append(copied);
        copied = painted;
      }
      clone.append(copied);
    }
  }
  let nodes = 0;
  let omittedFrames = 0;
  const framePanes = new Set<number>();
  function copy(node: Element): Element | null {
    if (++nodes > 12000) throw new Error("Stage capture too large");
    if (node.matches("script,style,link,meta,noscript,template,object,embed,source")) return null;
    const style = view.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return null;
    const frame = node.matches("iframe,webview");
    if (frame && node.matches("[inert]")) return null;
    const placeholder = frame || node.matches("input,textarea,select,video,canvas,img");
    const clone =
      placeholder || node.localName.includes("-")
        ? doc.createElement("div")
        : doc.createElementNS(node.namespaceURI, node.localName);
    const css = paint
      .map((key) => {
        const value = style.getPropertyValue(key);
        // The copy is moved instead of scrolled, so its scrollbars would point elsewhere.
        if (key === "overflow") return key + ":" + value.replace(/auto|scroll/g, "hidden");
        return value && !value.includes("url(") ? key + ":" + value : "";
      })
      .join(";");
    if (frame) {
      omittedFrames++;
      const pane = node.closest<HTMLElement>("[data-stage-pane]");
      if (pane) framePanes.add(Number(pane.dataset.stagePane));
      clone.setAttribute("style", css + ";display:grid;place-items:center;overflow:hidden");
      const label = doc.createElement("span");
      label.setAttribute(
        "style",
        "background:#30343b;color:white;padding:6px 12px;border-radius:6px;text-align:center;font:500 16px/1.4 system-ui",
      );
      label.textContent = "Embedded content omitted";
      clone.append(label);
      return clone;
    }
    // Pierre's mounted window already follows a spacer. Sticky positioning in the unscrolled
    // copy would move it again before the scroll translation below.
    const sticky =
      style.position === "sticky" &&
      node.closest(".file-preview-virtualizer, .diff-render-surface");
    clone.setAttribute("style", sticky ? css + ";position:static;inset:auto" : css);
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
      if (child.nodeType === Node.TEXT_NODE) copyText(child, node, clone);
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
  return {
    markup: new XMLSerializer().serializeToString(cloned),
    ...(omittedFrames ? { omittedFrames } : {}),
    ...(framePanes.size
      ? { omittedFramePanes: StagePaneIndex.literals.filter((pane) => framePanes.has(pane)) }
      : {}),
  };
}

async function browserCapture(
  view: Window & typeof globalThis,
  root: HTMLElement,
  width: number,
  height: number,
  signal: AbortSignal,
) {
  const { markup, ...omissions } = snapshot(view, root);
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
      return { screenshot, ...omissions };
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
  const root = pane ?? doc.body;
  let settled = false;
  for (const diagram of root.querySelectorAll("svg[data-stage-diagram]")) {
    for (const animation of diagram.getAnimations({ subtree: true })) {
      if (animation.id !== STAGE_DIAGRAM_ANIMATION) continue;
      animation.finish();
      settled = true;
    }
  }
  // Electron reads the last painted frame. The browser clone reads computed styles immediately.
  if (native && settled) {
    await new Promise<void>((resolve) =>
      view.requestAnimationFrame(() => view.requestAnimationFrame(() => resolve())),
    );
    if (signal.aborted || doc.hidden) return { kind: "error", reason: "capture-failed" };
  }
  const result = native
    ? { screenshot: await native({ x, y, width, height }) }
    : await browserCapture(view as Window & typeof globalThis, root, width, height, signal);
  const { screenshot, ...omissions } = result ?? {};
  if (
    !screenshot ||
    signal.aborted ||
    doc.hidden ||
    (pane && (!pane.isConnected || itemId !== pane.dataset.stageItem))
  )
    return { kind: "error", reason: "capture-failed" };
  return {
    kind: "screenshot",
    screenshot,
    ...omissions,
    ...(itemId ? { itemId } : {}),
  };
}
