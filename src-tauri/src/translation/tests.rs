use super::*;
use std::fs;

fn request(action: &str, source: &str) -> Request {
    serde_json::from_value(json!({
        "action":action,"source":source,"target":"en","job":"test",
        "texts":["这是一个测试。"],"articleIds":[1]
    }))
    .unwrap()
}

#[test]
fn detect_likely_source_without_a_download() {
    for (text, code) in [
        (
            "科技爱好者周刊（第 424 期）：Awesome 仓库不再 awesome",
            "zh-Hans",
        ),
        ("中文技術文章", "zh-Hans"),
        ("오늘은 한강을 따라 산책합니다.", "ko"),
        ("次の記事を日本語で読みます。", ""),
        ("An English-language post mentioning 上海 and Seoul", ""),
        ("https://example.com 1234", ""),
    ] {
        assert_eq!(identify(text), code);
    }
}

#[test]
fn catalog_limits_sources_targets_and_paths() {
    assert_eq!(PACKS.len(), 2);
    assert!(Pack::find("ko", "en").is_some());
    assert!(Pack::find("zh-Hans", "en").is_some());
    assert!(Pack::find("ko", "zh-Hans").is_none());
    assert!(Pack::find("../../x", "en").is_none());
    let mut input = request("translate", "ko");
    input.article_ids.clear();
    assert!(input.validate().is_err());
    input.article_ids.push(3);
    input.texts[0] = "a".repeat(16385);
    assert!(input.validate().is_err());
    assert!(request("prepare", "../../file").validate().is_err());
}

#[tokio::test]
async fn missing_packs_never_download_implicitly() {
    let temp = tempfile::tempdir().unwrap();
    let service = Translator::new(temp.path().join("models"));
    for action in ["languages", "status", "detect", "translate", "prepare"] {
        let mut r = request(action, "zh-Hans");
        // Translate is always offline, even with a stale client preference.
        r.allow_download = action == "translate";
        let out = service.handle(&r, |_| panic!("unexpected download")).await;
        match action {
            "languages" => assert_eq!(out.unwrap()["languages"].as_array().unwrap().len(), 2),
            "status" => assert_eq!(out.unwrap()["status"], "supported"),
            "detect" => assert_eq!(out.unwrap()["source"], "zh-Hans"),
            _ => assert_eq!(out.unwrap_err().code, "download"),
        }
    }
    assert!(!service.root.exists());
}

#[tokio::test]
async fn cancellation_releases_queued_work_and_preserves_the_other_job() {
    let temp = tempfile::tempdir().unwrap();
    let service = Translator::new(temp.path().join("models"));
    let (_active, first) = service.register("active").unwrap();
    let (second, stop) = service.register("test").unwrap();
    assert!(service.register("test").is_err());
    service
        .handle(&request("cancel", "ko"), |_| {})
        .await
        .unwrap();
    assert!(check(&first).is_ok());
    assert_eq!(check(&stop).unwrap_err().code, "cancelled");
    drop(second);
    assert!(service.register("test").is_ok());
}

#[tokio::test]
#[ignore = "Downloads approximately 193 MB from Still’s public GitHub release"]
async fn github_packs_and_real_offline_inference() {
    // Optional reusable output is restricted to the project's ignored test
    // directory. With no output requested, the packs disappear after the test.
    let temp = tempfile::tempdir().unwrap();
    let keep = std::env::var_os("STILL_KEEP_TEST_PACKS").is_some();
    let root = if keep {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../artifacts/translation-packs-live/Translation Models")
    } else {
        temp.path().join("models")
    };
    let service = Translator::new(root);
    for (code, inputs, expected) in [
        (
            "zh-Hans",
            [
                "这里记录每周值得分享的科技内容，周五发布。",
                "今天的天气很好。",
            ],
            &["friday", "weekly"][..],
        ),
        (
            "ko",
            ["오늘은 한강을 따라 산책합니다.", "오늘 날씨가 좋습니다."],
            &["walk", "stroll", "river", "hangang"][..],
        ),
    ] {
        let pack = Pack::find(code, "en").unwrap();
        let mut prepare = request("prepare", code);
        prepare.allow_download = true;
        let progress = Mutex::new(0);
        let was_installed = pack.installed(&service.root);
        let status = service
            .handle(&prepare, |event| {
                let mut previous = progress.lock().unwrap();
                assert!(*previous <= event.received && event.received <= pack.bytes);
                *previous = event.received;
            })
            .await
            .unwrap();
        assert_eq!(status["status"], "installed");
        if !was_installed {
            assert_eq!(*progress.lock().unwrap(), pack.bytes);
        }
        assert!(!pack.path(&service.root).join("stanza").exists());
        let mut translate = request("translate", code);
        translate.texts = inputs.iter().map(|s| s.to_string()).collect();
        translate.article_ids = vec![1, 1];
        translate.validate().unwrap();
        let result = service
            .handle(&translate, |_| panic!("unexpected network operation"))
            .await
            .unwrap();
        eprintln!("{code} → English {}", result["texts"]);
        assert_eq!(result["texts"].as_array().unwrap().len(), 2);
        let first = result["texts"][0].as_str().unwrap().to_lowercase();
        assert!(expected.iter().any(|word| first.contains(word)));
        let second = result["texts"][1].as_str().unwrap().to_lowercase();
        assert!(["nice", "weather", "good", "fine", "sunny", "beautiful"]
            .iter()
            .any(|word| second.contains(word)));
    }

    // Exercise removal of a loaded model and failure on the next cold load.
    // Preserve reusable release fixtures by testing only disposable copies.
    let scratch = Translator::new(temp.path().join("damage-test"));
    let catalog: Value = serde_json::from_str(include_str!("packs.json")).unwrap();
    for entry in catalog.as_array().unwrap() {
        let pack = Pack::find(entry["code"].as_str().unwrap(), "en").unwrap();
        let dest = pack.path(&scratch.root);
        fs::create_dir_all(dest.join("model")).unwrap();
        for member in entry["files"].as_array().unwrap() {
            let path = member["path"].as_str().unwrap();
            fs::copy(pack.path(&service.root).join(path), dest.join(path)).unwrap();
        }
    }
    let chinese = Pack::find("zh-Hans", "en").unwrap();
    let korean = Pack::find("ko", "en").unwrap();
    scratch
        .handle(&request("translate", "zh-Hans"), |_| {})
        .await
        .unwrap();
    scratch
        .handle(&request("remove", "zh-Hans"), |_| {})
        .await
        .unwrap();
    assert!(!chinese.path(&scratch.root).exists());
    assert!(korean.installed(&scratch.root));
    let model = korean.path(&scratch.root).join("sentencepiece.model");
    let mut damaged = fs::read(&model).unwrap();
    damaged[0] ^= 1;
    fs::write(&model, damaged).unwrap();
    let error = scratch
        .handle(&request("translate", "ko"), |_| {})
        .await
        .unwrap_err();
    assert_eq!(error.code, "damaged");
    scratch
        .handle(&request("remove", "ko"), |_| {})
        .await
        .unwrap();
    assert!(!korean.path(&scratch.root).exists());
}
