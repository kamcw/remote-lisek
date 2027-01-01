/** Tools available to a connected session. The set is closed: no tool accepts code. */
import { hasAccess, requireAccess, requireConnection } from "./access.js";
import { allDocuments, call, openDocument, parseRef, perform, withCover } from "./document.js";
import { ToolError, within } from "./errors.js";
import { readConsole, readNetwork, recordingConsole } from "./monitor.js";
import { Watch, adopt, enqueue, requireTab, sessionOfTab } from "./tabs.js";

const LOAD_WAIT = 15_000;
/** Time in which a click or a key usually starts a navigation. */
const REACTION = 50;
const MAX_SIDE = 1456;
const MAX_UPLOAD = 14 * 1024 * 1024;

const text = (value) => [{ type: "text", text: value }];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Describes a tab. Addresses and titles are disclosed only with read access. */
async function describeTab(session, tabId) {
  const tab = await browser.tabs.get(tabId);
  const origin = URL.canParse(tab.url) ? new URL(tab.url).origin : "null";
  if (origin === "null") return { tabId, url: tab.url === "about:blank" ? "about:blank" : "(internal page)", status: tab.status };
  if (!hasAccess(session, origin, "read")) return { tabId, site: origin, access: "not granted yet", status: tab.status };
  return { tabId, title: tab.title, url: tab.url, status: tab.status };
}

async function tabsContext(session) {
  const tabs = await Promise.all([...session.tabs].map((id) => describeTab(session, id).catch(() => null)));
  const known = tabs.filter(Boolean);
  return text(known.length ? known.map((tab) => JSON.stringify(tab)).join("\n") : "This session has no tabs. Use tabs_create.");
}

/** Accepts web addresses only and completes a missing scheme. */
function webAddress(input) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i.test(input);
  const full = /^[a-z][a-z\d+.-]*:(?!\d)/i.test(input) ? input : `${local ? "http" : "https"}://${input}`;
  const url = URL.canParse(full) ? new URL(full) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new ToolError("invalid", "Only http and https addresses can be opened.");
  return url;
}

const openAddress = (session, tabId, url) =>
  load(session, tabId, () => recordingConsole(session, tabId, url, async () => {
    const watch = new Watch(tabId);
    try {
      await browser.tabs.update(tabId, { url: url.href });
      await watch.settled(["ready", "complete", "moved"], LOAD_WAIT);
    } finally {
      watch.close();
    }
  }));

/** Starts a load and describes the page once it has finished. */
async function load(session, tabId, start, options) {
  // The tab may have been moved to another session while the user was asked.
  requireTab(session, tabId);
  const watch = new Watch(tabId, options);
  try {
    await start();
    const end = await watch.settled(["complete", "moved"], LOAD_WAIT);
    requireTab(session, tabId);
    const state = JSON.stringify(await describeTab(session, tabId));
    if (end === "failed") throw new ToolError("failed", `The page could not be loaded (${watch.seen.get("failed").error}).`);
    if (end === "aborted") return text(`The address did not open a page; it may be a download. ${state}`);
    return text(end ? state : `The page is still loading. ${state}`);
  } finally {
    watch.close();
  }
}

async function tabsCreate(session, { url, newWindow }) {
  const address = url && url !== "about:blank" ? webAddress(url) : null;
  if (address) await requireAccess(session, address.origin, "read");
  let tab;
  if (newWindow) {
    const window = await browser.windows.create({ url: "about:blank" });
    [tab] = window.tabs;
  } else {
    tab = await browser.tabs.create({ url: "about:blank", active: false });
  }
  await adopt(session, tab.id);
  return address ? openAddress(session, tab.id, address) : text(JSON.stringify({ tabId: tab.id, url: "about:blank" }));
}

async function navigate(session, { tabId, url }) {
  const history = { back: () => browser.tabs.goBack(tabId), forward: () => browser.tabs.goForward(tabId), reload: () => browser.tabs.reload(tabId) };
  if (Object.hasOwn(history, url)) {
    const { url: current } = await browser.tabs.get(tabId);
    if (/^https?:/.test(current)) await requireAccess(session, new URL(current).origin, "read");
    return load(session, tabId, history[url], { blank: true });
  }
  const address = webAddress(url);
  await requireAccess(session, address.origin, "read");
  return openAddress(session, tabId, address);
}

