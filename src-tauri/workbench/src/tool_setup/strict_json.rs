#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StrictJsonError(pub String);

impl std::fmt::Display for StrictJsonError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for StrictJsonError {}

pub type Result<T> = std::result::Result<T, StrictJsonError>;

fn safe_error(code: &str) -> StrictJsonError {
    StrictJsonError(code.into())
}
use serde::{
    de::{DeserializeOwned, Error, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::{Map, Number, Value};
use std::fmt;
struct Strict(Value);
impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Strict;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("strict JSON")
            }
            fn visit_bool<E: Error>(self, v: bool) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::Bool(v)))
            }
            fn visit_i64<E: Error>(self, v: i64) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::Number(v.into())))
            }
            fn visit_u64<E: Error>(self, v: u64) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::Number(v.into())))
            }
            fn visit_f64<E: Error>(self, v: f64) -> std::result::Result<Strict, E> {
                Number::from_f64(v)
                    .map(|n| Strict(Value::Number(n)))
                    .ok_or_else(|| E::custom("invalid number"))
            }
            fn visit_str<E: Error>(self, v: &str) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::String(v.into())))
            }
            fn visit_string<E: Error>(self, v: String) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::String(v)))
            }
            fn visit_unit<E: Error>(self) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::Null))
            }
            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut a: A,
            ) -> std::result::Result<Strict, A::Error> {
                let mut v = vec![];
                while let Some(Strict(x)) = a.next_element()? {
                    v.push(x)
                }
                Ok(Strict(Value::Array(v)))
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut a: A,
            ) -> std::result::Result<Strict, A::Error> {
                let mut map = Map::new();
                while let Some((k, Strict(v))) = a.next_entry::<String, Strict>()? {
                    if map.contains_key(&k) {
                        return Err(A::Error::custom("duplicate key"));
                    };
                    map.insert(k, v);
                }
                Ok(Strict(Value::Object(map)))
            }
        }
        d.deserialize_any(V)
    }
}
fn depth(v: &Value, n: usize) -> bool {
    n <= 32
        && match v {
            Value::Object(m) => m.values().all(|v| depth(v, n + 1)),
            Value::Array(a) => a.iter().all(|v| depth(v, n + 1)),
            _ => true,
        }
}
pub fn parse<T: DeserializeOwned>(raw: &[u8]) -> Result<T> {
    let mut d = serde_json::Deserializer::from_slice(raw);
    let Strict(v) = Strict::deserialize(&mut d).map_err(|_| safe_error("JSON_INVALID"))?;
    d.end().map_err(|_| safe_error("JSON_INVALID"))?;
    if !depth(&v, 0) {
        return Err(safe_error("JSON_TOO_DEEP"));
    };
    serde_json::from_value(v).map_err(|_| safe_error("JSON_INVALID"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_duplicate_keys_and_excess_depth() {
        let duplicate: super::Result<serde_json::Value> = super::parse(b"{\"a\":1,\"a\":2}");
        assert!(duplicate.is_err());
        let deep = format!("{}{}", "[".repeat(35), "]".repeat(35));
        assert!(super::parse::<serde_json::Value>(deep.as_bytes()).is_err());
        let ok: serde_json::Value = super::parse(b"{\"a\":[1,true,\"x\"]}").unwrap();
        assert_eq!(ok["a"][0], 1);
    }
}
