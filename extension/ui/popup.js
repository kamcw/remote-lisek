import { t } from "./i18n.js";

const byId = (id) => document.getElementById(id);
const DEFAULTS = { enabled: false, askConnections: true, grants: {} };

function row(text, ...buttons) {
  const item = document.createElement("li");
  const label = document.createElement("span");
  label.textContent = text;
  item.append(label);
  for (const [name, action] of buttons) {
    const button = document.createElement("button");
    button.textContent = name;
    button.addEventListener("click", action);
    item.append(button);
  }
  return item;
}

function fill(list, rows, empty) {
  if (rows.length) return list.replaceChildren(...rows);
  const item = row(empty);
  item.classList.add("muted");
  return list.replaceChildren(item);
}

async function render(state) {
  const settings = await browser.storage.local.get(DEFAULTS);
  state ??= await browser.runtime.sendMessage({ type: "state" });
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const ask = (message) => async () => render(await browser.runtime.sendMessage(message));

  for (const key of ["enabled", "askConnections"]) {
    byId(key).checked = settings[key];
    byId(key).disabled = false;
  }
  byId("status").textContent = t(!settings.enabled ? "statusOff" : state.connected ? "statusReady" : "statusProblem");

  const sessions = state.sessions.map(({ id, client, tabs }) => {
    const buttons = [[t("end"), ask({ type: "end", session: id })]];
    if (tab && !tabs.includes(tab.id) && /^https?:/.test(tab.url)) {
      buttons.unshift([t("share"), ask({ type: "share", session: id, tabId: tab.id })]);
    }
    return row(t("sessionRow", client, String(tabs.length)), ...buttons);
  });
  fill(byId("sessions"), sessions, t("noSessions"));

  const grants = Object.entries(settings.grants).sort(([a], [b]) => a.localeCompare(b));
  const rows = grants.map(([origin, level]) =>
    row(`${origin} (${t(level === "act" ? "levelAct" : "levelRead")})`, [
      t("remove"),
      async () => {
        const { grants: current } = await browser.storage.local.get(DEFAULTS);
        delete current[origin];
        await browser.storage.local.set({ grants: current });
      },
    ]),
  );
  fill(byId("grants"), rows, t("noSites"));
}

for (const key of ["enabled", "askConnections"]) {
  byId(key).addEventListener("change", (event) => browser.storage.local.set({ [key]: event.target.checked }));
}
// The background page needs a moment to apply a changed setting.
browser.storage.local.onChanged.addListener(() => setTimeout(render, 150));
render();
