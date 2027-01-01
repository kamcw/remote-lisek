/**
 * Records console messages and uncaught errors of a tab used by an agent.
 *
 * Runs in the world of the page, which can read and forge the entries. The
 * extension therefore only ever reads strings from here and never accepts
 * commands.
 */
(() => {
  "use strict";
  const key = Symbol.for("remote-lisek.console");
  if (window[key]) return;
  const LIMIT = 300;
  const entries = [];
  Object.defineProperty(window, key, { value: entries });

  const text = (value) => {
    try {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.stack ? `${value}\n${value.stack}` : String(value);
      return typeof value === "object" && value !== null ? JSON.stringify(value) ?? String(value) : String(value);
    } catch {
      return Object.prototype.toString.call(value);
    }
  };
  const add = (level, parts) => {
    entries.push({ level, time: Date.now(), text: parts.map(text).join(" ").slice(0, 2000) });
    if (entries.length > LIMIT) entries.splice(0, entries.length - LIMIT);
  };
  for (const level of ["debug", "log", "info", "warn", "error"]) {
    const original = console[level];
    console[level] = function (...parts) {
      add(level, parts);
      return original.apply(this, parts);
    };
  }
  addEventListener("error", (event) => add("error", [event.message, `(${event.filename}:${event.lineno})`]));
  addEventListener("unhandledrejection", (event) => add("error", ["Unhandled rejection:", event.reason]));
})();
