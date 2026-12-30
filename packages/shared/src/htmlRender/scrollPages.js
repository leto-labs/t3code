import { scrollPages } from "../scrollPages.ts";
import { SCROLL_PAGES_METHOD } from "./protocol.ts";

/** Lets only the app around a page scroll it. The answer says no more than whether it moved. */
export function listenForPageScroll() {
  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0" || data.method !== SCROLL_PAGES_METHOD)
      return;
    const moved = scrollPages(document.documentElement, data.params) === true;
    window.parent.postMessage({ jsonrpc: "2.0", id: data.id, result: { moved } }, "*");
  });
}
