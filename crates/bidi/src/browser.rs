//! Tools on top of WebDriver BiDi.
#![expect(clippy::indexing_slicing, reason = "a missing field of a JSON value reads as null")]

use std::time::Duration;

use remote_lisek_protocol::{
    ActionArgs, ClickTarget, ComputerArgs, Content, EngineError, ErrorCode, FileUploadArgs, FindArgs, NavigateArgs,
    Output, ReadConsoleArgs, ReadNetworkArgs, ReadPageArgs, ResizeArgs, TabsCreateArgs, Tool,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast};

use crate::connection::{Connection, Progress};
use crate::launch::{self, Options, Process};
use crate::{actions, failed, invalid, value};

const AGENT: &str = include_str!("../../../extension/page.js");
/// Isolated world in which the page agent runs.
const SANDBOX: &str = "remote-lisek";
const LOAD: Duration = Duration::from_secs(15);
/// Time in which a click or a key usually starts a navigation.
const REACTION: Duration = Duration::from_millis(50);
const MAX_SIDE: f64 = 1456.0;
const DEFAULT_CHARS: usize = 30_000;
const DEFAULT_ENTRIES: u16 = 50;

/// Running browser with one remote session.
pub struct Browser {
    connection: Connection,
    process: Mutex<Process>,
    /// Input devices are shared by all tabs, so tools run one at a time.
    turn: Mutex<()>,
}

/// State before an action, needed to report its consequences.
struct Watch {
    events: broadcast::Receiver<Progress>,
    tabs: Vec<(u32, String)>,
}

struct View {
    width: f64,
    height: f64,
    k: f64,
    y: f64,
}

fn text(text: impl Into<String>) -> Output {
    vec![Content::text(text)]
}

/// Accepts web addresses only and completes a missing scheme.
fn web_address(input: &str) -> Result<String, EngineError> {
    let input = input.trim();
    let lower = input.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower == "about:blank" {
        return Ok(input.to_owned());
    }
    let host = input.split(['/', '?', '#']).next().unwrap_or_default();
    let has_scheme =
        host.split_once(':').is_some_and(|(_, port)| port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()));
    if input.contains("://") || has_scheme && !host.starts_with('[') || host.is_empty() {
        return Err(invalid("Only http and https addresses can be opened."));
    }
    let name = host.split_once(':').map_or(host, |(name, _)| name);
    let local = name == "localhost" || name == "127.0.0.1" || host.starts_with("[::1]");
    Ok(format!("{}://{input}", if local { "http" } else { "https" }))
}

impl Browser {
    pub async fn launch(options: &Options) -> Result<Self, EngineError> {
        let process = launch::start(options).await?;
        let connection = Connection::open(&format!("{}/session", process.url)).await?;
        let prompts = json!({ "default": "dismiss", "beforeUnload": "accept" });
        connection
            .call("session.new", json!({ "capabilities": { "alwaysMatch": { "unhandledPromptBehavior": prompts } } }))
            .await?;
        let events = json!({ "events": ["browsingContext", "log.entryAdded", "network.responseCompleted", "network.fetchError"] });
        connection.call("session.subscribe", events).await?;
        let browser = Self { connection, process: Mutex::new(process), turn: Mutex::new(()) };
        let tree = browser.connection.call("browsingContext.getTree", json!({})).await?;
        browser.register(&tree["contexts"], None);
        Ok(browser)
    }

    pub fn is_running(&self) -> bool {
        self.connection.is_open()
    }

    /// Closes the browser and waits until its profile is free.
    pub async fn close(&self) {
        // The profile is deleted anyway, so nothing is gained by the seconds which Firefox
        // needs to save it. The command still matters if the process is only a launcher.
        drop(tokio::time::timeout(Duration::from_secs(1), self.connection.call("browser.close", json!({}))).await);
        self.connection.shut().await;
        let mut process = self.process.lock().await;
        process.child.kill().await.ok();
        process.clean().await;
    }

