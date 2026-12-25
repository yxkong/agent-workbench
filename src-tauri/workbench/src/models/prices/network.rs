//! Fetch public, credential-free JSON. The URL, Host and TLS identity stay the same
//! when we pin the resolver to the complete set of validated addresses.
use super::Currency;
use reqwest::{header, Client, Url};
use serde_json::Value;
use std::{
    io::Read,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

pub(super) const LIMIT: usize = 24 * 1024 * 1024;
const ADDRESS: &str = "请使用公开 HTTPS 地址，不带凭据、片段或 type=all 以外的参数";
const PRIVATE: &str = "价格来源必须解析到公网地址";
const FAILED: &str = "无法读取价格数据，请检查网络或手动填写";
const TOO_LARGE: &str = "目录超出大小限制";
const TIMEOUT: &str = "请求超时，请重试或手动填写";

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => !matches!(
            ip.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(ip) => {
            // Global unicast only. Exclude special assignments, tunnels and documentation.
            let [a, b, ..] = ip.segments();
            (0x2000..=0x3fff).contains(&a)
                && !matches!(
                    (a, b),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

pub(super) fn address(raw: &str, currency: Currency) -> Result<Url, &'static str> {
    if raw.len() > 2048
        || !raw
            .get(..8)
            .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
        || raw.contains(['@', '#', '\\'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(ADDRESS);
    }
    let url = Url::parse(raw).map_err(|_| ADDRESS)?;
    let host = url.host_str().ok_or(ADDRESS)?.trim_end_matches('.');
    if !url.username().is_empty()
        || url.password().is_some()
        || host.is_empty()
        || url.port() == Some(0)
        || !matches!(url.query(), None | Some("type=all"))
    {
        return Err(ADDRESS);
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .is_ok_and(|ip| !public(ip))
    {
        return Err(PRIVATE);
    }
    if (host == "models.dev" || host.ends_with(".models.dev")) && currency != Currency::USD {
        return Err("Models.dev 官方报价只能使用 USD");
    }
    Ok(url)
}

fn client(host: &str, addresses: &[SocketAddr]) -> Result<Client, &'static str> {
    if addresses.is_empty() || !addresses.iter().all(|a| public(a.ip())) {
        return Err(PRIVATE);
    }
    builder()
        .resolve_to_addrs(host, addresses)
        .build()
        .map_err(|_| FAILED)
}

fn builder() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("AgentWorkbench/1.0")
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
}

async fn read(mut response: reqwest::Response, limit: usize) -> Result<Value, &'static str> {
    if response.status().is_redirection() {
        return Err("不支持跳转，请填写最终目录地址");
    }
    if !response.status().is_success() {
        return Err(FAILED);
    }
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(TOO_LARGE);
    }
    let gzip = match response.headers().get(header::CONTENT_ENCODING) {
        None => false,
        Some(v) if v == "identity" => false,
        Some(v) if v == "gzip" => true,
        _ => return Err("不支持该压缩格式"),
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
        if chunk.len() > limit - bytes.len() {
            return Err(TOO_LARGE);
        }
        bytes.extend_from_slice(&chunk);
    }
    if gzip {
        let mut plain = Vec::new();
        flate2::read::MultiGzDecoder::new(&bytes[..])
            .take(limit as u64 + 1)
            .read_to_end(&mut plain)
            .map_err(|_| FAILED)?;
        if plain.len() > limit {
            return Err(TOO_LARGE);
        }
        bytes = plain;
    }
    serde_json::from_slice(&bytes).map_err(|_| "响应不是有效的 JSON")
}

pub(super) async fn get(url: Url, limit: usize, origin: &str) -> Result<Value, &'static str> {
    tokio::time::timeout(Duration::from_secs(45), async {
        // Only immutable application endpoints use the system resolver. User and
        // product overrides must pass IP checks even if their URL equals a preset.
        let http = if origin == "preset"
            && matches!(url.as_str(), super::GLOBAL | super::DOMESTIC | super::FX)
        {
            builder().build().map_err(|_| FAILED)?
        } else {
            let host = url.host_str().ok_or(ADDRESS)?;
            let addrs = tokio::net::lookup_host((
                host.trim_matches(['[', ']']),
                url.port_or_known_default().ok_or(ADDRESS)?,
            ))
            .await
            .map_err(|_| FAILED)?
            .collect::<Vec<_>>();
            client(host, &addrs)?
        };
        let response = http
            .get(url)
            .header(header::ACCEPT_ENCODING, "gzip")
            .send()
            .await
            .map_err(|e| if e.is_timeout() { TIMEOUT } else { FAILED })?;
        read(response, limit).await
    })
    .await
    .map_err(|_| TIMEOUT)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn only_public_https_and_fixed_query() {
        for raw in [
            "http://example.org",
            "https://example.org#section",
            concat!("https://name", ":x@", "example.org/path"),
            "https://example.org/?key=value",
            "https://example.org/?type=all&next=1",
            "https://localhost",
            "https://127.0.0.1",
            "https://198.18.0.1",
            "https://0x7f000001",
            "https://10.0.0.1",
            "https://169.254.1.1",
            "https://192.168.0.2",
            "https://172.21.1.1",
            "https://[::1]",
            "https://[::ffff:127.0.0.1]",
            "https://[fc00::1]",
            "https://[fe80::1]",
            "https://[2001:db8::2]",
            "https://models.dev./api.json",
        ] {
            assert!(address(raw, Currency::CNY).is_err(), "{raw}");
        }
        assert!(address("https://models.dev/catalog.json?type=all", Currency::USD).is_ok());
        assert!(client(
            "example.org",
            &[
                "1.1.1.1:443".parse().unwrap(),
                "10.0.0.1:443".parse().unwrap()
            ]
        )
        .is_err());
        assert!(client("example.org", &[]).is_err());
    }

    #[tokio::test]
    async fn no_redirects_and_two_independent_byte_limits() {
        use axum::http::Response;
        let reply = |status, encoding: &str, bytes: Vec<u8>| {
            reqwest::Response::from(
                Response::builder()
                    .status(status)
                    .header("content-encoding", encoding)
                    .body(bytes)
                    .unwrap(),
            )
        };
        assert!(read(reply(302, "identity", b"{}".to_vec()), 16)
            .await
            .unwrap_err()
            .contains("跳转"));
        assert_eq!(
            read(reply(200, "identity", vec![0; 65]), 64)
                .await
                .unwrap_err(),
            TOO_LARGE
        );
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(&[b' '; 1000]).unwrap();
        enc.write_all(b"{}").unwrap();
        let bytes = enc.finish().unwrap();
        assert!(bytes.len() < 64);
        assert_eq!(
            read(reply(200, "gzip", bytes.clone()), 64)
                .await
                .unwrap_err(),
            TOO_LARGE
        );
        assert_eq!(
            read(reply(200, "gzip", bytes), 1002).await.unwrap(),
            serde_json::json!({})
        );
    }
}
