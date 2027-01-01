fn main() {
    // Tauri embeds the application manifest only in the main binary. The
    // isolated native window harness needs the same common-controls/DPI setup.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("examples/windows.manifest");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg-examples=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg-examples=/MANIFESTINPUT:{}", manifest.display());
    }
    embed_computer_engine();
    // Tolerate tauri_build failures in dev builds — a missing windres must
    // not block cargo check/test. In release the embedded resources are not
    // optional: an exe without its manifest pulls in comctl32 v5 and dies at
    // launch with "TaskDialogIndirect entry point not found", so fail loudly
    // instead of shipping that.
    if let Err(e) = tauri_build::try_build(tauri_build::Attributes::new()) {
        if std::env::var("PROFILE").as_deref() == Ok("release") {
            panic!("tauri_build failed: {e}");
        }
        eprintln!("cargo:warning=tauri_build failed (non-fatal): {}", e);
    }
}

/// The desktop controller, packed by tools/build-computer-engine.py. Builds for
/// users must have it; a development build works without.
fn embed_computer_engine() {
    let folder = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("resources/computer-engine");
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("computer-engine.pack");
    println!("cargo:rerun-if-changed={}", folder.join("engine.pack").display());
    println!("cargo:rerun-if-changed={}", folder.join("engine.id").display());
    println!("cargo:rerun-if-env-changed=TESAWORKS_REQUIRE_ENGINE");
    let id = std::fs::read_to_string(folder.join("engine.id")).ok()
        .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    match (std::fs::read(folder.join("engine.pack")), id) {
        (Ok(pack), Some(id)) => {
            std::fs::write(out, pack).unwrap();
            println!("cargo:rustc-env=COMPUTER_ENGINE_ID={id}");
        }
        _ if std::env::var_os("TESAWORKS_REQUIRE_ENGINE").is_some() => panic!("Run tools/build-computer-engine.py first"),
        _ => {
            std::fs::write(out, b"").unwrap();
            println!("cargo:rustc-env=COMPUTER_ENGINE_ID=");
        }
    }
}
