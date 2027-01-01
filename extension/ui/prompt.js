import { t } from "./i18n.js";

/** Protects against a click meant for the window which was open before. */
const GUARD = 600;

const byId = (id) => document.getElementById(id);
const id = location.hash.slice(1);
const details = await browser.runtime.sendMessage({ type: "prompt", id });

if (!details) {
  window.close();
} else {
  const site = details.kind === "site";
  byId("title").textContent = t(site ? "askSiteTitle" : "askConnectionTitle");
  byId("text").textContent = t(site ? "askSiteText" : "askConnectionText", details.client);
  byId("rememberText").textContent = t(site ? "rememberSite" : "rememberConnection");
  if (site) {
    byId("site").textContent = details.origin;
    byId("site").hidden = byId("levels").hidden = false;
    document.querySelector(`input[value="${details.level}"]`).checked = true;
  }
  const answer = (allow) => {
    const level = document.querySelector("input[name=level]:checked")?.value;
    browser.runtime.sendMessage({ type: "answer", id, answer: { allow, level, remember: byId("remember").checked } });
  };
  byId("allow").addEventListener("click", () => answer(true));
  byId("deny").addEventListener("click", () => answer(false));
  setTimeout(() => (byId("allow").disabled = false), GUARD);
}
