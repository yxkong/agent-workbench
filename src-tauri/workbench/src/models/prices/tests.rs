use super::*;

fn domestic() -> Source {
    Source::models(
        "https://example.org/api.json".into(),
        Currency::CNY,
        "custom",
    )
}

#[test]
fn envelopes_have_identical_rates_and_keep_distinct_providers() {
    let api = json!({
        "first":{"id":"first","api":"https://example.org/ignored","models":{
            "m":{"id":"m","cost":{"input":2,"output":8,"cache_read":0.04,"tiers":[{}],"reasoning":3}},
            "missing":{"cost":{"output":1}}, "free":{"cost":{"input":0,"output":0,"cache_write":0}},
            "conflict":{"id":"wrong","cost":{"input":1,"output":1}},
            "bad":{"cost":{"input":1,"output":2,"cache_read":null}},
            "negative":{"cost":{"input":-1,"output":1}},
            "large":{"cost":{"input":1e10,"output":2}},
            "wrong":{"cost":{"input":1,"output":2,"currency":"USD"}},
            "currency":{"cost":{"input":1,"output":2,"currency":"EUR"}},
            "image":{"cost":{"image":1}}
        }},
        "second":{"models":{"m":{"cost":{"currency":"CNY","input":1,"output":2}}}},
        "other":{"id":"first","models":{"m":{"cost":{"input":2,"output":8}}}}
    });
    let data = catalog::parse(&domestic(), &api).unwrap();
    assert_eq!(
        data,
        catalog::parse(&domestic(), &json!({"providers":api,"models":api})).unwrap()
    );
    assert_eq!((data.quotes.len(), data.skipped), (3, 9));
    assert_eq!(data.quotes.iter().filter(|q| q.model == "m").count(), 2);
    let priced = data.quotes.iter().find(|q| q.input == 2.0).unwrap();
    assert_eq!((priced.read, priced.write), (Some(0.04), None));
    assert!(priced.conditions.contains("阶梯") && priced.conditions.contains("推理"));
    assert!(data
        .quotes
        .iter()
        .any(|q| q.input == 0. && q.write == Some(0.)));
    assert!(catalog::parse(
        &domestic(),
        &json!({"models":{"id":"m","cost":{"input":1,"output":2}}})
    )
    .unwrap_err()
    .contains("api.json"));
    assert!(catalog::parse(
        &domestic(),
        &json!({"providers":api,"second":{"models":{}}})
    )
    .is_err());
}

#[test]
fn yysi_only_explicit_cny_and_no_inferred_discount() {
    let raw = json!({"api_token_prices":[
        {"currency":"CNY","vendor_en":"A","model":"flash","checked":"2026-11-08","note_zh":"高峰，错峰半价","source_level":"official","source_url":"https://example.org/rates","input_per_1m":2,"output_per_1m":8},
        {"currency":"USD","vendor_en":"A","model":"flash","input_per_1m":1,"output_per_1m":2},
        {"vendor_en":"A","model":"flash","input_per_1m":1,"output_per_1m":2}
    ]});
    let data = catalog::parse(&Sources::default().preset(Market::Cn), &raw).unwrap();
    assert_eq!((data.quotes.len(), data.skipped), (1, 2));
    let q = &data.quotes[0];
    assert_eq!((q.input, q.output, q.read, q.write), (2., 8., None, None));
    assert_eq!(q.checked.as_deref(), Some("2026-11-08"));
    assert!(q.conditions.contains("错峰"));
    assert_eq!(q.source_level.as_deref(), Some("official"));
}

#[test]
fn fx_pair_calendar_and_positive_number() {
    let mut valid = json!({"base":"USD","quote":"CNY","date":"2024-02-29","rate":8});
    assert!(catalog::exchange(&valid).is_ok());
    for (name, bad) in [
        ("base", json!("CNY")),
        ("quote", json!("EUR")),
        ("date", json!("2025-02-29")),
        ("date", json!("2026-09-31")),
        ("rate", json!(0)),
        ("rate", json!(-1)),
        ("rate", json!("8")),
    ] {
        let old = valid[name].take();
        valid[name] = bad;
        assert!(catalog::exchange(&valid).is_err());
        valid[name] = old;
    }
}

