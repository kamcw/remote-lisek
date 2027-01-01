//! Conversion of values returned by scripts.

use serde_json::{Map, Value, json};

/// Converts a serialized value of BiDi to ordinary JSON.
pub(crate) fn to_json(remote: &Value) -> Value {
    let kind = remote.get("type").and_then(Value::as_str).unwrap_or("undefined");
    let value = remote.get("value");
    match (kind, value) {
        ("null", _) => Value::Null,
        ("string" | "boolean" | "number" | "bigint" | "date", Some(value)) => value.clone(),
        ("array" | "set" | "nodelist" | "htmlcollection", Some(Value::Array(items))) => {
            items.iter().map(to_json).collect()
        }
        ("object" | "map", Some(Value::Array(pairs))) => {
            let entries = pairs.iter().filter_map(|pair| {
                let key = match pair.get(0)? {
                    Value::String(key) => key.clone(),
                    key => to_json(key).to_string(),
                };
                Some((key, to_json(pair.get(1)?)))
            });
            Value::Object(entries.collect::<Map<_, _>>())
        }
        ("regexp", Some(value)) => {
            let part = |name| value.get(name).and_then(Value::as_str).unwrap_or_default();
            json!(format!("/{}/{}", part("pattern"), part("flags")))
        }
        ("node", Some(value)) => {
            json!(format!("<{}>", value.get("localName").and_then(Value::as_str).unwrap_or("node")))
        }
        (kind, _) => json!(format!("[{kind}]")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_values_are_converted() {
        let remote = json!({"type": "object", "value": [
            ["a", {"type": "array", "value": [{"type": "number", "value": 1}, {"type": "null"}]}],
            ["f", {"type": "function"}],
        ]});
        assert_eq!(to_json(&remote), json!({"a": [1, null], "f": "[function]"}));
    }
}