// --------------------------------------------------------------- screenshots

async function capture(session, tabId, region) {
  const document = await openDocument(session, tabId, "read");
  const view = await call(session, document, "read", "metrics", {});
  const options = { format: "jpeg", quality: 75, scale: view.k };
  if (region) {
    const [x0, y0, x1, y1] = region.map((value) => value / view.k);
    const [width, height] = [Math.min(x1, view.w) - x0, Math.min(y1, view.h) - y0];
    if (width < 1 || height < 1) throw new ToolError("invalid", "The region lies outside the visible page.");
    options.rect = { x: x0 + view.x, y: y0 + view.y, width, height };
    options.scale = Math.min(4, MAX_SIDE / Math.max(width, height));
  }
  const image = await withCover(session, tabId, () =>
    within(LOAD_WAIT, browser.tabs.captureTab(tabId, options), "Firefox did not return a screenshot."),
  );
  // Fails when the document was replaced while the picture was taken.
  await call(session, document, "read", "metrics", {});
  const note = region ? [] : text(`Screenshot of ${Math.round(view.w * view.k)}x${Math.round(view.h * view.k)} pixels.`);
  return [{ type: "image", data: image.slice(image.indexOf(",") + 1), mimeType: "image/jpeg" }, ...note];
}

// ------------------------------------------------------------------- actions

/** Performs an action and reports a navigation or a tab which it has caused. */
async function act(session, tabId, name, args, frameId) {
  const watch = new Watch(tabId);
  const before = new Set(session.tabs);
  try {
    const output = await perform(session, tabId, "act", name, args, frameId);
    await watch.until(["started", "moved"], REACTION);
    let result = output.text;
    if (watch.seen.has("started")) await watch.settled(["ready", "complete"], LOAD_WAIT);
    if (watch.seen.size && session.tabs.has(tabId)) result += ` The tab is now: ${JSON.stringify(await describeTab(session, tabId))}`;
    for (const id of session.tabs) if (!before.has(id)) result += ` A new tab was opened: ${id}.`;
    return text(result);
  } finally {
    watch.close();
  }
}

const CLICKS = { left_click: {}, right_click: { right: true }, double_click: { count: 2 }, triple_click: { count: 3 } };

async function computer(session, args) {
  const { tabId, action, coordinate, modifiers } = args;
  const { ref, frameId } = args.ref ? parseRef(args.ref) : { frameId: 0 };
  const target = ref ? { ref } : { coordinate };
  if (Object.hasOwn(CLICKS, action)) return act(session, tabId, "click", { ...target, modifiers, ...CLICKS[action] }, frameId);
  switch (action) {
    case "screenshot":
      return capture(session, tabId);
    case "zoom":
      return capture(session, tabId, args.region);
    case "hover":
      return act(session, tabId, "hover", target, frameId);
    case "left_click_drag":
      return act(session, tabId, "drag", { from: args.startCoordinate, to: coordinate });
    case "type":
      return act(session, tabId, "type", { text: args.text });
    case "key":
      return act(session, tabId, "key", { keys: args.text, repeat: args.repeat });
    case "scroll": {
      const input = { at: coordinate, direction: args.scrollDirection, amount: args.scrollAmount ?? 3 };
      return text((await perform(session, tabId, "read", "scroll", input)).text);
    }
    case "scroll_to":
      return text((await perform(session, tabId, "read", "scroll_to", { ref }, frameId)).text);
    default:
      throw new ToolError("invalid", `Unknown action "${action}".`);
  }
}

// ------------------------------------------------------------------- reading

async function readPage(session, { tabId, filter, ref, maxChars = 30_000 }) {
  if (ref) {
    const target = parseRef(ref);
    return text(await perform(session, tabId, "read", "read_page", { filter, ref: target.ref, maxChars }, target.frameId));
  }
  const top = await openDocument(session, tabId, "read");
  const parts = [await call(session, top, "read", "read_page", { filter, maxChars })];
  let rest = maxChars - parts[0].length;
  for (const frame of await allDocuments(tabId)) {
    if (frame.frameId === 0 || rest < 200) continue;
    if (!hasAccess(session, frame.origin, "read")) {
      if (frame.origin !== "null") parts.push(`--- embedded frame from ${frame.origin}: no access; read its iframe ref to ask the user`);
      continue;
    }
    // A frame may disappear at any time without affecting the others.
    const content = await call(session, frame, "read", "read_page", { filter, maxChars: rest, suffix: `@${frame.frameId}` }).catch(() => "");
    if (!content || content.startsWith("(")) continue;
    parts.push(`--- embedded frame from ${frame.origin}:\n${content}`);
    rest -= content.length;
  }
  return text(parts.join("\n"));
}

