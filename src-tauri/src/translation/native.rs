//! A single local inference thread owns the C++ pointer. Neither the Tauri
//! event loop nor a database worker ever has to wait synchronously for a model.
use super::{check, packs::Pack, Error, Result, Stop};
use std::{
    ffi::{c_char, c_void, CStr, CString},
    path::Path,
    ptr::{self, NonNull},
    sync::{mpsc, OnceLock},
    time::Duration,
};
use tokio::sync::oneshot;

extern "C" {
    fn still_model_open(root: *const c_char, error: *mut *mut c_char) -> *mut c_void;
    fn still_model_translate_batch(
        handle: *mut c_void,
        inputs: *const *const c_char,
        count: usize,
        results: *mut *mut c_char,
    ) -> i32;
    fn still_model_close(handle: *mut c_void);
    fn still_model_free(text: *mut c_char);
}

struct Model {
    handle: NonNull<c_void>,
    pack: &'static Pack,
}

fn failure() -> Error {
    Error::new(
        "translation",
        "Couldn’t translate this passage. Please try again.",
    )
}

fn take_text(text: *mut c_char) -> Option<String> {
    if text.is_null() {
        return None;
    }
    // SAFETY: the bridge returns one owned, nul-terminated allocation. Copy
    // before freeing with the matching allocator, on both success and failure.
    unsafe {
        let value = CStr::from_ptr(text).to_str().ok().map(str::to_owned);
        still_model_free(text);
        value
    }
}

impl Model {
    fn load(root: &Path, pack: &'static Pack, stop: &Stop) -> Result<Self> {
        pack.verify(root, stop)?;
        check(stop)?;
        let path =
            CString::new(pack.path(root).as_os_str().as_encoded_bytes()).map_err(|_| failure())?;
        let mut message = ptr::null_mut();
        // SAFETY: the path is valid throughout this call. C++ catches all
        // exceptions and returns a unique opaque handle on success.
        let ptr = unsafe { still_model_open(path.as_ptr(), &mut message) };
        let Some(handle) = NonNull::new(ptr) else {
            let _ = take_text(message);
            return Err(Error::new(
                "damaged",
                "Couldn’t open the language pack. Remove and download it again in Settings.",
            ));
        };
        Ok(Self { handle, pack })
    }
    fn translate(&mut self, batch: &[String]) -> Result<Vec<String>> {
        let strings = batch
            .iter()
            .map(|s| CString::new(s.as_str()))
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| failure())?;
        let pointers: Vec<_> = strings.iter().map(|s| s.as_ptr()).collect();
        let mut slots = vec![ptr::null_mut(); batch.len()];
        // SAFETY: both arrays have batch.len() entries. The C strings and
        // handle remain alive for this entire synchronous C++ call. The ABI
        // frees every partial result and nulls every slot on error.
        let status = unsafe {
            still_model_translate_batch(
                self.handle.as_ptr(),
                pointers.as_ptr(),
                pointers.len(),
                slots.as_mut_ptr(),
            )
        };
        if status != 0 {
            return Err(failure());
        }
        // Reclaim *all* slots before examining the first possible bad string.
        let results: Vec<_> = slots.into_iter().map(take_text).collect();
        results
            .into_iter()
            .map(|s| s.filter(|s| !s.trim().is_empty()).ok_or_else(failure))
            .collect()
    }
}
impl Drop for Model {
    fn drop(&mut self) {
        // SAFETY: Model is the sole owner and the worker is done with this handle.
        unsafe {
            still_model_close(self.handle.as_ptr());
        }
    }
}

struct Work {
    pack: &'static Pack,
    texts: Vec<String>,
    stop: Stop,
    reply: oneshot::Sender<Result<Vec<String>>>,
}

#[derive(Default)]
pub(super) struct Worker(OnceLock<mpsc::Sender<Work>>);
const EVICT_AFTER: Duration = Duration::from_secs(180);

impl Worker {
    // The caller holds the translation gate. An empty batch releases an
    // installed model before a pack is deleted, without warming a new one.
    pub async fn run(
        &self,
        root: &Path,
        pack: &'static Pack,
        texts: Vec<String>,
        stop: Stop,
    ) -> Result<Vec<String>> {
        if self.0.get().is_none() {
            if texts.is_empty() {
                return Ok(vec![]);
            }
            let (send, receive) = mpsc::channel();
            let root = root.to_owned();
            std::thread::Builder::new()
                .name("still-translation".into())
                .spawn(move || serve(&root, receive))
                .map_err(|_| failure())?;
            let _ = self.0.set(send);
        }
        let (reply, rx) = oneshot::channel();
        self.0
            .get()
            .ok_or_else(failure)?
            .send(Work {
                pack,
                texts,
                stop,
                reply,
            })
            .map_err(|_| failure())?;
        rx.await.map_err(|_| failure())?
    }
}

fn serve(root: &Path, receiver: mpsc::Receiver<Work>) {
    let mut loaded: Option<Model> = None;
    loop {
        let work = match receiver.recv_timeout(EVICT_AFTER) {
            Ok(job) => job,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                loaded = None;
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let response = (|| {
            check(&work.stop)?;
            if work.texts.is_empty() {
                if loaded
                    .as_ref()
                    .is_some_and(|m| m.pack.code == work.pack.code)
                {
                    loaded = None;
                }
                return Ok(vec![]);
            }
            if loaded
                .as_ref()
                .is_some_and(|m| m.pack.code != work.pack.code)
            {
                loaded = None;
            }
            if loaded.is_none() {
                loaded = Some(Model::load(root, work.pack, &work.stop)?);
            }
            let model = loaded.as_mut().ok_or_else(failure)?;
            let mut results = Vec::with_capacity(work.texts.len());
            for batch in work.texts.chunks(8) {
                check(&work.stop)?;
                if work.reply.is_closed() {
                    return Err(Error::cancelled());
                }
                results.extend(model.translate(batch)?);
            }
            check(&work.stop)?;
            Ok(results)
        })();
        let _ = work.reply.send(response);
    }
}
