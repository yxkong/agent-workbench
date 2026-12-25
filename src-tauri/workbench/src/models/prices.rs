//! Price references only. Neither connections nor inference credentials enter this command.
mod catalog;
mod network;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    io::{ErrorKind, Write},
    path::Path,
    sync::Mutex,
    time::SystemTime,
};
use tauri::Manager;
use uuid::Uuid;

const GLOBAL: &str = "https://models.dev/api.json?type=all";
const DOMESTIC: &str = "https://yysi.com/api/model-prices";
const FX: &str = "https://api.frankfurter.dev/v2/rate/USD/CNY";
const DISK: &str = "无法保存价格来源，请检查应用数据目录权限";
const STALE: &str = "来源已更改，请重新打开价格设置";
const BROKEN: &str = "来源配置损坏，请恢复预设或重新测试自定义目录";

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Debug)]
pub enum Currency {
    CNY,
    USD,
}
impl Currency {
    fn code(self) -> &'static str {
        match self {
            Self::CNY => "CNY",
            Self::USD => "USD",
        }
    }
}
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Format {
    ModelsDev,
    Yysi,
}
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Market {
    Cn,
    Global,
}
impl Market {
    fn file(self) -> &'static str {
        match self {
            Self::Cn => "price-cn-v1.json",
            Self::Global => "price-global-v1.json",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    url: String,
    format: Format,
    currency: Currency,
    origin: &'static str,
}
impl Source {
    fn models(url: String, currency: Currency, origin: &'static str) -> Self {
        Self {
            url,
            currency,
            origin,
            format: Format::ModelsDev,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Custom {
    url: String,
    currency: Currency,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    revision: Uuid,
    enabled: bool,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    custom: Option<Custom>,
}

#[derive(Serialize)]
struct Config {
    revision: String,
    enabled: bool,
    broken: bool,
    #[serde(flatten)]
    source: Source,
}
#[derive(Default)]
struct Trial {
    current: Option<Uuid>,
    receipt: Option<Tested>,
}
struct Tested {
    market: Market,
    revision: String,
    token: Uuid,
    custom: Custom,
}
#[derive(Default)]
pub struct Sources {
    domestic: Option<String>,
    // Only an opaque, single-use receipt can commit a tested address.
    tested: Mutex<Trial>,
}

impl Sources {
    pub fn with_domestic_catalog(url: &str) -> Result<Self, &'static str> {
        Ok(Self {
            domestic: Some(network::address(url, Currency::CNY)?.into()),
            ..Self::default()
        })
    }

    fn preset(&self, market: Market) -> Source {
        match market {
            Market::Global => Source::models(GLOBAL.into(), Currency::USD, "preset"),
            Market::Cn => match &self.domestic {
                Some(url) => Source::models(url.clone(), Currency::CNY, "product"),
                None => Source {
                    url: DOMESTIC.into(),
                    currency: Currency::CNY,
                    format: Format::Yysi,
                    origin: "preset",
                },
            },
        }
    }

    fn load(&self, root: &Path, market: Market) -> Config {
        let file = root.join(market.file());
        let preset = self.preset(market);
        let record = match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Config {
                    revision: "initial".into(),
                    enabled: true,
                    broken: false,
                    source: preset,
                }
            }
            Ok(m) if m.is_file() && m.len() <= 16384 => fs::read(file)
                .ok()
                .and_then(|s| serde_json::from_slice::<Record>(&s).ok()),
            _ => None,
        };
        if let Some(record) = record {
            let source = match record.custom {
                Some(c) if network::address(&c.url, c.currency).is_ok() => {
                    Some(Source::models(c.url, c.currency, "custom"))
                }
                Some(_) => None,
                None => Some(preset.clone()),
            };
            if let Some(source) = source {
                return Config {
                    revision: record.revision.to_string(),
                    enabled: record.enabled,
                    broken: false,
                    source,
                };
            }
        }
        Config {
            revision: "broken".into(),
            enabled: false,
            broken: true,
            source: preset,
        }
    }

    fn checked(&self, root: &Path, market: Market, revision: &str) -> Result<Config, &'static str> {
        let current = self.load(root, market);
        if current.revision != revision {
            return Err(STALE);
        }
        Ok(current)
    }

