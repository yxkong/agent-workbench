use super::{stream::Delta, Protocol, Query};
use serde::Serialize;
use serde_json::Value;

#[derive(Default, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    site: bool,
    request_id: Option<String>,
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
}
impl Usage {
    pub fn from_headers(h: &reqwest::header::HeaderMap) -> Self {
        let platform = h.contains_key("x-open-hubs-request-id");
        let names: &[&str] = if platform {
            &["x-open-hubs-request-id"]
        } else {
            &["x-request-id", "x-oneapi-request-id", "request-id"]
        };
        let request_id = names.iter().find_map(|k| {
            h.get(*k)?
                .to_str()
                .ok()
                .filter(|s| {
                    !s.is_empty()
                        && s.len() <= 128
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
                })
                .map(String::from)
        });
        Self {
            site: platform && request_id.is_some(),
            request_id,
            ..Self::default()
        }
    }
    pub(super) fn observe(&mut self, v: &Value) {
        let Some(u) = [&v["usage"], &v["response"]["usage"], &v["message"]["usage"]]
            .into_iter()
            .find(|x| x.is_object())
        else {
            return;
        };
        let get = |s: &str| {
            u.pointer(s)
                .and_then(Value::as_u64)
                .filter(|n| *n <= 1_000_000_000_000)
        };
        self.read = get("/input_tokens_details/cached_tokens")
            .or(get("/prompt_tokens_details/cached_tokens"))
            .or(get("/cache_read_input_tokens"))
            .or(get("/prompt_cache_hit_tokens"))
            .or(self.read);
        self.write = get("/cache_creation_input_tokens")
            .or(get("/prompt_tokens_details/cache_write_tokens"))
            .or(self.write);
        self.input = get("/input_tokens")
            .or(get("/prompt_tokens"))
            .or(self.input);
        self.output = get("/output_tokens")
            .or(get("/completion_tokens"))
            .or(self.output);
    }
    pub fn emit(mut self, q: &Query) -> Result<(), String> {
        if matches!(q.protocol, Protocol::Messages) {
            self.input = self
                .input
                .map(|n| n + self.read.unwrap_or(0) + self.write.unwrap_or(0));
        }
        if let Some(sink) = &q.sink {
            sink(Delta::Usage(self))?
        }
        Ok(())
    }
}
