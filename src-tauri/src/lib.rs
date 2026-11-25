pub mod commands;
pub mod db;
pub mod error;
pub mod locales;
pub mod logger;
pub mod models;
pub mod pipeline;
pub mod plugins;
pub mod protocol;
pub mod scanner;
pub mod server;
pub mod settings;
pub mod similar_search;
pub mod state;
pub mod android_native;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod tray;
pub mod webview_drop;

#[allow(unused_imports)]
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::Manager;
use tracing::info;

use crate::db::Database;
use crate::pipeline::ThumbnailPipeline;
use crate::state::AppState;

/// プラットフォームに応じたデータディレクトリおよびキャッシュディレクトリを解決する
///
/// 変更理由: Windows 既存の環境変数パス（%APPDATA%, %LOCALAPPDATA%）との後方互換性を
/// 担保しつつ、Android / Linux / macOS においても最適なアプリ内部ストレージを自動選択するため。
fn resolve_app_directories() -> (std::path::PathBuf, std::path::PathBuf) {
    #[cfg(windows)]
    {
        let data = std::env::var("APPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| dirs::data_dir().unwrap_or_else(|| std::path::PathBuf::from(".")))
            .join("com.imagemediaviewer.desktop");
        let cache = std::env::var("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| dirs::cache_dir().unwrap_or_else(|| std::path::PathBuf::from(".")))
            .join("com.imagemediaviewer.desktop");
        (data, cache)
    }
    #[cfg(target_os = "android")]
    {
        // Android 環境ではアプリサンドボックス内の内部ストレージを使用
        let base = if std::path::Path::new("/data/user/0/com.imagemediaviewer.desktop").exists() {
            std::path::PathBuf::from("/data/user/0/com.imagemediaviewer.desktop")
        } else {
            std::path::PathBuf::from("/data/data/com.imagemediaviewer.desktop")
        };
        let data = base.join("files");
        let cache = base.join("cache");
        (data, cache)
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        let data = dirs::data_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("com.imagemediaviewer.desktop");
        let cache = dirs::cache_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("com.imagemediaviewer.desktop");
        (data, cache)
    }
}

/// Tauri アプリケーションのエントリポイント
///
/// 変更理由: TCP/IPポートを使用しないポートレス一体型アーキテクチャへの刷新。
/// Tauri Native IPC とカスタムプロトコル（thumb://, original://）により、
/// ポート競合ゼロ、ファイアウォール警告ゼロの安定したネイティブデスクトップアプリを実現する。
/// メインウィンドウのクローズ時は常駐設定（stay_in_tray）に応じてトレイ常駐または終了処理を行う。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let (app_data_dir, app_cache_dir) = resolve_app_directories();

    std::fs::create_dir_all(&app_data_dir).ok();
    std::fs::create_dir_all(&app_cache_dir).ok();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    crate::similar_search::cleanup_expired_search_forms(&app_cache_dir);

    // 旧データディレクトリ（com.imagemediaviewer.app）からの自動移行
    if !app_data_dir.join("catalog.db").exists() {
        if let Some(parent) = app_data_dir.parent() {
            let old_dir = parent.join("com.imagemediaviewer.app");
            if old_dir.join("catalog.db").exists() {
                for file_name in &["catalog.db", "catalog.db-wal", "catalog.db-shm", "window_state.json", "app_settings.json"] {
                    let src = old_dir.join(file_name);
                    let dst = app_data_dir.join(file_name);
                    if src.exists() && !dst.exists() {
                        let _ = std::fs::copy(&src, &dst);
                    }
                }
            }
        }
    }
    if !app_cache_dir.join("thumbnails.db").exists() {
        if let Some(parent) = app_cache_dir.parent() {
            let old_dir = parent.join("com.imagemediaviewer.app");
            if old_dir.join("thumbnails.db").exists() {
                for file_name in &["thumbnails.db", "thumbnails.db-wal", "thumbnails.db-shm"] {
                    let src = old_dir.join(file_name);
                    let dst = app_cache_dir.join(file_name);
                    if src.exists() && !dst.exists() {
                        let _ = std::fs::copy(&src, &dst);
                    }
                }
            }
        }
    }

    // ファイルおよびメモリロガーの初期化
    let _ = crate::logger::init_logger(&app_data_dir);

    // アプリケーション設定（常駐フラグ等）の読み込み
    let app_settings = crate::settings::load_settings(&app_data_dir);

    info!(
        "ImageMediaViewer initialization started (Logs: {:?}, Resident: {})",
        app_data_dir.join("logs"),
        app_settings.stay_in_tray
    );

    let db_path = app_data_dir.join("catalog.db");
    let db = Database::open(&db_path).expect("カタログDBの初期化に失敗");

    // サムネイル専用DB（thumbnails.db）をキャッシュディレクトリ内に初期化
    let thumb_store = Arc::new(
        crate::db::ThumbnailStore::open(&app_cache_dir)
            .expect("サムネイル専用DBの初期化に失敗"),
    );

    // 過去に失敗（thumb_status = 2）と判定されていた画像を未生成（0）へリセット
    {
        let writer = db.writer();
        if let Ok(reset_cnt) = crate::db::repo::reset_failed_thumbnails(&writer) {
            if reset_cnt > 0 {
                info!("Reset thumbnail failure flags (Targets: {})", reset_cnt);
            }
        }
    }

    let thumb_pipeline = ThumbnailPipeline::new(db.clone(), Arc::clone(&thumb_store), app_cache_dir.clone());
    let format_plugins = Arc::new(crate::plugins::FormatPluginRegistry::new(&app_settings.enabled_plugins, &app_data_dir));
    let app_state = Arc::new(AppState::new(db, thumb_store, app_data_dir.clone(), app_cache_dir, thumb_pipeline, format_plugins));
    app_state.thumb_pipeline.set_app_state(Arc::downgrade(&app_state));
    app_state.init_thumb_progress();
    // 変更理由: AppState 内の stay_in_tray をトレイ・設定保存コマンド・閉じるイベントで単一ソースとして共有する
    let stay_in_tray = Arc::clone(&app_state.stay_in_tray);

    // アイドルウォッチャーをバックグラウンド起動
    crate::scanner::start_idle_watcher(app_state.clone());

    let initial_locale = app_settings.locale.clone();
    let state_for_setup = Arc::clone(&app_state);
    let state_for_tray = Arc::clone(&app_state);
    let stay_for_tray = Arc::clone(&stay_in_tray);
    let stay_for_window = Arc::clone(&stay_in_tray);
    let state_for_window = Arc::clone(&app_state);
    let app_data_dir_clone = app_data_dir.clone();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(crate::android_native::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            info!("Detected second instance: Restoring existing window to front");
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }));
    }

    // ポートレスカスタムプロトコル（thumb://, original://）の登録
    let builder = crate::protocol::register_protocols(builder, Arc::clone(&app_state));

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.on_window_event(move |window, event| {
        let save_geometry = |is_maximized: bool, width: u32, height: u32, x: Option<i32>, y: Option<i32>| {
            // 変更理由: 最大化時のサイズ・位置で元の非最大化ジオメトリを上書きしてしまうと
            // 次回最大化解除時にウィンドウが画面全体サイズから戻らなくなるのを防ぐ。
            let next_state = if is_maximized {
                let prev = commands::get_window_state_sync().unwrap_or_default();
                crate::models::WindowState {
                    width: prev.width,
                    height: prev.height,
                    x: prev.x,
                    y: prev.y,
                    is_maximized: true,
                }
            } else {
                crate::models::WindowState {
                    width,
                    height,
                    x,
                    y,
                    is_maximized: false,
                }
            };
            let _ = commands::save_window_state_sync(&next_state);
        };

        match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                // 変更理由: アプリ終了時に画面サイズ・位置・最大化状態を同期保存し、次回起動時に正確に復元できるようにする
                if let (Ok(is_maximized), Ok(size), Ok(pos)) = (
                    window.is_maximized(),
                    window.outer_size(),
                    window.outer_position(),
                ) {
                    if size.width > 200 && size.height > 200 {
                        save_geometry(is_maximized, size.width, size.height, Some(pos.x), Some(pos.y));
                    }
                }

                if stay_for_window.load(Ordering::Relaxed) {
                    // 常駐 ON: ウィンドウを閉じるのをキャンセルし、非表示にしてタスクトレイに残す
                    api.prevent_close();
                    let _ = window.hide();
                    info!("Hidden main window and transitioned to system tray");
                } else {
                    // 常駐 OFF: パイプラインを停止しアプリケーション全体を終了する
                    info!("Resident setting is OFF; Terminating application on window close");
                    state_for_window.thumb_pipeline.shutdown();
                    window.app_handle().exit(0);
                }
            }
            tauri::WindowEvent::Resized(size) => {
                // ウィンドウリサイズ時にも最新サイズを記録（最大化中は非最大化サイズを保持）
                if size.width > 200 && size.height > 200 {
                    if let (Ok(is_maximized), Ok(pos)) = (
                        window.is_maximized(),
                        window.outer_position(),
                    ) {
                        save_geometry(is_maximized, size.width, size.height, Some(pos.x), Some(pos.y));
                    }
                }
            }
            _ => {}
        }
    });

    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = (&stay_for_window, &state_for_window); // モバイル環境での未使用警告抑制

    let builder = builder
        .setup(move |app| {
            state_for_setup.set_app_handle(app.handle().clone());
            app.manage(app_state);

            // デスクトップ環境のみ: システムトレイアイコンおよび右クリックメニューの登録
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Err(e) = crate::tray::setup_system_tray(&app.handle(), state_for_tray, stay_for_tray, app_data_dir_clone, &initial_locale) {
                tracing::warn!("Failed to register system tray icon: {:?}", e);
            }

            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                let _ = (&state_for_tray, &stay_for_tray, &app_data_dir_clone, &initial_locale);
            }

            // 起動時に登録済み監視フォルダの差分走査を非同期実行
            // 変更理由: 前回終了後に追加された画像や、プラグインにより新設された拡張子（.clip等）の
            // ファイルを起動時に確実に検出し、タイムラインへ自動反映させるため。
            let scan_state = Arc::clone(&state_for_setup);
            let app_handle_scan = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                std::thread::sleep(std::time::Duration::from_secs(1));
                if let Ok(conn) = scan_state.db.reader() {
                    if let Ok(folders) = crate::db::repo::get_watched_folders(&conn) {
                        for folder in folders {
                            let _ = crate::scanner::scan_folder(
                                app_handle_scan.clone(),
                                Arc::clone(&scan_state),
                                folder.id,
                                folder.path,
                            );
                        }
                    }
                }
            });

            // メインウィンドウを表示（保存済みサイズ・位置・最大化状態を復元）
            if let Some(w) = app.get_webview_window("main") {
                // 変更理由: dragDropEnabled: false 環境でもエクスプローラからのローカルファイル/フォルダ D&D の
                // 絶対パスを WebView2 AdditionalObjects 経由で 0ms 解決できるようハンドラを登録する
                crate::webview_drop::register_webview2_drop_handler(&w);
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    if let Ok(state) = commands::get_window_state_sync() {
                        if state.width > 200 && state.height > 200 {
                            let _ = w.set_size(tauri::Size::Physical(tauri::PhysicalSize {
                                width: state.width,
                                height: state.height,
                            }));
                            if let (Some(x), Some(y)) = (state.x, state.y) {
                                let _ = w.set_position(tauri::Position::Physical(tauri::PhysicalPosition { x, y }));
                            }
                        }
                        if state.is_maximized {
                            let _ = w.maximize();
                        }
                    }
                }
                let _ = w.show();
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                {
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::add_watch_folder,
            commands::remove_watch_folder,
            commands::get_watch_folders,
            commands::rescan,
            commands::get_timeline_summary,
            commands::get_timeline_images,
            commands::get_image_detail,
            commands::prefetch_thumbnails,
            commands::set_viewport,
            commands::reveal_in_file_manager,
            commands::get_failed_thumbnails,
            commands::get_logs,
            commands::open_log_folder,
            commands::clear_queue,
            commands::rescan_missing_thumbnails,
            commands::get_thumb_progress,
            commands::get_window_state,
            commands::save_window_state,
            commands::get_boards,
            commands::create_board,
            commands::update_board,
            commands::delete_board,
            commands::get_board_items,
            commands::add_board_items,
            commands::add_dropped_files_to_board,
            commands::add_clipboard_image_to_board,
            commands::add_web_image_to_board,
            commands::resolve_dropped_files_to_board,
            commands::open_source_url,
            commands::resolve_and_add_dropped_folder,
            commands::update_board_item,
            commands::delete_board_item,
            commands::get_board_notes,
            commands::create_board_note,
            commands::update_board_note,
            commands::delete_board_note,
            commands::get_board_groups,
            commands::create_board_group,
            commands::update_board_group,
            commands::delete_board_group,
            commands::set_board_items_group,
            commands::batch_update_board_layout,
            commands::get_bookmarks,
            commands::create_bookmark,
            commands::delete_bookmark,
            commands::resolve_bookmark_target,
            commands::heartbeat,
            commands::get_locale,
            commands::set_locale,
            commands::get_platform_info,
            commands::request_storage_permissions,
            commands::check_all_files_access,
            commands::request_all_files_access,
            commands::open_file_with_default_app,
            commands::show_in_folder,
            commands::open_file_with_app,
            commands::trash_file,
            commands::get_app_settings,
            commands::save_app_settings,
            commands::get_plugin_actions,
            commands::execute_plugin_action,
            commands::get_installed_plugins,
            commands::open_plugins_folder,
            commands::install_plugin,
            commands::copy_image_to_clipboard,
            commands::copy_png_bytes_to_clipboard,
            commands::upload_image_for_similar_search,
            commands::save_board_export_png,
            commands::open_board_export_in_app,
            commands::get_subfolder_tree,
            commands::get_folder_hierarchy,
            commands::open_archive_folder,
            commands::get_tags,
            commands::create_tag,
            commands::update_tag,
            commands::delete_tag,
            commands::get_tags_for_images,
            commands::update_images_tags,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("Tauri アプリケーション初期化中にエラーが発生しました");

    app.run(move |app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(st) = app_handle.try_state::<Arc<AppState>>() {
                st.thumb_pipeline.shutdown();
            }
        }
    });
}
