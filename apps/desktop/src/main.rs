// Prevents additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod gateway_channel;
mod hidden_process;
mod pid_lock;
mod remote;
mod remote_deploy;
mod updater;
mod voice;
mod worktree;

use tauri::{DragDropEvent, Emitter, Manager, WindowEvent};

fn main() {
	// The native decoder can log individual transcript tokens in debug builds.
	whisper_rs::install_logging_hooks();
	env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
	tauri::Builder::default()
		.plugin(tauri_plugin_shell::init())
		.plugin(tauri_plugin_dialog::init())
		.plugin(tauri_plugin_updater::Builder::new().build())
		.manage(voice::Voice::default())
		.manage(bridge::BridgeState::default())
		.invoke_handler(tauri::generate_handler![
			bridge::init_sidecar,
			bridge::main_agent_status,
			bridge::list_gateway_tells,
			bridge::cancel_gateway_tell,
			bridge::stop_main_agent,
			bridge::stop_sidecar,
			bridge::rpc_command,
			bridge::channel_op,
			bridge::new_workspace,
			bridge::toggle_pet_window,
			bridge::detach_pet_window,
			bridge::move_pet_window,
			bridge::pet_window_ready,
			bridge::get_pet_window_state,
			bridge::dock_pet_window,
			bridge::close_pet_window,
			bridge::open_pet_settings,
			bridge::get_pet_state,
			bridge::list_workspaces,
			bridge::inspect_workspace_dir,
			bridge::create_local_workspace_dir,
			bridge::create_managed_space,
			bridge::inspect_managed_space_files,
			bridge::set_workspace_display_name,
			bridge::clone_git_workspace,
			bridge::cancel_git_clone,
			bridge::add_remote_workspace,
			bridge::browse_remote_directories,
			bridge::delete_workspace,
			bridge::reveal_workspace,
			bridge::reveal_file,
			bridge::describe_dropped_files,
			bridge::save_upload,
			bridge::list_providers,
			bridge::set_provider_api_key,
			bridge::remove_provider_api_key,
			bridge::save_custom_provider,
			bridge::test_custom_provider,
			bridge::remove_custom_provider,
			bridge::restart_sidecar,
			bridge::set_window_background,
			bridge::transcribe_audio,
			voice::voice_status,
			voice::voice_select,
			voice::voice_download,
			voice::voice_cancel,
			voice::voice_delete,
			voice::voice_local,
			voice::voice_warmup,
			bridge::list_dir,
			bridge::read_file,
			bridge::read_file_preview,
			bridge::read_voice_clip,
			bridge::search_files,
			bridge::open_in_editor,
			bridge::reveal_path,
			bridge::git_status,
			bridge::git_diff,
			bridge::git_branches,
			bridge::git_log,
			bridge::git_show,
			bridge::git_worktree_list,
			bridge::git_worktree_status,
			bridge::git_worktree_create,
			bridge::git_worktree_remove,
			bridge::fetch_skills_sh,
			bridge::fetch_pi_packages,
			bridge::oauth_login,
			bridge::oauth_login_answer,
			bridge::oauth_login_cancel,
			bridge::list_auth_options,
			bridge::check_app_update,
			updater::install_app_update,
		])
		.setup(|app| {
			bridge::start_scheduler_sidecar_guard(app.handle().clone());
			bridge::warm_remote_transports(app.handle().clone());
			// Pre-fetch `pizza auth list --json` in the background after initial
			// boot settles so Settings doesn't wait ~1s on first open without
			// competing for CPU/disk with gateway + main-agent cold startup.
			let warmup_app = app.handle().clone();
			std::thread::spawn(move || {
				std::thread::sleep(std::time::Duration::from_secs(3));
				bridge::warm_auth_options(&warmup_app);
			});
			#[cfg(debug_assertions)]
			{
				if let Some(window) = app.get_webview_window("main") {
					window.open_devtools();
				}
			}
			// Restore the floating pet window if a pet exists from a previous run.
			bridge::maybe_reopen_pet_window(&app.handle());
			Ok(())
		})
		.on_window_event(|window, event| match event {
			WindowEvent::Destroyed => {
				if window.label() == bridge::PET_WINDOW_LABEL {
					bridge::log_file("pet window destroyed");
				}
			}
			WindowEvent::CloseRequested { .. } => {
				let label = window.label().to_string();
				// The floating pet window owns no sidecar — just tell the other
				// windows it closed so the in-app widget can reappear.
				if label == bridge::PET_WINDOW_LABEL {
					for l in window.app_handle().webview_windows().keys() {
						if let Some(w) = window.app_handle().get_webview_window(l) {
							let _ =
								w.emit("pet_window_state", serde_json::json!({ "open": false }));
						}
					}
					return;
				}
				log::info!("window {} closed, stopping its sidecar", label);
				let state = window.app_handle().state::<bridge::BridgeState>();
				bridge::kill_sidecar_for_window(state.inner(), &label);
			}
			WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
				let paths: Vec<String> = paths
					.iter()
					.map(|path| path.to_string_lossy().to_string())
					.collect();
				bridge::log_file(&format!("native_file_drop: {:?}", paths));
				let _ = window.emit("native_file_drop", serde_json::json!({ "paths": paths }));
			}
			_ => {}
		})
		.run(tauri::generate_context!())
		.expect("error while running tauri application");
}
