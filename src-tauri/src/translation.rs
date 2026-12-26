//! Local translation. Downloads are confined to an explicit Prepare command.
//! Article text never reaches the download client or a remote translation API.
mod native;
mod packs;

use crate::{database, database_generation, AppState};
use packs::{Pack, Progress, PACKS};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{atomic::Ordering, Mutex},
};
use tauri::{Emitter, State, WebviewWindow};
use tokio::sync::watch;

#[derive(Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
enum Action {
    Languages,
    Detect,
    Status,
    Prepare,
    Translate,
    Cancel,
    Remove,
    Lookup,
    Clear,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    action: Action,
    #[serde(default)]
    source: String,
    #[serde(default)]
    target: String,
    #[serde(default)]
    texts: Vec<String>,
    #[serde(default, skip_serializing)]
    article_ids: Vec<i64>,
    #[serde(default)]
    allow_download: bool,
    #[serde(default)]
    job: String,
}

impl Request {
    fn validate(&self) -> Result<(), String> {
        let valid_language = |s: &str| {
            !s.is_empty()
                && s.len() <= 48
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        };
        if matches!(
            self.action,
            Action::Translate | Action::Prepare | Action::Lookup | Action::Status | Action::Remove
        ) && (!valid_language(&self.source) || !valid_language(&self.target))
        {
            return Err("Choose a source and reading language.".into());
        }
        if self.job.len() > 80 || self.source.len() > 48 || self.target.len() > 48 {
            return Err("Invalid translation request.".into());
        }
        if matches!(self.action, Action::Translate | Action::Lookup)
            && (self.article_ids.len() != self.texts.len()
                || self.article_ids.iter().any(|id| *id <= 0))
        {
            return Err("Each translation needs a library article.".into());
        }
        let limit = if self.action == Action::Lookup {
            512
        } else {
            64
        };
        if self.texts.len() > limit
            || self.texts.iter().any(|s| s.len() > 16_384)
            || self.texts.iter().map(String::len).sum::<usize>() > 1_048_576
        {
            return Err("This translation batch is too large.".into());
        }
        if matches!(
            self.action,
            Action::Translate | Action::Detect | Action::Lookup
        ) && self.texts.is_empty()
        {
            return Err("No text to translate.".into());
        }
        Ok(())
    }
}

#[derive(Debug, Serialize)]
struct Error {
    code: &'static str,
    error: String,
}
type Result<T, E = Error> = std::result::Result<T, E>;
type Stop = watch::Receiver<bool>;

impl Error {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            error: message.into(),
        }
    }
    fn cancelled() -> Self {
        Self::new("cancelled", "Translation cancelled.")
    }
    fn missing() -> Self {
        Self::new(
            "download",
            "Download this language pack to translate offline.",
        )
    }
}
fn check(stop: &Stop) -> Result<()> {
    if *stop.borrow() {
        Err(Error::cancelled())
    } else {
        Ok(())
    }
}

// Only two directions are offered. Use the writing system as a hint, ignore
// incidental CJK words in English posts, and abstain on Japanese kana.
fn identify(text: &str) -> &'static str {
    let (mut han, mut hangul, mut kana, mut other) = (0, 0, 0, 0);
    for c in text.chars() {
        match c as u32 {
            0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff | 0x20000..=0x323af => han += 1,
            0x1100..=0x11ff | 0x3130..=0x318f | 0xac00..=0xd7af => hangul += 1,
            0x3040..=0x30ff | 0xff66..=0xff9f => kana += 1,
            _ if c.is_alphabetic() => other += 1,
            _ => {}
        }
    }
    if hangul >= 2 && hangul * 4 >= han + other && hangul > kana {
        "ko"
    } else if han >= 2 && han * 4 >= other && han > kana * 12 && han > hangul * 3 {
        "zh-Hans"
    } else {
        ""
    }
}

pub(crate) struct Translator {
    root: PathBuf,
    worker: native::Worker,
    jobs: Mutex<HashMap<String, watch::Sender<bool>>>,
    gate: tokio::sync::Mutex<()>,
}

struct Registration<'a> {
    owner: &'a Translator,
    job: &'a str,
}
impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.owner.jobs.lock() {
            jobs.remove(self.job);
        }
    }
}

