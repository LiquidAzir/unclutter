import { isAdblockWall, isCookieNotice, matchingElements, selectorFor } from "./dom";

export type PickTarget = { selector: string; elements: Element[] };

// Nearest ancestor (or the element itself) with a stable selector that passes
// the same protections as AI-reviewed rules. Everything the selector matches
// is returned so the user sees exactly what a click will hide.
export function pickTarget(start: Element, doc: Document): PickTarget | null {
  let el: Element | null = start;
  for (
    let depth = 0;
    el && depth < 8 && el !== doc.body && el !== doc.documentElement;
    depth++, el = el.parentElement
  ) {
    const selector = selectorFor(el, doc);
    if (selector) return { selector, elements: matchingElements(doc, selector) };
  }
  return null;
}

const HINT = "Unclutter: click an element to hide it. Click here or press Esc to finish.";
const swallowed = ["pointerdown", "pointerup", "mousedown", "mouseup", "auxclick", "contextmenu"];

export function startPicker(
  doc: Document,
  handlers: {
    onPick: (target: PickTarget) => Promise<void>;
    onUndo: (selector: string) => Promise<void>;
    onEnd: () => void;
  },
): () => void {
  const view = doc.defaultView!;
  // A closed shadow root keeps site CSS out and our text out of page scans.
  const host = doc.createElement("div");
  host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const root = host.attachShadow({ mode: "closed" });
  const toast = doc.createElement("div");
  toast.style.cssText =
    "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);max-width:min(560px,90vw);padding:10px 16px;border-radius:10px;background:#1c211e;color:#f4f4f5;font:500 13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35);pointer-events:auto;cursor:pointer;";
  const label = doc.createElement("span");
  label.textContent = HINT;
  const undo = doc.createElement("button");
  undo.textContent = "Undo";
  undo.hidden = true;
  undo.style.cssText =
    "margin-left:10px;padding:3px 10px;border:1px solid #6b7280;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer;";
  toast.append(label, undo);
  const boxes = doc.createElement("div");
  root.append(boxes, toast);
  doc.documentElement.append(host);

  let target: PickTarget | null = null;
  let hovered: Element | null = null;
  let last: string | null = null;
  // Hover feedback leaves a pending Undo in place; outcomes replace it.
  const say = (text: string, undoable?: string | null) => {
    label.textContent = text;
    if (undoable === undefined) return;
    last = undoable;
    undo.hidden = !undoable;
  };
  // A stray click must not blank the page: in-flow blocks filling most of the
  // viewport are refused. Overlays (the usual reason to hide something big) are not.
  const tooLarge = (el: Element) => {
    if (
      isCookieNotice(el) ||
      isAdblockWall(el) ||
      el.matches('[role="dialog"],[aria-modal="true"]')
    )
      return false;
    if (["fixed", "sticky"].includes(view.getComputedStyle(el).position)) return false;
    const rect = el.getBoundingClientRect();
    const width = Math.min(rect.right, view.innerWidth) - Math.max(rect.left, 0);
    const height = Math.min(rect.bottom, view.innerHeight) - Math.max(rect.top, 0);
    return width > 0 && height > 0 && width * height > 0.6 * view.innerWidth * view.innerHeight;
  };
  let frame = 0;
  let busy = false;
  const draw = () => {
    frame = 0;
    boxes.replaceChildren();
    for (const el of target?.elements ?? []) {
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      const box = doc.createElement("div");
      box.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;box-sizing:border-box;border:2px solid #22a27f;background:rgba(34,162,127,.22);border-radius:3px;`;
      boxes.append(box);
    }
  };
  const redraw = () => {
    frame ||= view.requestAnimationFrame(draw);
  };
  const move = (event: MouseEvent) => {
    const el = event.target instanceof view.Element ? event.target : null;
    if (busy || el === hovered) return;
    hovered = el;
    target = el && el !== host ? pickTarget(el, doc) : null;
    const large = !!target?.elements.some(tooLarge);
    if (large) target = null;
    if (el !== host)
      say(
        !el || target
          ? HINT
          : large
            ? "Unclutter: that would hide most of the page. Point at something smaller."
            : "Unclutter: this element can't be safely hidden.",
      );
    redraw();
  };
  const swallow = (event: Event) => {
    if (event.target === host) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const click = (event: MouseEvent) => {
    // Clicks on our own toast continue to its buttons inside the shadow root.
    if (event.target === host) return event.preventDefault();
    swallow(event);
    const picked = target;
    if (busy || !picked) return;
    busy = true;
    target = hovered = null;
    redraw();
    void handlers
      .onPick(picked)
      .then(
        () =>
          say(
            `Unclutter: hidden ${picked.selector}. Click another element, or click here to finish.`,
            picked.selector,
          ),
        (error) =>
          say(`Unclutter: ${error instanceof Error ? error.message : "Could not save this rule."}`),
      )
      .then(() => {
        busy = false;
      });
  };
  toast.addEventListener("click", () => stop());
  undo.addEventListener("click", (event) => {
    event.stopPropagation();
    const selector = last;
    if (busy || !selector) return;
    busy = true;
    void handlers
      .onUndo(selector)
      .then(
        () =>
          say(
            `Unclutter: restored ${selector}. Click an element to hide it, or click here to finish.`,
            null,
          ),
        (error) => say(`Unclutter: ${error instanceof Error ? error.message : "Could not undo."}`),
      )
      .then(() => {
        busy = false;
      });
  });
  const key = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    swallow(event);
    stop();
  };
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    if (frame) view.cancelAnimationFrame(frame);
    view.removeEventListener("mousemove", move, true);
    view.removeEventListener("click", click, true);
    view.removeEventListener("keydown", key, true);
    view.removeEventListener("scroll", redraw, true);
    for (const type of swallowed) view.removeEventListener(type, swallow, true);
    host.remove();
    handlers.onEnd();
  }
  view.addEventListener("mousemove", move, true);
  view.addEventListener("click", click, true);
  view.addEventListener("keydown", key, true);
  view.addEventListener("scroll", redraw, true);
  for (const type of swallowed) view.addEventListener(type, swallow, true);
  return stop;
}