    /// Records a tree of contexts and returns them in document order.
    fn register(&self, contexts: &Value, parent: Option<&str>) -> Vec<(String, String)> {
        let mut found = Vec::new();
        for context in contexts.as_array().into_iter().flatten() {
            let field = |name: &str| context[name].as_str().unwrap_or_default().to_owned();
            let id = field("context");
            self.connection.state().add(&id, parent);
            found.push((id.clone(), field("url")));
            found.extend(self.register(&context["children"], Some(&id)));
        }
        found
    }

    pub async fn call(&self, tool: &Tool) -> Result<Output, EngineError> {
        let _turn = self.turn.lock().await;
        match tool {
            Tool::TabsContext(_) => self.tabs_context().await,
            Tool::TabsCreate(args) => self.tabs_create(args).await,
            Tool::TabsClose(args) => {
                let context = self.tab(args.tab_id)?;
                self.connection.call("browsingContext.close", json!({ "context": context })).await?;
                Ok(text(format!("Closed tab {}.", args.tab_id)))
            }
            Tool::Navigate(args) => self.navigate(args).await,
            Tool::Computer(args) => Box::pin(self.computer(args)).await,
            Tool::ReadPage(args) => self.read_page(args).await,
            Tool::Find(args) => self.find(args).await,
            Tool::FormInput(args) => {
                let (context, reference) = self.reference(args.tab_id, &args.reference)?;
                let input = json!({ "ref": reference, "value": args.value });
                let watch = self.watch();
                let output = self.agent(&context, "form_input", &input).await?;
                self.settle(args.tab_id, watch, message(&output)).await
            }
            Tool::GetPageText(args) => {
                let input = json!({ "maxChars": args.max_chars.map_or(DEFAULT_CHARS, size) });
                let output = self.agent(&self.tab(args.tab_id)?, "page_text", &input).await?;
                Ok(text(output.as_str().unwrap_or_default()))
            }
            Tool::ReadConsole(args) => self.read_console(args),
            Tool::ReadNetwork(args) => self.read_network(args),
            Tool::FileUpload(args) => self.file_upload(args).await,
            Tool::ResizeWindow(args) => self.resize(args).await,
            Tool::Javascript(args) => self.javascript(&self.tab(args.tab_id)?, &args.code).await,
        }
    }

    // ------------------------------------------------------------------ tabs

    fn tab(&self, id: u32) -> Result<String, EngineError> {
        self.connection.state().tab(id).map(|tab| tab.context.clone()).ok_or_else(|| {
            EngineError::new(ErrorCode::Gone, format!("Tab {id} does not exist. Call tabs_context or tabs_create."))
        })
    }

    async fn describe(&self, id: u32, context: &str) -> Value {
        let params = json!({ "root": context, "maxDepth": 0 });
        let tree = self.connection.call("browsingContext.getTree", params).await.unwrap_or_default();
        let title = self.evaluate(context, "document.title", Some(SANDBOX));
        let title = tokio::time::timeout(Duration::from_secs(2), title).await;
        let title = title.ok().and_then(Result::ok).unwrap_or_default();
        json!({ "tabId": id, "title": title["value"], "url": tree["contexts"][0]["url"] })
    }

    async fn tabs_context(&self) -> Result<Output, EngineError> {
        let tabs = self.connection.state().tabs();
        let mut lines = Vec::with_capacity(tabs.len());
        for (id, context) in tabs {
            lines.push(self.describe(id, &context).await.to_string());
        }
        Ok(text(if lines.is_empty() { "There are no tabs. Use tabs_create.".into() } else { lines.join("\n") }))
    }

    async fn tabs_create(&self, args: &TabsCreateArgs) -> Result<Output, EngineError> {
        let address = args.url.as_deref().map(web_address).transpose()?;
        let kind = if args.new_window { "window" } else { "tab" };
        let created = self.connection.call("browsingContext.create", json!({ "type": kind })).await?;
        let context = created["context"].as_str().unwrap_or_default();
        let tab_id = self.connection.state().add(context, None);
        match address.filter(|address| address != "about:blank") {
            Some(url) => self.navigate(&NavigateArgs { tab_id, url }).await,
            None => Ok(text(json!({ "tabId": tab_id, "url": "about:blank" }).to_string())),
        }
    }

