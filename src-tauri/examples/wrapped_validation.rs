use std::path::PathBuf;
use tauri::AppHandle;
use tesaworks_lib::wrapped;

#[tauri::command]
fn fixture_exit(app: AppHandle) {
    app.exit(0);
}

// Supply the test's chosen destination in place of the interactive OS picker.
#[tauri::command]
fn save(options: serde_json::Value, folder: tauri::State<'_, PathBuf>) -> Result<PathBuf, String> {
    let name = options["defaultPath"].as_str().ok_or("Missing filename")?;
    if std::path::Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        != Some(name)
    {
        return Err("Expected basename".into());
    }
    Ok(folder.join(name))
}

fn main() {
    let folder = PathBuf::from(std::env::args_os().nth(1).expect("fixture folder"));
    let mut ctx = tauri::generate_context!();
    ctx.config_mut().identifier = "com.tesaworks.wrapped-validation".into();
    let win = &mut ctx.config_mut().app.windows[0];
    win.url = tauri::WebviewUrl::App("tools/wrapped-fixture.html".into());
    win.create = true;
    // Full screen needs a real window in front; only where nobody sees it.
    win.visible = std::env::var_os("TESSERA_TEST_DESKTOP").is_some();
    win.focus = win.visible;
    win.maximized = false;
    win.width = 1100.;
    win.height = 900.;
    tauri::Builder::default()
        .manage(wrapped::Jobs::new(folder.clone(), folder.join("activity.db")))
        .manage(folder)
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("dialog")
                .invoke_handler(tauri::generate_handler![save])
                .build(),
        )
        .invoke_handler(tesaworks_lib::main_view_commands(tauri::generate_handler![
            wrapped::wrapped_generate,
            wrapped::wrapped_cancel,
            fixture_exit
        ]))
        .run(ctx)
        .expect("Wrapped validation host");
}
