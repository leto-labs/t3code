export interface PageScroll {
  readonly direction: "top" | "bottom" | "up" | "down";
  readonly pages: number;
}

/**
 * The height of a scroller without what lies over its end, as captions do. Its `scroll-padding` says
 * how much that is. It can be more than all of a low one, of which half still counts.
 */
export function uncoveredHeight(element: Element): number {
  const { scrollPaddingBottom } = element.ownerDocument.defaultView!.getComputedStyle(element);
  const covered = Number.parseFloat(scrollPaddingBottom) || 0;
  return Math.max(element.clientHeight / 2, element.clientHeight - covered);
}

/**
 * Scrolls the largest part of `root` that has more than it shows. False if it is at its end, and
 * undefined without one. `turn` can move it itself, and then returns true.
 */
export function scrollPages(
  root: Element,
  { direction, pages }: PageScroll,
  turn?: (element: Element, distance: number) => boolean,
): boolean | undefined {
  const { body, defaultView, documentElement, scrollingElement } = root.ownerDocument;
  const view = defaultView!;
  const overflow = (element: Element) => view.getComputedStyle(element).overflowY;
  const area = (element: Element) => element.clientWidth * element.clientHeight;
  const [main] = [root, ...root.querySelectorAll("*:not([inert], [inert] *)")]
    .filter(
      (element) =>
        element.scrollHeight - element.clientHeight > 1 &&
        // Not a list beside it, such as a file tree.
        element.clientWidth * 2 > root.clientWidth &&
        (element === scrollingElement
          ? !/hidden|clip/.test(overflow(documentElement) + overflow(body))
          : /auto|scroll/.test(overflow(element))),
    )
    .sort((a, b) => area(b) - area(a));
  if (main === undefined) return undefined;
  const height = uncoveredHeight(main);
  // In a low pane, a tenth is less than a sticky header and the line that is to stay in view.
  const page = Math.max(height / 2, Math.min(height * 0.9, height - 72)) * pages;
  const end = main.scrollHeight - main.clientHeight;
  const distance = { top: -end, up: -page, down: page, bottom: end }[direction];
  const top = Math.min(end, Math.max(0, main.scrollTop + distance));
  if (Math.abs(top - main.scrollTop) < 2) return false;
  if (/up|down/.test(direction) && turn?.(main, distance)) return true;
  const isStill = view.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const behavior = isStill ? "instant" : "smooth";
  // The last rows of a table can be taller than it counted on, which shows once they are there.
  const goOn = () =>
    main.scrollTop > top - 2 && main.scrollTo({ top: main.scrollHeight, behavior });
  if (direction === "bottom") main.addEventListener("scrollend", goOn, { once: true });
  main.scrollTo({ top, behavior });
  return true;
}