    async fn navigate(&self, args: &NavigateArgs) -> Result<Output, EngineError> {
        let context = self.tab(args.tab_id)?;
        let started = match args.url.as_str() {
            "back" | "forward" => {
                let mut events = self.connection.progress();
                let delta = if args.url == "back" { -1 } else { 1 };
                let params = json!({ "context": context, "delta": delta });
                self.connection.call("browsingContext.traverseHistory", params).await?;
                let done =
                    ["browsingContext.load", "browsingContext.fragmentNavigated", "browsingContext.historyUpdated"];
                // A page restored from the cache reports no load, so the wait is short.
                wait_for(&mut events, &context, &done, Duration::from_secs(2)).await;
                Ok(Ok(Value::Null))
            }
            url => {
                let (method, params) = if url == "reload" {
                    ("browsingContext.reload", json!({ "context": context, "wait": "complete" }))
                } else {
                    (
                        "browsingContext.navigate",
                        json!({ "context": context, "url": web_address(url)?, "wait": "complete" }),
                    )
                };
                tokio::time::timeout(LOAD, self.connection.call(method, params)).await
            }
        };
        let note = match started {
            Ok(result) => result.map(|_| "")?,
            Err(_) => "The page is still loading. ",
        };
        let state = self.describe(args.tab_id, &context).await;
        Ok(text(format!("{note}{state}{}", self.dialogs())))
    }

    // ------------------------------------------------------------ page agent

    async fn evaluate(&self, context: &str, code: &str, sandbox: Option<&str>) -> Result<Value, EngineError> {
        let mut target = json!({ "context": context });
        if let Some(sandbox) = sandbox {
            target["sandbox"] = json!(sandbox);
        }
        let params = json!({
            "expression": code,
            "target": target,
            "awaitPromise": true,
            "userActivation": sandbox.is_none(),
            "serializationOptions": { "maxObjectDepth": 8, "maxDomDepth": 0 },
        });
        script_result(&self.connection.call("script.evaluate", params).await?)
    }

    /// Calls the page agent and installs it in the document when necessary.
    async fn agent_raw(&self, context: &str, function: &str, arguments: &[&str]) -> Result<Value, EngineError> {
        let arguments: Vec<Value> = arguments.iter().map(|value| json!({ "type": "string", "value": value })).collect();
        let params = json!({
            "functionDeclaration": format!("(...args) => globalThis.remoteLisek ? ({function})(...args) : null"),
            "arguments": arguments,
            "awaitPromise": false,
            "target": { "context": context, "sandbox": SANDBOX },
        });
        let result = script_result(&self.connection.call("script.callFunction", params.clone()).await?)?;
        if result["type"] != "null" {
            return Ok(result);
        }
        self.evaluate(context, AGENT, Some(SANDBOX)).await?;
        script_result(&self.connection.call("script.callFunction", params).await?)
    }

    async fn agent(&self, context: &str, operation: &str, input: &Value) -> Result<Value, EngineError> {
        let function = "(name, input) => JSON.stringify(globalThis.remoteLisek(name, JSON.parse(input)))";
        let result = self.agent_raw(context, function, &[operation, &input.to_string()]).await?;
        let mut answer: Value = serde_json::from_str(result["value"].as_str().unwrap_or_default())
            .map_err(|error| failed(format!("unexpected answer of the page: {error}")))?;
        if let Some(error) = answer.get_mut("err") {
            return Err(serde_json::from_value(error.take()).unwrap_or_else(|_| failed("the page reported an error")));
        }
        let output = answer["ok"].take();
        if output.get("frame").is_some() {
            return Err(invalid("This is an embedded frame. read_page without ref includes the content of frames."));
        }
        Ok(output)
    }

