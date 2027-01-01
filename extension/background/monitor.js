/** Bounded logs of the console and the network, kept only for tabs of an agent. */
import { hasAccess } from "./access.js";
import { sessionOfTab } from "./tabs.js";

const MAX_REQUESTS = 300;

/** Requests and listeners by tab. */
const networks = new Map();

/** Hides credentials, query values and fragments, which often carry secrets. */
export function redact(address) {
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol)) return `${url.protocol}…`;
  const names = [...url.searchParams.keys()].slice(0, 20).map((name) => `${name.slice(0, 40)}=…`);
  return `${url.origin}${url.pathname}${names.length ? `?${names.join("&")}` : ""}`.slice(0, 400);
}

export function watchNetwork(tabId) {
  if (networks.has(tabId)) return;
  const entries = [];
  const finish = (details) => {
    entries.push({
      site: new URL(details.type === "main_frame" ? details.url : details.documentUrl ?? details.url).origin,
      method: details.method,
      status: details.statusCode ?? details.error ?? "failed",
      type: details.type,
      url: redact(details.url),
    });
    if (entries.length > MAX_REQUESTS) entries.shift();
  };
  const filter = { urls: ["<all_urls>"], tabId };
  browser.webRequest.onCompleted.addListener(finish, filter);
  browser.webRequest.onErrorOccurred.addListener(finish, filter);
  networks.set(tabId, { entries, finish });
}

export function unwatchNetwork(tabId) {
  const network = networks.get(tabId);
  if (!network) return;
  networks.delete(tabId);
  browser.webRequest.onCompleted.removeListener(network.finish);
  browser.webRequest.onErrorOccurred.removeListener(network.finish);
}

browser.tabs.onRemoved.addListener(unwatchNetwork);

/** Returns only requests made by sites which the session may read. */
export function readNetwork(session, { tabId, urlPattern, limit = 50, clear }) {
  const entries = networks.get(tabId)?.entries ?? [];
  const wanted = urlPattern?.toLowerCase();
  const found = entries.filter(
    (entry) => hasAccess(session, entry.site, "read") && (!wanted || entry.url.toLowerCase().includes(wanted)),
  );
  if (clear) entries.length = 0;
  const lines = found.slice(-limit).map((entry) => `${entry.method} ${entry.status} ${entry.type} ${entry.url}`);
  return lines.join("\n") || "No requests recorded. Recording starts when the tab joins the session; reload to capture the page load.";
}

const startConsole = (tabId, immediately) =>
  browser.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    files: ["/console.js"],
    injectImmediately: immediately,
  });

/**
 * Runs a load with the console recorded from the first script of the page.
 *
 * The registration covers every tab of the site, so it lasts only as long as
 * the load. Patterns have no port, hence the host name alone.
 */
export async function recordingConsole(tabId, url, work) {
  const id = `console-${tabId}`;
  const script = {
    id,
    matches: [`${url.protocol}//${url.hostname}/*`],
    js: ["/console.js"],
    runAt: "document_start",
    world: "MAIN",
    persistAcrossSessions: false,
  };
  // Without the registration the recording merely starts a little later.
  await browser.scripting.registerContentScripts([script]).catch(() => {});
  try {
    return await work();
  } finally {
    await browser.scripting.unregisterContentScripts({ ids: [id] }).catch(() => {});
  }
}

browser.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (frameId !== 0 || !/^https?:/.test(url)) return;
  const session = sessionOfTab(tabId);
  // The page may already be gone again, which is not an error here.
  if (session && hasAccess(session, new URL(url).origin, "read")) startConsole(tabId, true).catch(() => {});
});

/** Runs in the world of the page. Its result is untrusted. */
function takeConsole(clear) {
  const entries = window[Symbol.for("remote-lisek.console")];
  return Array.isArray(entries) ? (clear ? entries.splice(0) : entries.slice()) : null;
}

export async function readConsole(document, { pattern, onlyErrors, limit = 50, clear }) {
  const [{ result }] = await browser.scripting.executeScript({
    target: { tabId: document.tabId, documentIds: [document.documentId] },
    world: "MAIN",
    func: takeConsole,
    args: [clear === true],
  });
  if (!Array.isArray(result)) {
    await startConsole(document.tabId, false);
    return "Recording starts now. Reload the page to capture earlier messages.";
  }
  const wanted = pattern?.toLowerCase();
  const lines = result
    .filter((entry) => typeof entry?.text === "string" && typeof entry.level === "string")
    .filter((entry) => (!onlyErrors || entry.level === "error") && (!wanted || entry.text.toLowerCase().includes(wanted)))
    .slice(-limit)
    .map((entry) => `[${entry.level.slice(0, 8)}] ${entry.text.slice(0, 2000)}`);
  return lines.join("\n") || "No matching messages.";
}
