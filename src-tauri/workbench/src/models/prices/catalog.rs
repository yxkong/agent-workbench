use super::{Currency, Format, Source};
use serde::Serialize;
use serde_json::{json, Map, Value};

#[derive(Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct Quote {
    pub provider: String,
    pub slug: String,
    pub model: String,
    pub input: f64,
    pub output: f64,
    pub read: Option<f64>,
    pub write: Option<f64>,
    pub conditions: String,
    pub checked: Option<String>,
    pub source_url: Option<String>,
    pub source_level: Option<String>,
}

#[derive(Default, PartialEq, Debug)]
pub(super) struct Catalog {
    pub quotes: Vec<Quote>,
    pub skipped: usize,
}

fn text(s: &str, max: usize) -> Option<&str> {
    (!s.trim().is_empty() && s.len() <= max && !s.chars().any(char::is_control)).then_some(s)
}

fn field(v: &Value) -> Option<String> {
    text(v.as_str()?, 512).map(str::to_owned)
}

fn date(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    if s.len() != 10
        || !s.is_ascii()
        || !s.bytes().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
    {
        return None;
    }
    let year = s[..4].parse::<u32>().ok()?;
    let day = s[8..].parse::<u32>().ok()?;
    let max = match &s[5..7] {
        "02" if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        "02" => 28,
        "04" | "06" | "09" | "11" => 30,
        "01" | "03" | "05" | "07" | "08" | "10" | "12" => 31,
        _ => return None,
    };
    (year > 0 && (1..=max).contains(&day)).then(|| s.to_owned())
}

pub(super) fn exchange(v: &Value) -> Result<Value, &'static str> {
    if v["base"] == "USD" && v["quote"] == "CNY" {
        if let (Some(date), Some(rate)) = (
            date(&v["date"]),
            v["rate"].as_f64().filter(|r| r.is_finite() && *r > 0.0),
        ) {
            return Ok(json!({"date":date,"rate":rate}));
        }
    }
    Err("汇率币对、日期或数值无效，请手动填写")
}

fn price(v: &Value) -> Option<f64> {
    v.as_f64()
        .filter(|n| n.is_finite() && (0.0..=1e9).contains(n))
}

fn optional_price(cost: &Value, key: &str) -> Option<Option<f64>> {
    match cost.get(key) {
        Some(v) => price(v).map(Some),
        None => Some(None),
    }
}

fn mapped(id: &str, value: &Value) -> bool {
    value.get("id").is_none_or(|v| v == id)
}

fn model_quote(
    slug: &str,
    p: &Value,
    id: &str,
    model: &Value,
    currency: Currency,
) -> Option<Quote> {
    let cost = &model["cost"];
    if !mapped(slug, p)
        || !mapped(id, model)
        || cost.get("currency").is_some_and(|c| c != currency.code())
    {
        return None;
    }
    let mut labels = vec![];
    if cost.get("tiers").is_some()
        || cost
            .as_object()?
            .keys()
            .any(|k| k.starts_with("context_over_"))
    {
        labels.push("有阶梯或长上下文价，仅按基础价估算");
    }
    if cost.get("reasoning").is_some() {
        labels.push("不含独立推理费");
    }
    if cost.get("input_audio").is_some() || cost.get("output_audio").is_some() {
        labels.push("不含音频费用");
    }
    if cost.get("time_slots").is_some() || cost.get("peak").is_some() {
        labels.push("有时段价，仅按基础价估算");
    }
    for key in ["conditions", "note", "tier", "channel"] {
        if let Some(s) = cost[key].as_str().and_then(|s| text(s, 512)) {
            labels.push(s);
        }
    }
    Some(Quote {
        provider: text(p["name"].as_str().unwrap_or(slug), 128)?.into(),
        slug: text(slug, 128)?.into(),
        model: text(id, 256)?.into(),
        input: price(&cost["input"])?,
        output: price(&cost["output"])?,
        read: optional_price(cost, "cache_read")?,
        write: optional_price(cost, "cache_write")?,
        conditions: labels.join(" · "),
        checked: date(&cost["checked"]).or_else(|| date(&model["checked"])),
        source_url: None,
        source_level: None,
    })
}

fn yysi(row: &Value) -> Option<Quote> {
    if row["currency"] != "CNY" {
        return None;
    }
    let vendor = text(row["vendor_en"].as_str()?, 128)?;
    Some(Quote {
        provider: vendor.into(),
        slug: vendor.into(),
        model: text(row["model"].as_str()?, 256)?.into(),
        input: price(&row["input_per_1m"])?,
        output: price(&row["output_per_1m"])?,
        read: None,
        write: None,
        conditions: field(&row["note_zh"])
            .or_else(|| field(&row["note_en"]))
            .unwrap_or_default(),
        checked: date(&row["checked"]),
        source_url: field(&row["source_url"])
            .filter(|s| s.starts_with("https://") && !s.contains(['@', '?', '#'])),
        source_level: field(&row["source_level"]),
    })
}

fn providers(data: &Value) -> Result<&Map<String, Value>, &'static str> {
    const HINT: &str = "请使用包含供应商报价的 api.json 或 catalog.json，不能使用独立模型元数据";
    let root = data.as_object().ok_or(HINT)?;
    if let Some(embedded) = root.get("providers") {
        if root
            .iter()
            .any(|(k, v)| k != "providers" && v.get("models").is_some_and(Value::is_object))
        {
            return Err("目录同时包含两种供应商结构，请只保留一种");
        }
        return embedded.as_object().ok_or(HINT);
    }
    if !root.values().any(|v| v["models"].is_object()) {
        return Err(HINT);
    }
    Ok(root)
}

pub(super) fn parse(source: &Source, data: &Value) -> Result<Catalog, &'static str> {
    let mut catalog = Catalog::default();
    let mut add = |q: Option<Quote>| match q {
        Some(q) => catalog.quotes.push(q),
        None => catalog.skipped += 1,
    };
    match source.format {
        Format::Yysi => {
            for row in data["api_token_prices"]
                .as_array()
                .ok_or("人民币目录格式无效")?
            {
                add(yysi(row));
            }
        }
        Format::ModelsDev => {
            for (slug, p) in providers(data)? {
                let Some(models) = p["models"].as_object() else {
                    continue;
                };
                for (id, model) in models {
                    add(model_quote(slug, p, id, model, source.currency));
                }
            }
        }
    }
    if catalog.quotes.is_empty() {
        return Err("目录没有有效的 Token 单价，请核对币种和格式或手动填写");
    }
    Ok(catalog)
}
