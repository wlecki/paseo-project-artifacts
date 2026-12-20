// The selection popup is adapted from paseo-chat-polish by Hieu Le (MIT): https://github.com/lthieu96/paseo-chat-polish
import { Platform } from "react-native";

// The plugin compiles without lib.dom (it also loads on iOS and Android), so the DOM it uses is declared here.
type Rect = { top: number; left: number; bottom: number; width: number; height: number };
type Node = { nodeType: number; parentElement: El | null; childNodes: { length: number } };
type El = Node & {
  isContentEditable: boolean;
  style: { setProperty(name: string, value: string): void };
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  closest(selector: string): El | null;
  contains(other: Node | null): boolean;
  appendChild(child: El): void;
  addEventListener(type: string, listener: (event: Ev) => void): void;
  getBoundingClientRect(): Rect;
  remove(): void;
};
type Range = {
  collapsed: boolean;
  toString(): string;
  startContainer: Node;
  endContainer: Node;
  startOffset: number;
  endOffset: number;
  cloneRange(): Range;
  intersectsNode(node: Node): boolean;
  setStart(node: Node, offset: number): void;
  setEnd(node: Node, offset: number): void;
  getBoundingClientRect(): Rect;
};
type Selected = {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: 0): Range;
  anchorNode: Node | null;
  anchorOffset: number;
  setBaseAndExtent(anchor: Node, anchorOffset: number, focus: Node, focusOffset: number): void;
  toString(): string;
};
type Ev = { target: unknown; key?: string; shiftKey?: boolean; preventDefault(): void };
type Doc = {
  head: El;
  body: El;
  createElement(tag: "style" | "div" | "button"): El;
  getElementById(id: string): El | null;
  getSelection(): Selected | null;
  addEventListener(type: string, listener: (event: Ev) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: Ev) => void, capture?: boolean): void;
};

declare const document: Doc | undefined;
declare function getComputedStyle(el: El): { fontFamily: string };
declare function setTimeout(cb: () => void, ms: number): number;
declare function requestAnimationFrame(callback: () => void): number;
declare function cancelAnimationFrame(id: number): void;
declare const innerWidth: number;
declare const innerHeight: number;
declare const window: {
  addEventListener(type: "resize", listener: () => void): void;
  removeEventListener(type: "resize", listener: () => void): void;
};

const POPUP = "data-artifact-selection";
const POPUP_CSS = `
[${POPUP}] { position: fixed; z-index: 10000; padding: 3px; border: 1px solid var(--colors-border); border-radius: 8px; background-color: var(--colors-surface2); box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45); }
:root.light [${POPUP}] { background-color: var(--colors-surface1); }
[${POPUP}] button { height: 24px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--colors-foreground); font-family: inherit; font-size: 12px; font-weight: 500; white-space: nowrap; cursor: pointer; }
[${POPUP}] button:hover { background-color: color-mix(in srgb, var(--colors-surface2), var(--colors-foreground) 12%); }
`;

/**
 * On web, show "Add to chat" when the selection overlaps the preview (containerId)
 * and both ends are inside the detail view (detailId). Only pressing the button
 * clips the selection to the preview and passes the rendered text to onAdd.
 */
