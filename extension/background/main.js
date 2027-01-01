/** Connection to the native host and messages of the extension's own pages. */
import { answerPrompt, cancelPrompts, onSettingsChanged, promptDetails, settings, settingsLoaded } from "./access.js";
import { ToolError } from "./errors.js";
import { unwatchNetwork, watchNetwork } from "./monitor.js";
import { adopt, openSession, release, sessions } from "./tabs.js";
import { runTool } from "./tools.js";

const HOST = "remote_lisek";

let port = null;
let problem = null;

function connect() {
  if (port || !settings.enabled) return;
  const current = browser.runtime.connectNative(HOST);
  const since = Date.now();
  port = current;
  problem = null;
  current.onMessage.addListener((message) => receive(current, message));
  current.onDisconnect.addListener(() => {
    if (port !== current) return;
    port = null;
    problem = current.error?.message ?? "closed";
    endAll();
    // A host which fails at once is not started again, to avoid a busy loop.
    if (Date.now() - since > 10_000) setTimeout(connect, 1000);
  });
  showState();
}

function disconnect() {
  const current = port;
  port = null;
  problem = null;
  current?.disconnect();
  endAll();
}

function endSession(session) {
  session.approved = false;
  cancelPrompts(session);
  for (const tabId of session.tabs) unwatchNetwork(tabId);
  release(session);
}

function endAll() {
  for (const session of sessions.values()) endSession(session);
  sessions.clear();
  showState();
}

async function receive(current, { s: id, open, close, m: request }) {
  if (open) {
    openSession(id, String(open.client).slice(0, 80));
    showState();
    return;
  }
  const session = sessions.get(id);
  if (!session) return;
  if (close) {
    sessions.delete(id);
    endSession(session);
    showState();
    return;
  }
  if (!Number.isSafeInteger(request?.id)) return;
  const reply = { id: request.id };
  try {
    reply.ok = await runTool(session, request.op, request.args ?? {});
    showState();
  } catch (error) {
    reply.err = { code: error instanceof ToolError ? error.code : "failed", message: error.message };
  }
  // The connection may have been replaced while the tool was running.
  if (port === current && sessions.get(id) === session) current.postMessage({ s: id, m: reply });
}

function showState() {
  const active = [...sessions.values()].some((session) => session.approved);
  browser.action.setBadgeText({ text: active ? "●" : problem ? "!" : "" });
  browser.action.setBadgeBackgroundColor({ color: active ? "#2f8f46" : "#c0392b" });
}

function applySettings() {
  if (settings.enabled) connect();
  else if (port) disconnect();
}

// ------------------------------------------------------------ own user pages

const state = () => ({
  connected: port !== null,
  problem,
  sessions: [...sessions.values()].filter((session) => session.approved).map(({ id, client, tabs }) => ({ id, client, tabs: [...tabs] })),
});

const HANDLERS = {
  state: async () => {
    await settingsLoaded;
    connect();
    return state();
  },
  end: ({ session: id }) => {
    const session = sessions.get(id);
    if (session) endSession(session);
    showState();
    return state();
  },
  share: async ({ session: id, tabId }) => {
    const session = sessions.get(id);
    if (session?.approved) {
      await adopt(session, tabId);
      watchNetwork(tabId);
    }
    return state();
  },
  prompt: ({ id }) => promptDetails(id),
  answer: ({ id, answer }) => answerPrompt(id, answer),
};

const OWN_PAGES = browser.runtime.getURL("ui/");

browser.runtime.onMessage.addListener((message, sender) => {
  if (!sender.url?.startsWith(OWN_PAGES) || !Object.hasOwn(HANDLERS, message?.type)) return undefined;
  return Promise.resolve(HANDLERS[message.type](message));
});

// Registered so that Firefox loads this page at startup and after an update.
browser.runtime.onStartup.addListener(() => {});
browser.runtime.onInstalled.addListener(() => {});

onSettingsChanged(applySettings);
settingsLoaded.then(applySettings);
