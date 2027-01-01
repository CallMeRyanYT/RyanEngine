fn main() {
    // Refresh Windows PE resources on icon-only changes.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}