async function find(session, { tabId, query }) {
  await openDocument(session, tabId, "read");
  const found = [];
  for (const frame of await allDocuments(tabId)) {
    if (!hasAccess(session, frame.origin, "read")) continue;
    const suffix = frame.frameId ? `@${frame.frameId}` : "";
    const part = call(session, frame, "read", "find", { query, suffix });
    found.push(...(await (frame.frameId ? part.catch(() => []) : part)));
  }
  found.sort((a, b) => b.score - a.score);
  const lines = found.slice(0, 20).map((item) => item.line);
  return text(lines.join("\n") || "Nothing matches. Use words visible on the page, or read_page.");
}

async function formInput(session, { tabId, ref, value }) {
  const target = parseRef(ref);
  return act(session, tabId, "form_input", { ref: target.ref, value }, target.frameId);
}

/** Collects the pieces of files which do not fit into one message. */
function uploadChunk(session, { data, first }) {
  // A cancelled upload may have left its beginning here.
  if (first) session.upload = [];
  const size = session.upload.reduce((sum, item) => sum + item.length, data.length);
  if (size > MAX_UPLOAD) {
    session.upload = [];
    throw new ToolError("invalid", "The files are too large.");
  }
  session.upload.push(data);
  return [];
}

async function fileUpload(session, { tabId, ref, files }) {
  const chunks = session.upload;
  session.upload = [];
  if (chunks.length !== files.reduce((sum, { parts }) => sum + parts, 0)) {
    throw new ToolError("failed", "The files have not arrived completely. Try again.");
  }
  const target = parseRef(ref);
  const complete = files.map(({ name, mime, parts }) => ({ name, mime, data: chunks.splice(0, parts).join("") }));
  return act(session, tabId, "upload", { ref: target.ref, files: complete }, target.frameId);
}

async function resizeWindow(session, { tabId, width, height }) {
  const { windowId } = await browser.tabs.get(tabId);
  const tabs = await browser.tabs.query({ windowId });
  if (!tabs.every((tab) => session.tabs.has(tab.id))) {
    throw new ToolError("denied", "This window also contains tabs of the user. Open a separate one with tabs_create and newWindow.");
  }
  const window = await browser.windows.update(windowId, { state: "normal", width, height });
  await pause(100);
  return text(`The window is now ${window.width}x${window.height} pixels.`);
}

const TOOLS = {
  tabs_context: tabsContext,
  tabs_create: tabsCreate,
  tabs_close: async (session, { tabId }) => {
    await browser.tabs.remove(tabId);
    session.tabs.delete(tabId);
    return text(`Closed tab ${tabId}.`);
  },
  navigate,
  computer,
  read_page: readPage,
  find,
  form_input: formInput,
  get_page_text: async (session, { tabId, maxChars }) => text(await perform(session, tabId, "read", "page_text", { maxChars })),
  read_console: async (session, args) => text(await readConsole(await openDocument(session, args.tabId, "read"), args)),
  read_network: async (session, args) => {
    await openDocument(session, args.tabId, "read");
    return text(readNetwork(session, args));
  },
  upload_chunk: uploadChunk,
  file_upload: fileUpload,
  resize_window: resizeWindow,
};

/** Runs one request of a session. */
export async function runTool(session, op, args, request) {
  if (!Object.hasOwn(TOOLS, op)) throw new ToolError("unsupported", `The extension does not offer "${op}".`);
  const proceed = () => {
    if (request.cancelled) throw new ToolError("failed", "The request has been cancelled.");
  };
  await requireConnection(session);
  proceed();
  const { tabId } = args;
  if (tabId === undefined) return TOOLS[op](session, args);
  return enqueue(tabId, async () => {
    proceed();
    requireTab(session, tabId);
    const output = await TOOLS[op](session, args);
    // Nothing is disclosed when the user has moved the tab to another session meanwhile.
    if ((sessionOfTab(tabId) ?? session) !== session) requireTab(session, tabId);
    return output;
  });
}