    /// Resolves `ref_5@12` to the frame which issued it.
    fn reference<'a>(&self, tab: u32, reference: &'a str) -> Result<(String, &'a str), EngineError> {
        let top = self.tab(tab)?;
        match reference.split_once('@') {
            None => Ok((top, reference)),
            Some((reference, frame)) => {
                let context = frame.parse().ok().and_then(|number| self.connection.state().frame(tab, number));
                let context =
                    context.ok_or_else(|| EngineError::new(ErrorCode::Gone, "The frame no longer exists."))?;
                Ok((context, reference))
            }
        }
    }

    /// Lists the documents of a tab as context, suffix for references and address.
    async fn documents(&self, tab: u32) -> Result<Vec<(String, String, String)>, EngineError> {
        let top = self.tab(tab)?;
        let tree = self.connection.call("browsingContext.getTree", json!({ "root": top })).await?;
        let found = self.register(&tree["contexts"], None);
        let state = self.connection.state();
        let suffix =
            |id: &str| if id == top { String::new() } else { format!("@{}", state.number(id).unwrap_or_default()) };
        Ok(found.into_iter().map(|(id, url)| (id.clone(), suffix(&id), url)).collect())
    }

    async fn read_page(&self, args: &ReadPageArgs) -> Result<Output, EngineError> {
        let mut rest = args.max_chars.map_or(DEFAULT_CHARS, size);
        if let Some(reference) = &args.reference {
            let (context, name) = self.reference(args.tab_id, reference)?;
            let suffix = reference.split_once('@').map_or_default(|(_, frame)| format!("@{frame}"));
            let input = json!({ "filter": args.filter, "ref": name, "maxChars": rest, "suffix": suffix });
            return Ok(text(self.agent(&context, "read_page", &input).await?.as_str().unwrap_or_default()));
        }
        let mut parts = Vec::new();
        for (context, suffix, url) in self.documents(args.tab_id).await? {
            let input = json!({ "filter": args.filter, "maxChars": rest, "suffix": suffix });
            let content = match self.agent(&context, "read_page", &input).await {
                Ok(content) => content.as_str().unwrap_or_default().to_owned(),
                Err(error) if suffix.is_empty() => return Err(error),
                // A frame may disappear at any time without affecting the others.
                Err(_) => continue,
            };
            rest = rest.saturating_sub(content.len());
            if suffix.is_empty() {
                parts.push(content);
            } else if !content.starts_with('(') {
                parts.push(format!("--- embedded frame {url}:\n{content}"));
            }
            if rest < 200 {
                break;
            }
        }
        Ok(text(parts.join("\n")))
    }

    async fn find(&self, args: &FindArgs) -> Result<Output, EngineError> {
        let mut found: Vec<(i64, String)> = Vec::new();
        for (context, suffix, _) in self.documents(args.tab_id).await? {
            let items = match self.agent(&context, "find", &json!({ "query": args.query, "suffix": suffix })).await {
                Ok(items) => items,
                Err(error) if suffix.is_empty() => return Err(error),
                Err(_) => continue,
            };
            for item in items.as_array().into_iter().flatten() {
                found.push((
                    item["score"].as_i64().unwrap_or_default(),
                    item["line"].as_str().unwrap_or_default().into(),
                ));
            }
        }
        found.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
        let lines: Vec<String> = found.into_iter().take(20).map(|(_, line)| line).collect();
        Ok(text(if lines.is_empty() {
            "Nothing matches. Use words visible on the page, or read_page.".into()
        } else {
            lines.join("\n")
        }))
    }

    // ----------------------------------------------------------------- input

    async fn view(&self, context: &str) -> Result<View, EngineError> {
        let metrics = self.agent(context, "metrics", &json!({})).await?;
        let number = |name: &str| metrics[name].as_f64().unwrap_or(1.0);
        Ok(View { width: number("w"), height: number("h"), k: number("k"), y: number("y") })
    }

    async fn input(&self, context: &str, actions: Value) -> Result<(), EngineError> {
        self.connection.call("input.performActions", json!({ "context": context, "actions": actions })).await?;
        Ok(())
    }

    async fn computer(&self, args: &ComputerArgs) -> Result<Output, EngineError> {
        let top = self.tab(args.tab_id)?;
        let action = args.action().map_err(invalid)?;
        match action {
            ActionArgs::Screenshot => return self.screenshot(args.tab_id, &top, None).await,
            ActionArgs::Zoom(region) => return self.screenshot(args.tab_id, &top, Some(region)).await,
            ActionArgs::ScrollTo(reference) => {
                let (context, reference) = self.reference(args.tab_id, reference)?;
                return Ok(text(message(&self.agent(&context, "scroll_to", &json!({ "ref": reference })).await?)));
            }
            ActionArgs::Wait(seconds) => {
                tokio::time::sleep(Duration::from_secs_f64(seconds)).await;
                return Ok(text("Waited."));
            }
            _ => {}
        }
        let watch = self.watch();
        let report = match action {
            ActionArgs::Click { target, right, count } => {
                let (context, point, what) = self.aim(args.tab_id, &top, target).await?;
                self.input(&context, actions::click(point, right, count, args.modifiers.as_deref())?).await?;
                format!("Clicked {what}.")
            }
            ActionArgs::Hover(target) => {
                let (context, point, what) = self.aim(args.tab_id, &top, target).await?;
                self.input(&context, actions::hover(point)).await?;
                format!("Moved over {what}.")
            }
            ActionArgs::Type(typed) => {
                let context = self.focused(&top).await?;
                for part in actions::text(typed) {
                    self.input(&context, part).await?;
                }
                let state = self.agent(&context, "typed", &json!({})).await.map_or_default(|state| message(&state));
                format!("Typed {} characters.{state}", typed.chars().count())
            }
            ActionArgs::Key { keys, repeat } => {
                self.input(&self.focused(&top).await?, actions::keys(keys, repeat)?).await?;
                format!("Pressed {keys}.")
            }
            ActionArgs::Scroll { at, direction, amount } => {
                let view = self.view(&top).await?;
                let point = at.map_or([view.width / 2.0, view.height / 2.0], |at| at.map(|value| value / view.k));
                self.input(&top, actions::scroll(point, direction, amount)).await?;
                // The page scrolls with its next frame, after the input has been accepted.
                let mut y = view.y;
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    y = self.view(&top).await?.y;
                    if (y - view.y).abs() > 0.5 {
                        break;
                    }
                }
                format!("Scrolled. The page is at {y:.0} px.")
            }
            ActionArgs::Drag { from, to } => {
                // Native drag and drop blocks the remote interface, so it is emulated.
                if self.agent(&top, "draggable", &json!({ "coordinate": from })).await? == true {
                    message(&self.agent(&top, "drag", &json!({ "from": from, "to": to })).await?)
                } else {
                    let k = self.view(&top).await?.k;
                    self.input(&top, actions::drag(from.map(|v| v / k), to.map(|v| v / k))).await?;
                    "Dragged.".into()
                }
            }
            ActionArgs::Screenshot | ActionArgs::Zoom(_) | ActionArgs::ScrollTo(_) | ActionArgs::Wait(_) => {
                String::new()
            }
        };
        self.settle(args.tab_id, watch, report).await
    }

    /// Returns the context, the point inside it and a description of a target.
    async fn aim(
        &self,
        tab: u32,
        top: &str,
        target: ClickTarget<'_>,
    ) -> Result<(String, [f64; 2], String), EngineError> {
        match target {
            ClickTarget::Point(point) => {
                let [x, y] = point;
                let k = self.view(top).await?.k;
                let (context, point) = self.hit(top, point.map(|value| value / k)).await?;
                Ok((context, point, format!("({x}, {y})")))
            }
            ClickTarget::Ref(reference) => {
                let (context, reference) = self.reference(tab, reference)?;
                let found = self.agent(&context, "locate", &json!({ "ref": reference })).await?;
                if found["select"] == true {
                    return Err(invalid("Lists open outside the page. Use form_input to choose an option."));
                }
                if found["file"] == true {
                    return Err(invalid("This field opens a system dialog. Use file_upload."));
                }
                let number = |name: &str| found[name].as_f64().unwrap_or_default();
                let what = found["what"].as_str().unwrap_or_default().to_owned();
                Ok((context, [number("x"), number("y")], what))
            }
        }
    }

    fn watch(&self) -> Watch {
        Watch { events: self.connection.progress(), tabs: self.connection.state().tabs() }
    }

    /// Follows the focus into embedded frames, because keys reach only one document.
    async fn focused(&self, top: &str) -> Result<String, EngineError> {
        let mut context = top.to_owned();
        for _ in 0..6 {
            let function = "() => globalThis.remoteLisek('active').ok?.contentWindow ?? 0";
            let inner = self.agent_raw(&context, function, &[]).await?;
            match inner["value"]["context"].as_str() {
                Some(inner) => inner.clone_into(&mut context),
                None => break,
            }
        }
        Ok(context)
    }

    /// Follows a point into embedded frames, because the mouse reaches only one document.
    async fn hit(&self, top: &str, mut point: [f64; 2]) -> Result<(String, [f64; 2]), EngineError> {
        let mut context = top.to_owned();
        for _ in 0..6 {
            let function = "(input) => { const found = globalThis.remoteLisek('frame_at', JSON.parse(input)).ok; \
                            return found ? [found.el.contentWindow, ...found.point] : 0; }";
            let input = json!({ "coordinate": point }).to_string();
            let found = self.agent_raw(&context, function, &[&input]).await?;
            let Some(inner) = found["value"][0]["value"]["context"].as_str() else { break };
            let number = |index: usize| found["value"][index]["value"].as_f64().unwrap_or_default();
            inner.clone_into(&mut context);
            point = [number(1), number(2)];
        }
        Ok((context, point))
    }

    /// Waits for a navigation caused by an action and completes its report.
    async fn settle(&self, tab: u32, mut watch: Watch, mut report: String) -> Result<Output, EngineError> {
        let context = self.tab(tab)?;
        let changes = [
            "browsingContext.navigationStarted",
            "browsingContext.fragmentNavigated",
            "browsingContext.historyUpdated",
        ];
        let change = wait_for(&mut watch.events, &context, &changes, REACTION).await;
        if change.as_deref() == Some("browsingContext.navigationStarted") {
            let done = [
                "browsingContext.domContentLoaded",
                "browsingContext.load",
                "browsingContext.navigationFailed",
                "browsingContext.navigationAborted",
                "browsingContext.downloadWillBegin",
            ];
            wait_for(&mut watch.events, &context, &done, LOAD).await;
        }
        report.push_str(&self.dialogs());
        if change.is_some() {
            report = format!("{report} The tab is now: {}", self.describe(tab, &context).await);
        }
        let now = self.connection.state().tabs();
        for (id, _) in now.iter().filter(|(id, _)| !watch.tabs.iter().any(|(known, _)| known == id)) {
            report = format!("{report} A new tab was opened: {id}.");
        }
        Ok(text(report))
    }

    fn dialogs(&self) -> String {
        let dialogs = self.connection.state().take_dialogs();
        if dialogs.is_empty() { String::new() } else { format!(" Dismissed dialogs: {}.", dialogs.join("; ")) }
    }

    // ------------------------------------------------------------ everything else

    /// Takes a picture with codes and card numbers hidden.
    async fn screenshot(&self, tab: u32, context: &str, region: Option<[f64; 4]>) -> Result<Output, EngineError> {
        let documents = self.documents(tab).await?;
        for (id, ..) in &documents {
            let covered = self.agent(id, "cover", &json!({})).await;
            // A frame may disappear at any time without affecting the others.
            if id == context {
                covered?;
            }
        }
        let output = self.picture(context, region).await;
        for (id, ..) in &documents {
            drop(self.agent(id, "uncover", &json!({})).await);
        }
        output
    }

    async fn picture(&self, context: &str, region: Option<[f64; 4]>) -> Result<Output, EngineError> {
        let view = self.view(context).await?;
        let mut params = json!({ "context": context, "format": { "type": "image/jpeg", "quality": 0.75 } });
        let Some(region) = region else {
            let data = self.connection.call("browsingContext.captureScreenshot", params).await?["data"].take();
            let note = format!("Screenshot of {:.0}x{:.0} pixels.", view.width * view.k, view.height * view.k);
            return Ok(vec![image(&data), Content::text(note)]);
        };
        let [x0, y0, x1, y1] = region.map(|value| value / view.k);
        let (width, height) = (x1.min(view.width) - x0, y1.min(view.height) - y0);
        if width < 1.0 || height < 1.0 {
            return Err(invalid("The region lies outside the visible page."));
        }
        params["clip"] = json!({ "type": "box", "x": x0, "y": y0, "width": width, "height": height });
        // A higher pixel ratio renders the region anew instead of enlarging a picture.
        self.set_viewport(context, None, (MAX_SIDE / width.max(height)).clamp(1.0, 4.0)).await?;
        let shot = self.connection.call("browsingContext.captureScreenshot", params).await;
        self.set_viewport(context, None, view.k).await?;
        Ok(vec![image(&shot?["data"])])
    }

    async fn set_viewport(&self, context: &str, size: Option<(u32, u32)>, ratio: f64) -> Result<(), EngineError> {
        let mut params = json!({ "context": context, "devicePixelRatio": ratio });
        if let Some((width, height)) = size {
            params["viewport"] = json!({ "width": width, "height": height });
        }
        self.connection.call("browsingContext.setViewport", params).await?;
        Ok(())
    }

    /// Large pages are rendered at a lower ratio, which keeps screenshots small.
    async fn resize(&self, args: &ResizeArgs) -> Result<Output, EngineError> {
        let context = self.tab(args.tab_id)?;
        let ratio = (MAX_SIDE / f64::from(args.width.max(args.height).max(1))).min(1.0);
        self.set_viewport(&context, Some((args.width, args.height)), ratio).await?;
        Ok(text(format!("The page area is now {}x{} pixels.", args.width, args.height)))
    }

    fn read_console(&self, args: &ReadConsoleArgs) -> Result<Output, EngineError> {
        self.tab(args.tab_id)?;
        let mut state = self.connection.state();
        let Some(tab) = state.tab_mut(args.tab_id) else { return Ok(Vec::new()) };
        let wanted = args.pattern.as_deref().unwrap_or_default().to_lowercase();
        let lines = tab
            .console
            .iter()
            .filter(|(level, line)| (!args.only_errors || level == "error") && line.to_lowercase().contains(&wanted))
            .map(|(level, line)| format!("[{level}] {line}"));
        let output = newest(lines, args.limit, "No matching messages.");
        if args.clear {
            tab.console.clear();
        }
        Ok(text(output))
    }

    fn read_network(&self, args: &ReadNetworkArgs) -> Result<Output, EngineError> {
        self.tab(args.tab_id)?;
        let mut state = self.connection.state();
        let Some(tab) = state.tab_mut(args.tab_id) else { return Ok(Vec::new()) };
        let wanted = args.url_pattern.as_deref().unwrap_or_default().to_lowercase();
        let lines = tab.network.iter().filter(|line| line.to_lowercase().contains(&wanted)).cloned();
        let output = newest(lines, args.limit, "No matching requests.");
        if args.clear {
            tab.network.clear();
        }
        Ok(text(output))
    }

    async fn file_upload(&self, args: &FileUploadArgs) -> Result<Output, EngineError> {
        let (context, reference) = self.reference(args.tab_id, &args.reference)?;
        let function = "(ref) => globalThis.remoteLisek('element', { ref }).ok ?? 0";
        let element = self.agent_raw(&context, function, &[reference]).await?;
        let Some(id) = element["sharedId"].as_str() else {
            let message = format!("Element {} no longer exists. Call read_page or find again.", args.reference);
            return Err(EngineError::new(ErrorCode::Gone, message));
        };
        let watch = self.watch();
        let params = json!({ "context": context, "element": { "sharedId": id }, "files": args.paths });
        self.connection.call("input.setFiles", params).await?;
        self.settle(args.tab_id, watch, format!("Attached {} files.", args.paths.len())).await
    }

    async fn javascript(&self, context: &str, code: &str) -> Result<Output, EngineError> {
        // Firefox reports this error before running anything, so a second attempt is safe.
        let needs_function = |error: &EngineError| error.message.contains("await is only valid");
        let run = async {
            match self.evaluate(context, code, None).await {
                Err(error) if needs_function(&error) => {
                    let expression = format!("(async () => (\n{}\n))", code.trim().trim_end_matches(';'));
                    // Defining the function without calling it tells whether the code is one expression.
                    let parsed = self.evaluate(context, &format!("void {expression}"), None).await.is_ok();
                    let function = if parsed { expression } else { format!("(async () => {{\n{code}\n}})") };
                    self.evaluate(context, &format!("{function}()"), None).await
                }
                result => result,
            }
        };
        let result = tokio::time::timeout(Duration::from_secs(30), run)
            .await
            .map_err(|_| failed("The script is still running after 30 seconds."))??;
        let output = match value::to_json(&result) {
            Value::String(text) => text,
            value => value.to_string(),
        };
        let shown: String = output.chars().take(100_000).collect();
        Ok(text(format!("{shown}{}", self.dialogs())))
    }
}