impl Translator {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            worker: Default::default(),
            jobs: Mutex::new(HashMap::new()),
            gate: Default::default(),
        }
    }
    fn register<'a>(&'a self, job: &'a str) -> Result<(Registration<'a>, Stop)> {
        let (signal, stop) = watch::channel(false);
        let mut jobs = self
            .jobs
            .lock()
            .map_err(|_| Error::new("busy", "Translation is busy."))?;
        if job.is_empty() || jobs.contains_key(job) {
            return Err(Error::new("invalid", "Please restart this translation."));
        }
        jobs.insert(job.to_owned(), signal);
        Ok((Registration { owner: self, job }, stop))
    }

    async fn handle(&self, request: &Request, emit: impl Fn(Progress<'_>)) -> Result<Value> {
        use Action::*;
        match request.action {
            Languages => {
                return Ok(
                    json!({"languages":PACKS.iter().map(|p|json!({"code":p.code,"name":p.name,"bytes":p.bytes})).collect::<Vec<_>>()}),
                )
            }
            Detect => {
                let sources: Vec<_> = request.texts.iter().map(|t| identify(t)).collect();
                return Ok(json!({"source":sources.first(),"sources":sources}));
            }
            Cancel => {
                if let Ok(jobs) = self.jobs.lock() {
                    if let Some(signal) = jobs.get(&request.job) {
                        let _ = signal.send(true);
                    }
                }
                return Ok(json!({}));
            }
            _ => {}
        }
        let Some(pack) = Pack::find(&request.source, &request.target) else {
            if request.action == Status {
                return Ok(json!({"status":"unsupported"}));
            }
            return Err(Error::new(
                "unsupported",
                "Choose Chinese or Korean to translate into English.",
            ));
        };
        if request.action == Status {
            return Ok(
                json!({"status":if pack.installed(&self.root){"installed"}else{"supported"}}),
            );
        }
        let (_registration, mut stop) = self.register(&request.job)?;
        let _guard = tokio::select! {
            _=stop.changed()=>return Err(Error::cancelled()),
            guard=self.gate.lock()=>guard,
        };
        check(&stop)?;
        match request.action {
            Prepare => {
                if !request.allow_download {
                    return Err(Error::missing());
                }
                if !pack.installed(&self.root) {
                    pack.download(&self.root, &request.job, stop, emit).await?;
                }
                Ok(json!({"status":"installed"}))
            }
            Remove => {
                self.worker
                    .run(&self.root, pack, vec![], stop.clone())
                    .await?;
                check(&stop)?;
                let root = self.root.clone();
                tauri::async_runtime::spawn_blocking(move || pack.remove(&root))
                    .await
                    .map_err(|_| Error::new("storage", "Couldn’t remove the language pack."))??;
                Ok(json!({"status":"supported"}))
            }
            Translate => {
                if !pack.installed(&self.root) {
                    return Err(Error::missing());
                }
                let texts = self
                    .worker
                    .run(&self.root, pack, request.texts.clone(), stop.clone())
                    .await?;
                check(&stop)?;
                Ok(json!({"texts":texts}))
            }
            _ => Err(Error::new("invalid", "Unknown translation request.")),
        }
    }
}

#[tauri::command]
pub(crate) async fn local_translation(
    window: WebviewWindow,
    state: State<'_, AppState>,
    request: Request,
) -> Result<Value, String> {
    request.validate()?;
    let generation = state.generation.load(Ordering::Acquire);
    let epoch = state.translation_epoch.clone();
    let started = epoch.load(Ordering::Acquire);
    if request.action == Action::Clear {
        database(&state, move |store| {
            epoch.fetch_add(1, Ordering::AcqRel);
            store.clear_translations()
        })
        .await?;
        return Ok(json!({}));
    }
    if request.action == Action::Lookup {
        let items: Vec<_> = request.article_ids.into_iter().zip(request.texts).collect();
        let values = database_generation(&state, generation, move |store| {
            store.cached_translations(&request.source, &request.target, &items)
        })
        .await?;
        return Ok(json!({"texts":values}));
    }
    let response = match state
        .translator
        .handle(&request, |progress| {
            let _ = window.emit("translation-download", progress);
        })
        .await
    {
        Ok(response) => response,
        Err(error) => return Ok(json!(error)),
    };
    if request.action == Action::Translate {
        let results = response["texts"]
            .as_array()
            .filter(|values| values.len() == request.texts.len())
            .ok_or("The model returned an incomplete batch.")?;
        let mut entries = Vec::with_capacity(results.len());
        for ((id, original), translated) in request
            .article_ids
            .into_iter()
            .zip(request.texts)
            .zip(results)
        {
            let translated = translated
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("The model returned an empty translation.")?;
            entries.push((id, original, translated.to_owned()));
        }
        database_generation(&state, generation, move |store| {
            if started == epoch.load(Ordering::Acquire) {
                store.cache_translations(&request.source, &request.target, &entries)?;
            }
            Ok(())
        })
        .await?;
    }
    Ok(response)
}

#[cfg(test)]
mod tests;
