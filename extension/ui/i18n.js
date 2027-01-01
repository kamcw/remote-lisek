/** Fills elements with translated texts. */
export const t = (key, ...values) => browser.i18n.getMessage(key, values);

document.documentElement.lang = browser.i18n.getUILanguage();
for (const element of document.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
