use std::{env, path::Path, process::Command};

fn translation_runtime() {
    let project = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let output = project.join("artifacts/ct2-build");
    let archive = output.join("libStillTranslate.a");
    let notices = output.join("Notices.txt");
    let inputs = ["scripts/build-ct2.sh", "src-tauri/native/Translation.cpp"];
    let built = archive.metadata().and_then(|m| m.modified()).ok();
    let mut rebuild = !notices.is_file() || built.is_none();
    for relative in inputs {
        let source = project.join(relative);
        println!("cargo:rerun-if-changed={}", source.display());
        rebuild |= source.metadata().and_then(|m| m.modified()).ok() > built;
    }
    if rebuild {
        let result = Command::new("sh")
            .arg(project.join("scripts/build-ct2.sh"))
            .status()
            .expect("Unable to start the local translation runtime build");
        assert!(
            result.success(),
            "Could not build CTranslate2 and SentencePiece"
        );
    }
    println!("cargo:rerun-if-changed={}", archive.display());
    println!("cargo:rustc-link-search=native={}", output.display());
    println!("cargo:rustc-link-lib=static=StillTranslate");
    println!("cargo:rustc-link-lib=dylib=c++");
    println!("cargo:rustc-link-lib=framework=Accelerate");
}

fn main() {
    translation_runtime();
    tauri_build::build()
}
