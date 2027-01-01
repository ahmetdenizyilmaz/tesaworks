pub mod agents;
pub mod activity;
pub mod analytics;
pub mod antigravity;
pub mod app_paths;
mod app_update;
pub mod auth;
pub mod browser;
pub mod board;
pub mod wrapped;
mod cli_updates;
pub mod checkpoints;
pub mod codex;
pub mod opencode;
pub mod computer;
pub mod db;
pub mod lan;
pub mod launch;
pub mod llm;
pub mod mcp;
pub mod panelbus;
pub mod preview;
pub mod pty;
pub mod relay;
pub mod sessions;
pub mod stream;
pub mod system;
pub mod util;
pub mod ws;
pub mod workspace_windows;
pub mod website_icon;
pub mod html_plugins;
pub mod hibernation;
pub mod fastsh;

use analytics::posthog::PostHogTracker;
use db::Database;
use pty::manager::PtyManager;
use relay::client::RelayClient;
use stream::manager::StreamJsonManager;

pub fn main_view_commands<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        // App commands are unrestricted by Tauri's plugin ACL by default.
        // Website views must never reach filesystem, agent, or account commands.
        let (view, command) = (invoke.message.webview(), invoke.message.command());
        if view.label() != "main" && command != "html_plugin_call" && !computer::popup::may_call(view.label(), command) {
            invoke.resolver.reject("Website panels cannot call TesaWorks commands");
            return true;
        }
        // The view says who asks, this says which page is in it. Without an
        // address (a fallback that Tauri rarely uses), ask the view itself.
        let page = match invoke.message.headers().get("Origin").map(|origin| origin.to_str().unwrap_or_default().parse()) {
            Some(origin) => origin.ok(),
            None => view.url().ok(),
        };
        if command != "html_plugin_call" && !page.is_some_and(|page| workspace_windows::own_page(&page)) {
            invoke.resolver.reject("Only TesaWorks itself can call its commands");
            return true;
        }
        handler(invoke)
    }
}

