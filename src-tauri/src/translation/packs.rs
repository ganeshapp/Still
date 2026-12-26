//! The embedded catalog is the trust boundary. Never unpack paths supplied by
//! a feed, the WebView, an archive or a remote release manifest.
use super::{check, Error, Result, Stop};
use reqwest::{redirect::Policy, Client};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{Duration, Instant},
};
use tokio::io::AsyncWriteExt;

const RELEASE: &str = "https://github.com/ganeshapp/still-models/releases/download/models-v1";
pub(super) static PACKS: LazyLock<Vec<Pack>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("packs.json")).expect("invalid built-in model catalog")
});

#[derive(Deserialize)]
pub(super) struct Pack {
    pub code: String,
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    archive: String,
    prefix: String,
    files: Vec<Member>,
}
#[derive(Deserialize)]
struct Member {
    path: String,
    bytes: u64,
    sha256: String,
}

#[derive(Serialize, Clone)]
pub(super) struct Progress<'a> {
    pub job: &'a str,
    pub source: &'a str,
    pub received: u64,
    pub total: u64,
    pub phase: &'static str,
}

fn storage(error: io::Error) -> Error {
    Error::new(
        "storage",
        format!("Couldn’t save the language pack. {error}"),
    )
}
fn damaged() -> Error {
    Error::new(
        "damaged",
        "The language pack failed verification. Please download it again.",
    )
}
fn connection(_: reqwest::Error) -> Error {
    Error::new(
        "network",
        "Couldn’t download the language pack from GitHub. Check your connection and retry.",
    )
}
fn safe_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|info| info.is_dir())
}
fn create_root(root: &Path) -> Result<()> {
    fs::create_dir_all(root).map_err(storage)?;
    if !safe_dir(root) {
        return Err(Error::new(
            "storage",
            "The language pack folder is unavailable.",
        ));
    }
    Ok(())
}

