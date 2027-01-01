//! Arguments of the tools. Doc comments of the fields are shown to the language model.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Operation executed by an engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", content = "args", rename_all = "snake_case")]
pub enum Tool {
    TabsContext(TabsContextArgs),
    TabsCreate(TabsCreateArgs),
    TabsClose(TabArgs),
    Navigate(NavigateArgs),
    Computer(ComputerArgs),
    ReadPage(ReadPageArgs),
    Find(FindArgs),
    FormInput(FormInputArgs),
    GetPageText(PageTextArgs),
    ReadConsole(ReadConsoleArgs),
    ReadNetwork(ReadNetworkArgs),
    FileUpload(FileUploadArgs),
    ResizeWindow(ResizeArgs),
    Javascript(JavaScriptArgs),
}

impl Tool {
    /// Checks the limits stated in the schemas, which clients are free to ignore.
    ///
    /// # Errors
    /// Returns a description of the first value out of range.
    pub fn check(&self) -> Result<(), String> {
        let within = |name: &str, value: u32, range: std::ops::RangeInclusive<u32>| {
            if range.contains(&value) {
                Ok(())
            } else {
                Err(format!("`{name}` must be from {} to {}", range.start(), range.end()))
            }
        };
        match self {
            Self::ReadPage(ReadPageArgs { max_chars: Some(chars), .. })
            | Self::GetPageText(PageTextArgs { max_chars: Some(chars), .. }) => {
                within("maxChars", *chars, 500..=200_000)
            }
            Self::ResizeWindow(args) => {
                within("width", args.width, 320..=7680)?;
                within("height", args.height, 240..=4320)
            }
            _ => Ok(()),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct TabsContextArgs {}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TabsCreateArgs {
    /// Address to open. Leave out for an empty tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Open a separate window. Required if you want to use `resize_window` later.
    #[serde(default)]
    pub new_window: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TabArgs {
    /// Tab identifier returned by `tabs_context` or `tabs_create`.
    pub tab_id: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct NavigateArgs {
    pub tab_id: u32,
    /// An http or https address, or one of: "back", "forward", "reload".
    pub url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ComputerAction {
    LeftClick,
    RightClick,
    DoubleClick,
    TripleClick,
    Type,
    Key,
    Screenshot,
    Zoom,
    Scroll,
    ScrollTo,
    LeftClickDrag,
    Hover,
    Wait,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ComputerArgs {
    pub tab_id: u32,
    pub action: ComputerAction,
    /// [x, y] in pixels of the latest full screenshot. For a drag, the end point.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinate: Option<[f64; 2]>,
    /// [x, y] where a drag starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_coordinate: Option<[f64; 2]>,
    /// Element reference from `read_page` or `find`; replaces `coordinate`.
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    /// Text for `type`, or keys for `key`, separated by spaces, e.g. "ctrl+a Backspace".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Modifier keys held during a click, e.g. "ctrl+shift".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifiers: Option<String>,
    /// Repetitions of `key`, 1 to 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 100))]
    pub repeat: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scroll_direction: Option<ScrollDirection>,
    /// Wheel ticks, 1 to 10. Default 3.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 10))]
    pub scroll_amount: Option<u8>,
    /// [x0, y0, x1, y1] to enlarge with `zoom`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<[f64; 4]>,
    /// Seconds for `wait`, at most 10.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 0, max = 10))]
    pub duration: Option<f64>,
}

/// Validated view of [`ComputerArgs`], independent of the engine.
#[derive(Debug, Clone, PartialEq)]
pub enum ActionArgs<'a> {
    Click { target: ClickTarget<'a>, right: bool, count: u8 },
    Hover(ClickTarget<'a>),
    Type(&'a str),
    Key { keys: &'a str, repeat: u8 },
    Screenshot,
    Zoom([f64; 4]),
    Scroll { at: Option<[f64; 2]>, direction: ScrollDirection, amount: u8 },
    ScrollTo(&'a str),
    Drag { from: [f64; 2], to: [f64; 2] },
    Wait(f64),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ClickTarget<'a> {
    Point([f64; 2]),
    Ref(&'a str),
}

impl ComputerArgs {
    /// Checks that the fields required by the action are present and in range.
    pub fn action(&self) -> Result<ActionArgs<'_>, String> {
        let points = self.coordinate.iter().chain(&self.start_coordinate).flatten().chain(self.region.iter().flatten());
        if points.clone().any(|value| !value.is_finite() || *value < 0.0) {
            return Err("coordinates must be non-negative numbers".into());
        }
        let target = || match (&self.reference, self.coordinate) {
            (Some(reference), _) => Ok(ClickTarget::Ref(reference)),
            (None, Some(point)) => Ok(ClickTarget::Point(point)),
            (None, None) => Err("this action needs `ref` or `coordinate`".to_owned()),
        };
        let text = || self.text.as_deref().filter(|t| !t.is_empty()).ok_or("this action needs `text`".to_owned());
        let click = |right, count| Ok(ActionArgs::Click { target: target()?, right, count });
        match self.action {
            ComputerAction::LeftClick => click(false, 1),
            ComputerAction::RightClick => click(true, 1),
            ComputerAction::DoubleClick => click(false, 2),
            ComputerAction::TripleClick => click(false, 3),
            ComputerAction::Hover => Ok(ActionArgs::Hover(target()?)),
            ComputerAction::Type => Ok(ActionArgs::Type(text()?)),
            ComputerAction::Key => match self.repeat.unwrap_or(1) {
                repeat @ 1..=100 => Ok(ActionArgs::Key { keys: text()?, repeat }),
                _ => Err("`repeat` must be between 1 and 100".into()),
            },
            ComputerAction::Screenshot => Ok(ActionArgs::Screenshot),
            ComputerAction::Zoom => match self.region {
                Some(region @ [x0, y0, x1, y1]) if x1 > x0 && y1 > y0 => Ok(ActionArgs::Zoom(region)),
                _ => Err("`zoom` needs `region` as [x0, y0, x1, y1] with x1 > x0 and y1 > y0".into()),
            },
            ComputerAction::Scroll => match (self.scroll_direction, self.scroll_amount.unwrap_or(3)) {
                (Some(direction), amount @ 1..=10) => Ok(ActionArgs::Scroll { at: self.coordinate, direction, amount }),
                (None, _) => Err("`scroll` needs `scrollDirection`".into()),
                _ => Err("`scrollAmount` must be between 1 and 10".into()),
            },
            ComputerAction::ScrollTo => {
                self.reference.as_deref().map(ActionArgs::ScrollTo).ok_or("`scroll_to` needs `ref`".into())
            }
            ComputerAction::LeftClickDrag => match (self.start_coordinate, self.coordinate) {
                (Some(from), Some(to)) => Ok(ActionArgs::Drag { from, to }),
                _ => Err("a drag needs `startCoordinate` and `coordinate`".into()),
            },
            ComputerAction::Wait => match self.duration {
                Some(seconds) if (0.0..=10.0).contains(&seconds) => Ok(ActionArgs::Wait(seconds)),
                _ => Err("`wait` needs `duration` between 0 and 10 seconds".into()),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TreeFilter {
    /// Headings, text, landmarks and controls.
    #[default]
    All,
    /// Only controls such as links, buttons and fields.
    Interactive,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReadPageArgs {
    pub tab_id: u32,
    #[serde(default)]
    pub filter: TreeFilter,
    /// Read only this element and its descendants.
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
    /// Length limit of the answer. Default 30000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 500, max = 200_000))]
    pub max_chars: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FindArgs {
    pub tab_id: u32,
    /// Words from the label, text, role or placeholder, in the language of the page, e.g. "search field".
    pub query: String,
}

/// Value of a form control.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum FormValue {
    Bool(bool),
    Number(f64),
    Text(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FormInputArgs {
    pub tab_id: u32,
    #[serde(rename = "ref")]
    pub reference: String,
    /// Boolean for check boxes, option value or label for lists, otherwise text or a number.
    pub value: FormValue,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PageTextArgs {
    pub tab_id: u32,
    /// Length limit of the answer. Default 30000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 500, max = 200_000))]
    pub max_chars: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReadConsoleArgs {
    pub tab_id: u32,
    /// Only messages containing this text, case-insensitive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(default)]
    pub only_errors: bool,
    /// Newest messages to return. Default 50.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u16>,
    /// Empty the buffer after reading.
    #[serde(default)]
    pub clear: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ReadNetworkArgs {
    pub tab_id: u32,
    /// Only requests whose address contains this text. Query values are hidden.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_pattern: Option<String>,
    /// Newest requests to return. Default 50.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u16>,
    /// Empty the buffer after reading.
    #[serde(default)]
    pub clear: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FileUploadArgs {
    pub tab_id: u32,
    /// Reference of the file field. Do not click the field, a click opens a system dialog.
    #[serde(rename = "ref")]
    pub reference: String,
    /// Absolute paths inside folders which the user has allowed.
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ResizeArgs {
    pub tab_id: u32,
    #[schemars(range(min = 320, max = 7680))]
    pub width: u32,
    #[schemars(range(min = 240, max = 4320))]
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct JavaScriptArgs {
    pub tab_id: u32,
    /// Code run in the page. The value of the last expression is returned; promises are awaited.
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BatchStep {
    /// Name of another tool.
    pub name: String,
    /// Arguments of that tool.
    #[serde(default)]
    pub input: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BatchArgs {
    /// Steps executed in order; the first failure stops the batch. At most 50.
    pub actions: Vec<BatchStep>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn computer(json: &str) -> ComputerArgs {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn limits_of_the_schemas_are_enforced() {
        let check = |json: &str| serde_json::from_str::<Tool>(json).unwrap().check();
        assert!(check(r#"{"op":"read_page","args":{"tabId":1,"maxChars":500}}"#).is_ok());
        assert!(check(r#"{"op":"read_page","args":{"tabId":1,"maxChars":4000000}}"#).is_err());
        assert!(check(r#"{"op":"resize_window","args":{"tabId":1,"width":10,"height":600}}"#).is_err());
    }

    #[test]
    fn reference_takes_precedence_over_coordinates() {
        let args = computer(r#"{"tabId":1,"action":"left_click","ref":"ref_2","coordinate":[1,2]}"#);
        let expected = ActionArgs::Click { target: ClickTarget::Ref("ref_2"), right: false, count: 1 };
        assert_eq!(args.action().unwrap(), expected);
    }

    #[test]
    fn incomplete_or_out_of_range_actions_are_rejected() {
        for json in [
            r#"{"tabId":1,"action":"left_click"}"#,
            r#"{"tabId":1,"action":"type","text":""}"#,
            r#"{"tabId":1,"action":"wait","duration":11}"#,
            r#"{"tabId":1,"action":"zoom","region":[10,10,5,20]}"#,
            r#"{"tabId":1,"action":"key","text":"a","repeat":0}"#,
            r#"{"tabId":1,"action":"scroll","scrollDirection":"up","scrollAmount":11}"#,
            r#"{"tabId":1,"action":"left_click","coordinate":[-1,2]}"#,
        ] {
            assert!(computer(json).action().is_err(), "{json}");
        }
    }

    #[test]
    fn requests_use_the_names_expected_by_the_extension() {
        let tool = Tool::ReadPage(serde_json::from_str(r#"{"tabId":3,"ref":"ref_1"}"#).unwrap());
        let json = serde_json::to_string(&tool).unwrap();
        assert_eq!(json, r#"{"op":"read_page","args":{"tabId":3,"filter":"all","ref":"ref_1"}}"#);
    }
}
