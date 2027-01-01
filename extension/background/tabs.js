/**
 * Sessions, their tabs, and the progress of page loads.
 *
 * Ownership is kept here. The visible tab group only informs the user, and
 * moving a tab in or out of it does not change any permission.
 */
import { ToolError } from "./errors.js";
import { forgetLogs, watchNetwork } from "./monitor.js";

/** Session by number assigned by the native host. */
export const sessions = new Map();

export function openSession(id, client) {
  const session = { id, client, tabs: new Set(), grants: new Map(), refused: new Set(), groupId: undefined, approved: undefined, upload: [], requests: new Map() };
  sessions.set(id, session);
  return session;
}

export const sessionOfTab = (tabId) => [...sessions.values()].find((session) => session.tabs.has(tabId));

export async function adopt(session, tabId) {
  const previous = sessionOfTab(tabId);
  if (previous && previous !== session) {
    previous.tabs.delete(tabId);
    forgetLogs(tabId);
  }
  session.tabs.add(tabId);
  watchNetwork(tabId);
  try {
    const { windowId } = await browser.tabs.get(tabId);
    const current = session.groupId === undefined ? null : await browser.tabGroups.get(session.groupId).catch(() => null);
    // Joining a group of another window would move the tab there.
    if (current?.windowId === windowId) {
      await browser.tabs.group({ tabIds: [tabId], groupId: current.id });
      return;
    }
    session.groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    await browser.tabGroups.update(session.groupId, { title: "Lisek", color: "orange" });
  } catch {
    // The group is only a visual hint and tabs may be impossible to group.
  }
}

export function release(session) {
  const tabs = [...session.tabs];
  session.tabs.clear();
  if (tabs.length) browser.tabs.ungroup(tabs).catch(() => {});
}

export function requireTab(session, tabId) {
  if (!session.tabs.has(tabId)) {
    throw new ToolError("gone", `Tab ${tabId} is not available to this session. Call tabs_context or tabs_create.`);
  }
}

browser.tabs.onRemoved.addListener((tabId) => {
  sessionOfTab(tabId)?.tabs.delete(tabId);
  queues.delete(tabId);
});

// A tab opened by a page of the agent belongs to the agent as well.
browser.tabs.onCreated.addListener((tab) => {
  const session = tab.openerTabId !== undefined && sessionOfTab(tab.openerTabId);
  if (session) adopt(session, tab.id);
});

// --------------------------------------------------------------------- queue

const queues = new Map();

/** Runs operations on one tab strictly one after another. */
export function enqueue(tabId, work) {
  const result = (queues.get(tabId) ?? Promise.resolve()).then(work);
  queues.set(tabId, result.catch(() => {}));
  return result;
}

// --------------------------------------------------------------------- loads

/** Result code of a load replaced by another one or turned into a download. */
const ABORTED = "2152398850";

const watches = new Set();

/**
 * Records navigation events of the top document of a tab.
 *
 * Empty documents are ignored by default. Firefox loads them on its own in new
 * tabs and whenever a page moves to another process.
 */
export class Watch {
  constructor(tabId, { blank = false } = {}) {
    this.tabId = tabId;
    this.blank = blank;
    this.seen = new Map();
    this.wake = null;
    watches.add(this);
  }

  /** Waits for one of the events and returns its name, or `null` after the given time. */
  async until(kinds, ms) {
    const end = performance.now() + ms;
    for (;;) {
      const kind = kinds.find((item) => this.seen.has(item));
      if (kind) return kind;
      const rest = end - performance.now();
      if (rest <= 0) return null;
      const { promise, resolve } = Promise.withResolvers();
      this.wake = resolve;
      const timer = setTimeout(resolve, rest);
      await promise;
      clearTimeout(timer);
    }
  }

  /**
   * Waits for the end of a load.
   *
   * Firefox also reports an aborted load when it only moves the page to another
   * process. The load has really ended when nothing is committed afterwards.
   */
  async settled(kinds, ms) {
    const end = performance.now() + ms;
    for (;;) {
      const kind = await this.until([...kinds, "failed", "aborted"], end - performance.now());
      if (kind !== "aborted") return kind;
      const next = await this.until(["committed", ...kinds, "failed"], 500);
      if (!next) return "aborted";
      this.seen.delete("aborted");
    }
  }

  close() {
    watches.delete(this);
  }
}

function report(kind, details) {
  if (details.frameId !== 0) return;
  for (const watch of watches) {
    if (watch.tabId !== details.tabId || (details.url === "about:blank" && !watch.blank)) continue;
    if (kind === "started") watch.seen.clear();
    watch.seen.set(kind, details);
    watch.wake?.();
  }
}

const { webNavigation } = browser;
webNavigation.onBeforeNavigate.addListener((details) => report("started", details));
webNavigation.onCommitted.addListener((details) => report("committed", details));
webNavigation.onDOMContentLoaded.addListener((details) => {
  // Error pages reveal themselves only by their internal address.
  const error = /^about:(?:net|cert)error\?e=([\w-]+)/.exec(details.url)?.[1];
  report(error ? "failed" : "ready", error ? { ...details, error } : details);
});
webNavigation.onCompleted.addListener((details) => report("complete", details));
webNavigation.onHistoryStateUpdated.addListener((details) => report("moved", details));
webNavigation.onReferenceFragmentUpdated.addListener((details) => report("moved", details));
webNavigation.onErrorOccurred.addListener((details) => {
  report(String(details.error).includes(ABORTED) ? "aborted" : "failed", details);
});