impl Pack {
    pub fn find(source: &str, target: &str) -> Option<&'static Self> {
        let source = match source {
            "zh" | "zh-Hant" => "zh-Hans",
            _ => source,
        };
        PACKS.iter().find(|p| target == "en" && source == p.code)
    }

    pub fn path(&self, root: &Path) -> PathBuf {
        root.join(self.archive.trim_end_matches(".argosmodel"))
    }
    pub fn installed(&self, root: &Path) -> bool {
        let dir = self.path(root);
        safe_dir(root)
            && safe_dir(&dir)
            && safe_dir(&dir.join("model"))
            && self.files.iter().all(|member| {
                fs::symlink_metadata(dir.join(&member.path))
                    .is_ok_and(|meta| meta.is_file() && meta.len() == member.bytes)
            })
    }

    pub fn verify(&self, root: &Path, stop: &Stop) -> Result<()> {
        if !self.installed(root) {
            return Err(damaged());
        }
        for member in &self.files {
            check(stop)?;
            let mut file = File::open(self.path(root).join(&member.path)).map_err(|_| damaged())?;
            let mut digest = Sha256::new();
            io::copy(&mut file, &mut digest).map_err(|_| damaged())?;
            if format!("{:x}", digest.finalize()) != member.sha256 {
                return Err(damaged());
            }
        }
        Ok(())
    }

    pub fn remove(&self, root: &Path) -> Result<()> {
        if !root.exists() {
            return Ok(());
        }
        if !safe_dir(root) {
            return Err(damaged());
        }
        let dir = self.path(root);
        if !dir.try_exists().map_err(storage)? {
            return Ok(());
        }
        if !safe_dir(&dir) {
            return Err(damaged());
        }
        fs::remove_dir_all(dir).map_err(storage)
    }

    pub async fn download(
        &'static self,
        root: &Path,
        job: &str,
        mut stop: Stop,
        emit: impl Fn(Progress<'_>),
    ) -> Result<()> {
        check(&stop)?;
        create_root(root)?;
        let notify = |received, phase| {
            emit(Progress {
                job,
                source: &self.code,
                received,
                total: self.bytes,
                phase,
            })
        };
        notify(0, "downloading");
        // A fresh client has no authentication, cookies or article context.
        let client = Client::builder()
            .user_agent(concat!("Still/", env!("CARGO_PKG_VERSION")))
            .https_only(true)
            .no_gzip()
            .no_brotli()
            .connect_timeout(Duration::from_secs(12))
            .read_timeout(Duration::from_secs(45))
            .timeout(Duration::from_secs(900))
            .redirect(Policy::custom(|r| {
                if r.previous().len() < 5
                    && r.url().scheme() == "https"
                    && matches!(
                        r.url().host_str(),
                        Some(
                            "github.com"
                                | "release-assets.githubusercontent.com"
                                | "objects.githubusercontent.com"
                        )
                    )
                {
                    r.follow()
                } else {
                    r.stop()
                }
            }))
            .build()
            .map_err(connection)?;
        let response = client.get(format!("{RELEASE}/{}", self.archive)).send();
        let mut response = tokio::select! {
            _ = stop.changed() => return Err(Error::cancelled()),
            response = response => response.map_err(connection)?.error_for_status().map_err(connection)?
        };
        if response.status() != reqwest::StatusCode::OK
            || response.content_length().is_some_and(|n| n != self.bytes)
        {
            return Err(damaged());
        }

        let partial = tempfile::Builder::new()
            .prefix(".download-")
            .tempfile_in(root)
            .map_err(storage)?;
        let (file, temp_path) = partial.into_parts();
        let mut file =
            tokio::io::BufWriter::with_capacity(256 * 1024, tokio::fs::File::from_std(file));
        let mut digest = Sha256::new();
        let mut count = 0u64;
        let mut last = Instant::now();
        loop {
            let chunk = tokio::select! {
                _ = stop.changed() => return Err(Error::cancelled()),
                chunk = response.chunk() => chunk.map_err(connection)?
            };
            let Some(bytes) = chunk else { break };
            count += bytes.len() as u64;
            if count > self.bytes {
                return Err(damaged());
            }
            digest.update(&bytes);
            file.write_all(&bytes).await.map_err(storage)?;
            if last.elapsed() >= Duration::from_millis(90) {
                notify(count, "downloading");
                last = Instant::now();
            }
        }
        file.flush().await.map_err(storage)?;
        drop(file);
        if count != self.bytes || format!("{:x}", digest.finalize()) != self.sha256 {
            return Err(damaged());
        }
        check(&stop)?;
        notify(count, "installing");
        let root = root.to_owned();
        tauri::async_runtime::spawn_blocking(move || self.extract(&root, &temp_path, &stop))
            .await
            .map_err(|_| damaged())?
    }

    // Only reached after matching the SHA-256 of the entire downloaded file.
    // We do not load or install Python, pickle, Stanza or executable content.
    fn extract(&self, root: &Path, archive: &Path, stop: &Stop) -> Result<()> {
        let file = File::open(archive).map_err(storage)?;
        let mut zip = zip::ZipArchive::new(BufReader::new(file)).map_err(|_| damaged())?;
        let staged = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(root)
            .map_err(storage)?;
        fs::create_dir(staged.path().join("model")).map_err(storage)?;
        let mut buf = vec![0u8; 256 * 1024];
        for member in &self.files {
            let name = format!("{}/{}", self.prefix, member.path);
            let mut entry = zip.by_name(&name).map_err(|_| damaged())?;
            if entry.size() != member.bytes || !entry.is_file() || entry.is_symlink() {
                return Err(damaged());
            }
            let mut out = File::create_new(staged.path().join(&member.path)).map_err(storage)?;
            let mut digest = Sha256::new();
            let mut written = 0;
            loop {
                check(stop)?;
                let n = entry.read(&mut buf).map_err(|_| damaged())?;
                if n == 0 {
                    break;
                }
                written += n as u64;
                if written > member.bytes {
                    return Err(damaged());
                }
                digest.update(&buf[..n]);
                out.write_all(&buf[..n]).map_err(storage)?;
            }
            if written != member.bytes || format!("{:x}", digest.finalize()) != member.sha256 {
                return Err(damaged());
            }
            out.sync_all().map_err(storage)?;
        }
        check(stop)?;
        let path = self.path(root);
        // A damaged install is replaced only once every replacement file is ready.
        if path.exists() {
            let old = tempfile::Builder::new()
                .prefix(".old-")
                .tempdir_in(root)
                .map_err(storage)?;
            let saved = old.path().join("previous");
            fs::rename(&path, &saved).map_err(storage)?;
            if let Err(e) = fs::rename(staged.path(), &path) {
                let _ = fs::rename(saved, &path);
                return Err(storage(e));
            }
        } else {
            fs::rename(staged.path(), &path).map_err(storage)?;
        }
        Ok(())
    }
}
