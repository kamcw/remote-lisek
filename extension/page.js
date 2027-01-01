/**
 * Page agent shared by both engines.
 *
 * Runs in an isolated world (extension) or in a sandbox (WebDriver BiDi), so
 * the page can neither see nor replace these functions. The file is injected
 * before every operation and has to stay idempotent. Its completion value
 * identifies the document to the caller.
 */
(() => {
  "use strict";
  if (globalThis.remoteLisek) return;

  /** Longest side of a screenshot, in pixels. */
  const MAX_SIDE = 1456;
  const MAX_NAME = 160;
  const DEFAULT_CHARS = 30000;

  class PageError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  // ---------------------------------------------------------------- elements

  const byRef = new Map();
  const refOf = new WeakMap();
  /**
   * Numbering starts at a random place in every document, so a reference kept
   * from a previous page does not name an unrelated element of the next one.
   */
  let lastRef = Math.floor(Math.random() * 1e7);
  let pruneAt = 4000;

  function refFor(el) {
    let ref = refOf.get(el);
    if (!ref) {
      ref = `ref_${++lastRef}`;
      refOf.set(el, ref);
      byRef.set(ref, new WeakRef(el));
      if (byRef.size > pruneAt) {
        for (const [key, weak] of byRef) if (!weak.deref()) byRef.delete(key);
        pruneAt = byRef.size * 2 + 4000;
      }
    }
    return ref;
  }

  function fromRef(ref) {
    const el = byRef.get(ref)?.deref();
    if (!el?.isConnected) {
      throw new PageError("gone", `Element ${ref} no longer exists. Call read_page or find again.`);
    }
    return el;
  }

  const shadowOf = (el) => el.openOrClosedShadowRoot ?? el.shadowRoot;
  const parentOf = (node) => node.assignedSlot ?? node.parentElement ?? node.getRootNode().host ?? null;

  function childrenOf(el) {
    const shadow = shadowOf(el);
    if (shadow) return shadow.childNodes;
    if (el.localName === "slot") {
      const assigned = el.assignedNodes();
      if (assigned.length) return assigned;
    }
    return el.childNodes;
  }

  function closest(el, test) {
    for (let node = el; node; node = parentOf(node)) if (test(node)) return node;
    return null;
  }

  function deepestAt(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el) {
      const inner = shadowOf(el)?.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function activeElement() {
    let el = document.activeElement;
    while (el && shadowOf(el)?.activeElement) el = shadowOf(el).activeElement;
    return el;
  }

  // ------------------------------------------------------------- description

  const ROLES = {
    a: (el) => (el.hasAttribute("href") ? "link" : null),
    article: "article", aside: "complementary", button: "button", dialog: "dialog", fieldset: "group",
    footer: "contentinfo", form: "form", h1: "heading", h2: "heading", h3: "heading", h4: "heading",
    h5: "heading", h6: "heading", header: "banner", iframe: "iframe", frame: "iframe", img: "image",
    li: "listitem", main: "main", nav: "navigation", ol: "list", option: "option", progress: "progressbar",
    select: (el) => (el.multiple || el.size > 1 ? "listbox" : "combobox"),
    summary: "button", table: "table", td: "cell", textarea: "textbox", th: "columnheader", tr: "row",
    ul: "list", video: "video", audio: "audio", canvas: "canvas",
    input: (el) => INPUT_ROLES[el.type] ?? "textbox",
  };
  const INPUT_ROLES = {
    button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio",
    range: "slider", number: "spinbutton", search: "searchbox", file: "file", color: "color", hidden: null,
  };
  const CONTROL_ROLES = new Set([
    "button", "checkbox", "combobox", "link", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
    "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox", "treeitem", "file", "color",
  ]);
  const NAMED_BY_CONTENT = new Set([
    "button", "checkbox", "heading", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio",
    "switch", "tab", "treeitem", "clickable",
  ]);
  const SKIPPED = new Set(["script", "style", "noscript", "template", "head", "svg", "option", "optgroup"]);
  const SECRET_HINT = /(^|[^a-z])(otp|cvv|cvc|csc|2fa|mfa|passcode|pin)([^a-z]|$)/i;

  const clean = (text, max = MAX_NAME) => {
    const flat = (text ?? "").replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  };

  /** Text as rendered, without hidden descendants which only an assistant would read. */
  const shownText = (el) => (el.firstElementChild ? el.innerText : null) ?? el.textContent;

  const isEditable = (el) => el?.isContentEditable === true;
  const isTextField = (el) =>
    el?.localName === "textarea" || (el?.localName === "input" && !(el.type in INPUT_ROLES && !["search", "number"].includes(el.type)));

  /** Fields whose content must never leave the page. */
  function isSecret(el) {
    if (el.type === "password") return true;
    const auto = el.autocomplete ?? "";
    return /one-time-code|password|cc-/.test(auto) || SECRET_HINT.test(`${el.name ?? ""} ${el.id ?? ""}`);
  }

  function roleOf(el) {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit && explicit !== "presentation" && explicit !== "none" && explicit !== "generic") return explicit;
    const implicit = ROLES[el.localName];
    return (typeof implicit === "function" ? implicit(el) : implicit) ?? null;
  }

  function isControl(el, role, style) {
    if (CONTROL_ROLES.has(role)) return true;
    if (isEditable(el) && !isEditable(el.parentElement)) return true;
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0)) return true;
    if (role || style.cursor !== "pointer") return false;
    const parent = el.parentElement;
    return !parent || getComputedStyle(parent).cursor !== "pointer";
  }

  function nameOf(el, role) {
    const ids = el.getAttribute("aria-labelledby");
    if (ids) {
      const root = el.getRootNode();
      const text = clean(ids.split(/\s+/).map((id) => root.getElementById?.(id)?.textContent ?? "").join(" "));
      if (text) return text;
    }
    const label = clean(el.getAttribute("aria-label"));
    if (label) return label;
    if (el.labels?.length) {
      const text = clean([...el.labels].map(shownText).join(" "));
      if (text) return text;
    }
    if (el.localName === "input" && ["submit", "button", "reset"].includes(el.type)) return clean(el.value) || el.type;
    if (el.localName === "img" || el.type === "image") return clean(el.alt);
    if (NAMED_BY_CONTENT.has(role)) {
      const text = clean(shownText(el)) || clean(el.querySelector("img[alt], svg title")?.alt ?? el.querySelector("svg title")?.textContent);
      if (text) return text;
    }
    return clean(el.getAttribute("placeholder")) || clean(el.getAttribute("title")) || clean(el.getAttribute("name"));
  }

  function stateOf(el, role) {
    const parts = [];
    if (role === "heading") parts.push(`level=${el.getAttribute("aria-level") ?? el.localName.slice(1)}`);
    if (role === "link" && el.href) parts.push(`href="${clean(el.getAttribute("href"), 120)}"`);
    if (["checkbox", "radio"].includes(el.type) ? el.checked : el.getAttribute("aria-checked") === "true") parts.push("checked");
    if (isTextField(el) || ["range", "color", "file"].includes(el.type)) {
      if (el.value) parts.push(isSecret(el) ? "value=[hidden]" : `value="${clean(el.value)}"`);
    } else if (el.localName === "select") {
      const options = [...el.options];
      const chosen = options.filter((item) => item.selected).map((item) => clean(item.label, 60));
      parts.push(`value="${chosen.join(", ")}"`);
      const shown = options.slice(0, 30).map((item) => clean(item.label, 60)).join(" | ");
      parts.push(`options="${shown}${options.length > 30 ? ` | +${options.length - 30} more` : ""}"`);
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") parts.push("disabled");
    if (el.required) parts.push("required");
    const expanded = el.getAttribute("aria-expanded");
    if (expanded) parts.push(expanded === "true" ? "expanded" : "collapsed");
    if (el.getAttribute("aria-selected") === "true") parts.push("selected");
    if (el.getAttribute("aria-invalid") === "true") parts.push("invalid");
    return parts;
  }

  function describe(el, role, suffix) {
    const name = nameOf(el, role);
    const parts = [role ?? el.localName];
    if (name) parts.push(JSON.stringify(name));
    parts.push(`[${refFor(el)}${suffix}]`, ...stateOf(el, role));
    return parts.join(" ");
  }

  const brief = (el) => {
    const role = roleOf(el) ?? el.localName;
    const name = nameOf(el, role);
    return name ? `${role} ${JSON.stringify(clean(name, 80))}` : role;
  };

  // --------------------------------------------------------------- traversal

  /**
   * Walks rendered elements in composed order.
   *
   * `enter` receives the element, its role and whether it is a control. It
   * returns the depth for the descendants, or `null` to leave them out.
   * Returning `false` ends the walk.
   */
  function walk(root, enter, onText) {
    const visit = (node, depth) => {
      if (node.nodeType === Node.TEXT_NODE) {
        return onText ? onText(node, depth) : true;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIPPED.has(node.localName)) return true;
      if (node.getAttribute("aria-hidden") === "true" && !node.contains(document.activeElement)) return true;
      const style = getComputedStyle(node);
      if (style.display === "none") return true;
      let next = depth;
      if (style.display !== "contents") {
        if (style.visibility === "visible") {
          if (!node.checkVisibility()) return true;
          const role = roleOf(node);
          next = enter(node, role, isControl(node, role, style), depth, style);
          if (next === false) return false;
          if (next === null) return true;
        } else if (!node.firstElementChild) {
          return true;
        }
      }
      for (const child of childrenOf(node)) if (visit(child, next) === false) return false;
      return true;
    };
    return visit(root, 0);
  }

  const hasControl = (el) =>
    el.querySelector("a[href], button, input, select, textarea, [role=button], [role=link], [tabindex]") !== null;

  function readPage({ filter = "all", ref, maxChars = DEFAULT_CHARS, suffix = "" }) {
    const root = ref ? fromRef(ref) : document.body ?? document.documentElement;
    if (!root) return "(empty document)";
    if (ref) {
      const inner = nested(root, 0, 0);
      if (inner) return { frame: inner.frame };
    }
    const lines = [];
    let size = 0;
    let text = "";
    let textDepth = 0;
    const push = (line, depth) => {
      const full = "  ".repeat(Math.min(depth, 12)) + line;
      size += full.length + 1;
      if (size > maxChars) return false;
      lines.push(full);
      return true;
    };
    const flush = () => {
      const pending = clean(text, 2000);
      text = "";
      return pending ? push(pending, textDepth) : true;
    };
    const all = filter === "all";
    const complete = walk(
      root,
      (el, role, control, depth, style) => {
        const block = style.display !== "inline";
        if (!control && (!all || !role || (role === "image" && !el.alt))) {
          return block && !flush() ? false : depth;
        }
        if (!flush()) return false;
        const shown = role ?? (isEditable(el) ? "textbox" : "clickable");
        if (!push(describe(el, shown, suffix), depth)) return false;
        if (shown === "textbox" && !isEditable(el)) return null;
        return NAMED_BY_CONTENT.has(shown) && !hasControl(el) ? null : depth + 1;
      },
      all
        ? (node, depth) => {
            // The label is already part of the name of its control.
            if (node.parentElement?.closest("label")?.control) return true;
            if (!text) textDepth = depth;
            text += node.data;
            return true;
          }
        : null,
    );
    if (complete) flush();
    if (size > maxChars) lines.push(`[truncated at ${maxChars} characters; pass "ref" to read one part, or raise "maxChars"]`);
    return lines.join("\n") || "(no matching elements)";
  }

  const fold = (text) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ł/g, "l");

  /** Synonyms which map common descriptions to roles. */
  const ROLE_WORDS = {
    button: ["button", "przycisk"], link: ["link", "odnosnik"], checkbox: ["checkbox"], heading: ["heading", "title", "naglowek"],
    textbox: ["field", "input", "textbox", "box", "pole"], searchbox: ["search", "field", "input", "box", "szukaj", "pole"],
    combobox: ["dropdown", "select", "list", "lista"], image: ["image", "picture", "obraz"], file: ["file", "upload", "plik"],
    iframe: ["iframe", "frame"], tab: ["tab", "zakladka"], radio: ["radio", "option"],
  };

  function find({ query, suffix = "" }) {
    const words = fold(query).match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!words.length) throw new PageError("invalid", "The query has no words.");
    const phrase = words.join(" ");
    const found = [];
    walk(document.body ?? document.documentElement, (el, role, control, depth) => {
      const leafText = !role && !control && el.childElementCount === 0;
      if (role || control || leafText) {
        const shown = role ?? (control ? (isEditable(el) ? "textbox" : "clickable") : "text");
        const name = fold(leafText ? clean(shownText(el)) : nameOf(el, shown));
        const hints = fold(`${el.id} ${el.getAttribute("name") ?? ""} ${el.getAttribute("type") ?? ""} ${el.getAttribute("placeholder") ?? ""} ${el.getAttribute("title") ?? ""} ${el.getAttribute("data-testid") ?? ""}`);
        const roleWords = ROLE_WORDS[shown] ?? [shown];
        let score = 0;
        for (const word of words) {
          if (name.includes(word)) score += 3;
          else if (hints.includes(word)) score += 2;
          else if (roleWords.includes(word)) score += 1;
        }
        if (score && name.includes(phrase)) score += 3;
        if (score && name === phrase) score += 3;
        if (score && control) score += 1;
        // A single role word is enough only when the query has nothing else.
        if (score > (words.length > 1 ? 2 : 1)) found.push({ score, el, shown });
      }
      return depth;
    });
    found.sort((a, b) => b.score - a.score);
    return found.slice(0, 20).map(({ score, el, shown }) => {
      const line = shown === "text" ? `text ${JSON.stringify(clean(shownText(el)))} [${refFor(el)}${suffix}]` : describe(el, shown, suffix);
      return { score, line };
    });
  }

  function pageText({ maxChars = DEFAULT_CHARS }) {
    const articles = document.querySelectorAll("article");
    const root = document.querySelector("main, [role=main]") ?? (articles.length === 1 ? articles[0] : document.body);
    const text = (root?.innerText ?? "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const head = `${document.title}\n${location.origin}${location.pathname}\n\n`;
    return head + (text.length > maxChars ? `${text.slice(0, maxChars)}\n[truncated, ${text.length} characters in total]` : text);
  }

  // ---------------------------------------------------------------- geometry

  function metrics() {
    const width = document.documentElement.clientWidth || innerWidth;
    const [w, h] = [Math.max(innerWidth, 1), Math.max(innerHeight, 1)];
    return { w, h, k: Math.min(1, MAX_SIDE / Math.max(w, h)), x: scrollX, y: scrollY, width };
  }

  /** Restores the styles changed for a screenshot. */
  let uncover = null;

  /**
   * Hides secrets and foreign frames while a screenshot is taken.
   *
   * Passwords are never rendered, but codes and card numbers are. `frames`
   * lists the frames which may be shown; without it all of them may.
   */
  function cover({ frames }) {
    uncover?.();
    const changed = [];
    const set = ({ style }, property, value) => {
      changed.push([style, property, style.getPropertyValue(property), style.getPropertyPriority(property)]);
      style.setProperty(property, value, "important");
    };
    const isForeign = (el) => {
      if (!frames || !["iframe", "frame", "embed", "object"].includes(el.localName)) return false;
      const id = browser.runtime.getFrameId(el);
      return id > 0 && !frames.includes(id);
    };
    const search = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (isTextField(el) && el.value && isSecret(el)) set(el, "-webkit-text-security", "disc");
        else if (isForeign(el)) set(el, "visibility", "hidden");
        const shadow = shadowOf(el);
        if (shadow) search(shadow);
      }
    };
    search(document);
    uncover = () => {
      for (const [style, property, value, priority] of changed) style.setProperty(property, value, priority);
      uncover = null;
    };
    return true;
  }

  /** Converts screenshot pixels to CSS pixels, unless the caller already did. */
  function toCss([x, y], css) {
    const k = css ? 1 : metrics().k;
    return [x / k, y / k];
  }

  function centerOf(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    // The first fragment of a wrapped link is clickable, its bounding box may not be.
    const rect = [...el.getClientRects()].find((item) => item.width && item.height) ?? el.getBoundingClientRect();
    if (!rect.width || !rect.height) throw new PageError("invalid", `Element ${brief(el)} has no visible area.`);
    return [rect.left + rect.width / 2, rect.top + rect.height / 2];
  }

  /** Point of an element inside the viewport, used by engines with native input. */
  function locate({ ref }) {
    const { el, x, y } = uncovered({ ref });
    return { x, y, what: brief(el), select: el.localName === "select", file: el.type === "file" };
  }

  // --------------------------------------------------------- synthetic input

  const MODIFIERS = { ctrl: "ctrlKey", control: "ctrlKey", shift: "shiftKey", alt: "altKey", cmd: "metaKey", meta: "metaKey", win: "metaKey", windows: "metaKey" };

  function modifiersOf(text) {
    const held = {};
    for (const part of (text ?? "").toLowerCase().split("+").filter(Boolean)) {
      if (!MODIFIERS[part]) throw new PageError("invalid", `Unknown modifier key "${part}".`);
      held[MODIFIERS[part]] = true;
    }
    return held;
  }

  function fire(el, Type, name, init) {
    return el.dispatchEvent(new Type(name, { bubbles: true, cancelable: true, composed: true, view: window, ...init }));
  }

  function pointer(el, name, init) {
    return fire(el, PointerEvent, name, { pointerId: 1, pointerType: "mouse", isPrimary: true, ...init });
  }

  function moveTo(el, init) {
    pointer(el, "pointerover", init);
    fire(el, MouseEvent, "mouseover", init);
    pointer(el, "pointerenter", { ...init, bubbles: false });
    fire(el, MouseEvent, "mouseenter", { ...init, bubbles: false });
    pointer(el, "pointermove", init);
    fire(el, MouseEvent, "mousemove", init);
  }

  /** A nested document has to continue the action itself. */
  function nested(el, x, y) {
    if (el?.localName !== "iframe" && el?.localName !== "frame") return null;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const left = rect.left + el.clientLeft + parseFloat(style.paddingLeft);
    const top = rect.top + el.clientTop + parseFloat(style.paddingTop);
    return { frame: globalThis.browser?.runtime?.getFrameId?.(el) ?? -1, point: [x - left, y - top] };
  }

  function resolve({ ref, coordinate, css }) {
    if (ref) {
      const el = fromRef(ref);
      const [x, y] = centerOf(el);
      const top = deepestAt(x, y);
      // Custom checkboxes hide the field and show an element of its label instead.
      const own = [el, ...(el.labels ?? [])];
      const covered = top && !closest(top, (node) => own.includes(node)) && !closest(el, (node) => node === top);
      return { el: !covered && top && top.localName !== "iframe" ? top : el, x, y, covered: covered ? brief(top) : null };
    }
    const [x, y] = toCss(coordinate, css);
    const el = deepestAt(x, y);
    if (!el) throw new PageError("invalid", "The point lies outside the visible page.");
    return { el, x, y, covered: null };
  }

  /** Resolves a target which a person could click as well. */
  function uncovered(args) {
    const target = resolve(args);
    if (target.covered) {
      throw new PageError("invalid", `${brief(target.el)} is covered by ${target.covered}. Nothing was clicked. Deal with the covering element first.`);
    }
    return target;
  }

  function focusFrom(el) {
    const target = closest(el, (node) => isEditable(node) || node.tabIndex >= 0);
    if (target) (isEditable(target) ? closest(target, (node) => isEditable(node) && !isEditable(node.parentElement)) ?? target : target).focus({ preventScroll: true });
    else activeElement()?.blur?.();
    return target;
  }

  function placeCaret(el, x, y) {
    if (!isEditable(el)) return;
    const caret = document.caretPositionFromPoint(x, y);
    if (caret && el.contains(caret.offsetNode)) getSelection().collapse(caret.offsetNode, caret.offset);
  }

  function click(args) {
    const { el, x, y } = uncovered(args);
    const inner = nested(el, x, y);
    if (inner) {
      el.focus({ preventScroll: true });
      return inner;
    }
    if (el.localName === "select" || el.localName === "option") {
      throw new PageError("invalid", "Lists open outside the page. Use form_input to choose an option.");
    }
    if (closest(el, (node) => node.type === "file")) {
      throw new PageError("invalid", "This field opens a system dialog. Use file_upload.");
    }
    const held = modifiersOf(args.modifiers);
    const button = args.right ? 2 : 0;
    const base = { clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY, button, ...held };
    moveTo(el, { ...base, button: -1 });
    const what = brief(el);
    for (let detail = 1; detail <= (args.count ?? 1); detail++) {
      const down = { ...base, detail, buttons: args.right ? 2 : 1 };
      const proceed = pointer(el, "pointerdown", { ...down, detail: 0 });
      // A cancelled pointerdown suppresses the compatibility mouse events.
      if ((proceed ? fire(el, MouseEvent, "mousedown", down) : true) && detail === 1) {
        focusFrom(el);
        placeCaret(el, x, y);
      }
      pointer(el, "pointerup", { ...base, detail: 0 });
      if (proceed) fire(el, MouseEvent, "mouseup", { ...base, detail });
      if (!el.isConnected) break;
      if (args.right) fire(el, MouseEvent, "contextmenu", base);
      else fire(el, PointerEvent, "click", { ...base, detail, pointerId: 1, pointerType: "mouse" });
    }
    if (args.count >= 2 && el.isConnected) {
      if (!args.right) fire(el, MouseEvent, "dblclick", { ...base, detail: 2 });
      if (isTextField(el)) el.select();
      else if (args.count === 3) getSelection().selectAllChildren(el);
      else {
        const caret = document.caretPositionFromPoint(x, y);
        if (caret) {
          const selection = getSelection();
          selection.collapse(caret.offsetNode, caret.offset);
          selection.modify("move", "backward", "word");
          selection.modify("extend", "forward", "word");
        }
      }
    }
    return { text: `Clicked ${what}.` };
  }

  function hover(args) {
    const { el, x, y } = resolve(args);
    const inner = nested(el, x, y);
    if (inner) return inner;
    moveTo(el, { clientX: x, clientY: y, button: -1 });
    return { text: `Moved over ${brief(el)}.` };
  }

  function drag(args) {
    const [x0, y0] = toCss(args.from, args.css);
    const [x1, y1] = toCss(args.to, args.css);
    const source = deepestAt(x0, y0);
    if (!source) throw new PageError("invalid", "The drag starts outside the visible page.");
    if (nested(source, x0, y0)) throw new PageError("unsupported", "Dragging inside an embedded frame is not supported.");
    const at = (x, y, extra) => ({ clientX: x, clientY: y, button: 0, buttons: 1, ...extra });
    const draggable = closest(source, (node) => node.draggable === true);
    moveTo(source, at(x0, y0, { buttons: 0 }));
    pointer(source, "pointerdown", at(x0, y0));
    fire(source, MouseEvent, "mousedown", at(x0, y0, { detail: 1 }));
    const dataTransfer = draggable ? new DataTransfer() : null;
    const native = draggable && fire(draggable, DragEvent, "dragstart", at(x0, y0, { dataTransfer }));
    let over = source;
    for (let step = 1; step <= 8; step++) {
      const [x, y] = [x0 + ((x1 - x0) * step) / 8, y0 + ((y1 - y0) * step) / 8];
      const target = deepestAt(x, y) ?? over;
      if (native) {
        if (target !== over || step === 1) {
          fire(target, DragEvent, "dragenter", at(x, y, { dataTransfer }));
          if (target !== over) fire(over, DragEvent, "dragleave", at(x, y, { dataTransfer }));
        }
        fire(target, DragEvent, "dragover", at(x, y, { dataTransfer }));
      } else {
        pointer(target, "pointermove", at(x, y));
        fire(target, MouseEvent, "mousemove", at(x, y));
      }
      over = target;
    }
    if (native) {
      fire(over, DragEvent, "drop", at(x1, y1, { dataTransfer, buttons: 0 }));
      fire(draggable, DragEvent, "dragend", at(x1, y1, { dataTransfer, buttons: 0 }));
    } else {
      pointer(over, "pointerup", at(x1, y1, { buttons: 0 }));
      fire(over, MouseEvent, "mouseup", at(x1, y1, { buttons: 0, detail: 1 }));
    }
    return { text: `Dragged ${brief(source)} to ${brief(over)}.` };
  }

  // ---------------------------------------------------------------- keyboard

  const KEYS = {
    enter: ["Enter", 13], return: ["Enter", 13], tab: ["Tab", 9], escape: ["Escape", 27], esc: ["Escape", 27],
    backspace: ["Backspace", 8], delete: ["Delete", 46], del: ["Delete", 46], space: [" ", 32, "Space"],
    arrowup: ["ArrowUp", 38], up: ["ArrowUp", 38], arrowdown: ["ArrowDown", 40], down: ["ArrowDown", 40],
    arrowleft: ["ArrowLeft", 37], left: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39], right: ["ArrowRight", 39],
    home: ["Home", 36], end: ["End", 35], pageup: ["PageUp", 33], pagedown: ["PageDown", 34], insert: ["Insert", 45],
  };

  function keyInit(name, held = {}) {
    const known = KEYS[name.toLowerCase()];
    if (known) return { key: known[0], code: known[2] ?? known[0], keyCode: known[1], which: known[1], ...held };
    const fn = /^f([1-9]|1[0-2])$/i.exec(name);
    if (fn) return { key: `F${fn[1]}`, code: `F${fn[1]}`, keyCode: 111 + Number(fn[1]), which: 111 + Number(fn[1]), ...held };
    if ([...name].length !== 1) throw new PageError("invalid", `Unknown key "${name}".`);
    const upper = name.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(name) ? `Digit${name}` : "";
    const keyCode = code ? upper.charCodeAt(0) : 0;
    return { key: held.shiftKey && !held.ctrlKey ? upper : name, code, keyCode, which: keyCode, ...held };
  }

  /** Editors need a selection inside the element, also in background tabs. */
  function ensureCaret(el) {
    if (!isEditable(el)) return;
    const selection = getSelection();
    if (selection.rangeCount && el.contains(selection.anchorNode)) return;
    selection.selectAllChildren(el.lastElementChild ?? el);
    selection.collapseToEnd();
  }

  const edit = (command, value) => document.execCommand(command, false, value);

  function newline(el) {
    if (el.localName === "textarea") edit("insertText", "\n");
    else if (isEditable(el)) edit("insertParagraph");
    else submit(el);
  }

  function submit(el) {
    const form = el.form;
    if (!form) return;
    const button = [...form.elements].find((item) => item.type === "submit" || item.type === "image");
    if (button) button.click();
    else form.requestSubmit();
  }

  function focusNext(backwards) {
    const all = [...document.querySelectorAll("a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable]")]
      .filter((el) => el.tabIndex >= 0 && !el.disabled && el.type !== "hidden" && el.checkVisibility());
    if (!all.length) return;
    const index = all.indexOf(document.activeElement);
    const next = all.at(backwards ? (index <= 0 ? -1 : index - 1) : (index + 1) % all.length);
    next.focus();
    if (isTextField(next)) next.select();
  }

  function moveCaret(el, key, held) {
    const backward = key === "ArrowLeft" || key === "ArrowUp" || key === "Home";
    if (isTextField(el)) {
      let [start, end] = [el.selectionStart, el.selectionEnd];
      if (start === null) return;
      const length = el.value.length;
      const position = backward ? start : end;
      const line = key.startsWith("Arrow") ? null : backward ? el.value.lastIndexOf("\n", position - 1) + 1 : (el.value.indexOf("\n", position) + 1 || length + 1) - 1;
      let to = line ?? position + (key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : backward ? -length : length);
      if (held.ctrlKey && !key.startsWith("Arrow")) to = backward ? 0 : length;
      to = Math.min(length, Math.max(0, to));
      if (held.shiftKey) [start, end] = backward ? [to, end] : [start, to];
      else start = end = to;
      el.setSelectionRange(start, end);
      return;
    }
    const unit = { ArrowLeft: "character", ArrowRight: "character", ArrowUp: "line", ArrowDown: "line" }[key] ?? "lineboundary";
    getSelection().modify(held.shiftKey ? "extend" : "move", backward ? "backward" : "forward", held.ctrlKey && unit === "character" ? "word" : unit);
  }

  /**
   * Performs what the browser would do for a trusted key press.
   *
   * @returns {boolean} Whether the key has a default effect here.
   */
  function defaultAction(el, { key }, held) {
    const editable = isTextField(el) || isEditable(el);
    if (held.ctrlKey || held.metaKey) {
      const command = { a: "selectAll", z: held.shiftKey ? "redo" : "undo", y: "redo", b: "bold", i: "italic", u: "underline" }[key.toLowerCase()];
      if (key === "a" && isTextField(el)) el.select();
      else if (command && (editable || key === "a")) edit(command);
      else if (editable && (key === "Backspace" || key === "Delete")) {
        getSelection().modify("extend", key === "Delete" ? "forward" : "backward", "word");
        edit("delete");
      } else if (editable && ["Home", "End", "ArrowLeft", "ArrowRight"].includes(key)) moveCaret(el, key, held);
      else return false;
      return true;
    }
    if (held.altKey) return false;
    switch (key) {
      case "Enter":
        if (["a", "button", "summary"].includes(el.localName) || el.type === "submit") el.click();
        else if (held.shiftKey && isEditable(el)) edit("insertLineBreak");
        else if (editable || el.form) newline(el);
        else return false;
        return true;
      case "Tab":
        focusNext(held.shiftKey);
        return true;
      case "Backspace":
      case "Delete":
        if (editable) edit(key === "Delete" ? "forwardDelete" : "delete");
        return editable;
      case "ArrowUp": case "ArrowDown": case "ArrowLeft": case "ArrowRight": case "Home": case "End":
        if (editable && el.type !== "number") moveCaret(el, key, held);
        else if (el.type === "number" && key === "ArrowUp") { el.stepUp(); changed(el); }
        else if (el.type === "number" && key === "ArrowDown") { el.stepDown(); changed(el); }
        else if (key === "Home" || key === "End") scrollTo({ top: key === "Home" ? 0 : document.documentElement.scrollHeight, behavior: "instant" });
        else scrollBy({ left: key === "ArrowLeft" ? -40 : key === "ArrowRight" ? 40 : 0, top: key === "ArrowUp" ? -40 : key === "ArrowDown" ? 40 : 0, behavior: "instant" });
        return true;
      case "PageUp": case "PageDown":
        scrollBy({ top: (key === "PageUp" ? -0.9 : 0.9) * innerHeight, behavior: "instant" });
        return true;
      case " ":
        if (["button", "summary"].includes(el.localName) || ["checkbox", "radio", "submit", "button"].includes(el.type)) el.click();
        else if (editable) edit("insertText", " ");
        else scrollBy({ top: 0.9 * innerHeight, behavior: "instant" });
        return true;
      default:
        if ([...key].length !== 1 || !editable) return false;
        edit("insertText", key);
        return true;
    }
  }

  function press(init, held) {
    const el = activeElement() ?? document.body;
    ensureCaret(el);
    let done = false;
    let proceed = fire(el, KeyboardEvent, "keydown", init);
    if (proceed && ([...init.key].length === 1 || init.key === "Enter")) {
      proceed = fire(el, KeyboardEvent, "keypress", { ...init, charCode: init.key === "Enter" ? 13 : init.key.codePointAt(0) });
    }
    if (proceed) done = defaultAction(activeElement() ?? el, init, held);
    fire(activeElement() ?? el, KeyboardEvent, "keyup", init);
    return done || !proceed;
  }

  function focusedFrame() {
    const inner = nested(activeElement(), 0, 0);
    return inner && { frame: inner.frame };
  }

  function key({ keys, repeat = 1 }) {
    const inner = focusedFrame();
    if (inner) return inner;
    const presses = keys.trim().split(/\s+/).map((combo) => {
      const parts = combo === "+" ? ["+"] : combo.split("+");
      const name = parts.pop() || "+";
      const held = modifiersOf(parts.join("+"));
      return { init: keyInit(name, held), held, combo };
    });
    const idle = new Set();
    for (let round = 0; round < repeat; round++) {
      for (const { init, held, combo } of presses) if (!press(init, held)) idle.add(combo);
    }
    return { text: `Pressed ${keys}.${idle.size ? ` The browser has no default effect for: ${[...idle].join(", ")}; only the page could react.` : ""}` };
  }

  /** Longer texts are inserted at once, as if pasted. */
  const MAX_TYPED = 400;

  function type({ text }) {
    const inner = focusedFrame();
    if (inner) return inner;
    const el = activeElement();
    if (!isTextField(el) && !isEditable(el)) {
      throw new PageError("invalid", "No text field is focused. Click the field first, or use form_input.");
    }
    if (el.readOnly || el.disabled) throw new PageError("invalid", "The focused field is read-only.");
    if (["date", "time", "datetime-local", "month", "week"].includes(el.type)) {
      throw new PageError("invalid", "Use form_input for date and time fields, e.g. 2030-01-31 or 14:30.");
    }
    ensureCaret(el);
    if (text.length > MAX_TYPED) {
      edit("insertText", el.localName === "input" ? text.replace(/\n/g, " ") : text);
    } else {
      for (const char of text.replace(/\r\n?/g, "\n")) press(char === "\n" ? keyInit("enter") : keyInit(char), {});
    }
    return { text: `Typed ${[...text].length} characters into ${brief(el)}.${contentOf(el)}` };
  }

  function contentOf(el) {
    if (!el.isConnected) return "";
    if (isEditable(el)) return ` Content: ${JSON.stringify(clean(el.textContent))}`;
    return isSecret(el) ? "" : ` Value: ${JSON.stringify(clean(el.value))}`;
  }

  // ------------------------------------------------------------------- forms

  function changed(el) {
    fire(el, Event, "input", {});
    fire(el, Event, "change", {});
  }

  function formInput({ ref, value }) {
    const el = fromRef(ref);
    if (el.disabled || el.readOnly) throw new PageError("invalid", `${brief(el)} cannot be changed.`);
    if (el.type === "file") throw new PageError("invalid", "Use file_upload for this field.");
    const role = roleOf(el);
    if (el.type === "checkbox" || el.type === "radio" || role === "checkbox" || role === "switch" || role === "radio") {
      if (typeof value !== "boolean") throw new PageError("invalid", "This control needs true or false.");
      const current = () => el.checked ?? el.getAttribute("aria-checked") === "true";
      if (current() !== value) el.click();
      return { text: `${brief(el)} is now ${current() ? "checked" : "unchecked"}.` };
    }
    if (el.localName === "select") {
      const wanted = (Array.isArray(value) ? value : [value]).map(String);
      const options = [...el.options];
      const match = (want) =>
        options.find((item) => item.value === want) ?? options.find((item) => clean(item.label) === clean(want)) ??
        options.find((item) => fold(clean(item.label)) === fold(clean(want)));
      const chosen = wanted.map((want) => {
        const option = match(want);
        if (!option) throw new PageError("invalid", `There is no option ${JSON.stringify(want)}. Options: ${options.slice(0, 30).map((item) => clean(item.label, 60)).join(" | ")}`);
        return option;
      });
      if (el.multiple) for (const option of options) option.selected = chosen.includes(option);
      else el.selectedIndex = options.indexOf(chosen[0]);
      changed(el);
      return { text: `${brief(el)} is now ${JSON.stringify([...el.selectedOptions].map((item) => clean(item.label)).join(", "))}.` };
    }
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    el.focus({ preventScroll: true });
    if (isEditable(el)) {
      getSelection().selectAllChildren(el);
      if (text) edit("insertText", text);
      else edit("delete");
      return { text: `Filled ${brief(el)}.${contentOf(el)}` };
    }
    if (!("value" in el)) throw new PageError("invalid", `${brief(el)} is not a form field.`);
    el.value = text;
    if (text && !el.value) throw new PageError("invalid", `${brief(el)} rejected the value. Dates use the form 2030-01-31, times 14:30.`);
    changed(el);
    return { text: `Filled ${brief(el)}.${contentOf(el)}` };
  }

  function upload({ ref, files }) {
    const el = fromRef(ref);
    if (el.type !== "file") throw new PageError("invalid", `${brief(el)} is not a file field.`);
    if (files.length > 1 && !el.multiple) throw new PageError("invalid", "This field accepts one file.");
    const transfer = new DataTransfer();
    for (const { name, mime, data } of files) {
      transfer.items.add(new File([Uint8Array.fromBase64(data)], name, { type: mime }));
    }
    el.files = transfer.files;
    changed(el);
    return { text: `Attached ${[...el.files].map((file) => file.name).join(", ")} to ${brief(el)}.` };
  }

  // --------------------------------------------------------------- scrolling

  function scroll(args) {
    const [x, y] = args.at ? toCss(args.at, args.css) : [innerWidth / 2, innerHeight / 2];
    const el = deepestAt(x, y) ?? document.documentElement;
    const inner = nested(el, x, y);
    if (inner) return inner;
    const distance = args.amount * 100;
    const [dx, dy] = { up: [0, -distance], down: [0, distance], left: [-distance, 0], right: [distance, 0] }[args.direction];
    if (!fire(el, WheelEvent, "wheel", { clientX: x, clientY: y, deltaX: dx, deltaY: dy, deltaMode: 0 })) {
      return { text: "The page handled the scrolling itself." };
    }
    const page = document.scrollingElement ?? document.documentElement;
    const target = closest(el, (node) => {
      if (node === page || node === document.body) return false;
      const style = getComputedStyle(node);
      const [overflow, room] = dy
        ? [style.overflowY, dy > 0 ? node.scrollHeight - node.clientHeight - node.scrollTop : node.scrollTop]
        : [style.overflowX, dx > 0 ? node.scrollWidth - node.clientWidth - node.scrollLeft : node.scrollLeft];
      return /auto|scroll/.test(overflow) && room > 1;
    }) ?? page;
    const before = [target.scrollLeft, target.scrollTop];
    target.scrollBy({ left: dx, top: dy, behavior: "instant" });
    const moved = before[0] !== target.scrollLeft || before[1] !== target.scrollTop;
    const where = target === page ? "the page" : brief(target);
    return { text: moved ? `Scrolled ${where} to ${Math.round(target.scrollTop)} of ${target.scrollHeight - target.clientHeight} px.` : `Could not scroll ${where} further ${args.direction}.` };
  }

  function scrollToRef({ ref }) {
    const el = fromRef(ref);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return { text: `Scrolled to ${brief(el)}.` };
  }

  // ------------------------------------------- support for native input

  /** Reports the field which has received native key presses. */
  function typed() {
    const el = activeElement();
    if (el?.localName === "iframe") return { text: " The focus is in an embedded frame." };
    if (!isTextField(el) && !isEditable(el)) return { text: " No text field is focused, so only the page could react." };
    return { text: ` Focused: ${brief(el)}.${contentOf(el)}` };
  }

  function draggable({ coordinate }) {
    return closest(deepestAt(...toCss(coordinate)), (node) => node.draggable === true) !== null;
  }

  /** Embedded frame at a point, with the point inside it. */
  function frameAt({ coordinate }) {
    const [x, y] = coordinate;
    const el = deepestAt(x, y);
    const inner = nested(el, x, y);
    return inner && { el, point: inner.point };
  }

  const operations = {
    frame_at: frameAt, active: activeElement, typed, draggable, element: ({ ref }) => fromRef(ref),
    metrics, cover, uncover: () => uncover?.(), locate, click, hover, drag, type, key, scroll, upload, find,
    read_page: readPage, page_text: pageText, form_input: formInput, scroll_to: scrollToRef,
  };

  globalThis.remoteLisek = (name, args) => {
    try {
      return { ok: operations[name](args ?? {}) };
    } catch (error) {
      return { err: { code: error.code ?? "failed", message: error.code ? error.message : `${error.name}: ${error.message}` } };
    }
  };
})();
self.origin;
