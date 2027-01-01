//! Tabs, frames and logs, updated by events of the browser.

use std::collections::{BTreeMap, HashMap, VecDeque};

use serde_json::Value;

const MAX_LOG: usize = 300;
const MAX_TEXT: usize = 2000;

#[derive(Default)]
pub(crate) struct State {
    /// Every document container by its BiDi identifier.
    contexts: HashMap<String, Context>,
    tabs: BTreeMap<u32, Tab>,
    last: u32,
    /// Dialogs closed since the last report.
    dialogs: Vec<String>,
}

struct Context {
    number: u32,
    parent: Option<String>,
}

pub(crate) struct Tab {
    pub(crate) context: String,
    pub(crate) console: VecDeque<(String, String)>,
    pub(crate) network: VecDeque<String>,
}

impl State {
    pub(crate) fn tab(&self, id: u32) -> Option<&Tab> {
        self.tabs.get(&id)
    }

    pub(crate) fn tab_mut(&mut self, id: u32) -> Option<&mut Tab> {
        self.tabs.get_mut(&id)
    }

    pub(crate) fn tabs(&self) -> Vec<(u32, String)> {
        self.tabs.iter().map(|(id, tab)| (*id, tab.context.clone())).collect()
    }

    /// Number of a tab or a frame, used in references such as `ref_1@7`.
    pub(crate) fn number(&self, context: &str) -> Option<u32> {
        self.contexts.get(context).map(|context| context.number)
    }

    /// Finds an embedded frame, but only inside the given tab.
    pub(crate) fn frame(&self, tab: u32, number: u32) -> Option<String> {
        let (id, frame) = self.contexts.iter().find(|(_, context)| context.number == number)?;
        let mut root = self.contexts.get(frame.parent.as_ref()?)?;
        while let Some(parent) = &root.parent {
            root = self.contexts.get(parent)?;
        }
        (root.number == tab).then(|| id.clone())
    }

    pub(crate) fn take_dialogs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.dialogs)
    }

    pub(crate) fn add(&mut self, id: &str, parent: Option<&str>) -> u32 {
        if let Some(number) = self.number(id) {
            return number;
        }
        self.last += 1;
        let number = self.last;
        self.contexts.insert(id.to_owned(), Context { number, parent: parent.map(str::to_owned) });
        if parent.is_none() {
            let tab = Tab { context: id.to_owned(), console: VecDeque::new(), network: VecDeque::new() };
            self.tabs.insert(number, tab);
        }
        number
    }

    fn remove(&mut self, id: &str) {
        if let Some(context) = self.contexts.remove(id) {
            self.tabs.remove(&context.number);
        }
    }

    fn tab_of(&mut self, id: &str) -> Option<&mut Tab> {
        let mut context = self.contexts.get(id)?;
        while let Some(parent) = &context.parent {
            context = self.contexts.get(parent)?;
        }
        let number = context.number;
        self.tabs.get_mut(&number)
    }

    /// Applies one event of the browser.
    pub(crate) fn apply(&mut self, method: &str, params: &Value) {
        let text = |pointer: &str| params.pointer(pointer).and_then(Value::as_str);
        match method {
            "browsingContext.contextCreated" => {
                if let Some(id) = text("/context") {
                    self.add(id, text("/parent"));
                }
            }
            "browsingContext.contextDestroyed" => {
                if let Some(id) = text("/context") {
                    self.remove(id);
                }
            }
            "browsingContext.userPromptOpened" => {
                let kind = text("/type").unwrap_or("dialog");
                self.dialogs.push(format!("{kind} {:?}", shorten(text("/message").unwrap_or_default())));
            }
            "log.entryAdded" => {
                let Some(tab) = text("/source/context").and_then(|id| self.tab_of(id)) else { return };
                let level = text("/method").or(text("/level")).unwrap_or("log");
                push(&mut tab.console, (level.to_owned(), shorten(text("/text").unwrap_or_default())));
            }
            "network.responseCompleted" | "network.fetchError" => {
                let Some(tab) = text("/context").and_then(|id| self.tab_of(id)) else { return };
                let Some(url) = text("/request/url").filter(|url| url.starts_with("http")) else { return };
                let status = params
                    .pointer("/response/status")
                    .map_or_else(|| text("/errorText").unwrap_or("failed").to_owned(), Value::to_string);
                let kind = text("/request/destination").filter(|kind| !kind.is_empty()).unwrap_or("fetch");
                let method = text("/request/method").unwrap_or("GET");
                push(&mut tab.network, format!("{method} {status} {kind} {}", redact(url)));
            }
            _ => {}
        }
    }
}

fn push<T>(log: &mut VecDeque<T>, entry: T) {
    if log.len() == MAX_LOG {
        log.pop_front();
    }
    log.push_back(entry);
}

fn shorten(text: &str) -> String {
    text.chars().take(MAX_TEXT).collect()
}

/// Hides query values and the fragment, which often carry secrets.
fn redact(url: &str) -> String {
    let url = url.split_once('#').map_or(url, |(url, _)| url);
    let Some((address, query)) = url.split_once('?') else { return shorten(url) };
    let names: Vec<String> = query
        .split('&')
        .take(20)
        .map(|pair| format!("{}=…", pair.split_once('=').map_or(pair, |(name, _)| name)))
        .collect();
    shorten(&format!("{address}?{}", names.join("&")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn logs_of_frames_belong_to_their_tab() {
        let mut state = State::default();
        let tab = state.add("top", None);
        state.add("frame", Some("top"));
        state.apply("log.entryAdded", &json!({"source": {"context": "frame"}, "level": "error", "text": "x"}));
        assert_eq!(state.tab(tab).unwrap().console, [("error".to_owned(), "x".to_owned())]);
        assert_eq!(state.tabs().len(), 1);
    }

    #[test]
    fn frames_are_found_only_in_their_tab() {
        let mut state = State::default();
        let (tab, other) = (state.add("top", None), state.add("other", None));
        state.add("outer", Some("top"));
        let inner = state.add("inner", Some("outer"));
        assert_eq!(state.frame(tab, inner).as_deref(), Some("inner"));
        assert_eq!(state.frame(other, inner), None);
        assert_eq!(state.frame(tab, other), None);
    }

    #[test]
    fn logs_are_bounded() {
        let mut state = State::default();
        let tab = state.add("top", None);
        for _ in 0..MAX_LOG + 5 {
            state.apply("log.entryAdded", &json!({"source": {"context": "top"}, "text": "x"}));
        }
        assert_eq!(state.tab(tab).unwrap().console.len(), MAX_LOG);
    }

    #[test]
    fn query_values_are_hidden() {
        assert_eq!(redact("https://a.test/p?token=abc&x#frag"), "https://a.test/p?token=…&x=…");
    }
}