#[test]
fn receipt_is_bound_to_revision_and_market_and_restarts_are_isolated() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let sources = Sources::with_domestic_catalog("https://example.org/market.json").unwrap();
    assert_eq!(sources.load(root, Market::Cn).source.origin, "product");
    let token = Uuid::new_v4();
    assert!(sources
        .update(root, Market::Cn, "initial", Change::Save { token })
        .is_err());
    let sample = || {
        catalog::parse(
            &domestic(),
            &json!({"provider":{"models":{"sample":{"cost":{"input":1,"output":2}}}}}),
        )
        .unwrap()
    };
    let earlier = sources.begin_test().unwrap();
    let token = sources.begin_test().unwrap();
    assert_eq!(
        sources
            .finish_test(
                root,
                Market::Cn,
                "initial".into(),
                earlier,
                domestic(),
                sample()
            )
            .unwrap_err(),
        STALE
    );
    let preview = sources
        .finish_test(
            root,
            Market::Cn,
            "initial".into(),
            token,
            domestic(),
            sample(),
        )
        .unwrap();
    assert_eq!(preview["token"], token.to_string());
    assert!(preview.get("quotes").is_none());
    assert!(sources
        .update(root, Market::Global, "initial", Change::Save { token })
        .is_err());
    let config = sources
        .update(root, Market::Cn, "initial", Change::Save { token })
        .unwrap();
    let restart = Sources::default();
    assert_eq!(restart.load(root, Market::Cn).source.url, domestic().url);
    assert_eq!(restart.load(root, Market::Global).revision, "initial");
    assert!(sources
        .update(root, Market::Cn, &config.revision, Change::Save { token })
        .is_err());
    let disabled = sources
        .update(
            root,
            Market::Cn,
            &config.revision,
            Change::Enable { enabled: false },
        )
        .unwrap();
    assert!(!disabled.enabled);
    assert_eq!(disabled.source.origin, "custom");
    assert!(sources
        .update(root, Market::Cn, &config.revision, Change::Reset)
        .is_err());
    assert_eq!(
        sources
            .update(root, Market::Cn, &disabled.revision, Change::Reset)
            .unwrap()
            .source
            .origin,
        "product"
    );
}

#[tokio::test]
async fn damaged_and_unwritable_config_do_not_trigger_network_or_erase_other_market() {
    let dir = tempfile::tempdir().unwrap();
    let sources = Sources::default();
    let root = dir.path();
    let global = sources
        .update(
            root,
            Market::Global,
            "initial",
            Change::Enable { enabled: false },
        )
        .unwrap();
    let file = root.join(Market::Cn.file());
    fs::write(&file, b"broken").unwrap();
    assert!(sources.load(root, Market::Cn).broken);
    assert_eq!(
        sources
            .handle(
                root,
                Request::Lookup {
                    market: Market::Cn,
                    revision: "broken".into()
                }
            )
            .await
            .unwrap_err(),
        BROKEN
    );
    assert!(sources
        .handle(
            root,
            Request::Lookup {
                market: Market::Global,
                revision: global.revision.clone()
            }
        )
        .await
        .is_err());
    assert!(sources
        .update(&file, Market::Cn, "broken", Change::Reset)
        .is_err());
    assert_eq!(fs::read(&file).unwrap(), b"broken");
    assert!(
        sources
            .update(root, Market::Cn, "broken", Change::Reset)
            .unwrap()
            .enabled
    );
    assert_eq!(sources.load(root, Market::Global).revision, global.revision);
    assert!(serde_json::from_value::<Request>(
        json!({"kind":"lookup","market":"cn","revision":"initial","url":"https://example.org"})
    )
    .is_err());
}

#[test]
#[ignore = "provide downloaded public samples in WORKBENCH_PUBLIC_CATALOG_DIR"]
fn public_snapshots_normalize_identically() {
    let base = std::path::PathBuf::from(std::env::var_os("WORKBENCH_PUBLIC_CATALOG_DIR").unwrap());
    let read = |name: &str| serde_json::from_slice(&fs::read(base.join(name)).unwrap()).unwrap();
    let sources = Sources::default();
    let source = sources.preset(Market::Global);
    let a = catalog::parse(&source, &read("api.json")).unwrap();
    let b = catalog::parse(&source, &read("catalog.json")).unwrap();
    assert!(a == b);
    let dir = tempfile::tempdir().unwrap();
    let market = Market::Cn;
    let url = "https://example.org/catalog.json";
    let token = sources.begin_test().unwrap();
    let result = sources
        .finish_test(
            dir.path(),
            market,
            "initial".into(),
            token,
            Source::models(url.into(), Currency::USD, "custom"),
            b,
        )
        .unwrap();
    assert_eq!(result["valid"], a.quotes.len());
    sources
        .update(dir.path(), market, "initial", Change::Save { token })
        .unwrap();
    let restart = Sources::default().load(dir.path(), market);
    assert_eq!(restart.source.currency, Currency::USD);
    assert_eq!(restart.source.url, url);
    println!("public snapshot preview, save and restart PASS");
    let cn = catalog::parse(&sources.preset(Market::Cn), &read("yysi.json")).unwrap();
    println!(
        "identical api/catalog {} quotes, CNY {} quotes",
        a.quotes.len(),
        cn.quotes.len()
    );
}
