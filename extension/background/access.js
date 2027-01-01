/**
 * Decisions of the user: connections and access to sites.
 *
 * Access has two levels. "read" covers the content, screenshots and logs of a
 * site, "act" adds clicking and typing. Every step of every tool is checked
 * here, so a revoked permission applies from the next step on.
 */
import { ToolError } from "./errors.js";

const PROMPT_WAIT = 60_000;
const RANK = { read: 1, act: 2 };

export const settings = { enabled: false, askConnections: true, grants: {} };

export const settingsLoaded = browser.storage.local.get(settings).then((stored) => Object.assign(settings, stored));

const listeners = new Set();
export const onSettingsChanged = (listener) => listeners.add(listener);

browser.storage.local.onChanged.addListener((changes) => {
  const defaults = { enabled: false, askConnections: true, grants: {} };
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key in defaults) settings[key] = newValue ?? defaults[key];
  }
  for (const listener of listeners) listener();
});

// ------------------------------------------------------------------- prompts

/** Open questions by identifier. */
const prompts = new Map();

export const promptDetails = (id) => prompts.get(id)?.details ?? null;

export function answerPrompt(id, answer) {
  const prompt = prompts.get(id);
  if (!prompt) return;
  prompts.delete(id);
  prompt.resolve(answer);
  if (prompt.windowId !== undefined) browser.windows.remove(prompt.windowId).catch(() => {});
}

/** Closes the questions of a session without recording a decision. */
export function withdrawPrompts(session) {
  for (const [id, prompt] of prompts) if (prompt.session === session) answerPrompt(id, undefined);
}

browser.windows.onRemoved.addListener((windowId) => {
  for (const [id, prompt] of prompts) if (prompt.windowId === windowId) answerPrompt(id, null);
});

/** Opens a question, or joins the one which is already open. */
function ask(session, key, details, apply) {
  for (const prompt of prompts.values()) if (prompt.session === session && prompt.key === key) return prompt.promise;
  const id = crypto.randomUUID();
  const { promise, resolve } = Promise.withResolvers();
  const prompt = { session, key, details, resolve, promise: promise.then((answer) => (answer === undefined ? undefined : apply(answer))) };
  prompts.set(id, prompt);
  browser.windows
    .create({ url: browser.runtime.getURL(`ui/prompt.html#${id}`), type: "popup", width: 480, height: 400 })
    .then((window) => {
      prompt.windowId = window.id;
      if (!prompts.has(id)) browser.windows.remove(window.id).catch(() => {});
    })
    .catch(() => answerPrompt(id, null));
  return prompt.promise;
}

async function decided(promise) {
  let timer;
  const pause = new Promise((resolve) => (timer = setTimeout(resolve, PROMPT_WAIT)));
  await Promise.race([promise, pause]);
  clearTimeout(timer);
}

const WAITING =
  "The user has not answered the permission window in Firefox yet. Tell the user about it and repeat the call after the decision.";

/** Lets a session through once the user has accepted the connection. */
export async function requireConnection(session) {
  if (session.approved === undefined && !settings.askConnections) session.approved = true;
  if (session.approved === undefined) {
    const question = ask(session, "connection", { kind: "connection", client: session.client }, (answer) => {
      session.approved ??= answer?.allow === true;
      if (session.approved && answer.remember) browser.storage.local.set({ askConnections: false });
    });
    await decided(question);
  }
  if (session.approved === undefined) throw new ToolError("denied", WAITING);
  if (!session.approved) throw new ToolError("denied", "The user has refused or ended this connection. Do not retry.");
}

// --------------------------------------------------------------------- sites

const isSite = (origin) => /^https?:\/\//.test(origin);

/** Level granted to a session for an origin. */
function levelOf(session, origin) {
  const stored = Object.hasOwn(settings.grants, origin) ? settings.grants[origin] : undefined;
  return Math.max(RANK[stored] ?? 0, RANK[session.grants.get(origin)] ?? 0);
}

export const hasAccess = (session, origin, level) =>
  session.approved === true && isSite(origin) && levelOf(session, origin) >= RANK[level];

/** Asks for access when it is missing. Returns only when it is granted. */
export async function requireAccess(session, origin, level) {
  if (hasAccess(session, origin, level)) {
    // A later consent of the user replaces an earlier refusal.
    session.refused.delete(`${level} ${origin}`);
    return;
  }
  if (!isSite(origin)) {
    throw new ToolError("denied", "This page cannot be controlled. Only http and https pages are supported; use navigate.");
  }
  const refusal = `${level} ${origin}`;
  if (!session.refused.has(refusal)) {
    const details = { kind: "site", client: session.client, origin, level };
    await decided(
      ask(session, refusal, details, async (answer) => {
        if (!answer?.allow) {
          session.refused.add(refusal);
          return;
        }
        const granted = answer.level === "act" ? "act" : "read";
        if (answer.remember) {
          settings.grants = { ...settings.grants, [origin]: granted };
          await browser.storage.local.set({ grants: settings.grants });
        } else {
          session.grants.set(origin, granted);
        }
        if (RANK[granted] < RANK[level]) session.refused.add(refusal);
      }),
    );
  }
  if (hasAccess(session, origin, level)) return;
  if (session.refused.has(refusal)) {
    const what = level === "act" ? "clicking and typing on" : "reading";
    throw new ToolError("denied", `The user has refused ${what} ${origin}. Do not retry and do not look for a way around it.`);
  }
  throw new ToolError("denied", WAITING);
}

/** Verifies a grant without asking, between the steps of one tool. */
export function assertAccess(session, origin, level) {
  if (!hasAccess(session, origin, level)) throw new ToolError("denied", `Access to ${origin} has been withdrawn.`);
}
