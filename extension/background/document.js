/**
 * Access to a single document.
 *
 * Operations are bound to the identifier of a document, so a navigation
 * between the permission check and the operation makes the operation fail
 * instead of reaching another page.
 */
import { assertAccess, hasAccess, requireAccess } from "./access.js";
import { ToolError, within } from "./errors.js";
import { requireTab } from "./tabs.js";

const PAGE_WAIT = 30_000;
const STUCK = "The page does not respond. It may still be loading or show a dialog which the user has to close.";

async function execute(details) {
  let results;
  try {
    results = await within(PAGE_WAIT, browser.scripting.executeScript(details), STUCK);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("gone", `The page is not accessible or has just changed. Check tabs_context and try again. (${error.message})`);
  }
  if (!results.length) throw new ToolError("gone", "The page has just changed. Try again.");
  return results;
}

const describe = (tabId, { frameId, documentId, result }) => ({ tabId, frameId, documentId, origin: result });

/** Prepares a document and makes sure that the user allows its use. */
export async function openDocument(session, tabId, level, frameId = 0) {
  const [result] = await execute({ target: { tabId, frameIds: [frameId] }, files: ["/page.js"] });
  if (typeof result.result !== "string") throw new ToolError("failed", "The page could not be prepared.");
  const document = describe(tabId, result);
  await requireAccess(session, document.origin, level);
  return document;
}

/** Lists every document of a tab without asking for anything. */
export async function allDocuments(tabId) {
  const results = await execute({ target: { tabId, allFrames: true }, files: ["/page.js"] });
  return results.filter((item) => typeof item.result === "string").map((item) => describe(tabId, item));
}

/** Calls an operation of the page agent and returns its raw result. */
export async function call(session, document, level, name, args) {
  // The user may have withdrawn the site or moved the tab to another session meanwhile.
  const check = () => {
    requireTab(session, document.tabId);
    assertAccess(session, document.origin, level);
  };
  check();
  const [{ result }] = await execute({
    target: { tabId: document.tabId, documentIds: [document.documentId] },
    func: (operation, input) => globalThis.remoteLisek(operation, input),
    args: [name, args],
  });
  if (!result) throw new ToolError("gone", "The page has changed during the operation.");
  if (result.err) throw new ToolError(result.err.code, result.err.message);
  check();
  return result.ok;
}

/** Takes a picture without secrets and without frames which the session may not read. */
export async function withCover(session, tabId, take) {
  const documents = await allDocuments(tabId);
  const shown = documents.filter((document) => hasAccess(session, document.origin, "read"));
  const frames = shown.map((document) => document.frameId);
  try {
    await Promise.all(shown.map((document) => call(session, document, "read", "cover", { frames })));
    const picture = await take();
    const known = new Set(documents.map((document) => document.documentId));
    if ((await allDocuments(tabId)).some((document) => !known.has(document.documentId))) {
      throw new ToolError("gone", "A frame of the page was changing during the screenshot. Try again.");
    }
    return picture;
  } finally {
    await Promise.allSettled(shown.map((document) => call(session, document, "read", "uncover", {})));
  }
}

/**
 * Calls an operation and follows it into embedded frames.
 *
 * Every frame is subject to its own permission check.
 */
export async function perform(session, tabId, level, name, args, frameId = 0) {
  let input = { ...args };
  for (let depth = 0; depth < 6; depth++) {
    const document = await openDocument(session, tabId, level, frameId);
    const output = await call(session, document, level, name, { ...input, suffix: frameId ? `@${frameId}` : "" });
    if (output?.frame === undefined) return output;
    if (output.frame <= 0) throw new ToolError("unsupported", "This embedded frame is not accessible.");
    frameId = output.frame;
    const { ref, ...rest } = input;
    input = output.point ? { ...rest, [name === "scroll" ? "at" : "coordinate"]: output.point, css: true } : rest;
  }
  throw new ToolError("unsupported", "The frames are nested too deeply.");
}

/** Splits `ref_5@12` into the reference and the frame which issued it. */
export function parseRef(text) {
  const match = /^(ref_\d+)(?:@(\d+))?$/.exec(text ?? "");
  if (!match) throw new ToolError("invalid", `"${text}" is not a reference returned by read_page or find.`);
  return { ref: match[1], frameId: Number(match[2] ?? 0) };
}