    fn update(
        &self,
        root: &Path,
        market: Market,
        revision: &str,
        change: Change,
    ) -> Result<Config, &'static str> {
        let mut tested = self.tested.lock().map_err(|_| DISK)?;
        let current = self.checked(root, market, revision)?;
        let (enabled, custom) = match change {
            Change::Save { token } => {
                let receipt = tested
                    .receipt
                    .as_ref()
                    .filter(|r| r.token == token && r.market == market && r.revision == revision)
                    .ok_or("请先测试当前地址和原币")?;
                (true, Some(receipt.custom.clone()))
            }
            Change::Enable { enabled } => {
                if current.broken {
                    return Err(BROKEN);
                }
                (enabled, custom_config(&current.source))
            }
            Change::Reset => (true, None),
        };
        let record = Record {
            revision: Uuid::new_v4(),
            enabled,
            custom,
        };
        fs::create_dir_all(root).map_err(|_| DISK)?;
        let mut temp = tempfile::NamedTempFile::new_in(root).map_err(|_| DISK)?;
        let bytes = serde_json::to_vec(&record).map_err(|_| DISK)?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| DISK)?;
        temp.persist(root.join(market.file())).map_err(|_| DISK)?;
        *tested = Trial::default();
        self.checked(root, market, &record.revision.to_string())
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Save { token: Uuid },
    Enable { enabled: bool },
    Reset,
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Sources,
    Test {
        market: Market,
        revision: String,
        url: Option<String>,
        currency: Option<Currency>,
    },
    Update {
        market: Market,
        revision: String,
        change: Change,
    },
    Lookup {
        market: Market,
        revision: String,
    },
    Exchange,
}

async fn download(source: &Source) -> Result<catalog::Catalog, &'static str> {
    let url = network::address(&source.url, source.currency)?;
    let data = network::get(url, network::LIMIT, source.origin).await?;
    catalog::parse(source, &data)
}

impl Sources {
    fn begin_test(&self) -> Result<Uuid, &'static str> {
        let id = Uuid::new_v4();
        *self.tested.lock().map_err(|_| DISK)? = Trial {
            current: Some(id),
            receipt: None,
        };
        Ok(id)
    }

    fn finish_test(
        &self,
        root: &Path,
        market: Market,
        revision: String,
        id: Uuid,
        source: Source,
        catalog: catalog::Catalog,
    ) -> Result<Value, &'static str> {
        let address = network::address(&source.url, source.currency)?;
        let sample = catalog.quotes.first().ok_or("目录没有有效报价")?;
        let providers = catalog
            .quotes
            .iter()
            .map(|q| &q.slug)
            .collect::<HashSet<_>>()
            .len();
        let mut tested = self.tested.lock().map_err(|_| DISK)?;
        self.checked(root, market, &revision)?;
        if tested.current != Some(id) {
            return Err(STALE);
        }
        tested.current = None;
        let token = custom_config(&source).map(|custom| {
            tested.receipt = Some(Tested {
                market,
                revision,
                token: id,
                custom,
            });
            id
        });
        Ok(json!({
            "host":address.host_str(), "providers":providers,
            "valid":catalog.quotes.len(), "skipped":catalog.skipped,
            "sample":{"provider":sample.provider, "model":sample.model, "input":sample.input, "output":sample.output},
            "token":token
        }))
    }

    async fn handle(&self, root: &Path, request: Request) -> Result<Value, &'static str> {
        match request {
            Request::Sources => {
                Ok(json!({"cn":self.load(root,Market::Cn),"global":self.load(root,Market::Global)}))
            }
            Request::Update {
                market,
                revision,
                change,
            } => Ok(json!(self.update(root, market, &revision, change)?)),
            Request::Test {
                market,
                revision,
                url,
                currency,
            } => {
                let id = self.begin_test()?;
                let config = self.checked(root, market, &revision)?;
                let source = match (url, currency) {
                    (Some(url), Some(currency)) => Source::models(url, currency, "custom"),
                    (None, None) if !config.broken => config.source,
                    _ => return Err("请确认目录地址和每百万 Token 报价币种"),
                };
                let catalog = download(&source).await?;
                self.finish_test(root, market, revision, id, source, catalog)
            }
            Request::Lookup { market, revision } => {
                let config = self.checked(root, market, &revision)?;
                if config.broken {
                    return Err(BROKEN);
                }
                if !config.enabled {
                    return Err("该来源已停用，请切换来源或手动填写");
                }
                let catalog = download(&config.source).await?;
                self.checked(root, market, &revision)?;
                let fetched = SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .map_err(|_| "系统时间不可用")?
                    .as_millis();
                Ok(
                    json!({"market":market,"revision":revision,"currency":config.source.currency,
                    "fetched":fetched,"quotes":catalog.quotes,"skipped":catalog.skipped}),
                )
            }
            Request::Exchange => {
                let url = network::address(FX, Currency::USD)?;
                catalog::exchange(&network::get(url, 4096, "preset").await?)
            }
        }
    }
}

fn custom_config(source: &Source) -> Option<Custom> {
    (source.origin == "custom").then(|| Custom {
        url: source.url.clone(),
        currency: source.currency,
    })
}

#[tauri::command]
pub async fn model_prices(
    window: tauri::Webview,
    sources: tauri::State<'_, Sources>,
    request: Request,
) -> Result<Value, String> {
    if window.label() != "workbench" {
        return Err("仅工作台可查价".into());
    }
    let root = window.path().app_local_data_dir().map_err(|_| DISK)?;
    sources.handle(&root, request).await.map_err(str::to_owned)
}