pub fn run() {
    app_update::wait_for_previous_process();
    let database = Database::new().expect("Failed to initialize database");
    let lan_manager = lan::LanManager::new().expect("Failed to initialize LAN identity");
    // 0 = running, 1 = cleaning up, 2 = safe to exit. Keep the UI event loop
    // alive while bounded Claude supervisor commands finish on a worker thread.
    let shutdown = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));

    tauri::Builder::default()
        // Single instance MUST be the first plugin. A second `cgui` launch
        // forwards its argv here and exits; we queue its directory + focus.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            launch::on_second_instance(app, argv);
        }))
        .manage(launch::LaunchQueue::default())
        .manage(app_update::AppUpdate::default())
        .manage(browser::BrowserPanels::default())
        .manage(preview::Previews::default())
        .manage(html_plugins::HtmlPlugins::default())
        .manage(html_plugins::vocabulary::History::local())
        .manage(hibernation::HibernationState::default())
        .manage(lan_manager)
        .manage(lan::terminal::TerminalRequests::default())
        .setup(|app| {
            use tauri::Manager;
            workspace_windows::create_main(app.handle())?;
            // First launch: `cgui <dir>` passes the directory in our own argv.
            if let Some(dir) = launch::dir_from_argv(&std::env::args().collect::<Vec<_>>()) {
                app.state::<launch::LaunchQueue>().push(dir);
            }

            // Panel bus. Bind SYNCHRONOUSLY here: the port has to be known
            // before the first `stream_configure`, and setup() runs before any
            // command can execute. Never rebind — sessions already spawned
            // hold the old port in their MCP config file.
            let token =
                format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4()).replace('-', "");
            let bound = tauri::async_runtime::block_on(async {
                tokio::net::TcpListener::bind(("127.0.0.1", 0)).await
            });
            let port = match bound {
                Ok(listener) => {
                    let port = listener.local_addr().ok().map(|a| a.port());
                    let handle = app.handle().clone();
                    tauri::async_runtime::spawn(panelbus::server::serve(listener, handle));
                    if let Some(p) = port {
                        eprintln!("[panelbus] listening on 127.0.0.1:{}", p);
                        // Opt-in: prints the bearer token so the endpoint can be
                        // exercised with the MCP inspector or curl. Off by
                        // default — the token is a live credential for this
                        // window's panels.
                        if std::env::var("CLAUDE_GUI_PANELBUS_DEBUG").is_ok() {
                            eprintln!("[panelbus] debug token: {}", token);
                        }
                    }
                    port
                }
                Err(e) => {
                    // Degrade, never panic: panel messaging goes dark, the app
                    // still starts.
                    eprintln!(
                        "[panelbus] could not bind loopback port: {} — panel messaging disabled",
                        e
                    );
                    None
                }
            };
            app.manage(panelbus::PanelBus::new(port, token));
            let shell = fastsh::Fastsh::new(app_paths::data_dir().join("fastsh"));
            app.manage(shell.clone());
            if port.is_some() { shell.start(); }
            app.manage(activity::Recorder::start(app.handle().clone()));

            // Skill + slash commands handed to every session via --plugin-dir.
            if panelbus::plugin::ensure_installed().is_none() {
                eprintln!("[panelbus] plugin not installed — sessions will spawn without it");
            }

            app.state::<lan::LanManager>()
                .initialize(app.handle().clone());

            Ok(())
        })
        .manage(PtyManager::new())
        .manage(system::processes::Processes::default())
        .manage(computer::desk::Desk::load(app_paths::data_dir().join("computer-control.json")))
        .manage(RelayClient::new())
        .manage(StreamJsonManager::new())
        .manage(codex::CodexManager::default())
        .manage(opencode::OpenCodeManager::default())
        .manage(antigravity::AntigravityManager::default())
        .manage(database)
        .manage(wrapped::Jobs::new(
            dirs::home_dir().unwrap_or_default(),
            app_paths::data_dir().join("tessera.db"),
        ))
        .manage(llm::manager::LlmManager::new())
        .manage(PostHogTracker::new())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .register_uri_scheme_protocol("screenshot", |ctx, request| {
            // Tauri offers every scheme to every embedded page, websites included.
            if ctx.webview_label() != "main" && !ctx.webview_label().starts_with("workspace-") {
                return tauri::http::Response::builder().status(403).body(Vec::new()).unwrap();
            }
            computer::handle_screenshot_protocol(request)
        })
        .register_asynchronous_uri_scheme_protocol("tessera-plugin", |ctx, request, responder| {
            html_plugins::serve(ctx.app_handle().clone(), ctx.webview_label().to_string(), request, responder);
        })
        .register_asynchronous_uri_scheme_protocol(preview::SCHEME, |ctx, request, responder| {
            preview::serve(ctx.app_handle().clone(), ctx.webview_label().to_string(), request, responder);
        })
        .invoke_handler(main_view_commands(tauri::generate_handler![
            preview::preview_open,
            preview::preview_status,
            preview::preview_action,
            preview::preview_find,
            preview::preview_agents,
            app_update::pending_app_update,
            app_update::download_app_update,
            app_update::restart_when_closed,
            hibernation::panel_hibernate, hibernation::panels_keeping_awake, pty::manager::pty_hidden,
            hibernation::panel_wake,
            hibernation::panel_hibernation_restore,
            hibernation::panel_preview_read,
            html_plugins::bundled::html_plugin_migrate_notes,
            html_plugins::catalog::html_catalog_list,html_plugins::catalog::html_catalog_preview,
            html_plugins::scan_plugins,
            html_plugins::html_plugin_inspect,
            html_plugins::html_plugin_sample,
            html_plugins::html_plugin_install,
            html_plugins::html_plugin_permissions,
            html_plugins::html_plugin_set_enabled,
            html_plugins::html_plugin_remap_targets,
            html_plugins::html_plugin_targets,
            html_plugins::runtime::html_plugin_call,
            workspace_windows::workspace_drop_target,
            workspace_windows::workspace_window_place,
            workspace_windows::workspace_window_destroy,
            browser::browser_panel_appearance, browser::browser_panel_create,
            browser::browser_panel_bounds,
            browser::browser_panel_action,
            browser::browser_panel_status,
            browser::browser_panel_close,
            website_icon::website_icon_fetch,
            // Codex commands
            codex::codex_discover,
            opencode::opencode_discover,
            opencode::opencode_models,
            opencode::opencode_configure,
            opencode::opencode_snapshot,
            opencode::opencode_send,
            opencode::opencode_seed,
            opencode::opencode_interrupt,
            opencode::opencode_respond,
            opencode::opencode_close,
            opencode::opencode_terminal_spawn,
            antigravity::antigravity_discover,
            antigravity::antigravity_configure,
            antigravity::antigravity_snapshot,
            antigravity::antigravity_send,
            antigravity::antigravity_interrupt,
            antigravity::antigravity_new_conversation,
            antigravity::antigravity_close,
            antigravity::antigravity_terminal_spawn,
            antigravity::mcp::antigravity_mcp_status,
            antigravity::mcp::antigravity_mcp_panel_tools,
            antigravity::mcp::antigravity_mcp_import,
            antigravity::mcp::antigravity_mcp_remove,
            codex::codex_history,
            codex::codex_read_thread,
            codex::codex_configure,
            codex::codex_send,
            codex::codex_interrupt,
            codex::codex_respond,
            codex::codex_close,
            codex::codex_terminal_spawn,
            // PTY commands
            pty::manager::pty_capabilities,
            pty::manager::pty_spawn,
            pty::manager::pty_write,
            pty::manager::pty_held,
            pty::manager::pty_deliver_now,
            pty::manager::pty_submit,
            pty::manager::pty_resize,
            pty::manager::pty_kill,
            pty::manager::pty_get_buffer,
            pty::manager::pty_list_instances,
            pty::manager::pty_rejoin,
            workspace_windows::live_panel_ids,
            workspace_windows::workspace_keep,
            workspace_windows::workspace_kept,
            stream::manager::stream_rejoin,
            pty::manager::pty_query_command,
            // Session commands
            sessions::scanner::session_scan_all,
            sessions::scanner::session_list_recent,
            sessions::scanner::session_debug_history,
            sessions::scanner::session_exists,
            sessions::history_loader::session_load_history,
            sessions::fork_writer::session_write_fork,
            sessions::fork_writer::codex_write_fork_thread,
            sessions::routed_config::claude_routed_config_dir,
            sessions::usage_parser::session_parse_usage,
            sessions::usage_parser::session_parse_recent_usage,
            sessions::usage_report::usage_report,
            sessions::usage_report::office_prices,
            sessions::usage_report::codex_session_usage,
            sessions::usage_report::codex_sessions_usage,
            activity::activity_session_usage,
            sessions::usage_checker::check_claude_usage,
            sessions::image_saver::save_chat_image,
            sessions::image_saver::read_chat_image,
            sessions::file_manager::session_save_ady,
            sessions::file_manager::session_load_ady,
            // System commands
            system::monitor::system_monitor_start,
            system::monitor::system_monitor_stop,
            system::processes::processes_list,
            system::processes::process_stop,
            // Auth commands
            auth::keyring_store::get_access_token,
            auth::keyring_store::get_server_url,
            auth::login::auth_login,
            auth::login::auth_register,
            auth::login::auth_logout,
            auth::login::auth_check,
            auth::device::get_device_id,
            auth::device::register_device,
            // Relay commands
            relay::client::relay_connect,
            relay::client::relay_disconnect,
            relay::client::relay_status,
            relay::client::relay_send_instances,
            relay::client::relay_get_instance_count,
            // Direct encrypted local-network peers
            lan::lan_status,
            lan::lan_set_sharing,
            lan::lan_set_name,
            lan::lan_identify,
            lan::lan_request_pair,
            lan::lan_respond_pair_request,
            lan::lan_connect,
            lan::lan_disconnect,
            lan::lan_forget,
            lan::lan_send_panel,
            lan::lan_read_panel,
            lan::lan_read_terminal,
            lan::lan_terminal_input,
            lan::terminal::lan_terminal_snapshot_result,
            // Computer commands
            computer::desk::computer_control_status,
            computer::desk::computer_control_answer,
            computer::desk::computer_control_stop,
            computer::desk::computer_question_answer,
            computer::desk::computer_control_configure,
            computer::computer_screenshot,
            computer::computer_mouse_move,
            computer::computer_mouse_click,
            computer::computer_key_type,
            // Stream-JSON commands
            stream::manager::stream_configure,
            stream::manager::stream_send_message,
            stream::manager::stream_control_response,
            stream::manager::stream_control_request,
            stream::manager::stream_clear,
            stream::manager::stream_kill,
            stream::manager::stream_set_model,
            stream::manager::stream_set_thinking,
            // MCP commands
            mcp::claude_tools::claude_tools_list,
            mcp::claude_tools::claude_tools_limit,
            mcp::config::mcp_list_servers,
            mcp::config::mcp_check_status,
            mcp::config::mcp_add_server,
            mcp::config::mcp_update_server,
            mcp::config::mcp_remove_server,
            mcp::config::mcp_toggle_server,
            mcp::config::mcp_import_from_claude_desktop,
            // Agent commands
            agents::manager::agent_list,
            agents::manager::agent_create,
            agents::manager::agent_update,
            agents::manager::agent_delete,
            agents::manager::agent_list_runs,
            // Checkpoint commands
            checkpoints::manager::checkpoint_create,
            checkpoints::manager::checkpoint_list,
            checkpoints::manager::checkpoint_get,
            checkpoints::manager::checkpoint_restore,
            checkpoints::manager::checkpoint_diff,
            checkpoints::manager::checkpoint_delete,
            checkpoints::manager::checkpoint_branch,
            checkpoints::manager::checkpoint_gc,
            // Checkpoint strategy commands
            checkpoints::strategy::checkpoint_should_trigger,
            checkpoints::strategy::checkpoint_set_strategy,
            checkpoints::strategy::checkpoint_get_strategy,
            // Analytics commands
            activity::activity_list,
            analytics::tracker::analytics_record,
            analytics::tracker::analytics_summary,
            analytics::tracker::analytics_export_csv,
            analytics::tracker::analytics_by_project,
            analytics::tracker::analytics_by_session,
            analytics::tracker::analytics_timeseries,
            analytics::tracker::analytics_model_pricing,
            // LLM commands
            llm::manager::llm_create_session,
            llm::manager::llm_send_message,
            llm::manager::llm_cancel,
            llm::manager::llm_destroy_session,
            llm::manager::llm_list_models,
            llm::manager::llm_check_connection,
            llm::ollama::ollama_import_gguf,
            llm::keystore::llm_get_api_key,
            llm::keystore::llm_set_api_key,
            llm::keystore::llm_delete_api_key,
            // CLI launcher (cgui)
            launch::take_launch_dirs,
            // Panel bus (cross-panel messaging)
            panelbus::panel_registry_sync,
            board::board_snapshot,
            board::board_status,
            board::board_set_enabled,
            board::board_mark_seen,
            wrapped::wrapped_generate,
            cli_updates::update_agent_cli,
            fastsh::fastsh_status,
            fastsh::benchmark::fastsh_benchmark,
            fastsh::fastsh_configure,
            fastsh::release::fastsh_latest,
            wrapped::wrapped_cancel,
            board::board_save_tag,
            board::board_set_done,
            board::board_file,
            panelbus::panel_send_text,
            panelbus::panel_bus_set_enabled,
            panelbus::panel_bus_status,
            // File listing
            util::file_listing::list_project_files,
            util::open_path::open_path_smart,
            util::open_path::open_claude_settings,
            util::open_path::resolve_path_smart,
            // Slash commands
            util::slash_commands::list_slash_commands,
            // PostHog
            analytics::posthog::posthog_init,
            analytics::posthog::posthog_track,
            analytics::posthog::posthog_flush,
            analytics::posthog::posthog_set_enabled,
            analytics::posthog::posthog_is_enabled,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |app, event| {
            use std::sync::atomic::Ordering;
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if shutdown.load(Ordering::Acquire) == 2 { return; }
                api.prevent_exit();
                if code.is_none() && workspace_windows::recovery::in_progress() { return; }
                if shutdown.compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire).is_ok() {
                    let app = app.clone();
                    let shutdown = shutdown.clone();
                    std::thread::spawn(move || {
                        stop_panel_processes(&app);
                        shutdown.store(2, Ordering::Release);
                        app.exit(code.unwrap_or(0));
                    });
                }
            } else if matches!(&event, tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } if label == "main") {
                // Also after a display crash: the next wait for the answer opens it again.
                computer::popup::close(app);
            } else if matches!(&event, tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Focused(_), .. } if label == "main") {
                computer::desk::focus_changed(app);
            } else if matches!(event, tauri::RunEvent::Exit) {
                if shutdown.load(Ordering::Acquire) != 2 { stop_panel_processes(app); }
                app_update::reopen_if_asked(app);
            }
        });
}

fn stop_panel_processes(app: &tauri::AppHandle) {
    use tauri::Manager;
    // Independent process owners can shut down together. Join before flushing
    // so final interrupted turns and disconnect events are recorded.
    std::thread::scope(|scope| {
        scope.spawn(|| app.state::<fastsh::Fastsh>().shutdown());
        scope.spawn(|| app.state::<computer::desk::Desk>().shutdown());
        scope.spawn(|| app.state::<StreamJsonManager>().kill_all());
        scope.spawn(|| app.state::<codex::CodexManager>().kill_all());
        scope.spawn(|| app.state::<opencode::OpenCodeManager>().kill_all());
        scope.spawn(|| app.state::<antigravity::AntigravityManager>().kill_all());
        app.state::<PtyManager>().kill_all();
    });
    app.state::<activity::Recorder>().flush();
}
