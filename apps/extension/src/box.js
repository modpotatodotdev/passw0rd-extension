// A piece of our own interface on top of someone else's page.
//
// The page must not be able to read it, press it, or trick someone into pressing it:
//   - it lives in a closed shadow root, so the page cannot reach inside and its styles do
//     not leak in;
//   - only real clicks count, on a box that has been still and in plain sight for a moment;
//   - it is in the browser's top layer, above anything the page draws;
//   - it goes away if the page touches it.

const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .box { font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: #f6f6f1; background: #121210;
    border: 1px solid #55554e; border-radius: 14px; box-shadow: 0 8px 28px rgb(0 0 0 / .4); overflow: hidden; color-scheme: dark; }
  button { all: unset; box-sizing: border-box; cursor: pointer; }
  button:focus-visible, input:focus-visible { outline: 2px solid #ffe83d; outline-offset: -2px; }
  .row { display: block; width: 100%; padding: 9px 14px; }
  .row:hover, .row:focus-visible { background: #ffe83d; color: #121210; }
  .main { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sub { display: block; font-size: 12px; color: #b3b3aa; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row:hover .sub, .row:focus-visible .sub { color: #3b3b36; }
  .make { display: flex; align-items: stretch; }
  .make .row { flex: 1; min-width: 0; }
  .secret { font: 15px/1.5 ui-monospace, Consolas, Menlo, monospace; }
  .tool { display: grid; place-items: center; width: 40px; flex: none; color: #b3b3aa; }
  .dots svg { stroke-width: 3.2; }
  .tool:hover, .tool[aria-expanded="true"] { background: #2b2b27; color: #f6f6f1; }
  svg { display: block; width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .more { display: grid; gap: 10px; padding: 12px 14px 14px; border-top: 1px solid #3b3b36; }
  .more label { display: flex; align-items: center; gap: 8px; cursor: pointer; }
  .length { display: grid; gap: 4px; }
  .sets { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
  input { margin: 0; accent-color: #ffe83d; cursor: pointer; }
  input[type="range"] { width: 100%; }
  .btn { padding: 8px 14px; border-radius: 99px; background: #2b2b27; color: #f6f6f1; font-weight: 600; text-align: center; }
  .btn:hover { background: #3b3b36; }
  .btn.yes { background: #ffe83d; color: #121210; }
  .btn.yes:hover { background: #fff3a0; }
  .ask { padding: 14px 16px 16px; }
  .top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-weight: 700; }
  .close { padding: 2px 4px; color: #b3b3aa; }
  .close:hover { color: #f6f6f1; }
  .answers { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 14px; }
  p { margin: 0; }
  .bad { margin-top: 10px; color: #ff9c8c; }
`;

const STEADY_FOR_MS = 300;

/** In Firefox a page's security policy also covers a <style> that we add, but not a sheet (from 153). */
function dress(root) {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    root.adoptedStyleSheets = [sheet];
    if (root.adoptedStyleSheets.length === 1) return;
  } catch {
    // Below.
  }
  root.append(el("style", {}, CSS));
}

export function el(tag, props = {}, ...children) {
  const { on = {}, ...attributes } = props;
  const node = document.createElement(tag);
  if (tag === "button") node.type = "button";
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === undefined) continue;
    node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const [name, listener] of Object.entries(on)) node.addEventListener(name, listener);
  node.append(...children);
  return node;
}

export function icon(...paths) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/** The open dialog a field is in, also from inside a web component. */
function dialogAround(node) {
  for (let at = node; at; at = at.getRootNode().host) {
    const dialog = at.closest("dialog[open]");
    if (dialog) return dialog;
  }
  return null;
}

/** Chrome can say whether an element is covered or see-through. Then nothing less will do. */
const CAN_SEE = "isVisible" in IntersectionObserverEntry.prototype;

/**
 * Shows `content` under `anchor`, or in the top right corner without one. `onClose` is called
 * once, however it closes. `press(event, action, otherwise)` runs `action` for a click to believe,
 * and `otherwise` when something is wrong with it.
 */
export function openBox(content, { anchor, label, onClose }) {
  const host = document.createElement("div");
  host.setAttribute("data-passw0rd-ui", "");
  const root = host.attachShadow({ mode: "closed" });
  dress(root);
  root.append(el("div", { class: "box", role: "dialog", "aria-label": label }, content));

  // Inline and important: no rule in the page's own styles can win from these.
  const style = (name, value) => host.style.setProperty(name, value, "important");
  style("all", "initial");
  style("display", "block");
  style("position", "fixed");
  style("inset", "auto");
  style("margin", "0");
  style("z-index", "2147483647");

  let clearSince = CAN_SEE ? Infinity : performance.now(); // in plain sight
  let movedAt = performance.now();
  let at = null; // where we put it
  let look = ""; // and how
  const shownAt = performance.now();
  const done = new AbortController();

  function place() {
    if (done.signal.aborted) return;
    // Whatever the page changed before calling us with an event of its own.
    if (touched.takeRecords().length > 0) return close();
    if (!anchor) {
      style("top", "16px");
      style("right", "16px");
      style("width", "min(320px, calc(100vw - 32px))");
    } else {
      if (!anchor.isConnected) return close();
      const field = anchor.getBoundingClientRect();
      const width = Math.min(Math.max(field.width, 280), 420, innerWidth - 16);
      style("width", `${width}px`);
      style("left", `${Math.max(8, Math.min(field.left, innerWidth - width - 8))}px`);
      const height = host.offsetHeight;
      const below = field.bottom + 4;
      style("top", `${below + height > innerHeight && field.top - height - 4 > 0 ? field.top - height - 4 : below}px`);
    }
    const now = host.getBoundingClientRect();
    if (at && (Math.abs(now.left - at.left) > 2 || Math.abs(now.top - at.top) > 2)) movedAt = performance.now();
    at = now;
    look = host.getAttribute("style");
    touched.takeRecords(); // that was us
  }

  function close() {
    if (done.signal.aborted) return;
    done.abort();
    watcher.disconnect();
    touched.disconnect();
    size.disconnect();
    host.remove();
    onClose?.();
  }

  // Making it see-through, moving it, or putting it somewhere else all end here.
  const touched = new MutationObserver(close);
  const watcher = new IntersectionObserver(
    (changes) => {
      if (!CAN_SEE) return;
      if (!changes.at(-1).isVisible) clearSince = Infinity;
      else if (clearSince === Infinity) clearSince = performance.now();
    },
    { trackVisibility: true, delay: 100, threshold: 0.9 },
  );
  const size = new ResizeObserver(place); // also when the field is taken out of the page

  // A modal dialog makes everything outside it unclickable.
  const parent = (anchor ? dialogAround(anchor) : [...document.querySelectorAll("dialog:modal")].at(-1)) ?? document.body ?? document.documentElement;
  parent.append(host);
  try {
    host.popover = "manual";
    host.showPopover();
  } catch {
    // Without a top layer the z-index has to do.
  }
  const onTop = host.matches(":popover-open");
  place();
  touched.observe(host, { attributes: true, childList: true });
  watcher.observe(host);
  if (anchor) size.observe(anchor);
  addEventListener("scroll", place, { capture: true, passive: true, signal: done.signal });
  addEventListener("resize", place, { signal: done.signal });
  document.addEventListener("fullscreenchange", close, { signal: done.signal });
  host.addEventListener("toggle", (event) => event.newState === "closed" && close(), { signal: done.signal });

  function inPlace() {
    if (host.parentNode !== parent || (onTop && !host.matches(":popover-open")) || host.getAttribute("style") !== look) return false;
    const now = host.getBoundingClientRect();
    if (Math.abs(now.left - at.left) > 2 || Math.abs(now.top - at.top) > 2 || Math.abs(now.width - at.width) > 2) return false;
    // Something else in the top layer could be drawn over it and let the click through. Where the
    // browser cannot tell us that it is covered, anything else up there is too much.
    return CAN_SEE || [...document.querySelectorAll(":popover-open, :modal, :fullscreen")].every((other) => other === host || other.contains(host));
  }

  function press(event, action, otherwise) {
    if (!event.isTrusted) return;
    const now = performance.now();
    const steady = now - Math.max(clearSince, movedAt) >= STEADY_FOR_MS;
    if (steady && inPlace()) return void action();
    // Too quick to be meant for us. Say nothing.
    if (now - Math.max(shownAt, movedAt) < 2 * STEADY_FOR_MS) return;
    otherwise?.();
  }

  // Keep the caret in the page's field while using the box.
  root.addEventListener("mousedown", (event) => {
    if (!event.target.closest("input, label")) event.preventDefault();
  });
  root.addEventListener("keydown", (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step || event.target.closest("input")) return;
    const buttons = [...root.querySelectorAll("button")].filter((b) => b.checkVisibility());
    event.preventDefault();
    buttons[(buttons.indexOf(event.target) + step + buttons.length) % buttons.length]?.focus();
  });

  return { host, root, place, press, close };
}
