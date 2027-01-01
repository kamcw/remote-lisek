//! Translation of mouse and keyboard actions to native input.

use remote_lisek_protocol::{EngineError, ScrollDirection};
use serde_json::{Value, json};

use crate::invalid;

/// Returns the code point which WebDriver assigns to a key.
fn key_value(name: &str) -> Result<String, EngineError> {
    let code = match name.to_lowercase().as_str() {
        "enter" | "return" => '\u{E007}',
        "tab" => '\u{E004}',
        "escape" | "esc" => '\u{E00C}',
        "backspace" => '\u{E003}',
        "delete" | "del" => '\u{E017}',
        "insert" => '\u{E016}',
        "space" => ' ',
        "arrowup" | "up" => '\u{E013}',
        "arrowdown" | "down" => '\u{E015}',
        "arrowleft" | "left" => '\u{E012}',
        "arrowright" | "right" => '\u{E014}',
        "home" => '\u{E011}',
        "end" => '\u{E010}',
        "pageup" => '\u{E00E}',
        "pagedown" => '\u{E00F}',
        "ctrl" | "control" => '\u{E009}',
        "shift" => '\u{E008}',
        "alt" => '\u{E00A}',
        "meta" | "cmd" | "win" | "windows" => '\u{E03D}',
        lower => {
            let number = lower.strip_prefix('f').and_then(|number| number.parse::<u32>().ok());
            if let Some(code) = number.filter(|n| (1..=12).contains(n)).and_then(|n| char::from_u32(0xE030 + n)) {
                code
            } else {
                let mut characters = name.chars();
                match (characters.next(), characters.next()) {
                    (Some(character), None) => character,
                    _ => return Err(invalid(format!("Unknown key {name:?}."))),
                }
            }
        }
    };
    Ok(code.to_string())
}

fn down(value: &str) -> Value {
    json!({ "type": "keyDown", "value": value })
}

fn up(value: &str) -> Value {
    json!({ "type": "keyUp", "value": value })
}

fn keyboard(actions: &[Value]) -> Value {
    json!({ "type": "key", "id": "keyboard", "actions": actions })
}

/// Splits a combination such as `ctrl+shift+a`; the last key may be `+` itself.
fn combination(text: &str) -> Result<Vec<String>, EngineError> {
    let (held, last) = match text.strip_suffix("++") {
        Some(held) => (Some(held), "+"),
        None if text == "+" => (None, "+"),
        None => text.rsplit_once('+').map_or((None, text), |(held, last)| (Some(held), last)),
    };
    held.into_iter().flat_map(|held| held.split('+')).chain([last]).map(key_value).collect()
}

/// Presses combinations separated by spaces.
pub(crate) fn keys(text: &str, repeat: u8) -> Result<Value, EngineError> {
    let mut round = Vec::new();
    for text in text.split_whitespace() {
        let keys = combination(text)?;
        round.extend(keys.iter().map(|key| down(key)));
        round.extend(keys.iter().rev().map(|key| up(key)));
    }
    if round.is_empty() {
        return Err(invalid("`text` names no key"));
    }
    Ok(json!([keyboard(&vec![round; usize::from(repeat)].concat())]))
}

/// Types text, split into parts of a size which the browser handles quickly.
pub(crate) fn text(text: &str) -> Vec<Value> {
    let normal = text.replace("\r\n", "\n");
    let characters: Vec<char> = normal.chars().collect();
    characters
        .chunks(500)
        .map(|part| {
            let actions: Vec<Value> = part
                .iter()
                .map(|character| if *character == '\n' { '\u{E007}' } else { *character }.to_string())
                .flat_map(|key| [down(&key), up(&key)])
                .collect();
            json!([keyboard(&actions)])
        })
        .collect()
}

fn mouse(actions: &[Value]) -> Value {
    json!({ "type": "pointer", "id": "mouse", "parameters": { "pointerType": "mouse" }, "actions": actions })
}

#[expect(clippy::cast_possible_truncation, reason = "coordinates of a page fit into 64 bits")]
fn move_to([x, y]: [f64; 2], duration: u32) -> Value {
    json!({ "type": "pointerMove", "x": x.floor() as i64, "y": y.floor() as i64, "duration": duration })
}

pub(crate) fn click(at: [f64; 2], right: bool, count: u8, modifiers: Option<&str>) -> Result<Value, EngineError> {
    let held = modifiers.filter(|held| !held.is_empty()).map(combination).transpose()?.unwrap_or_default();
    let button = if right { 2 } else { 0 };
    let pause = json!({ "type": "pause" });
    // The keyboard and the mouse advance together, one action per tick.
    let mut pointer = vec![pause.clone(); held.len()];
    pointer.push(move_to(at, 0));
    for _ in 0..count {
        pointer.push(json!({ "type": "pointerDown", "button": button }));
        pointer.push(json!({ "type": "pointerUp", "button": button }));
    }
    if held.is_empty() {
        return Ok(json!([mouse(&pointer)]));
    }
    let mut keys: Vec<Value> = held.iter().map(|key| down(key)).collect();
    keys.extend(std::iter::repeat_n(pause, pointer.len() - held.len()));
    keys.extend(held.iter().rev().map(|key| up(key)));
    Ok(json!([keyboard(&keys), mouse(&pointer)]))
}

pub(crate) fn hover(at: [f64; 2]) -> Value {
    json!([mouse(&[move_to(at, 0)])])
}

pub(crate) fn drag(from: [f64; 2], to: [f64; 2]) -> Value {
    json!([mouse(&[
        move_to(from, 0),
        json!({ "type": "pointerDown", "button": 0 }),
        move_to(to, 150),
        json!({ "type": "pointerUp", "button": 0 }),
    ])])
}

#[expect(clippy::cast_possible_truncation, reason = "coordinates of a page fit into 64 bits")]
pub(crate) fn scroll([x, y]: [f64; 2], direction: ScrollDirection, amount: u8) -> Value {
    let distance = i32::from(amount) * 100;
    let (dx, dy) = match direction {
        ScrollDirection::Up => (0, -distance),
        ScrollDirection::Down => (0, distance),
        ScrollDirection::Left => (-distance, 0),
        ScrollDirection::Right => (distance, 0),
    };
    let action = json!({ "type": "scroll", "x": x as i64, "y": y as i64, "deltaX": dx, "deltaY": dy });
    json!([{ "type": "wheel", "id": "wheel", "actions": [action] }])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combinations_are_split_and_released_in_reverse() {
        assert_eq!(combination("ctrl++").unwrap(), ["\u{E009}", "+"]);
        assert_eq!(combination("+").unwrap(), ["+"]);
        assert_eq!(combination("F5").unwrap(), ["\u{E035}"]);
        assert!(combination("hyper+a").is_err());
        let actions = keys("ctrl+a", 1).unwrap();
        let types: Vec<_> = (0..4).map(|i| actions[0]["actions"][i]["type"].as_str().unwrap().to_owned()).collect();
        assert_eq!(types, ["keyDown", "keyDown", "keyUp", "keyUp"]);
        assert_eq!(actions[0]["actions"][3]["value"], "\u{E009}");
    }

    #[test]
    fn modifiers_enclose_the_click() {
        let actions = click([1.0, 2.0], false, 1, Some("ctrl")).unwrap();
        assert_eq!(actions[0]["actions"].as_array().unwrap().len(), 5);
        assert_eq!(actions[1]["actions"].as_array().unwrap().len(), 4);
    }
}