fn size(value: u32) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX)
}

fn message(output: &Value) -> String {
    output["text"].as_str().unwrap_or_default().to_owned()
}

fn image(data: &Value) -> Content {
    Content::Image { data: data.as_str().unwrap_or_default().to_owned(), mime_type: "image/jpeg".into() }
}

fn newest(lines: impl Iterator<Item = String>, limit: Option<u16>, empty: &str) -> String {
    let lines: Vec<String> = lines.collect();
    let skipped = lines.len().saturating_sub(usize::from(limit.unwrap_or(DEFAULT_ENTRIES)));
    if lines.is_empty() { empty.into() } else { lines.into_iter().skip(skipped).collect::<Vec<_>>().join("\n") }
}

/// Separates the value of a script from an exception thrown by it.
fn script_result(answer: &Value) -> Result<Value, EngineError> {
    if answer["type"] == "exception" {
        return Err(failed(answer["exceptionDetails"]["text"].as_str().unwrap_or("the script has failed")));
    }
    Ok(answer["result"].clone())
}

/// Waits for an event of a context and returns its name.
async fn wait_for(
    events: &mut broadcast::Receiver<Progress>,
    context: &str,
    methods: &[&str],
    time: Duration,
) -> Option<String> {
    let found = async {
        loop {
            match events.recv().await {
                Ok(event) if event.context == context && methods.contains(&event.method.as_str()) => {
                    return Some(event.method);
                }
                Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    };
    tokio::time::timeout(time, found).await.ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses_are_opened() {
        for (input, expected) in [
            ("example.com/a?b=c:d", "https://example.com/a?b=c:d"),
            ("localhost:3000/x", "http://localhost:3000/x"),
            ("[::1]:80", "http://[::1]:80"),
            ("HTTP://a.test", "HTTP://a.test"),
            ("about:blank", "about:blank"),
        ] {
            assert_eq!(web_address(input).unwrap(), expected);
        }
        for input in
            ["file:///C:/secret", "javascript:alert(1)", "data:text/html,x", "about:config", "", "view-source:x"]
        {
            assert!(web_address(input).is_err(), "{input}");
        }
    }
}