export function selectionAddToChat(containerId: string, detailId: string, onAdd: (text: string) => void): () => void {
  if (Platform.OS !== "web" || typeof document === "undefined") return () => {};
  const doc = document;
  const style = doc.createElement("style");
  style.textContent = POPUP_CSS;
  doc.head.appendChild(style);
  let disposed = false;
  let popup: El | undefined;
  const hide = () => {
    popup?.remove();
    popup = undefined;
  };
  const inPopup = (target: unknown) => !!popup && !!(target as El | null)?.closest?.(`[${POPUP}]`);
  const selectedRange = () => {
    const detail = doc.getElementById(detailId);
    const container = doc.getElementById(containerId);
    const sel = doc.getSelection();
    if (!detail || !container || !sel || sel.isCollapsed || !sel.rangeCount) return null;
    const original = sel.getRangeAt(0);
    const range = original.cloneRange();
    if (!detail.contains(range.startContainer) || !detail.contains(range.endContainer)) return null;
    if (!range.intersectsNode(container)) return null;
    const startIn = container.contains(range.startContainer);
    const endIn = container.contains(range.endContainer);
    if (!startIn) range.setStart(container, 0);
    if (!endIn) range.setEnd(container, container.childNodes.length);
    if (range.collapsed) return null;
    const backward = sel.anchorNode === original.endContainer && sel.anchorOffset === original.endOffset;
    return { range, container, detail, sel, backward, clipped: !startIn || !endIn };
  };

  function readText({ sel, range, clipped, backward }: NonNullable<ReturnType<typeof selectedRange>>) {
    // Selection.toString() keeps line breaks between rendered Markdown blocks.
    if (clipped) {
      if (!range.toString().trim()) return "";
      const { startContainer, startOffset, endContainer, endOffset } = range;
      if (backward) sel.setBaseAndExtent(endContainer, endOffset, startContainer, startOffset);
      else sel.setBaseAndExtent(startContainer, startOffset, endContainer, endOffset);
    }
    return sel.toString();
  }

  // Above the selection, or below it near the top; hidden once the selection scrolls out of view.
  const place = () => {
    if (!popup) return;
    const picked = selectedRange();
    if (!picked) return hide();
    const box = picked.range.getBoundingClientRect();
    const view = picked.detail.getBoundingClientRect();
    const xMin = Math.max(0, view.left);
    const xMax = Math.min(innerWidth, view.left + view.width);
    const yMin = Math.max(0, view.top);
    const yMax = Math.min(innerHeight, view.bottom);
    if (
      !box.height ||
      box.bottom <= yMin || box.top >= yMax ||
      box.left + box.width <= xMin || box.left >= xMax
    ) return hide();
    const { width, height } = popup.getBoundingClientRect();
    if (width > xMax - xMin || height > yMax - yMin) return hide();
    const padX = Math.min(8, (xMax - xMin - width) / 2);
    const padY = Math.min(8, (yMax - yMin - height) / 2);
    const above = box.top - height - 12;
    const preferred = above < yMin + padY ? box.bottom + 12 : above;
    const top = Math.max(yMin + padY, Math.min(preferred, yMax - height - padY));
    const centered = box.left + (box.width - width) / 2;
    const left = Math.max(xMin + padX, Math.min(centered, xMax - width - padX));
    popup.style.setProperty("top", `${Math.round(top)}px`);
    popup.style.setProperty("left", `${Math.round(left)}px`);
  };
  let last: Range | undefined;
  const show = (fromDetail: boolean) => {
    if (disposed) return;
    const picked = selectedRange();
    if (!picked) return hide();
    const { range } = picked;
    if (
      !fromDetail && last &&
      last.startContainer === range.startContainer && last.startOffset === range.startOffset &&
      last.endContainer === range.endContainer && last.endOffset === range.endOffset
    ) return;
    hide();
    const text = picked.clipped ? range.toString() : picked.sel.toString();
    if (!text.trim()) return;
    last = range.cloneRange();
    const p = (popup = doc.createElement("div"));
    p.setAttribute(POPUP, "");
    // The popup sits outside #root, where Paseo sets its UI font.
    p.style.setProperty("font-family", getComputedStyle(picked.container).fontFamily);
    // Pressing the button would otherwise clear the selection first.
    p.addEventListener("mousedown", (event) => event.preventDefault());
    const button = doc.createElement("button");
    button.textContent = "Add to chat";
    button.setAttribute("type", "button");
    button.addEventListener("click", () => {
      // Read at press time: the selection may have changed since the popup opened.
      if (disposed || popup !== p) return;
      const current = selectedRange();
      const text = current ? readText(current) : "";
      hide();
      if (text.trim()) onAdd(text);
    });
    p.appendChild(button);
    doc.body.appendChild(p);
    place();
  };
  let startedInside = false;
  const onDown = (event: Ev) => {
    const target = event.target as El | null;
    // The picker buttons live inside the detail view too.
    startedInside = !!doc.getElementById(detailId)?.contains(target) && !target?.closest?.('button, [role="button"]');
    if (!inPopup(event.target)) hide();
  };
  const onUp = (event: Ev) => {
    const inside = startedInside;
    startedInside = false;
    if (!inPopup(event.target)) setTimeout(() => show(inside), 0);
  };
  const onKey = (event: Ev) => {
    if (event.key === "Escape") return hide();
    const target = event.target as El | null;
    if (!event.shiftKey || target?.isContentEditable || target?.closest?.("input, textarea")) return;
    setTimeout(() => show(false), 0);
  };
  let frame: number | undefined;
  const onScroll = () => {
    if (!popup || frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      place();
    });
  };
  const events: Array<[string, (event: Ev) => void, boolean]> = [
    ["mouseup", onUp, false],
    ["mousedown", onDown, false],
    ["keyup", onKey, false],
    ["selectionchange", place, false],
    ["scroll", onScroll, true],
  ];
  for (const [type, listener, capture] of events) doc.addEventListener(type, listener, capture);
  window.addEventListener("resize", place);
  return () => {
    disposed = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    window.removeEventListener("resize", place);
    for (const [type, listener, capture] of events) doc.removeEventListener(type, listener, capture);
    hide();
    style.remove();
  };
}
