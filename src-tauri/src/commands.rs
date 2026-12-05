use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{command, AppHandle, Emitter, State};
use tracing::{info, warn};

use crate::error::AppError;
use crate::models::{
    BatchUpdateBoardLayoutPayload, Board, BoardGroup, BoardItem, BoardNote, BookmarkRecord,
    CreateBoardGroupPayload, CreateBoardNotePayload, CreateBoardPayload, CreateBookmarkPayload,
    FolderTreeNode, GetImagesPayload, ImageDetail, ImageRecord, ImageTagAssignment, PlatformInfo,
    PresetFolder, ResolvedBookmarkTarget, SubfolderEntry, TagRecord, TagWithCount, ThumbProgress,
    TimelineFilter, TimelineSummary, UpdateBoardGroupPayload, UpdateBoardItemPayload,
    UpdateBoardNotePayload, UpdateBoardPayload, WatchedFolder, WindowState,
};
use crate::pipeline::JobPriority;
use crate::scanner::walker::{is_sub_directory, normalize_path};
use crate::state::AppState;

static CLIPBOARD_SEQ: AtomicU64 = AtomicU64::new(0);
static WEB_CLIP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 外部Web通信時に使用する標準 Chrome User-Agent 文字列
pub(crate) const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

pub use crate::similar_search::SimilarSearchUploadResult;

/// ドロップされたローカルファイル候補の情報
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFileCandidate {
    /// ファイル名（例: "sample.png", "drawing.clip"）
    pub name: String,
    /// ファイルサイズ（バイト）
    pub size: u64,
    /// 最終更新日時（ミリ秒または秒単位のタイムスタンプ、オプション）
    #[serde(alias = "last_modified")]
    pub last_modified: Option<i64>,
}

/// ドロップファイル解決結果
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveDroppedFilesResult {
    /// 配置完了したボードアイテム一覧
    pub items: Vec<BoardItem>,
    /// 実パスや既存IDを特定できなかった candidate のインデックス一覧
    #[serde(alias = "unresolved_indices")]
    pub unresolved_indices: Vec<usize>,
}

/// Base64 Data URL またはプレーンBase64文字列、あるいはバイナリVecから画像バイト列と検出された拡張子を取得する
///
/// 変更理由: フロントエンドからの巨大バイナリ配列（number[]）転送によるIPC負荷・メモリ消費を軽減するため、Base64文字列転送をサポートする。
fn extract_image_bytes(
    image_data: Option<&str>,
    image_bytes: Option<Vec<u8>>,
) -> Result<(Vec<u8>, Option<String>), AppError> {
    if let Some(raw) = image_bytes {
        if !raw.is_empty() {
            return Ok((raw, None));
        }
    }
    if let Some(data_str) = image_data {
        let trimmed = data_str.trim();
        if trimmed.is_empty() {
            return Err(AppError::invalid_argument("画像データが空です"));
        }
        use base64::Engine;
        if trimmed.starts_with("data:image/") {
            let comma_idx = trimmed.find(',').ok_or_else(|| AppError::invalid_argument("無効なData URL形式です"))?;
            let header = &trimmed[..comma_idx];
            let b64_data = &trimmed[comma_idx + 1..];
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(b64_data)
                .map_err(|e| AppError::invalid_argument(format!("Base64デコードに失敗: {}", e)))?;
            let ext = if header.contains("image/png") {
                Some("png".to_string())
            } else if header.contains("image/jpeg") {
                Some("jpg".to_string())
            } else if header.contains("image/webp") {
                Some("webp".to_string())
            } else if header.contains("image/gif") {
                Some("gif".to_string())
            } else if header.contains("image/bmp") {
                Some("bmp".to_string())
            } else {
                None
            };
            return Ok((decoded, ext));
        } else {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(trimmed)
                .map_err(|e| AppError::invalid_argument(format!("Base64デコードに失敗: {}", e)))?;
            return Ok((decoded, None));
        }
    }
    Err(AppError::invalid_argument("画像データが指定されていません"))
}


/// 監視対象フォルダを追加し走査を開始する
///
/// 変更理由: 仕様書§2.2(F-01)「既登録フォルダの子を追加しようとした場合は拒否。親を追加した場合は既存の子を削除して親で再走査」
/// に加え、空フォルダ追加時でもUIサマリ（総枚数・フォルダ一覧）が即座に同期されるよう
/// DB追加直後にカタログバージョン更新と `"catalog-changed"` イベント発行を行う。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param path 追加する監視対象ディレクトリのパス
/// @return 登録された WatchedFolder 情報
#[command]
pub async fn add_watch_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<WatchedFolder, AppError> {
    let normalized = normalize_path(&path);
    let path_obj = Path::new(&normalized);

    if !path_obj.exists() || !path_obj.is_dir() {
        warn!("監視フォルダ追加に失敗しました（存在しないディレクトリ）: path={:?}", normalized);
        return Err(AppError::invalid_argument("指定されたディレクトリが存在しません"));
    }

    // 既存フォルダ一覧を取得
    let existing = {
        let conn = state.db.reader()?;
        crate::db::repo::get_watched_folders(&conn)?
    };

    // 1. 既登録フォルダの子を追加しようとした場合は拒否
    for folder in &existing {
        if is_sub_directory(&folder.path, &normalized) {
            warn!(
                "監視フォルダ追加を拒否しました（既登録親フォルダ配下）: path={:?}, parent={:?}",
                normalized, folder.path
            );
            return Err(AppError::invalid_argument(format!(
                "指定されたフォルダは既に登録済みの親フォルダ [{}] の配下です",
                folder.path
            )));
        }
    }

    // 2. 親を追加した場合は既存の子の登録を削除
    let mut children_to_remove = Vec::new();
    for folder in &existing {
        if is_sub_directory(&normalized, &folder.path) {
            children_to_remove.push(folder.id);
        }
    }

    let watched_folder = {
        let mut conn = state.db.writer();
        for child_id in children_to_remove {
            crate::db::repo::remove_watched_folder(&mut conn, child_id)?;
        }
        let now = chrono::Utc::now().timestamp();
        crate::db::repo::add_watched_folder(&conn, &normalized, now)?
    };

    // 空フォルダ追加や初期表示の即時同期のため、走査開始前にカタログ変更を通知する
    let ver = state.bump_catalog_version();
    let _ = app.emit("catalog-changed", serde_json::json!({ "version": ver }));
    info!(
        "監視フォルダを追加しました: folder_id={}, path={:?}, catalog_version={}",
        watched_folder.id, watched_folder.path, ver
    );

    // バックグラウンドで走査を実行
    let state_clone = Arc::clone(&state);
    let folder_id = watched_folder.id;
    let norm_clone = normalized.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = crate::scanner::scan_folder(app, state_clone, folder_id, norm_clone) {
            warn!("Error during folder scanning: {:?}", e);
        }
    });

    Ok(watched_folder)
}

/// 監視フォルダのDB解除とカタログバージョン・サムネイル進捗状態の同期を実行する内部ヘルパー
///
/// 変更理由: `state.db.writer()` の Mutex ロックを必ずスコープ内で解放してから
/// `bump_catalog_version()` を呼び出すことで自己デッドロックを防ぎ、単体テストでも検証可能にするため。
///
/// @param state アプリケーション共有状態
/// @param id 解除対象の監視フォルダID
/// @return 更新後のカタログバージョン
fn remove_watch_folder_and_sync_state(state: &AppState, id: i64) -> Result<i64, AppError> {
    {
        let mut conn = state.db.writer();
        crate::db::repo::remove_watched_folder(&mut conn, id)?;
    }
    let ver = state.bump_catalog_version();
    state.init_thumb_progress();
    state.emit_thumb_progress_throttled();
    Ok(ver)
}

/// 監視対象フォルダを解除するコマンド
///
/// 変更理由: 仕様書§2.2(F-01)に基づきDBレコードのみ削除する。
/// DB書き込みロック解放後にカタログバージョン更新・サムネイル進捗リセット・`"catalog-changed"`
/// 通知を実行し、「すべての写真」表示中を含めUI側の件数とタイムラインを即時同期する。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param id 解除対象の監視フォルダID
/// @return 成功時は `Ok(())`
#[command]
pub async fn remove_watch_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<(), AppError> {
    info!("監視フォルダ解除要求を受信しました: folder_id={}", id);
    let ver = match remove_watch_folder_and_sync_state(&state, id) {
        Ok(ver) => ver,
        Err(e) => {
            warn!("監視フォルダ解除に失敗しました: folder_id={}, error={:?}", id, e);
            return Err(e);
        }
    };
    let _ = app.emit("catalog-changed", serde_json::json!({ "version": ver }));
    info!(
        "監視フォルダを解除しました: folder_id={}, catalog_version={}",
        id, ver
    );
    Ok(())
}

/// 登録済み監視フォルダ一覧を取得
#[command]
pub async fn get_watch_folders(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<WatchedFolder>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let folders = crate::db::repo::get_watched_folders(&conn)?;
        Ok::<Vec<WatchedFolder>, AppError>(folders)
    })
    .await
    .map_err(|e| AppError::internal(format!("監視フォルダ取得タスク失敗: {}", e)))?
}

/// フォルダの再走査を実行
#[command]
pub async fn rescan(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    folder_id: Option<i64>,
) -> Result<(), AppError> {
    let folders = {
        let conn = state.db.reader()?;
        crate::db::repo::get_watched_folders(&conn)?
    };

    let target_folders: Vec<WatchedFolder> = match folder_id {
        Some(fid) => folders.into_iter().filter(|f| f.id == fid).collect(),
        None => folders,
    };

    // 再走査前にプラグインディレクトリの最新状態を再読込
    // 変更理由: アプリ起動中に plugins フォルダへ追加・更新された独自形式プラグイン（.clip等）を
    // 再走査時に即時認識し、該当ファイルが走査対象から脱落するのを防止するため。
    let settings = crate::settings::load_settings(&state.data_dir);
    state.format_plugins.reload(&settings.enabled_plugins, &state.data_dir);

    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        for folder in target_folders {
            let _ = crate::scanner::scan_folder(
                app.clone(),
                Arc::clone(&state_clone),
                folder.id,
                folder.path,
            );
        }
    });

    Ok(())
}

/// タイムライン全体サマリを取得（日別件数サマリと総件数）
///
/// 変更理由: 仕様書§8.1全レコードを取得しなくてもスクロール全長を確定させるため。
/// 検索・拡張子・縦横比・サブフォルダ・タグフィルタが指定された場合もフィルタ適用後の件数とバケットをキャッシュ付きで返却する。
#[command]
pub async fn get_timeline_summary(
    state: State<'_, Arc<AppState>>,
    folder_id: Option<i64>,
    sort: Option<crate::models::TimelineSort>,
    filter: Option<TimelineFilter>,
) -> Result<TimelineSummary, AppError> {
    let current_version = state.current_catalog_version();
    let sort_val = sort.unwrap_or(crate::models::TimelineSort::TakenAtDesc);
    let filter_key = filter.as_ref().map(|f| f.cache_key()).unwrap_or_default();

    // インメモリキャッシュをまず確認（SQLiteクエリのバイパス）
    if let Some(cached) = state.get_cached_timeline_summary(folder_id, sort_val, &filter_key, current_version) {
        return Ok(cached);
    }

    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let summary = crate::db::repo::get_timeline_summary_filtered(
            &conn,
            folder_id,
            current_version,
            Some(sort_val),
            filter.as_ref(),
        )?;
        state_clone.put_cached_timeline_summary(
            folder_id,
            sort_val,
            filter_key,
            current_version,
            summary.clone(),
        );
        Ok::<TimelineSummary, AppError>(summary)
    })
    .await
    .map_err(|e| AppError::internal(format!("サマリ取得タスク失敗: {}", e)))?
}

/// タイムライン用の画像一覧をページング取得
#[command]
pub async fn get_timeline_images(
    state: State<'_, Arc<AppState>>,
    payload: GetImagesPayload,
) -> Result<Vec<ImageRecord>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let limit = payload.limit.clamp(1, 500);
        let conn = state_clone.db.reader()?;
        let images = crate::db::repo::get_timeline_images_filtered(
            &conn,
            payload.offset,
            limit,
            payload.folder_id,
            payload.sort,
            payload.filter.as_ref(),
        )?;
        Ok::<Vec<ImageRecord>, AppError>(images)
    })
    .await
    .map_err(|e| AppError::internal(format!("タイムライン画像取得タスク失敗: {}", e)))?
}


/// 単一画像の詳細情報を取得
#[command]
pub async fn get_image_detail(
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<ImageDetail, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let detail = crate::db::repo::get_image_detail(&conn, id)?
            .ok_or_else(|| AppError::not_found("画像が見つかりません"))?;
        Ok::<ImageDetail, AppError>(detail)
    })
    .await
    .map_err(|e| AppError::internal(format!("画像詳細取得タスク失敗: {}", e)))?
}

/// 画面外近傍画像のサムネイルを優先度 MID で事前生成キューに登録
///
/// 変更理由: 仕様書§7「② prefetch コマンド（画面外近傍）→ 優先度 MID」
#[command]
pub async fn prefetch_thumbnails(
    state: State<'_, Arc<AppState>>,
    ids: Vec<i64>,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        if ids.is_empty() {
            return Ok::<(), AppError>(());
        }
        let conn = state_clone.db.reader()?;
        let items = crate::db::repo::get_thumb_sources_with_status(&conn, &ids)?;
        state_clone.warm_thumb_lookup_cache(items.iter().map(|(s, _)| s.clone()));
        for (src, status) in items {
            if status == 0 {
                state_clone.thumb_pipeline.enqueue_source(&src, JobPriority::Mid);
            }
        }
        Ok::<(), AppError>(())
    })
    .await
    .map_err(|e| AppError::internal(format!("先読みタスク失敗: {}", e)))?
}

/// アーカイブ仮想パス（`<archive_path>!/<inner_path>`）を外部アプリで開けるよう、必要に応じて一時ファイルへ抽出する
///
/// 変更理由: 外部ペイントソフトやOS既定アプリは `!/` を含む仮想パスを直接認識できないため、
/// アーカイブ内画像に対してのみオンデマンドで `cache_dir/archive_preview_temp/` に1枚だけ一時展開して実パスを渡す。
fn resolve_virtual_path_to_real_or_temp(
    state: &AppState,
    raw_path: &str,
) -> Result<String, AppError> {
    if let Some((archive_path_str, inner_path_str)) =
        crate::plugins::split_archive_virtual_path(raw_path)
    {
        let bytes = state
            .format_plugins
            .extract_archive_entry(Path::new(archive_path_str), inner_path_str)
            .map_err(|e| AppError::io(format!("アーカイブ内ファイルの抽出に失敗: {}", e)))?;

        let temp_dir = state.cache_dir.join("archive_preview_temp");
        std::fs::create_dir_all(&temp_dir)
            .map_err(|e| AppError::io(format!("一時展開ディレクトリの作成に失敗: {}", e)))?;

        let hash_prefix = &blake3::hash(raw_path.as_bytes()).to_hex()[..12];
        let raw_file_name = inner_path_str
            .rsplit('/')
            .next()
            .unwrap_or("preview.png");
        let safe_name: String = raw_file_name
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '.' || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let temp_file = temp_dir.join(format!("{}_{}", hash_prefix, safe_name));
        std::fs::write(&temp_file, &bytes)
            .map_err(|e| AppError::io(format!("一時ファイルの書き出しに失敗: {}", e)))?;
        Ok(temp_file.to_string_lossy().to_string())
    } else {
        Ok(raw_path.to_string())
    }
}

/// OSのファイルマネージャ（エクスプローラ）で該当ファイルを表示
///
/// 変更理由: 仕様書§2.2(F-12)「OSのファイルマネージャで該当ファイルを表示」
/// アーカイブ仮想パス（`!/` を含む）の場合は親アーカイブファイルを選択状態で表示する。
#[command]
pub async fn reveal_in_file_manager(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<(), AppError> {
    let raw_path_str = {
        let conn = state.db.reader()?;
        crate::db::repo::get_image_file_info(&conn, id)?
            .map(|(p, _, _, _)| p)
            .ok_or_else(|| AppError::not_found("画像が見つかりません"))?
    };

    let path_str = crate::plugins::split_archive_virtual_path(&raw_path_str)
        .map(|(arch, _)| arch.to_string())
        .unwrap_or(raw_path_str);

    #[cfg(target_os = "android")]
    {
        crate::android_native::open_folder(&app, &path_str)?;
        Ok(())
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &path_str);
        Ok(())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .reveal_item_in_dir(path_str)
            .map_err(|e| AppError::internal(format!("エクスプローラ表示に失敗: {}", e)))?;
        Ok(())
    }
}

/// 表示範囲（ビューポート）の画像ID群を登録し、優先度付きパイプラインの世代を進める
///
/// 変更理由:
/// 1. 取得した `ThumbSource` を `thumb_lookup_cache` に一括ウォームアップし、`thumb://` リクエスト時の DB 参照を排除する。
/// 2. 未生成（`thumb_status == 0`）の画像のみをパイプラインへ投入し、空時は不要なワーカー起床を防ぐ。
#[command]
pub async fn set_viewport(
    state: State<'_, Arc<AppState>>,
    visible_ids: Vec<i64>,
    nearby_ids: Vec<i64>,
) -> Result<serde_json::Value, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut all_ids = Vec::with_capacity(visible_ids.len() + nearby_ids.len());
        all_ids.extend_from_slice(&visible_ids);
        all_ids.extend_from_slice(&nearby_ids);
        all_ids.sort_unstable();
        all_ids.dedup();

        let fetched = if all_ids.is_empty() {
            Vec::new()
        } else {
            let conn = state_clone.db.reader()?;
            crate::db::repo::get_thumb_sources_with_status(&conn, &all_ids)?
        };

        let mut by_id: std::collections::HashMap<i64, (crate::db::repo::ThumbSource, i32)> =
            std::collections::HashMap::with_capacity(fetched.len());
        let mut to_warm = Vec::with_capacity(fetched.len());
        for (src, status) in fetched {
            to_warm.push(src.clone());
            by_id.insert(src.id, (src, status));
        }
        state_clone.warm_thumb_lookup_cache(to_warm);

        let visible: Vec<_> = visible_ids
            .iter()
            .filter_map(|id| by_id.get(id))
            .filter(|(_, status)| *status == 0)
            .map(|(src, _)| src.clone())
            .collect();
        let nearby: Vec<_> = nearby_ids
            .iter()
            .filter_map(|id| by_id.get(id))
            .filter(|(_, status)| *status == 0)
            .map(|(src, _)| src.clone())
            .collect();

        let gen = state_clone.thumb_pipeline.set_viewport(&visible, &nearby);
        Ok::<serde_json::Value, AppError>(serde_json::json!({
            "generation": gen,
            "visibleCount": visible.len(),
            "nearbyCount": nearby.len()
        }))
    })
    .await
    .map_err(|e| AppError::internal(format!("ビューポート更新タスク失敗: {}", e)))?
}

/// サムネイル生成に失敗した画像の一覧を取得
#[command]
pub async fn get_failed_thumbnails(
    state: State<'_, Arc<AppState>>,
    limit: Option<usize>,
) -> Result<Vec<crate::models::FailedImageRecord>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let failed = crate::db::repo::get_failed_thumb_images(&conn, limit.unwrap_or(100))?;
        Ok::<Vec<crate::models::FailedImageRecord>, AppError>(failed)
    })
    .await
    .map_err(|e| AppError::internal(format!("失敗サムネ一覧取得タスク失敗: {}", e)))?
}

/// 直近のログ一覧を取得
#[command]
pub async fn get_logs(
    limit: Option<usize>,
) -> Result<Vec<crate::models::LogEntry>, AppError> {
    if let Some(manager) = crate::logger::get_log_manager() {
        Ok(manager.get_recent_logs(limit.unwrap_or(200)))
    } else {
        Ok(Vec::new())
    }
}

/// ログ保存先ディレクトリをOSのファイルマネージャで開く
#[command]
pub async fn open_log_folder(
    app: AppHandle,
) -> Result<serde_json::Value, AppError> {
    if let Some(manager) = crate::logger::get_log_manager() {
        let dir = manager.log_dir();
        let dir_str = dir.to_string_lossy().to_string();

        #[cfg(target_os = "android")]
        {
            let _ = crate::android_native::open_folder(&app, &dir_str);
        }
        #[cfg(target_os = "ios")]
        {
            let _ = &app;
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            use tauri_plugin_opener::OpenerExt;
            let _ = app.opener().reveal_item_in_dir(&dir_str);
        }

        Ok(serde_json::json!({ "success": true, "path": dir_str }))
    } else {
        Err(AppError::internal("ロガーが初期化されていません"))
    }
}

/// サムネイル生成キューをクリアする
#[command]
pub async fn clear_queue(state: State<'_, Arc<AppState>>) -> Result<serde_json::Value, AppError> {
    let gen = state.thumb_pipeline.clear_queue();
    Ok(serde_json::json!({
        "generation": gen,
        "status": "cleared"
    }))
}

/// 未生成サムネイルを再走査してキューに登録する
#[command]
pub async fn rescan_missing_thumbnails(state: State<'_, Arc<AppState>>) -> Result<serde_json::Value, AppError> {
    let writer = state.db.writer();
    let reset_count = crate::db::repo::reset_failed_thumbnails(&writer).unwrap_or(0);
    state.thumb_pipeline.trigger_background_refill();
    state.init_thumb_progress();
    state.emit_thumb_progress_throttled();
    info!("Reset thumbnail failure flags (Targets: {})", reset_count);
    Ok(serde_json::json!({
        "success": true,
        "resetCount": reset_count
    }))
}

/// サムネイル生成進捗状況を取得（インメモリアトミックカウンタからO(1)即時取得）
///
/// 変更理由: 全画像テーブルに対するCOUNT(*)×3回のフルスキャンを廃止し、
/// メモリ上のAtomicU64カウンタから即座に返却してDBクエリ負荷を解消する。
#[command]
pub async fn get_thumb_progress(state: State<'_, Arc<AppState>>) -> Result<ThumbProgress, AppError> {
    let total = state.thumb_total.load(std::sync::atomic::Ordering::Relaxed);
    let raw_done = state.thumb_done.load(std::sync::atomic::Ordering::Relaxed);
    let raw_failed = state.thumb_failed.load(std::sync::atomic::Ordering::Relaxed);

    let done = raw_done.min(total);
    let failed = raw_failed.min(total.saturating_sub(done));

    Ok(ThumbProgress {
        done,
        failed,
        total,
    })
}

/// ウィンドウ状態設定ファイルのパスを取得
pub fn get_window_state_path() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata)
            .join("com.imagemediaviewer.desktop")
            .join("window_state.json");
    }
    if let Some(data_dir) = dirs::data_dir() {
        return data_dir
            .join("com.imagemediaviewer.desktop")
            .join("window_state.json");
    }
    PathBuf::from("window_state.json")
}

/// 同期的にウィンドウ状態を取得
pub fn get_window_state_sync() -> Result<WindowState, AppError> {
    let path = get_window_state_path();
    if let Ok(content) = std::fs::read_to_string(&path) {
        if let Ok(state) = serde_json::from_str::<WindowState>(&content) {
            return Ok(state);
        }
    }
    Ok(WindowState::default())
}

/// 同期的にウィンドウ状態を保存
pub fn save_window_state_sync(state: &WindowState) -> Result<(), AppError> {
    let path = get_window_state_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| AppError::internal(format!("ウィンドウ状態のシリアライズに失敗: {}", e)))?;
    std::fs::write(&path, json)
        .map_err(|e| AppError::internal(format!("ウィンドウ状態の保存に失敗: {}", e)))?;
    Ok(())
}

/// ウィンドウ状態を取得
#[command]
pub async fn get_window_state() -> Result<WindowState, AppError> {
    get_window_state_sync()
}

/// ウィンドウ状態を保存
#[command]
pub async fn save_window_state(state: WindowState) -> Result<(), AppError> {
    save_window_state_sync(&state)
}

/// ムードボード一覧を取得
#[command]
pub async fn get_boards(state: State<'_, Arc<AppState>>) -> Result<Vec<Board>, AppError> {
    let conn = state.db.reader()?;
    let boards = crate::db::repo::get_boards(&conn)?;
    Ok(boards)
}

/// ムードボードを新規作成するコマンド
///
/// 変更理由: ボード新規作成操作のトレーサビリティ向上のため、成功時・失敗時の診断ログを記録する。
///
/// @param state アプリケーション共有状態
/// @param payload 作成するボード名・背景色ペイロード
/// @return 作成された Board レコード
#[command]
pub async fn create_board(
    state: State<'_, Arc<AppState>>,
    payload: CreateBoardPayload,
) -> Result<Board, AppError> {
    let writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    match crate::db::repo::create_board(&writer, &payload, now) {
        Ok(board) => {
            info!(
                "ムードボードを作成しました: board_id={}, name={:?}",
                board.id, board.name
            );
            Ok(board)
        }
        Err(e) => {
            warn!(
                "ムードボードの作成に失敗しました: name={:?}, error={:?}",
                payload.name, e
            );
            Err(e.into())
        }
    }
}

/// ムードボードの設定・名称・カメラ位置を更新するコマンド
///
/// 変更理由: ボード名変更や設定変更時のトラブル調査を容易にするため成否ログを記録する。
///
/// @param state アプリケーション共有状態
/// @param id 更新対象ボードID
/// @param payload 更新フィールドペイロード
/// @return 成功フラグ JSON
#[command]
pub async fn update_board(
    state: State<'_, Arc<AppState>>,
    id: i64,
    payload: UpdateBoardPayload,
) -> Result<serde_json::Value, AppError> {
    let mut writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    if let Err(e) = crate::db::repo::update_board(&mut writer, id, &payload, now) {
        warn!(
            "ムードボードの更新に失敗しました: board_id={}, error={:?}",
            id, e
        );
        return Err(e.into());
    }
    info!(
        "ムードボードを更新しました: board_id={}, name={:?}",
        id, payload.name
    );
    Ok(serde_json::json!({ "success": true }))
}

/// どのボードからも参照されなくなったクリップボード保存画像およびWebクリップ画像をDB・サムネイル・ディスクからクリーンアップする
///
/// 変更理由: クリップボード貼り付け画像やWebドロップ画像がボードから削除された際、孤立した一時ファイルやDBレコードを自動回収するため。
/// また、他パスから同一 quick_hash が参照されている場合は誤ってサムネイルを削除しない。
///
/// @param state アプリケーション共有状態
pub fn cleanup_orphan_clipboard_files(state: &AppState) {
    for folder_name in &["clipboard_images", "web_clips"] {
        let raw_dir = state.data_dir.join(folder_name);
        let norm_dir = PathBuf::from(normalize_path(&raw_dir.to_string_lossy()));
        let cleaned_with_ref: Vec<(i64, String, String, bool)> = {
            let writer = state.db.writer();
            let cleaned =
                crate::db::repo::cleanup_orphan_clipboard_images(&writer, &norm_dir).unwrap_or_default();
            cleaned
                .into_iter()
                .map(|(id, fp, qh)| {
                    let still_ref = crate::db::repo::is_quick_hash_referenced(&writer, &qh).unwrap_or(true);
                    (id, fp, qh, still_ref)
                })
                .collect()
        };
        for (_id, file_path, quick_hash, still_referenced) in cleaned_with_ref {
            let _ = std::fs::remove_file(&file_path);
            if !still_referenced {
                state.remove_thumb_from_memory(&quick_hash);
                let _ = state.thumb_store.delete(&quick_hash);
            }
        }
    }
}

/// ドロップされた外部ファイル（またはフォルダ直下の画像）をインデックスし、ムードボードの指定座標へ配置する共通処理
///
/// 変更理由: 監視フォルダに含まれない画像ファイルでもタイムラインに混入させず（folder_id = 0）、
/// ムードボード上に直接ドロップして配置・表示できるようにするため。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param paths ドロップされたファイルまたはフォルダのパス一覧
/// @param x 配置先のキャンバスX座標（オプション）
/// @param y 配置先のキャンバスY座標（オプション）
/// @return 更新後のボード内全アイテム一覧
pub fn register_dropped_paths_to_board_core(
    state: &AppState,
    board_id: i64,
    paths: Vec<String>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    let mut target_files: Vec<PathBuf> = Vec::new();

    for raw in paths {
        let p = PathBuf::from(raw.trim());
        if !p.exists() {
            continue;
        }
        if p.is_file() {
            if crate::scanner::walker::is_supported_image(&p, &state.format_plugins) {
                target_files.push(p);
            }
        } else if p.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&p) {
                let mut dir_files: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path())
                    .filter(|ep| ep.is_file() && crate::scanner::walker::is_supported_image(ep, &state.format_plugins))
                    .collect();
                dir_files.sort();
                target_files.extend(dir_files);
            }
        }
    }

    if target_files.is_empty() {
        return Err(AppError::invalid_argument("対応する画像ファイルが見つかりませんでした"));
    }

    let now = chrono::Utc::now().timestamp();
    let mut prepared_records: Vec<crate::db::repo::NewImageRecord> = Vec::with_capacity(target_files.len());

    for file_path in &target_files {
        let norm_path = normalize_path(&file_path.to_string_lossy());
        let meta = std::fs::metadata(file_path)
            .map_err(|e| AppError::io(format!("ファイル情報の取得に失敗: {}", e)))?;
        let size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(now);

        let mut file = std::fs::File::open(file_path)
            .map_err(|e| AppError::io(format!("ファイルのオープンに失敗: {}", e)))?;
        let quick_hash = crate::pipeline::hash::calculate_quick_hash_from_file(&mut file, size)
            .map_err(|e| AppError::io(format!("ハッシュ計算に失敗: {}", e)))?;
        let img_meta = crate::pipeline::exif::extract_metadata_from_file_with_plugins(
            file_path,
            &mut file,
            mtime,
            Some(&state.format_plugins),
        );

        prepared_records.push(crate::db::repo::NewImageRecord {
            folder_id: 0, // 後続のDB書き込み時に監視フォルダ該当判定を行う
            file_path: norm_path,
            file_size: size,
            file_mtime: mtime,
            taken_at: img_meta.taken_at,
            taken_at_source: img_meta.taken_at_source,
            width: img_meta.width,
            height: img_meta.height,
            orientation: img_meta.orientation,
            format: img_meta.format,
            quick_hash,
            indexed_at: now,
            source_url: None,
        });
    }

    let mut image_ids = Vec::with_capacity(prepared_records.len());
    let mut thumbs_to_enqueue = Vec::new();

    let items = {
        let mut writer = state.db.writer();
        for mut rec in prepared_records {
            rec.folder_id = crate::db::repo::find_matching_watched_folder_id(&writer, &rec.file_path)?;
            let img_id = crate::db::repo::upsert_single_image_and_get_id(&writer, &rec)?;
            image_ids.push(img_id);
            if let Ok(Some(src)) = crate::db::repo::get_thumb_source(&writer, img_id) {
                if src.thumb_status != 1 {
                    thumbs_to_enqueue.push(src);
                }
            }
        }
        crate::db::repo::add_board_items_at(&mut writer, board_id, &image_ids, x, y, now)?
    };

    for src in thumbs_to_enqueue {
        state.thumb_pipeline.enqueue_source(&src, JobPriority::High);
    }

    Ok(items)
}

/// クリップボード上の画像バイナリをアプリ管理領域へ保存し、ムードボードの指定座標へ配置する共通処理
///
/// 変更理由: どこにもファイルとして保存されていないクリップボード上の画像を、
/// ムードボード上に直接貼り付けて永続的に表示・管理できるようにするため。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param image_bytes 画像バイナリデータ
/// @param extension 拡張子（"png", "jpg", "webp" 等、省略時は "png"）
/// @param x 配置先のキャンバスX座標（オプション）
/// @param y 配置先のキャンバスY座標（オプション）
/// @return 更新後のボード内全アイテム一覧
pub fn register_clipboard_image_to_board_core(
    state: &AppState,
    board_id: i64,
    image_bytes: &[u8],
    extension: Option<&str>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    if image_bytes.is_empty() {
        return Err(AppError::invalid_argument("クリップボードの画像データが空です"));
    }

    let ext = extension
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"))
        .unwrap_or_else(|| "png".to_string());

    let hash_hex = blake3::hash(image_bytes).to_hex().to_string();
    let clip_dir = state.data_dir.join("clipboard_images");
    std::fs::create_dir_all(&clip_dir)
        .map_err(|e| AppError::io(format!("クリップボード保存用フォルダの作成に失敗: {}", e)))?;

    // 同一ハッシュの既存クリップファイルがあれば再利用し、なければ連番で作成
    let existing_path = std::fs::read_dir(&clip_dir).ok().and_then(|entries| {
        entries.flatten().find_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!("clip_{}", &hash_hex[..24])) {
                Some(e.path())
            } else {
                None
            }
        })
    });

    let file_path = match existing_path {
        Some(p) => p,
        None => {
            let seq = CLIPBOARD_SEQ.fetch_add(1, Ordering::Relaxed);
            let p = clip_dir.join(format!("clip_{}_{}.{}", &hash_hex[..24], seq, ext));
            std::fs::write(&p, image_bytes)
                .map_err(|e| AppError::io(format!("クリップボード画像の保存に失敗: {}", e)))?;
            p
        }
    };

    register_dropped_paths_to_board_core(
        state,
        board_id,
        vec![file_path.to_string_lossy().to_string()],
        x,
        y,
    )
}

/// ムードボードを削除するコマンド
///
/// 変更理由: ボード削除時のDB記録成否を診断可能にし、削除後に孤立クリップ画像も確実に回収する。
///
/// @param state アプリケーション共有状態
/// @param id 削除対象ボードID
/// @return 成功フラグ JSON
#[command]
pub async fn delete_board(
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<serde_json::Value, AppError> {
    let delete_result = {
        let writer = state.db.writer();
        crate::db::repo::delete_board(&writer, id)
    };
    if let Err(e) = delete_result {
        warn!(
            "ムードボードの削除に失敗しました: board_id={}, error={:?}",
            id, e
        );
        return Err(e.into());
    }
    cleanup_orphan_clipboard_files(&state);
    info!("ムードボードを削除しました: board_id={}", id);
    Ok(serde_json::json!({ "success": true }))
}

/// ボード内の画像アイテム一覧を取得
#[command]
pub async fn get_board_items(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
) -> Result<Vec<BoardItem>, AppError> {
    let conn = state.db.reader()?;
    let items = crate::db::repo::get_board_items(&conn, board_id)?;
    Ok(items)
}

/// ボードに画像アイテムを追加
#[command]
pub async fn add_board_items(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    image_ids: Vec<i64>,
) -> Result<Vec<BoardItem>, AppError> {
    let mut writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    let items = crate::db::repo::add_board_items(&mut writer, board_id, &image_ids, now)?;
    Ok(items)
}

/// ムードボードへ直接ドロップされた画像ファイル群を登録・配置する
///
/// @param state アプリケーション共有状態
/// @param board_id ボードID
/// @param paths ドロップされたファイルパス配列
/// @param x 配置先X座標（オプション）
/// @param y 配置先Y座標（オプション）
/// @return ボード内アイテム一覧
#[command]
pub async fn add_dropped_files_to_board(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    paths: Vec<String>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        register_dropped_paths_to_board_core(&state_clone, board_id, paths, x, y)
    })
    .await
    .map_err(|e| AppError::internal(format!("ドロップ処理タスク失敗: {}", e)))?
}

/// クリップボード上の画像をムードボードへ直接貼り付け・配置する
///
/// 変更理由: 巨大画像によるIPC負荷を軽減するため、Base64文字列（image_data）による転送をサポートする。
///
/// @param state アプリケーション共有状態
/// @param board_id ボードID
/// @param image_bytes 画像バイナリ配列（後方互換用、オプション）
/// @param image_data Base64 Data URL またはプレーンBase64文字列（オプション）
/// @param extension 画像拡張子（省略時は "png"）
/// @param x 配置先X座標（オプション）
/// @param y 配置先Y座標（オプション）
/// @return ボード内アイテム一覧
#[command]
pub async fn add_clipboard_image_to_board(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    image_bytes: Option<Vec<u8>>,
    image_data: Option<String>,
    extension: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    let (bytes, detected_ext) = extract_image_bytes(image_data.as_deref(), image_bytes)?;
    let final_ext = extension.or(detected_ext);
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        register_clipboard_image_to_board_core(
            &state_clone,
            board_id,
            &bytes,
            final_ext.as_deref(),
            x,
            y,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("クリップボード貼り付けタスク失敗: {}", e)))?
}

/// Webからドロップまたは取得された画像データをアプリ領域へ保存し、元のURLを保持してムードボードへ配置する共通処理
///
/// 変更理由: Webブラウザ（Chrome/Firefox）からの画像D&Dにおいて、画像実体を安全にローカル保存しつつ
/// 元のWeb画像URL（source_url）をDBに記録し、後からブラウザで開けるようにするため。
/// Base64（image_data）による高速転送、HTML混入ガード（Content-Type）、50MBサイズ上限、連番による一意化に対応。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param image_bytes 画像バイナリデータ（オプション）
/// @param image_data Base64 Data URL またはプレーンBase64文字列（オプション）
/// @param image_url 画像自体のダウンロード用URL（オプション）
/// @param source_url 元記事・出典WebページのURL（オプション）
/// @param extension 拡張子（オプション）
/// @param x 配置先のキャンバスX座標（オプション）
/// @param y 配置先のキャンバスY座標（オプション）
/// @return 更新後のボード内全アイテム一覧
pub fn register_web_image_to_board_core(
    state: &AppState,
    board_id: i64,
    image_bytes: Option<Vec<u8>>,
    image_data: Option<&str>,
    image_url: Option<&str>,
    source_url: Option<&str>,
    extension: Option<&str>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    let has_bytes = image_bytes.as_ref().map_or(false, |b| !b.is_empty());
    let has_data = image_data.map_or(false, |s| !s.trim().is_empty());

    let (bytes, detected_ext) = if has_bytes || has_data {
        extract_image_bytes(image_data, image_bytes)?
    } else {
        let download_url = image_url
            .or(source_url)
            .ok_or_else(|| AppError::invalid_argument("画像データまたはURLが指定されていません"))?;
        let trimmed = download_url.trim();
        if trimmed.starts_with("data:image/") {
            extract_image_bytes(Some(trimmed), None)?
        } else if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            let agent = ureq::AgentBuilder::new()
                .timeout(std::time::Duration::from_secs(10))
                .build();
            let user_agent = CHROME_USER_AGENT;
            let accept_hdr = "image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
            let referer_candidate = source_url
                .map(|s| s.trim())
                .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
                .map(|s| s.to_string())
                .or_else(|| {
                    url::Url::parse(trimmed)
                        .ok()
                        .map(|u| format!("{}://{}/", u.scheme(), u.host_str().unwrap_or("")))
                });

            let mut req = agent
                .get(trimmed)
                .set("User-Agent", user_agent)
                .set("Accept", accept_hdr);
            if let Some(ref referer) = referer_candidate {
                req = req.set("Referer", referer);
            }

            let response = match req.call() {
                Ok(resp) => resp,
                Err(_) if referer_candidate.is_some() => {
                    // Referer付きで失敗した場合はRefererなしでフォールバック再試行
                    agent
                        .get(trimmed)
                        .set("User-Agent", user_agent)
                        .set("Accept", accept_hdr)
                        .call()
                        .map_err(|e| AppError::io(format!("Web画像のダウンロードに失敗: {}", e)))?
                }
                Err(e) => return Err(AppError::io(format!("Web画像のダウンロードに失敗: {}", e))),
            };

            let content_type = response.header("Content-Type").unwrap_or("").to_lowercase();
            if content_type.contains("text/html") || content_type.contains("application/xhtml") {
                return Err(AppError::invalid_argument("指定されたURLは画像ではなくWebページ(HTML)です"));
            }

            let ext = if content_type.contains("image/png") {
                Some("png".to_string())
            } else if content_type.contains("image/jpeg") {
                Some("jpg".to_string())
            } else if content_type.contains("image/webp") {
                Some("webp".to_string())
            } else if content_type.contains("image/gif") {
                Some("gif".to_string())
            } else if content_type.contains("image/bmp") {
                Some("bmp".to_string())
            } else {
                None
            };

            const MAX_WEB_IMAGE_SIZE: u64 = 50 * 1024 * 1024; // 50MB上限
            let mut reader = response.into_reader().take(MAX_WEB_IMAGE_SIZE + 1);
            let mut buffer = Vec::new();
            reader.read_to_end(&mut buffer)
                .map_err(|e| AppError::io(format!("画像レスポンスの読み取りに失敗: {}", e)))?;
            if buffer.len() as u64 > MAX_WEB_IMAGE_SIZE {
                return Err(AppError::invalid_argument("Web画像のサイズが上限(50MB)を超えています"));
            }
            (buffer, ext)
        } else {
            return Err(AppError::invalid_argument("未対応のURL形式です"));
        }
    };

    if bytes.is_empty() {
        return Err(AppError::invalid_argument("画像データが空です"));
    }

    let ext = extension
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .or(detected_ext)
        .or_else(|| {
            if bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
                Some("png".to_string())
            } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
                Some("jpg".to_string())
            } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
                Some("webp".to_string())
            } else if bytes.starts_with(b"GIF8") {
                Some("gif".to_string())
            } else if bytes.starts_with(b"BM") {
                Some("bmp".to_string())
            } else {
                None
            }
        })
        .filter(|s| matches!(s.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"))
        .unwrap_or_else(|| "png".to_string());

    let hash_hex = blake3::hash(&bytes).to_hex().to_string();
    let clips_dir = state.data_dir.join("web_clips");
    std::fs::create_dir_all(&clips_dir)
        .map_err(|e| AppError::io(format!("Web保存用フォルダの作成に失敗: {}", e)))?;

    // 同一ハッシュの既存クリップファイルがあれば再利用し、なければ連番で作成
    let existing_path = std::fs::read_dir(&clips_dir).ok().and_then(|entries| {
        entries.flatten().find_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with(&format!("web_{}", &hash_hex[..24])) {
                Some(e.path())
            } else {
                None
            }
        })
    });

    let file_path = match existing_path {
        Some(p) => p,
        None => {
            let seq = WEB_CLIP_SEQ.fetch_add(1, Ordering::Relaxed);
            let p = clips_dir.join(format!("web_{}_{}.{}", &hash_hex[..24], seq, ext));
            std::fs::write(&p, &bytes)
                .map_err(|e| AppError::io(format!("Web画像の保存に失敗: {}", e)))?;
            p
        }
    };

    let norm_path = normalize_path(&file_path.to_string_lossy());
    let meta = std::fs::metadata(&file_path)
        .map_err(|e| AppError::io(format!("ファイル情報の取得に失敗: {}", e)))?;
    let size = meta.len();
    let now = chrono::Utc::now().timestamp();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(now);

    let mut file = std::fs::File::open(&file_path)
        .map_err(|e| AppError::io(format!("ファイルのオープンに失敗: {}", e)))?;
    let quick_hash = crate::pipeline::hash::calculate_quick_hash_from_file(&mut file, size)
        .map_err(|e| AppError::io(format!("ハッシュ計算に失敗: {}", e)))?;
    let img_meta = crate::pipeline::exif::extract_metadata_from_file_with_plugins(
        &file_path,
        &mut file,
        mtime,
        Some(&state.format_plugins),
    );

    // 出典元URL: 明示的な source_url（記事URL）があればそれを優先し、なければ image_url を記録
    let final_source_url = source_url
        .or(image_url)
        .map(|s| s.trim())
        .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
        .map(|s| s.to_string());

    let record = crate::db::repo::NewImageRecord {
        folder_id: 0,
        file_path: norm_path,
        file_size: size,
        file_mtime: mtime,
        taken_at: img_meta.taken_at,
        taken_at_source: img_meta.taken_at_source,
        width: img_meta.width,
        height: img_meta.height,
        orientation: img_meta.orientation,
        format: img_meta.format,
        quick_hash,
        indexed_at: now,
        source_url: final_source_url,
    };

    let mut thumbs_to_enqueue = Vec::new();
    let items = {
        let mut writer = state.db.writer();
        let img_id = crate::db::repo::upsert_single_image_and_get_id(&writer, &record)?;
        if let Ok(Some(src)) = crate::db::repo::get_thumb_source(&writer, img_id) {
            if src.thumb_status != 1 {
                thumbs_to_enqueue.push(src);
            }
        }
        crate::db::repo::add_board_items_at(&mut writer, board_id, &[img_id], x, y, now)?
    };

    for src in thumbs_to_enqueue {
        state.thumb_pipeline.enqueue_source(&src, JobPriority::High);
    }

    Ok(items)
}

/// Webからドロップされた画像バイナリ、Base64データ、またはURLを登録し、ムードボードに配置
///
/// 変更理由: ブラウザ（Chrome/Firefox）からの画像D&Dを受け入れ、元URL（source_url）とともに
/// 安全にローカルへ保存・永続化してボード上に配置するため。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param image_bytes 画像バイナリデータ（オプション）
/// @param image_data Base64 Data URL またはプレーンBase64文字列（オプション）
/// @param image_url 画像ダウンロード用URL（オプション）
/// @param source_url 元記事・出典WebページのURL（オプション）
/// @param extension 拡張子（オプション）
/// @param x 配置キャンバスX座標（オプション）
/// @param y 配置キャンバスY座標（オプション）
/// @return 更新後のボード内全アイテム一覧
#[command]
pub async fn add_web_image_to_board(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    image_bytes: Option<Vec<u8>>,
    image_data: Option<String>,
    image_url: Option<String>,
    source_url: Option<String>,
    extension: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Vec<BoardItem>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        register_web_image_to_board_core(
            &state_clone,
            board_id,
            image_bytes,
            image_data.as_deref(),
            image_url.as_deref(),
            source_url.as_deref(),
            extension.as_deref(),
            x,
            y,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("Web画像追加タスク失敗: {}", e)))?
}

/// 画像の元URLをOSの既定ブラウザで開く
///
/// 変更理由: Webからドロップされた画像の出典元ページ・高解像度画像をOS既定のブラウザで開くため。
/// @param app Tauriアプリケーションハンドル
/// @param url 開く対象のWeb URL (http:// または https://)
#[command]
pub async fn open_source_url(
    app: AppHandle,
    url: String,
) -> Result<(), AppError> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(AppError::invalid_argument("有効なWeb URL(http/https)ではありません"));
    }

    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| AppError::internal(format!("ブラウザでのURLオープンに失敗: {}", e)))?;

    Ok(())
}

/// エクスプローラ等からドロップされたファイル群の実体や既存登録を逆引きし、ムードボードに配置する共通処理
///
/// 変更理由: dragDropEnabled: false の環境下でエクスプローラからドロップされた際、
/// DOMのFileオブジェクトからはフルパスが得られないが、ファイル名・サイズ・更新時刻から
/// 既存カタログまたは監視フォルダ／デスクトップ配下の実パスを逆引きして、
/// 無駄なWebクリップ複製を防ぎ、.clip等のプラグイン独自形式も確実にインデックス配置できるようにするため。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param candidates ドロップされたファイル候補一覧
/// @param base_x 配置開始X座標（オプション）
/// @param base_y 配置開始Y座標（オプション）
/// @return 配置結果と未解決候補のインデックス一覧
pub fn resolve_dropped_files_to_board_core(
    state: &AppState,
    board_id: i64,
    candidates: Vec<DroppedFileCandidate>,
    base_x: Option<f64>,
    base_y: Option<f64>,
) -> Result<ResolveDroppedFilesResult, AppError> {
    let mut direct_image_ids: Vec<(usize, i64)> = Vec::new();
    let mut resolved_paths: Vec<(usize, PathBuf)> = Vec::new();
    let mut unresolved_indices: Vec<usize> = Vec::new();

    {
        let conn = state.db.reader()?;
        let watched_folders = crate::db::repo::get_watched_folders(&conn)?;

        // 候補探索用ディレクトリ一覧（監視フォルダ + 一般的なフォルダ）
        let mut search_dirs: Vec<PathBuf> = watched_folders
            .iter()
            .map(|f| PathBuf::from(&f.path))
            .filter(|p| p.exists() && p.is_dir())
            .collect();

        if let Some(dl) = dirs::download_dir() {
            if dl.exists() && !search_dirs.contains(&dl) {
                search_dirs.push(dl);
            }
        }
        if let Some(desk) = dirs::desktop_dir() {
            if desk.exists() && !search_dirs.contains(&desk) {
                search_dirs.push(desk);
            }
        }
        if let Some(pic) = dirs::picture_dir() {
            if pic.exists() && !search_dirs.contains(&pic) {
                search_dirs.push(pic);
            }
        }
        if let Some(doc) = dirs::document_dir() {
            if doc.exists() && !search_dirs.contains(&doc) {
                search_dirs.push(doc);
            }
        }

        for (idx, cand) in candidates.into_iter().enumerate() {
            let mtime_secs = cand.last_modified.map(|m| {
                if m > 1_000_000_000_000 {
                    m / 1000
                } else {
                    m
                }
            });

            // 1. カタログDBから逆引き
            if let Ok(Some((img_id, _path))) = crate::db::repo::find_image_by_filename_and_size(
                &conn,
                &cand.name,
                cand.size,
                mtime_secs,
            ) {
                direct_image_ids.push((idx, img_id));
                continue;
            }

            // 2. 実ファイルシステムから検索（監視フォルダ & ユーザーフォルダ）
            let mut found_path: Option<PathBuf> = None;
            for dir in &search_dirs {
                // 直下を素早く確認
                let direct_child = dir.join(&cand.name);
                if direct_child.is_file() {
                    if let Ok(meta) = direct_child.metadata() {
                        if meta.len() == cand.size {
                            found_path = Some(direct_child);
                            break;
                        }
                    }
                }

                // 直下になければ深さ3階層まで探索
                for entry in walkdir::WalkDir::new(dir)
                    .max_depth(3)
                    .into_iter()
                    .filter_entry(|e| {
                        let name = e.file_name().to_string_lossy();
                        !name.starts_with('.')
                            && name != "node_modules"
                            && name != "target"
                            && name != "AppData"
                    })
                    .flatten()
                {
                    if entry.file_type().is_file()
                        && entry.file_name().to_string_lossy() == cand.name
                    {
                        if let Ok(meta) = entry.metadata() {
                            if meta.len() == cand.size {
                                found_path = Some(entry.into_path());
                                break;
                            }
                        }
                    }
                }
                if found_path.is_some() {
                    break;
                }
            }

            if let Some(p) = found_path {
                resolved_paths.push((idx, p));
            } else {
                unresolved_indices.push(idx);
            }
        }
    }

    // 解決したアイテムを配置
    let now = chrono::Utc::now().timestamp();

    // A. 既存の image_id で見つかったものを配置
    if !direct_image_ids.is_empty() {
        let mut writer = state.db.writer();
        for (idx, img_id) in direct_image_ids {
            let offset_x = base_x.map(|x| x + (idx as f64) * 36.0);
            let offset_y = base_y.map(|y| y + (idx as f64) * 36.0);
            let _ = crate::db::repo::add_board_items_at(&mut writer, board_id, &[img_id], offset_x, offset_y, now)?;
        }
    }

    // B. 実ファイルパスで見つかったものをインデックス＆配置
    if !resolved_paths.is_empty() {
        for (idx, path) in resolved_paths {
            let offset_x = base_x.map(|x| x + (idx as f64) * 36.0);
            let offset_y = base_y.map(|y| y + (idx as f64) * 36.0);
            let str_path = path.to_string_lossy().to_string();
            if register_dropped_paths_to_board_core(
                state,
                board_id,
                vec![str_path],
                offset_x,
                offset_y,
            ).is_err() {
                unresolved_indices.push(idx);
            }
        }
    }

    // 最新のボードアイテム一覧を返す
    let conn = state.db.reader()?;
    let latest_items = crate::db::repo::get_board_items(&conn, board_id)?;

    Ok(ResolveDroppedFilesResult {
        items: latest_items,
        unresolved_indices,
    })
}

/// エクスプローラ等からドロップされたファイル群の実体や既存登録を逆引きし、ムードボードに配置する
///
/// 変更理由: dragDropEnabled: false の環境下でエクスプローラからドロップされた際、
/// DOMのFileオブジェクトからはフルパスが得られないが、ファイル名・サイズ・更新時刻から
/// 既存カタログまたは監視フォルダ／デスクトップ配下の実パスを逆引きして、
/// 無駄なWebクリップ複製を防ぎ、.clip等のプラグイン独自形式も確実にインデックス配置できるようにするため。
///
/// @param state アプリケーション共有状態
/// @param board_id 追加先ボードID
/// @param candidates ドロップされたファイル候補一覧
/// @param x 配置開始X座標（オプション）
/// @param y 配置開始Y座標（オプション）
/// @return 配置結果と未解決候補のインデックス一覧
#[command]
pub async fn resolve_dropped_files_to_board(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    candidates: Vec<DroppedFileCandidate>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<ResolveDroppedFilesResult, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        resolve_dropped_files_to_board_core(&state_clone, board_id, candidates, x, y)
    })
    .await
    .map_err(|e| AppError::internal(format!("ドロップファイル解決タスク失敗: {}", e)))?
}

/// フォルダパス逆引き探索時に走査対象から除外すべきシステム・ビルド用ディレクトリかを判定する
///
/// @param name ディレクトリ名
/// @return 除外すべき場合は true
fn is_excluded_search_dir_name(name: &str) -> bool {
    if name.starts_with('.') || name.starts_with('$') {
        return true;
    }
    matches!(
        name,
        "Windows"
            | "Program Files"
            | "Program Files (x86)"
            | "ProgramData"
            | "AppData"
            | "System Volume Information"
            | "Recovery"
            | "PerfLogs"
            | "MSOCache"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | "venv"
    )
}

/// エクスプローラー取得用 PowerShell 出力から選択中ディレクトリと開いているディレクトリを抽出する
///
/// 変更理由: 仮想フォルダやファイルパス・重複行を除外し、実在ディレクトリのみを
/// 取得順（優先度順）を保って抽出する処理を OS 呼び出しから分離してテスト可能にするため。
///
/// @param stdout PowerShell の標準出力テキスト（`SEL:` / `ROOT:` プレフィックス行）
/// @return `(選択中ディレクトリパス一覧, 開いているフォルダパス一覧)` のタプル
fn parse_explorer_query_output(stdout: &str) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut selected = Vec::new();
    let mut roots = Vec::new();
    let mut seen_sel = std::collections::HashSet::new();
    let mut seen_roots = std::collections::HashSet::new();

    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(raw_path) = trimmed.strip_prefix("SEL:") {
            let p = PathBuf::from(raw_path.trim());
            if p.is_dir() && seen_sel.insert(p.clone()) {
                selected.push(p);
            }
        } else if let Some(raw_path) = trimmed.strip_prefix("ROOT:") {
            let p = PathBuf::from(raw_path.trim());
            if p.is_dir() && seen_roots.insert(p.clone()) {
                roots.push(p);
            }
        }
    }

    (selected, roots)
}

/// Windows エクスプローラーで現在開いているフォルダおよび選択中フォルダを取得する
///
/// 変更理由: 監視フォルダや標準ユーザーフォルダ以外の任意ドライブ・深い階層にあるフォルダが
/// ドロップされた場合でも、`Shell.Application` COM からエクスプローラーの開中状態を取得して
/// O(1) で特定できるようにするため。コンソールウィンドウ抑止（`CREATE_NO_WINDOW`）付きで実行する。
///
/// @return `(選択中ディレクトリ一覧, 開いているエクスプローラーのディレクトリ一覧)`
#[cfg(target_os = "windows")]
fn query_open_explorer_paths() -> (Vec<PathBuf>, Vec<PathBuf>) {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $shell = New-Object -ComObject Shell.Application
  foreach ($w in $shell.Windows()) {
    try {
      $doc = $w.Document
      if ($null -ne $doc -and $null -ne $doc.Folder -and $null -ne $doc.Folder.Self) {
        $rootPath = $doc.Folder.Self.Path
        if ($rootPath) { Write-Output ("ROOT:" + $rootPath) }
        try {
          foreach ($item in $doc.SelectedItems()) {
            if ($item.Path) { Write-Output ("SEL:" + $item.Path) }
          }
        } catch {}
      }
    } catch {}
  }
} catch {}
"#;

    let output = match std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            script,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) => out,
        Err(err) => {
            warn!(
                "エクスプローラー開中フォルダ取得用 PowerShell 起動に失敗しました: {:?}",
                err
            );
            return (Vec::new(), Vec::new());
        }
    };

    if !output.status.success() {
        warn!(
            "エクスプローラー開中フォルダ取得用 PowerShell が異常終了しました: status={:?}",
            output.status.code()
        );
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_explorer_query_output(&stdout)
}

/// 非 Windows 環境向けエクスプローラー開中パス取得スタブ
///
/// @return 常に空の `(Vec::new(), Vec::new())`
#[cfg(not(target_os = "windows"))]
fn query_open_explorer_paths() -> (Vec<PathBuf>, Vec<PathBuf>) {
    (Vec::new(), Vec::new())
}

/// プローブファイルの相対パス文字列を検証し、パストラバーサル等を含まない安全な相対 `PathBuf` に変換する
///
/// 変更理由: フロントエンドから受け取った `probe_relative_path` に `..` や絶対パス・ドライブ指定が
/// 含まれる場合でも、候補ディレクトリ外への参照（パストラバーサル）を防ぐため。
///
/// @param raw 検証対象の相対パス文字列
/// @return 安全な相対 `PathBuf`（不正な場合は `None`）
fn sanitize_relative_probe_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains(':')
        || Path::new(trimmed).is_absolute()
    {
        return None;
    }

    let mut sanitized = PathBuf::new();
    for segment in trimmed.split(['/', '\\']) {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        sanitized.push(segment);
    }

    if sanitized.as_os_str().is_empty() {
        None
    } else {
        Some(sanitized)
    }
}

/// 候補ディレクトリに対して、直下エントリ名およびプローブ相対パス一致に基づくスコアを算出する
///
/// 変更理由: child_names が指定されている場合に無関係な同名フォルダへの誤爆を防ぎつつ、
/// `probe_relative_path` によるサブ階層実ファイル照合で +500 の高精度識別を行えるようにするため。
/// また、直下エントリ一致 0 件やプローブ相対パス不一致の場合は候補外（None）として除外する。
///
/// @param path 候補ディレクトリパス
/// @param child_names ドロップ元フォルダの直下エントリ名一覧
/// @param probe_relative_path ドロップ元フォルダ内の代表実ファイルの相対パス（任意）
/// @return 一致スコア（アクセス不可・プローブ不一致・直下エントリ不一致時は None）
fn score_candidate_dir(
    path: &Path,
    child_names: &[String],
    probe_relative_path: Option<&str>,
) -> Option<usize> {
    if !path.is_dir() {
        return None;
    }

    let mut probe_bonus = 0usize;
    if let Some(raw_rel) = probe_relative_path {
        if !raw_rel.trim().is_empty() {
            let safe_rel = sanitize_relative_probe_path(raw_rel)?;
            let probe_target = path.join(safe_rel);
            if !probe_target.is_file() {
                return None;
            }
            probe_bonus = 500;
        }
    }

    if child_names.is_empty() {
        return Some(10 + probe_bonus);
    }

    let sub_entries = std::fs::read_dir(path).ok()?;
    let actual_children: std::collections::HashSet<String> = sub_entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .map(|s| s.to_lowercase())
        .collect();

    let mut matched = 0usize;
    for child in child_names {
        if actual_children.contains(&child.to_lowercase()) {
            matched += 1;
        }
    }

    if matched > 0 {
        let mut score = 100 + matched * 20;
        if actual_children.len().abs_diff(child_names.len()) <= 2 {
            score += 10;
        }
        Some(score + probe_bonus)
    } else {
        // 直下エントリが指定されていて1件も一致しない場合は無関係な同名フォルダとみなし除外
        None
    }
}

/// 現在の最良候補をスコア比較で更新するヘルパー
fn update_best_match(
    best_match: &mut Option<(PathBuf, usize)>,
    path: PathBuf,
    score: usize,
) {
    match best_match {
        Some((_, best_score)) if score <= *best_score => {}
        _ => *best_match = Some((path, score)),
    }
}

/// 指定されたエクスプローラー情報・優先ルート群・ドライブ群から一致フォルダを段階的に逆引き探索するコアロジック
///
/// 変更理由: Stage 0 として Windows エクスプローラーの選択項目・開いているフォルダ周辺を O(1) 照合し、
/// `probe_relative_path` 一致・`child_names` 全一致・唯一候補のいずれかで即確定することで、
/// 任意ドライブ・任意階層からのフォルダ D&D を高速かつ高精度に特定するため。
///
/// @param explorer_selected エクスプローラーで現在選択中のディレクトリ一覧
/// @param explorer_roots エクスプローラーで現在開いているディレクトリ一覧
/// @param priority_roots 監視フォルダ周辺やユーザー標準フォルダなど優先探索ルート
/// @param drive_roots ドライブ直下 O(1) チェック用ルート
/// @param folder_name 検索対象フォルダ名
/// @param child_names ドロップされたフォルダ直下のエントリ名一覧
/// @param probe_relative_path ドロップ元フォルダ内の代表実ファイル相対パス（任意）
/// @return 最も一致スコアが高いフォルダの絶対パス
fn find_matching_folder_in_roots(
    explorer_selected: &[PathBuf],
    explorer_roots: &[PathBuf],
    priority_roots: &[PathBuf],
    drive_roots: &[PathBuf],
    folder_name: &str,
    child_names: &[String],
    probe_relative_path: Option<&str>,
) -> Option<PathBuf> {
    let trimmed_name = folder_name.trim();
    if trimmed_name.is_empty() {
        return None;
    }
    let target_name_lower = trimmed_name.to_lowercase();
    let has_valid_probe = probe_relative_path.is_some_and(|r| !r.trim().is_empty());
    let expected_probe_bonus = if has_valid_probe { 500 } else { 0 };
    let full_child_match_threshold = if child_names.is_empty() {
        10 + expected_probe_bonus
    } else {
        100 + child_names.len() * 20 + expected_probe_bonus
    };
    let mut best_match: Option<(PathBuf, usize)> = None;

    // Stage 0: Windows エクスプローラー選択中アイテム・開中フォルダ周辺の O(1) 直接照合
    let mut stage0_candidates: Vec<(PathBuf, usize)> = Vec::new();
    let mut seen_stage0 = std::collections::HashSet::new();

    for sel in explorer_selected {
        let Some(name) = sel.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.to_lowercase() == target_name_lower && seen_stage0.insert(sel.clone()) {
            if let Some(score) = score_candidate_dir(sel, child_names, probe_relative_path) {
                // 選択中項目が複数候補と競合した場合に最優先となるよう +50 を加算する
                stage0_candidates.push((sel.clone(), score + 50));
            }
        }
    }

    for root in explorer_roots {
        if !root.is_dir() {
            continue;
        }
        let mut raw_candidates = Vec::new();
        // (a) 開いているフォルダの直下子フォルダ
        raw_candidates.push(root.join(trimmed_name));
        // (b) 開いているフォルダ自身
        if root
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.to_lowercase() == target_name_lower)
        {
            raw_candidates.push(root.clone());
        }
        // (c) 親ディレクトリ直下の兄弟フォルダ
        if let Some(parent) = root.parent() {
            raw_candidates.push(parent.join(trimmed_name));
        }
        // (d) 直下1階層サブディレクトリ配下
        if let Ok(entries) = std::fs::read_dir(root) {
            for entry in entries.flatten() {
                let sub_path = entry.path();
                if sub_path.is_dir() {
                    raw_candidates.push(sub_path.join(trimmed_name));
                }
            }
        }

        for cand in raw_candidates {
            if seen_stage0.insert(cand.clone()) {
                if let Some(score) = score_candidate_dir(&cand, child_names, probe_relative_path) {
                    stage0_candidates.push((cand, score));
                }
            }
        }
    }

    if !stage0_candidates.is_empty() {
        for (cand, score) in &stage0_candidates {
            update_best_match(&mut best_match, cand.clone(), *score);
        }
        if let Some((ref best_path, best_score)) = best_match {
            let probe_matched = has_valid_probe && best_score >= 500;
            let full_child_matched =
                !child_names.is_empty() && best_score >= full_child_match_threshold;
            let single_candidate = stage0_candidates.len() == 1;
            if probe_matched || full_child_matched || single_candidate {
                return Some(best_path.clone());
            }
        }
    }

    // 第1段階: 優先ルートおよびドライブルート直下の O(1) チェック
    for root in priority_roots.iter().chain(drive_roots.iter()) {
        if !root.is_dir() {
            continue;
        }
        let direct = root.join(trimmed_name);
        if let Some(score) = score_candidate_dir(&direct, child_names, probe_relative_path) {
            update_best_match(&mut best_match, direct, score);
            if score >= full_child_match_threshold {
                return best_match.map(|(p, _)| p);
            }
        }
    }

    // 第2段階: 優先ルートの深さ 3 までの限定階層探索
    for root in priority_roots {
        if !root.is_dir() {
            continue;
        }
        for entry in walkdir::WalkDir::new(root)
            .min_depth(1)
            .max_depth(3)
            .into_iter()
            .filter_entry(|e| {
                if !e.file_type().is_dir() {
                    return false;
                }
                // 探索起点自身 (depth == 0) が target/build 等の除外語を含むパスでもスキップしない
                if e.depth() == 0 {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                if name.to_lowercase() == target_name_lower {
                    return true;
                }
                !is_excluded_search_dir_name(&name)
            })
            .flatten()
        {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.to_lowercase() == target_name_lower {
                if let Some(score) = score_candidate_dir(path, child_names, probe_relative_path) {
                    update_best_match(&mut best_match, path.to_path_buf(), score);
                    if score >= full_child_match_threshold {
                        return best_match.map(|(p, _)| p);
                    }
                }
            }
        }
    }

    best_match.map(|(p, _)| p)
}

/// ドロップされたフォルダ名と直下エントリ情報からローカルPC上の該当絶対パスを逆引き探索する
///
/// 変更理由: Stage 0 として現在開いているエクスプローラーの選択・フォルダパスを取得して最優先照合し、
/// 後続探索でも `explorer_roots`（およびその親）を `priority_roots` 先頭に配置することで、
/// 任意ドライブ・任意階層のフォルダを高速特定するため。
/// 同時に `C:\Users` 等の全祖先や `home_dir()` を除外し、挿入順を保持したまま重複除去する。
///
/// @param state アプリケーション共有状態
/// @param folder_name フォルダ名
/// @param child_names 直下の子ファイル/フォルダ名一覧
/// @param probe_relative_path フォルダ内代表実ファイルの相対パス（任意）
/// @return 特定できたフォルダパス（見つからない場合はNone）
fn find_matching_folder_path(
    state: &AppState,
    folder_name: &str,
    child_names: &[String],
    probe_relative_path: Option<&str>,
) -> Option<PathBuf> {
    let (explorer_selected, explorer_roots) = query_open_explorer_paths();
    let mut priority_roots: Vec<PathBuf> = Vec::new();
    let mut drive_roots: Vec<PathBuf> = Vec::new();

    // 0. エクスプローラーで開いているディレクトリおよびその1階層上の親（ドライブルート除く）を最優先配置
    for root in &explorer_roots {
        if root.is_dir() && root.parent().is_some() {
            priority_roots.push(root.clone());
        }
        if let Some(parent) = root.parent() {
            if parent.parent().is_some() && parent.is_dir() {
                priority_roots.push(parent.to_path_buf());
            }
        }
    }
    for sel in &explorer_selected {
        if let Some(parent) = sel.parent() {
            if parent.parent().is_some() && parent.is_dir() {
                priority_roots.push(parent.to_path_buf());
            }
        }
    }

    // 1. 登録済み監視フォルダ自身およびその1階層上の親ディレクトリ（ドライブルート除く）
    if let Ok(conn) = state.db.reader() {
        if let Ok(watched) = crate::db::repo::get_watched_folders(&conn) {
            for wf in watched {
                let p = PathBuf::from(&wf.path);
                if p.is_dir() && p.parent().is_some() {
                    priority_roots.push(p.clone());
                }
                if let Some(parent) = p.parent() {
                    if parent.parent().is_some() && parent.is_dir() {
                        priority_roots.push(parent.to_path_buf());
                    }
                }
            }
        }
    }

    // 2. ユーザー標準フォルダ（home_dir は広すぎるため除外）
    for opt_dir in [
        dirs::picture_dir(),
        dirs::download_dir(),
        dirs::desktop_dir(),
        dirs::document_dir(),
        dirs::video_dir(),
        dirs::audio_dir(),
    ] {
        if let Some(p) = opt_dir {
            priority_roots.push(p);
        }
    }

    // 3. Windows OneDrive 環境変数および既定サブフォルダ＋ドライブ直下 O(1) ルート
    #[cfg(target_os = "windows")]
    {
        for env_key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
            if let Ok(val) = std::env::var(env_key) {
                let od_root = PathBuf::from(val);
                if od_root.is_dir() {
                    for sub in [
                        "Pictures",
                        "Desktop",
                        "Documents",
                        "画像",
                        "デスクトップ",
                        "ドキュメント",
                    ] {
                        let sub_path = od_root.join(sub);
                        if sub_path.is_dir() {
                            priority_roots.push(sub_path);
                        }
                    }
                    priority_roots.push(od_root);
                }
            }
        }

        for b in b'C'..=b'Z' {
            let drive = format!("{}:\\", b as char);
            let drive_path = PathBuf::from(&drive);
            if drive_path.exists() {
                drive_roots.push(drive_path);
            }
        }
    }

    // 挿入順（優先度順）を維持したまま重複除去
    let mut seen_priority = std::collections::HashSet::new();
    priority_roots.retain(|p| seen_priority.insert(p.clone()));
    let mut seen_drives = std::collections::HashSet::new();
    drive_roots.retain(|p| seen_drives.insert(p.clone()));

    info!(
        "フォールバック探索ルート構築完了: explorer_selected={}, explorer_roots={}, priority_roots={}, drive_roots={}",
        explorer_selected.len(),
        explorer_roots.len(),
        priority_roots.len(),
        drive_roots.len()
    );

    find_matching_folder_in_roots(
        &explorer_selected,
        &explorer_roots,
        &priority_roots,
        &drive_roots,
        folder_name,
        child_names,
        probe_relative_path,
    )
}

/// ドロップされたフォルダ名と直下エントリ情報からローカルパスを特定し、監視フォルダとして追加
///
/// 変更理由: HTML5 D&D API (dragDropEnabled: false) ではセキュリティ上ローカル絶対パスが取得できないため、
/// WebView2 AdditionalObjects 解決にフォールバックした場合でも、エクスプローラー開中フォルダ・
/// プローブファイル相対パス（`probe_relative_path`）・直下エントリ名照合を組み合わせて実パスを特定するため。
/// 探索処理が Tokio の非同期ランタイムをブロックしないよう spawn_blocking で実行する。
///
/// @param app Tauriアプリケーションハンドル
/// @param state アプリケーション共有状態
/// @param folder_name ドロップされたフォルダ名
/// @param child_names 直下の子ファイル/フォルダ名一覧
/// @param probe_relative_path ドロップ元フォルダ内の代表実ファイルの相対パス（任意）
/// @return 登録された監視フォルダ情報
#[command]
pub async fn resolve_and_add_dropped_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    folder_name: String,
    child_names: Vec<String>,
    probe_relative_path: Option<String>,
) -> Result<WatchedFolder, AppError> {
    info!(
        "ドロップフォルダフォールバック解決を開始: folder_name={:?}, child_count={}, probe_relative_path={:?}",
        folder_name,
        child_names.len(),
        probe_relative_path
    );
    let state_clone = Arc::clone(&state);
    let folder_name_clone = folder_name.clone();
    let child_names_clone = child_names.clone();
    let probe_relative_clone = probe_relative_path.clone();

    let found_path = tauri::async_runtime::spawn_blocking(move || {
        find_matching_folder_path(
            &state_clone,
            &folder_name_clone,
            &child_names_clone,
            probe_relative_clone.as_deref(),
        )
    })
    .await
    .map_err(|e| {
        warn!(
            "ドロップフォルダ探索タスクの待機に失敗しました: folder_name={:?}, error={}",
            folder_name, e
        );
        AppError::internal(format!("フォルダ特定タスクの実行に失敗しました: {}", e))
    })?;

    let Some(found_path) = found_path else {
        warn!(
            "ドロップフォルダのローカルパスを特定できませんでした: folder_name={:?}, child_count={}, probe_relative_path={:?}",
            folder_name,
            child_names.len(),
            probe_relative_path
        );
        return Err(AppError::not_found(format!(
            "フォルダ [{}] のローカルパスを特定できませんでした",
            folder_name
        )));
    };

    info!(
        "ドロップフォルダのローカルパスを特定しました: folder_name={:?} -> path={:?}",
        folder_name, found_path
    );
    add_watch_folder(app, state, found_path.to_string_lossy().to_string()).await
}

/// ボード内の画像アイテム（位置・サイズ等）を更新
#[command]
pub async fn update_board_item(
    state: State<'_, Arc<AppState>>,
    id: i64,
    mut payload: UpdateBoardItemPayload,
) -> Result<serde_json::Value, AppError> {
    payload.id = id;
    let writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    crate::db::repo::update_board_item(&writer, &payload, now)?;
    Ok(serde_json::json!({ "success": true }))
}

/// ボード内の画像アイテムを削除
#[command]
pub async fn delete_board_item(
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<serde_json::Value, AppError> {
    {
        let writer = state.db.writer();
        crate::db::repo::delete_board_item(&writer, id)?;
    }
    cleanup_orphan_clipboard_files(&state);
    Ok(serde_json::json!({ "success": true }))
}

/// ボード内のテキストメモ一覧を取得
#[command]
pub async fn get_board_notes(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
) -> Result<Vec<BoardNote>, AppError> {
    let conn = state.db.reader()?;
    let notes = crate::db::repo::get_board_notes(&conn, board_id)?;
    Ok(notes)
}

/// ボードにテキストメモを新規作成
#[command]
pub async fn create_board_note(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    mut payload: CreateBoardNotePayload,
) -> Result<BoardNote, AppError> {
    payload.board_id = board_id;
    let writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    let note = crate::db::repo::create_board_note(&writer, &payload, now)?;
    Ok(note)
}

/// ボード内のテキストメモを更新
#[command]
pub async fn update_board_note(
    state: State<'_, Arc<AppState>>,
    id: i64,
    mut payload: UpdateBoardNotePayload,
) -> Result<serde_json::Value, AppError> {
    payload.id = id;
    let writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    crate::db::repo::update_board_note(&writer, &payload, now)?;
    Ok(serde_json::json!({ "success": true }))
}

/// ボード内のテキストメモを削除
#[command]
pub async fn delete_board_note(
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<serde_json::Value, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let writer = state_clone.db.writer();
        crate::db::repo::delete_board_note(&writer, id)?;
        Ok::<serde_json::Value, AppError>(serde_json::json!({ "success": true }))
    })
    .await
    .map_err(|e| AppError::internal(format!("メモ削除タスク失敗: {}", e)))?
}

/// ボード上のグループ一覧を取得
///
/// @param state アプリケーション共有状態
/// @param board_id ボードID
/// @return Z昇順のグループ配列
#[command]
pub async fn get_board_groups(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
) -> Result<Vec<BoardGroup>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let groups = crate::db::repo::get_board_groups(&conn, board_id)?;
        Ok::<Vec<BoardGroup>, AppError>(groups)
    })
    .await
    .map_err(|e| AppError::internal(format!("グループ一覧取得タスク失敗: {}", e)))?
}

/// ボードに新規グループを作成（初期アイテム割り当て＆旧空グループ自動削除含む）
///
/// @param state アプリケーション共有状態
/// @param board_id ボードID
/// @param payload グループ作成ペイロード
/// @return 作成された BoardGroup
#[command]
pub async fn create_board_group(
    state: State<'_, Arc<AppState>>,
    board_id: i64,
    mut payload: CreateBoardGroupPayload,
) -> Result<BoardGroup, AppError> {
    payload.board_id = board_id;
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = state_clone.db.writer();
        let now = chrono::Utc::now().timestamp();
        let group = crate::db::repo::create_board_group(&mut writer, board_id, &payload, now)?;
        Ok::<BoardGroup, AppError>(group)
    })
    .await
    .map_err(|e| AppError::internal(format!("グループ作成タスク失敗: {}", e)))?
}

/// ボードグループのプロパティ（名前・色・Z順序・ロック）を更新
///
/// @param state アプリケーション共有状態
/// @param id 更新対象グループID
/// @param payload 更新ペイロード
/// @return 成功応答 JSON
#[command]
pub async fn update_board_group(
    state: State<'_, Arc<AppState>>,
    id: i64,
    mut payload: UpdateBoardGroupPayload,
) -> Result<serde_json::Value, AppError> {
    payload.id = id;
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let writer = state_clone.db.writer();
        let now = chrono::Utc::now().timestamp();
        crate::db::repo::update_board_group(&writer, id, &payload, now)?;
        Ok::<serde_json::Value, AppError>(serde_json::json!({ "success": true }))
    })
    .await
    .map_err(|e| AppError::internal(format!("グループ更新タスク失敗: {}", e)))?
}

/// ボードグループを削除（所属アイテムの groupId は NULL 解除）
///
/// @param state アプリケーション共有状態
/// @param id 削除対象グループID
/// @return 成功応答 JSON
#[command]
pub async fn delete_board_group(
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<serde_json::Value, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = state_clone.db.writer();
        crate::db::repo::delete_board_group(&mut writer, id)?;
        Ok::<serde_json::Value, AppError>(serde_json::json!({ "success": true }))
    })
    .await
    .map_err(|e| AppError::internal(format!("グループ削除タスク失敗: {}", e)))?
}

/// 指定アイテム群の所属グループを一括設定・解除（空グループ自動削除含む）
///
/// @param state アプリケーション共有状態
/// @param item_ids 対象アイテムID一覧
/// @param group_id 新しいグループID（解除時は None）
/// @return 成功応答 JSON
#[command]
pub async fn set_board_items_group(
    state: State<'_, Arc<AppState>>,
    item_ids: Vec<i64>,
    group_id: Option<i64>,
) -> Result<serde_json::Value, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = state_clone.db.writer();
        let now = chrono::Utc::now().timestamp();
        crate::db::repo::set_board_items_group(&mut writer, &item_ids, group_id, now)?;
        Ok::<serde_json::Value, AppError>(serde_json::json!({ "success": true }))
    })
    .await
    .map_err(|e| AppError::internal(format!("アイテムグループ変更タスク失敗: {}", e)))?
}

/// ボードのアイテム・メモ・グループ更新を単一トランザクションで一括永続化
///
/// @param state アプリケーション共有状態
/// @param payload 一括レイアウト更新ペイロード
/// @return 成功応答 JSON
#[command]
pub async fn batch_update_board_layout(
    state: State<'_, Arc<AppState>>,
    payload: BatchUpdateBoardLayoutPayload,
) -> Result<serde_json::Value, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let mut writer = state_clone.db.writer();
        let now = chrono::Utc::now().timestamp();
        crate::db::repo::batch_update_board_layout(&mut writer, &payload, now)?;
        Ok::<serde_json::Value, AppError>(serde_json::json!({ "success": true }))
    })
    .await
    .map_err(|e| AppError::internal(format!("ボード一括保存タスク失敗: {}", e)))?
}

/// 栞（ブックマーク）一覧を取得
#[command]
pub async fn get_bookmarks(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<BookmarkRecord>, AppError> {
    let conn = state.db.reader()?;
    let bookmarks = crate::db::repo::get_bookmarks(&conn)?;
    Ok(bookmarks)
}

/// 栞を新規作成
#[command]
pub async fn create_bookmark(
    state: State<'_, Arc<AppState>>,
    payload: CreateBookmarkPayload,
) -> Result<BookmarkRecord, AppError> {
    let writer = state.db.writer();
    let now = chrono::Utc::now().timestamp();
    let bm = crate::db::repo::create_bookmark(&writer, &payload, now)?;
    Ok(bm)
}

/// 栞を削除
#[command]
pub async fn delete_bookmark(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<serde_json::Value, AppError> {
    let writer = state.db.writer();
    crate::db::repo::delete_bookmark(&writer, &id)?;
    Ok(serde_json::json!({ "success": true }))
}

/// しおりが記憶している画像について、現在のソート順・フィルタ下でのタイムライン位置を解決する
///
/// 変更理由: 画像が追加されてタイムライン上のインデックスがずれた場合でも、
/// 記憶している画像IDまたはファイルパスを基準に正確な表示位置へ復帰できるようにするため。
///
/// @param state アプリケーション共有状態
/// @param image_id しおり対象の元画像ID
/// @param file_path フォールバック検索用のファイルパス
/// @param folder_id 現在のフォルダ絞り込み
/// @param sort 現在のソート順
/// @param filter 現在のフィルタ条件
/// @return 見つかった場合は ResolvedBookmarkTarget、該当なしの場合は None
#[command]
pub async fn resolve_bookmark_target(
    state: State<'_, Arc<AppState>>,
    image_id: Option<i64>,
    file_path: Option<String>,
    folder_id: Option<i64>,
    sort: Option<crate::models::TimelineSort>,
    filter: Option<TimelineFilter>,
) -> Result<Option<ResolvedBookmarkTarget>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let res = crate::db::repo::resolve_bookmark_target(
            &conn,
            image_id,
            file_path.as_deref(),
            folder_id,
            sort,
            filter.as_ref(),
        )?;
        Ok::<Option<ResolvedBookmarkTarget>, AppError>(res)
    })
    .await
    .map_err(|e| AppError::internal(format!("しおり位置解決タスク失敗: {}", e)))?
}

/// 生存確認用ハートビートコマンド
#[command]
pub async fn heartbeat() -> Result<serde_json::Value, AppError> {
    Ok(serde_json::json!({ "alive": true }))
}

/// 現在の言語設定を取得
#[command]
pub async fn get_locale(state: State<'_, Arc<AppState>>) -> Result<String, AppError> {
    let settings = crate::settings::load_settings(&state.data_dir);
    Ok(settings.locale)
}

/// 言語設定を更新し、タスクトレイメニューも同期更新する
#[command]
pub async fn set_locale(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    locale: String,
) -> Result<String, AppError> {
    let mut settings = crate::settings::load_settings(&state.data_dir);
    settings.locale = locale.clone();
    crate::settings::save_settings(&state.data_dir, &settings)
        .map_err(|e| AppError::io(format!("設定の保存に失敗しました: {}", e)))?;

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    crate::tray::update_tray_locale(&app, &locale);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = &app;

    info!("Language updated: locale = {}", locale);
    Ok(locale)
}

/// プラットフォーム情報および端末内の推奨画像フォルダ候補を取得する
///
/// 変更理由: モバイル（Android）環境におけるフォルダ選択ダイアログ非対応（Folder picker is not implemented on mobile）への対策。
/// OSに応じたプリセットフォルダ（DCIM/Camera, Pictures等）をフロントエンドへ提示し、ワンタップで監視対象に追加可能にする。
///
/// @return プラットフォーム情報とプリセットフォルダ候補のリスト
#[command]
pub async fn get_platform_info() -> Result<PlatformInfo, AppError> {
    #[cfg(target_os = "android")]
    let os = "android".to_string();
    #[cfg(target_os = "ios")]
    let os = "ios".to_string();
    #[cfg(target_os = "windows")]
    let os = "windows".to_string();
    #[cfg(target_os = "macos")]
    let os = "macos".to_string();
    #[cfg(target_os = "linux")]
    let os = "linux".to_string();
    #[cfg(not(any(
        target_os = "android",
        target_os = "ios",
        target_os = "windows",
        target_os = "macos",
        target_os = "linux"
    )))]
    let os = "unknown".to_string();

    #[cfg(any(target_os = "android", target_os = "ios"))]
    let is_mobile = true;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let is_mobile = false;

    let mut presets = Vec::new();

    #[cfg(target_os = "android")]
    {
        let candidates = [
            ("📷 カメラ (Camera)", "/storage/emulated/0/DCIM/Camera"),
            ("📁 DCIM 全体", "/storage/emulated/0/DCIM"),
            ("🖼️ ピクチャ (Pictures)", "/storage/emulated/0/Pictures"),
            ("📥 ダウンロード (Download)", "/storage/emulated/0/Download"),
            ("💾 内部ストレージ", "/storage/emulated/0"),
        ];
        for (name, path) in candidates {
            let exists = Path::new(path).exists();
            presets.push(PresetFolder {
                name: name.to_string(),
                path: path.to_string(),
                exists,
            });
        }
    }

    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    {
        if let Some(pic_dir) = dirs::picture_dir() {
            presets.push(PresetFolder {
                name: "ピクチャ (Pictures)".to_string(),
                path: pic_dir.to_string_lossy().to_string(),
                exists: pic_dir.exists(),
            });
        }
        if let Some(down_dir) = dirs::download_dir() {
            presets.push(PresetFolder {
                name: "ダウンロード (Download)".to_string(),
                path: down_dir.to_string_lossy().to_string(),
                exists: down_dir.exists(),
            });
        }
    }

    Ok(PlatformInfo {
        os,
        is_mobile,
        presets,
    })
}

/// ストレージアクセス権限の要求および確認を行う
///
/// 変更理由: Android環境での実行時パーミッション要求をフロントエンドから明示的にキックできるようにするため。
///
/// @return 権限が付与されているかどうかの真偽値
#[command]
pub async fn request_storage_permissions(#[allow(unused_variables)] app: AppHandle) -> Result<bool, AppError> {
    #[cfg(target_os = "android")]
    {
        let check_path = Path::new("/storage/emulated/0/Pictures");
        let has_perm = check_path.read_dir().is_ok() || Path::new("/storage/emulated/0/DCIM").read_dir().is_ok();
        Ok(has_perm)
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

/// Android 11+ (API 30+) の「すべてのファイルへのアクセス（MANAGE_EXTERNAL_STORAGE）」権限状態を確認する
///
/// 変更理由: Scoped Storage 環境下において .clip 等の独自形式ファイルの走査や、
/// 他アプリが作成したファイルの削除が可能かどうかをフロントエンドUIで判定するため。
///
/// @param app Tauri AppHandle
/// @return 全ファイルアクセス権限が付与されている場合は true
#[command]
pub async fn check_all_files_access(#[allow(unused_variables)] app: AppHandle) -> Result<bool, AppError> {
    #[cfg(target_os = "android")]
    {
        crate::android_native::check_all_files_access(&app)
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

/// Android 11+ (API 30+) の「すべてのファイルへのアクセス」権限設定画面を明示的に開く
///
/// 変更理由: 起動時の強制設定画面遷移を行わず、ユーザーがフォルダ追加モーダルまたは
/// プラグイン設定モーダルから任意に全ファイルアクセス権限を許可できるようにするため。
///
/// @param app Tauri AppHandle
/// @return 現在の全ファイルアクセス権限状態
#[command]
pub async fn request_all_files_access(#[allow(unused_variables)] app: AppHandle) -> Result<bool, AppError> {
    #[cfg(target_os = "android")]
    {
        crate::android_native::request_all_files_access(&app)
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(true)
    }
}

/// 指定ディレクトリ内の通常ファイルを更新日時の降順（新しい順）に並べ、
/// 保持上限（`max_keep`）を超過した古いファイルをベストエフォートで削除する
///
/// 変更理由: 外部アプリ起動時の一時変換 PNG（`board_open_temp`）および
/// ムードボード出力一時ファイル（`moodboard_exports`）がディスクを圧迫し続けないようにするため。
///
/// @param dir 整理対象ディレクトリパス
/// @param max_keep 残す最大ファイル数
fn cleanup_old_temp_files(dir: &Path, max_keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        files.push((path, modified));
    }
    if files.len() <= max_keep {
        return;
    }
    files.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
    for (old_path, _) in files.into_iter().skip(max_keep) {
        let _ = std::fs::remove_file(&old_path);
    }
}

/// 元ファイルパス・リビジョン・変換条件（クロップ/反転/回転）から決定論的な一時 PNG ファイル名を生成する
///
/// 変更理由: 同一画像・同一変換条件では同じファイル名（`{stem}_{hash12}.png`）を返し、
/// 元ファイル更新（`rev`）や変換パラメータが変化した場合のみ別ファイル名になる決定論的命名を保証するため。
///
/// @param raw_path 元画像ファイルパス（またはアーカイブ仮想パス）
/// @param rev 画像リビジョン（DB の `file_mtime`、パス直接指定時は `0`）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を適用するかどうか
/// @param flip_v 上下反転を適用するかどうか
/// @param rotation 回転角度（度）
/// @return `{stem}_{hash12}.png` 形式の安全なファイル名
fn build_transformed_temp_filename(
    raw_path: &str,
    rev: i64,
    crop: Option<&crate::models::NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
    rotation: f64,
) -> String {
    let raw_stem = Path::new(raw_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");
    let sanitized_stem = sanitize_export_file_stem(raw_stem);
    let stem: String = sanitized_stem.chars().take(64).collect();

    let mut hasher = blake3::Hasher::new();
    hasher.update(&(raw_path.len() as u64).to_le_bytes());
    hasher.update(raw_path.as_bytes());
    hasher.update(&rev.to_le_bytes());

    match crop.filter(|c| crate::similar_search::is_effective_crop(c)) {
        Some(c) => {
            hasher.update(&[1]);
            hasher.update(&c.x.to_bits().to_le_bytes());
            hasher.update(&c.y.to_bits().to_le_bytes());
            hasher.update(&c.w.to_bits().to_le_bytes());
            hasher.update(&c.h.to_bits().to_le_bytes());
        }
        None => {
            hasher.update(&[0]);
        }
    }

    hasher.update(&[u8::from(flip_h), u8::from(flip_v)]);
    let norm_rot = crate::similar_search::normalize_rotation_degrees(Some(rotation));
    let rot_bits = if norm_rot == 0.0 {
        0.0_f64.to_bits()
    } else {
        norm_rot.to_bits()
    };
    hasher.update(&rot_bits.to_le_bytes());

    let hex = hasher.finalize().to_hex();
    let hash12 = &hex[..12];
    format!("{}_{}.png", stem, hash12)
}

/// Android 環境でプラグインアクション起動時に渡す MIME タイプとパッケージ名を解決する
///
/// 変更理由: `action.open_clip_studio` へ `.png` ファイル（変換後一時PNGやボード出力）を渡した場合に
/// MIME が `"application/x-clip"` になってしまう既存バグを修正し、かつ Windows 等でも `cargo test` で
/// 検証できるよう `#[cfg]` 外に配置するため。
///
/// @param action_id プラグインアクション識別子
/// @param target_path 開く対象の実ファイルパス
/// @return `(mime_type, package_name)` のタプル
#[allow(dead_code)]
fn resolve_android_plugin_open_params(
    action_id: &str,
    target_path: &str,
) -> (Option<&'static str>, Option<&'static str>) {
    let lower = target_path.to_lowercase();
    let is_clip_file = lower.ends_with(".clip");
    let mime = if is_clip_file {
        Some("application/x-clip")
    } else if lower.ends_with(".png") {
        Some("image/png")
    } else {
        None
    };
    let package = if action_id == "action.open_clip_studio" || is_clip_file {
        Some("jp.co.celsys.clipstudiopaint.googleplay")
    } else {
        None
    };
    (mime, package)
}

/// 外部アプリ・プラグイン・OS既定アプリで開く対象ファイルの実パスを解決する
///
/// 変更理由: ムードボードの非破壊変換（クロップ・反転・回転）が有効な場合は元ファイルを改変せず、
/// `cache_dir/board_open_temp` へ変換済み一時 PNG を書き出してそのパスを返し、
/// 無変換時は従来通り元パス（またはアーカイブ一時展開パス）を返却するため。
///
/// @param state アプリケーション共有状態
/// @param id 画像ID（オプション）
/// @param path ファイルパス（オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか
/// @param flip_v 上下反転を行うかどうか
/// @param rotation 時計回り回転角度（度、オプション）
/// @return 外部アプリへ渡す実ファイルパス文字列
fn resolve_open_target_path(
    state: &AppState,
    id: Option<i64>,
    path: Option<String>,
    crop: Option<&crate::models::NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
    rotation: Option<f64>,
) -> Result<String, AppError> {
    let has_effective_transform = crop
        .map_or(false, crate::similar_search::is_effective_crop)
        || flip_h
        || flip_v
        || crate::similar_search::is_effective_rotation(rotation);

    if !has_effective_transform {
        let raw_target_path = if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
            p
        } else if let Some(img_id) = id {
            let conn = state.db.reader()?;
            crate::db::repo::get_image_file_info(&conn, img_id)?
                .map(|(p, _, _, _)| p)
                .ok_or_else(|| AppError::not_found("画像が見つかりません"))?
        } else {
            return Err(AppError::invalid_argument(
                "パスまたは画像IDを指定してください",
            ));
        };
        return resolve_virtual_path_to_real_or_temp(state, &raw_target_path);
    }

    let (raw_path, orientation, rev) = if let Some(img_id) = id {
        let conn = state.db.reader()?;
        let src = crate::db::repo::get_thumb_source(&conn, img_id)?
            .ok_or_else(|| AppError::not_found("画像が見つかりません"))?;
        (src.file_path, src.orientation as i32, src.file_mtime)
    } else if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        (p, 1, 0)
    } else {
        return Err(AppError::invalid_argument(
            "パスまたは画像IDを指定してください",
        ));
    };

    let resolved_path = PathBuf::from(&raw_path);
    ensure_image_source_exists(&resolved_path, &raw_path)?;
    let oriented = load_oriented_dynamic_image(state, &resolved_path, &raw_path, orientation)?;
    let transformed =
        crate::similar_search::apply_image_transform(oriented, crop, flip_h, flip_v, rotation);

    let temp_dir = state.cache_dir.join("board_open_temp");
    std::fs::create_dir_all(&temp_dir)
        .map_err(|e| AppError::io(format!("一時変換ディレクトリの作成に失敗: {}", e)))?;

    let norm_rot = crate::similar_search::normalize_rotation_degrees(rotation);
    let filename =
        build_transformed_temp_filename(&raw_path, rev, crop, flip_h, flip_v, norm_rot);
    let temp_path = temp_dir.join(filename);
    transformed
        .save_with_format(&temp_path, image::ImageFormat::Png)
        .map_err(|e| AppError::io(format!("一時変換PNGの保存に失敗: {}", e)))?;

    cleanup_old_temp_files(&temp_dir, 50);

    Ok(temp_path.to_string_lossy().to_string())
}

/// ファイルをOS既定の関連付けアプリケーションで開く
///
/// 変更理由: アクションプラグイン「既定のアプリで開く」のバックエンド処理。
/// モバイル環境（Android）およびデスクトップ環境でOS標準のファイルオープンAPIを抽象化して実行する。
/// ムードボードの非破壊変換（クロップ・反転・回転）が指定された場合は一時 PNG を生成して開く。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param id 画像ID（省略可能）
/// @param path ファイルパス（省略時はIDから検索）
/// @param crop 適用する正規化クロップ矩形（省略可能）
/// @param flip_h 左右反転を行うかどうか（省略時は false）
/// @param flip_v 上下反転を行うかどうか（省略時は false）
/// @param rotation 時計回り回転角度（度、省略可能）
#[command]
pub async fn open_file_with_default_app(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: Option<i64>,
    path: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    let do_flip_h = flip_h.unwrap_or(false);
    let do_flip_v = flip_v.unwrap_or(false);
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        resolve_open_target_path(
            &state_clone,
            id,
            path,
            crop.as_ref(),
            do_flip_h,
            do_flip_v,
            rotation,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))??;

    #[cfg(target_os = "android")]
    {
        crate::android_native::open_file(&app, &target_path, None, None)?;
        Ok(())
    }
    #[cfg(target_os = "ios")]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(target_path, None::<&str>)
            .map_err(|e| AppError::internal(format!("既定アプリでの起動に失敗: {}", e)))?;
        Ok(())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(target_path, None::<&str>)
            .map_err(|e| AppError::internal(format!("既定アプリでの起動に失敗: {}", e)))?;
        Ok(())
    }
}

/// ファイルをOSのファイルマネージャー（エクスプローラー等）で表示しハイライトする
///
/// 変更理由: アクションプラグイン「フォルダで表示」のバックエンド処理。
/// デスクトップ環境では対象ファイルを選択状態でエクスプローラーを開き、
/// Android 環境では DocumentsContract またはファイルマネージャ用 Intent で該当フォルダを表示する。
/// アーカイブ内画像（`!/` を含む）の場合は親アーカイブファイルを選択状態で表示する。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param id 画像ID（省略可能）
/// @param path ファイルパス（省略時はIDから検索）
#[command]
pub async fn show_in_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: Option<i64>,
    path: Option<String>,
) -> Result<(), AppError> {
    let raw_target_path = if let Some(p) = path {
        p
    } else if let Some(img_id) = id {
        let conn = state.db.reader()?;
        crate::db::repo::get_image_file_info(&conn, img_id)?
            .map(|(p, _, _, _)| p)
            .ok_or_else(|| AppError::not_found("画像が見つかりません"))?
    } else {
        return Err(AppError::invalid_argument("パスまたは画像IDを指定してください"));
    };

    let target_path = crate::plugins::split_archive_virtual_path(&raw_target_path)
        .map(|(arch, _)| arch.to_string())
        .unwrap_or(raw_target_path);

    #[cfg(target_os = "android")]
    {
        crate::android_native::open_folder(&app, &target_path)?;
        Ok(())
    }
    #[cfg(target_os = "ios")]
    {
        use tauri_plugin_opener::OpenerExt;
        let res = if let Some(parent) = std::path::Path::new(&target_path).parent() {
            app.opener().open_path(parent.to_string_lossy().to_string(), None::<&str>)
        } else {
            app.opener().open_path(&target_path, None::<&str>)
        };
        let _ = res;
        Ok(())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .reveal_item_in_dir(&target_path)
            .map_err(|e| AppError::internal(format!("エクスプローラーでの表示に失敗: {}", e)))?;
        Ok(())
    }
}

/// プラグインが提供するコンテキストメニューアクション一覧を取得する
///
/// 変更理由: plugin.json で定義された右クリックメニューアクションを
/// フロントエンドUIへ動的に提供するため。
///
/// @param state アプリケーション状態
/// @return PluginActionDefinition の配列
#[command]
pub async fn get_plugin_actions(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<crate::plugins::PluginActionDefinition>, AppError> {
    Ok(state.format_plugins.get_actions())
}

/// プラグインマニフェストで定義されたアクションを実行する
///
/// 変更理由: 特定アプリ（CLIP STUDIO等）への依存を本体コアから完全に切り離し、
/// マニフェスト（plugin.json）に記載されたコマンド・引数定義に基づいて
/// 汎用的に外部ツールを起動できるようにするため。
/// ムードボードの非破壊変換（クロップ・反転・回転）が指定された場合は一時 PNG を生成して開く。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param action_id アクション識別子 (例: "action.open_clip_studio")
/// @param id 画像ID（省略可能）
/// @param path ファイルパス（省略可能）
/// @param crop 適用する正規化クロップ矩形（省略可能）
/// @param flip_h 左右反転を行うかどうか（省略時は false）
/// @param flip_v 上下反転を行うかどうか（省略時は false）
/// @param rotation 時計回り回転角度（度、省略可能）
#[command]
pub async fn execute_plugin_action(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    action_id: String,
    id: Option<i64>,
    path: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    let do_flip_h = flip_h.unwrap_or(false);
    let do_flip_v = flip_v.unwrap_or(false);
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        resolve_open_target_path(
            &state_clone,
            id,
            path,
            crop.as_ref(),
            do_flip_h,
            do_flip_v,
            rotation,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))??;

    let action_def = state
        .format_plugins
        .find_action(&action_id)
        .ok_or_else(|| AppError::not_found(format!("プラグインアクションが見つかりません: {}", action_id)))?;

    // 1. コマンド定義が存在すれば外部プロセス起動を最優先で試行
    #[allow(unused_variables)]
    if let Some(cmd_def) = action_def.command {
        #[cfg(target_os = "windows")]
        {
            let mut candidates = cmd_def.windows.clone();
            if let Some(def_cmd) = &cmd_def.default {
                if !candidates.contains(def_cmd) {
                    candidates.push(def_cmd.clone());
                }
            }

            for exe_str in &candidates {
                let candidate_path = std::path::Path::new(exe_str);
                // 実行ファイルの存在確認、またはPATH上のコマンド名（パス区切り文字を含まない）の場合に実行
                if candidate_path.is_file() || !exe_str.contains(std::path::MAIN_SEPARATOR) && !exe_str.contains('/') {
                    let mut cmd = std::process::Command::new(exe_str);
                    let mut path_added = false;
                    for arg in &cmd_def.args {
                        if arg.contains("{path}") {
                            cmd.arg(arg.replace("{path}", &target_path));
                            path_added = true;
                        } else {
                            cmd.arg(arg);
                        }
                    }
                    if !path_added {
                        cmd.arg(&target_path);
                    }
                    if cmd.spawn().is_ok() {
                        return Ok(());
                    }
                }
            }
        }

        #[cfg(not(any(target_os = "windows", target_os = "android", target_os = "ios")))]
        {
            if let Some(default_cmd) = &cmd_def.default {
                let mut cmd = std::process::Command::new(default_cmd);
                let mut path_added = false;
                for arg in &cmd_def.args {
                    if arg.contains("{path}") {
                        cmd.arg(arg.replace("{path}", &target_path));
                        path_added = true;
                    } else {
                        cmd.arg(arg);
                    }
                }
                if !path_added {
                    cmd.arg(&target_path);
                }
                if cmd.spawn().is_ok() {
                    return Ok(());
                }
            }
        }
    }

    // 2. Android環境での起動:
    // CLIP STUDIO PAINT または .clip / .png 拡張子に応じて適切なMIMEタイプとパッケージ名を解決
    #[cfg(target_os = "android")]
    {
        let (mime, package) = resolve_android_plugin_open_params(&action_id, &target_path);

        crate::android_native::open_file(&app, &target_path, mime, package)?;
        Ok(())
    }

    // 3. デスクトップ・iOS環境: コマンド未指定、またはプロセス起動失敗時はOS標準のファイル関連付け（既定アプリ/共有）でオープン
    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &action_def, &target_path);
        Err(AppError::internal(format!("アクション [{}] は iOS 環境でサポートされていません", action_def.name)))
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        if app.opener().open_path(&target_path, None::<&str>).is_ok() {
            return Ok(());
        }

        Err(AppError::internal(format!("アクション [{}] の実行に失敗しました（関連付けまたは実行ファイルが見つかりません）", action_def.name)))
    }
}

/// コマンドライン引数文字列を空白・引用符を考慮してトークン分割するヘルパー
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn parse_command_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut quote_char = ' ';

    for ch in input.chars() {
        match ch {
            '"' | '\'' if !in_quotes => {
                in_quotes = true;
                quote_char = ch;
            }
            c if in_quotes && c == quote_char => {
                in_quotes = false;
            }
            c if c.is_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    args.push(current.clone());
                    current.clear();
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

/// 外部アプリ設定文字列から実行ファイルパスと先頭引数群を安全に分離・正規化する
///
/// 変更理由: Windows エクスプローラーの「パスのコピー」等で付与される前後のダブルクォートを
/// 自動除去するとともに、引用符付き実行ファイルパスの後ろにオプション引数が続くケースを
/// 安全に分離し、かつ引用符なしのスペース含有パス（`C:\Program Files\...`）は破壊しないようにするため。
///
/// @param raw_app_path 設定されたアプリパスまたは実行コマンド文字列
/// @return `(実行ファイルパスまたはコマンド名, 先頭引数リスト)`
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn resolve_external_app_command(raw_app_path: &str) -> Result<(String, Vec<String>), AppError> {
    let trimmed = raw_app_path.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_argument(
            "起動するアプリケーションのパスまたはコマンドを入力してください",
        ));
    }

    let first_char = trimmed.chars().next().unwrap();
    if first_char == '"' || first_char == '\'' {
        if let Some(end_offset) = trimmed[1..].find(first_char) {
            let exe = trimmed[1..1 + end_offset].trim();
            let after_quote = &trimmed[1 + end_offset + 1..];
            let rest = after_quote.trim();
            if exe.is_empty() {
                return Err(AppError::invalid_argument(
                    "起動するアプリケーションのパスが空です",
                ));
            }
            if rest.is_empty() {
                return Ok((exe.to_string(), Vec::new()));
            }
            // 閉じ引用符直後が空白で後続引数があるケースのみ引数分離を許可
            if after_quote
                .chars()
                .next()
                .map(|c| c.is_whitespace())
                .unwrap_or(false)
            {
                return Ok((exe.to_string(), parse_command_args(rest)));
            }
        }
    }

    Ok((trimmed.to_string(), Vec::new()))
}

/// 外部アプリ起動用の実行パスと最終コマンドライン引数リストを構築する
///
/// 変更理由: `open_file_with_app` からプロセス起動前の引数組み立てを切り出して単体テスト可能にし、
/// `{path}` 置換および未指定時の末尾パス自動付与を一貫して処理するため。
///
/// @param raw_app_path 設定されたアプリパスまたはコマンド
/// @param args 引数テンプレート文字列の配列（オプション）
/// @param target_path 開く対象ファイルの実パス
/// @return `(実行ファイルパス, 最終引数リスト)`
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn build_external_app_invocation(
    raw_app_path: &str,
    args: Option<&[String]>,
    target_path: &str,
) -> Result<(String, Vec<String>), AppError> {
    let (exe_path, leading_args) = resolve_external_app_command(raw_app_path)?;
    let mut final_args = Vec::new();
    let mut path_inserted = false;

    for arg in leading_args {
        if arg.contains("{path}") {
            path_inserted = true;
            final_args.push(arg.replace("{path}", target_path));
        } else {
            final_args.push(arg);
        }
    }

    if let Some(extra_args) = args {
        for raw_arg in extra_args {
            let tokens = parse_command_args(raw_arg);
            for token in tokens {
                let mut cleaned = token;
                if (cleaned.starts_with('"') && cleaned.ends_with('"') && cleaned.len() >= 2)
                    || (cleaned.starts_with('\'') && cleaned.ends_with('\'') && cleaned.len() >= 2)
                {
                    cleaned = cleaned[1..cleaned.len() - 1].to_string();
                }

                if cleaned.contains("{path}") {
                    path_inserted = true;
                    final_args.push(cleaned.replace("{path}", target_path));
                } else {
                    final_args.push(cleaned);
                }
            }
        }
    }

    if !path_inserted {
        final_args.push(target_path.to_string());
    }

    Ok((exe_path, final_args))
}

/// ユーザー登録された外部アプリケーションでファイルを開く
///
/// 変更理由: カスタム右クリックメニュー項目から指定のペイントソフト等を起動するため。
/// 引数テンプレート {path} の正確な置換、二重クォートのエスケープ汚染防止、複数引数のトークン分解に対応する。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param app_path 実行ファイルのパスまたはコマンド
/// @param args コマンド引数リスト（オプション）
/// @param id 画像ID（省略可能）
/// @param file_path 対象ファイルパス（省略時はIDから検索）
/// @param crop 適用する正規化クロップ矩形（省略可能）
/// @param flip_h 左右反転を行うかどうか（省略時は false）
/// @param flip_v 上下反転を行うかどうか（省略時は false）
/// @param rotation 時計回り回転角度（度、省略可能）
#[command]
pub async fn open_file_with_app(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, Arc<AppState>>,
    #[allow(unused_variables)] app_path: String,
    #[allow(unused_variables)] args: Option<Vec<String>>,
    id: Option<i64>,
    file_path: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    let do_flip_h = flip_h.unwrap_or(false);
    let do_flip_v = flip_v.unwrap_or(false);
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        resolve_open_target_path(
            &state_clone,
            id,
            file_path,
            crop.as_ref(),
            do_flip_h,
            do_flip_v,
            rotation,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))??;

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let (exe_path, final_args) =
            build_external_app_invocation(&app_path, args.as_deref(), &target_path)?;

        // パス区切り文字を含む場合は実行ファイルの実在性とディレクトリ誤指定を事前検証する
        if exe_path.contains('\\') || exe_path.contains('/') {
            let path_obj = std::path::Path::new(&exe_path);
            if path_obj.is_dir() {
                tracing::warn!("外部アプリ起動エラー: フォルダが指定されました ({})", exe_path);
                return Err(AppError::invalid_argument(format!(
                    "フォルダではなく実行ファイルを指定してください: {}",
                    exe_path
                )));
            }
            if !path_obj.exists() {
                tracing::warn!("外部アプリ起動エラー: 実行ファイルが見つかりません ({})", exe_path);
                return Err(AppError::not_found(format!(
                    "指定された外部アプリが見つかりません: {}",
                    exe_path
                )));
            }
        }

        let mut cmd = std::process::Command::new(&exe_path);
        cmd.args(&final_args);

        cmd.spawn().map_err(|e| {
            tracing::error!("外部アプリ ({}) の起動に失敗しました: {}", exe_path, e);
            AppError::internal(format!("外部アプリ ({}) の起動に失敗しました: {}", exe_path, e))
        })?;
        Ok(())
    }
    #[cfg(target_os = "android")]
    {
        crate::android_native::open_file(&app, &target_path, None, None)?;
        Ok(())
    }
    #[cfg(target_os = "ios")]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(target_path, None::<&str>)
            .map_err(|e| AppError::internal(format!("共有アプリでのオープンに失敗: {}", e)))?;
        Ok(())
    }
}

/// ファイルをゴミ箱（リサイクルビン）へ移動し、カタログDBおよびキャッシュから削除する
///
/// 変更理由: 仕様書および右クリックメニュー「ゴミ箱へ移動」アクションの実装。
/// ファイルをOSのゴミ箱へ安全に退避させ、UI表示を即時更新する。
/// Android環境ではMediaStoreまたはストレージAPI経由で安全に削除する。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param image_id 対象画像ID
#[command]
pub async fn trash_file(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    image_id: i64,
) -> Result<(), AppError> {
    // 1. 画像情報の取得
    let (file_path_str, quick_hash) = {
        let conn = state.db.reader()?;
        let (p, h, _, _) = crate::db::repo::get_image_file_info(&conn, image_id)?
            .ok_or_else(|| AppError::not_found("画像が見つかりません"))?;
        (p, h)
    };

    if crate::plugins::split_archive_virtual_path(&file_path_str).is_some() {
        return Err(AppError::invalid_argument(
            "アーカイブ内の個別ファイルは直接ゴミ箱へ移動できません",
        ));
    }

    let target_path = std::path::PathBuf::from(&file_path_str);

    // 2. ゴミ箱へ移動（ファイルが存在する場合）
    if target_path.exists() {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            trash::delete(&target_path)
                .map_err(|e| AppError::internal(format!("ゴミ箱への移動に失敗: {}", e)))?;
        }
        #[cfg(target_os = "android")]
        {
            crate::android_native::trash_file(&app, &file_path_str)?;
        }
        #[cfg(target_os = "ios")]
        {
            std::fs::remove_file(&target_path)
                .map_err(|e| AppError::internal(format!("ファイルの削除に失敗: {}", e)))?;
        }
    }

    // 3. カタログDBから削除し、他画像が同じハッシュを共有していないか確認する
    let still_referenced = {
        let conn = state.db.writer();
        crate::db::repo::delete_image(&conn, image_id)?;
        // 変更理由: スタンドアロンまたは監視画像削除時にサムネイル進捗カウンタをDBの最新状態と即座に同期するため
        state.init_thumb_progress();
        if let Ok((done, failed, total)) = crate::db::repo::get_thumb_progress(&conn) {
            let _ = app.emit(
                "thumb-progress",
                crate::models::ThumbProgress {
                    done,
                    failed,
                    total,
                },
            );
        }
        crate::db::repo::is_quick_hash_referenced(&conn, &quick_hash).unwrap_or(true)
    };

    // 4. 他の画像レコードから参照されていなければメモリキャッシュおよびストアからサムネイルをパージ
    if !still_referenced {
        state.remove_thumb_from_memory(&quick_hash);
        let _ = state.thumb_store.delete(&quick_hash);
    }

    // 5. カタログバージョン更新およびUI変更通知
    let new_ver = state.bump_catalog_version();
    let _ = app.emit("catalog-changed", serde_json::json!({ "version": new_ver }));

    info!("File trashed and removed from catalog: id={}, path={}", image_id, file_path_str);
    Ok(())
}

/// アプリケーション全般の設定（常駐設定、言語、有効化プラグイン一覧、カスタムメニュー項目）を取得する
///
/// @param state アプリケーション状態
/// @return AppSettings
#[command]
pub async fn get_app_settings(
    state: State<'_, Arc<AppState>>,
) -> Result<crate::settings::AppSettings, AppError> {
    Ok(crate::settings::load_settings(&state.data_dir))
}

/// アプリケーション設定を保存する
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param settings 保存する設定データ
#[command]
pub async fn save_app_settings(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    settings: crate::settings::AppSettings,
) -> Result<(), AppError> {
    crate::settings::save_settings(&state.data_dir, &settings)
        .map_err(|e| AppError::io(format!("設定の保存に失敗: {}", e)))?;

    // 変更理由: AppState 共有の stay_in_tray とトレイチェックボックスをリアルタイム同期させる
    state
        .stay_in_tray
        .store(settings.stay_in_tray, Ordering::Relaxed);

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        crate::tray::update_tray_locale(&app, &settings.locale);
        crate::tray::update_tray_stay_in_tray(&app, settings.stay_in_tray);
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = &app;

    // プラグインの動的リロードおよび新規拡張子検出時の自動再走査
    let reload_res = state.format_plugins.reload(&settings.enabled_plugins, &state.data_dir);
    if !reload_res.added_extensions.is_empty() {
        tracing::info!(
            "New plugin extensions registered: {:?}. Triggering automatic background rescan.",
            reload_res.added_extensions
        );
        let app_clone = app.clone();
        let state_clone = Arc::clone(&state);
        tauri::async_runtime::spawn_blocking(move || {
            if let Ok(conn) = state_clone.db.reader() {
                if let Ok(folders) = crate::db::repo::get_watched_folders(&conn) {
                    for folder in folders {
                        let _ = crate::scanner::scan_folder(
                            app_clone.clone(),
                            Arc::clone(&state_clone),
                            folder.id,
                            folder.path,
                        );
                    }
                }
            }
        });
    }

    info!("AppSettings saved successfully");
    Ok(())
}

/// 導入済みプラグイン一覧を取得する
///
/// 変更理由: 設定モーダルの「プラグイン管理」タブで全プラグインの状態・対応拡張子を表示するため。
///
/// @param state アプリケーション状態
/// @return InstalledPluginInfo の配列
#[command]
pub async fn get_installed_plugins(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<crate::plugins::InstalledPluginInfo>, AppError> {
    let settings = crate::settings::load_settings(&state.data_dir);
    Ok(state
        .format_plugins
        .list_installed_plugins(&settings.enabled_plugins, &state.data_dir))
}

/// ユーザーのプラグインフォルダ（%APPDATA%/com.imagemediaviewer.desktop/plugins）をOSのファイルマネージャで開く
///
/// 変更理由: ユーザーが手動でプラグインフォルダを配置・確認したい場合にワンクリックでアクセス可能にするため。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
#[command]
pub async fn open_plugins_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<String, AppError> {
    let plugins_dir = state.data_dir.join("plugins");
    std::fs::create_dir_all(&plugins_dir)
        .map_err(|e| AppError::io(format!("プラグインフォルダの作成に失敗: {}", e)))?;

    let dir_str = plugins_dir.to_string_lossy().to_string();

    #[cfg(target_os = "android")]
    {
        crate::android_native::open_folder(&app, &dir_str)?;
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (&app, &dir_str);
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_opener::OpenerExt;
        let _ = app.opener().open_path(&dir_str, None::<&str>);
    }

    Ok(dir_str)
}

/// ディレクトリ配下から plugin.json が存在するプラグインルートディレクトリを再帰探索する（深さ上限3）
fn find_manifest_root_dir(dir: &Path, depth: usize) -> Option<PathBuf> {
    if depth > 3 || !dir.is_dir() {
        return None;
    }
    if dir.join("plugin.json").is_file() {
        return Some(dir.to_path_buf());
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if let Some(found) = find_manifest_root_dir(&p, depth + 1) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// ディレクトリの中身を再帰的にコピーするヘルパー
fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let dst_path = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path)?;
        } else {
            std::fs::copy(entry.path(), dst_path)?;
        }
    }
    Ok(())
}

/// プラグインIDから安全なディレクトリ名を生成する
fn sanitize_plugin_folder_name(id: &str) -> String {
    let stripped = id.strip_prefix("format.").unwrap_or(id);
    let sanitized: String = stripped
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    if sanitized.is_empty() {
        "custom_plugin".to_string()
    } else {
        sanitized
    }
}

/// 指定されたパス（ZIPアーカイブ、プラグインフォルダ、または plugin.json）からプラグインをインストールする
///
/// 変更理由: 外部で個別開発・配布されたプラグイン（ClipStudioプラグイン等）を、
/// ユーザーが設定ファイル（app_settings.json）を手動編集したりパスを探すことなく、
/// GUIからファイル/フォルダ選択するだけで即座に導入・有効化できるようにするため。
/// 最小限の依存関係原則に従い、ZIP展開にはOS標準の `tar -xf`（WindowsフォールバックとしてPowerShell `Expand-Archive`）を使用する。
///
/// @param app_data_dir アプリケーションデータディレクトリ
/// @param source_path 選択されたZIPファイル、プラグインディレクトリ、または plugin.json のパス
/// @return インストールされた PluginManifest
pub fn install_plugin_from_path(
    app_data_dir: &Path,
    source_path: &Path,
) -> Result<crate::plugins::PluginManifest, AppError> {
    if !source_path.exists() {
        return Err(AppError::invalid_argument("指定されたパスが存在しません"));
    }

    // 一時作業ディレクトリの準備（ZIP展開用）
    let temp_extract_dir = std::env::temp_dir().join(format!(
        "imv_plugin_import_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis()
    ));

    let resolve_res = (|| -> Result<(PathBuf, crate::plugins::PluginManifest), AppError> {
        let plugin_src_dir = if source_path.is_dir() {
            find_manifest_root_dir(source_path, 0).ok_or_else(|| {
                AppError::invalid_argument("指定されたフォルダ内に plugin.json が見つかりません")
            })?
        } else if source_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.eq_ignore_ascii_case("plugin.json"))
            .unwrap_or(false)
        {
            source_path
                .parent()
                .ok_or_else(|| AppError::invalid_argument("親ディレクトリを特定できません"))?
                .to_path_buf()
        } else if source_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("zip"))
            .unwrap_or(false)
        {
            std::fs::create_dir_all(&temp_extract_dir).map_err(|e| {
                AppError::io(format!("一時展開ディレクトリの作成に失敗: {}", e))
            })?;

            // 変更理由: tar / powershell / unzip 等の外部コマンド依存を排除し、
            // Rust の zip::ZipArchive + enclosed_name() で Zip Slip 攻撃を防ぎつつクロスプラットフォーム展開を行う。
            let zip_file = std::fs::File::open(source_path).map_err(|e| {
                AppError::io(format!("ZIPファイルのオープンに失敗: {}", e))
            })?;
            let mut archive = zip::ZipArchive::new(zip_file).map_err(|_| {
                AppError::internal("ZIPアーカイブの展開に失敗しました（破損しているか未対応の形式です）")
            })?;

            for idx in 0..archive.len() {
                let mut entry = archive.by_index(idx).map_err(|_| {
                    AppError::internal("ZIPアーカイブ内エントリの読み取りに失敗しました")
                })?;
                let safe_rel = entry.enclosed_name().ok_or_else(|| {
                    AppError::invalid_argument(format!(
                        "ZIPアーカイブ内に不正なパス（パストラバーサル）が含まれています: {}",
                        entry.name()
                    ))
                })?;
                let out_path = temp_extract_dir.join(safe_rel);
                if entry.is_dir() {
                    std::fs::create_dir_all(&out_path).map_err(|e| {
                        AppError::io(format!("展開先ディレクトリの作成に失敗: {}", e))
                    })?;
                } else {
                    if let Some(parent) = out_path.parent() {
                        std::fs::create_dir_all(parent).map_err(|e| {
                            AppError::io(format!("展開先親ディレクトリの作成に失敗: {}", e))
                        })?;
                    }
                    let mut out_file = std::fs::File::create(&out_path).map_err(|e| {
                        AppError::io(format!("展開先ファイルの作成に失敗: {}", e))
                    })?;
                    std::io::copy(&mut entry, &mut out_file).map_err(|e| {
                        AppError::io(format!("ZIPエントリの書き出しに失敗: {}", e))
                    })?;
                }
            }

            find_manifest_root_dir(&temp_extract_dir, 0).ok_or_else(|| {
                AppError::invalid_argument("ZIPアーカイブ内に有効な plugin.json が含まれていません")
            })?
        } else {
            return Err(AppError::invalid_argument(
                "対応していないファイル形式です（.zip ファイル、plugin.json、またはプラグインフォルダを指定してください）",
            ));
        };

        let manifest_path = plugin_src_dir.join("plugin.json");
        let content = std::fs::read_to_string(&manifest_path)
            .map_err(|e| AppError::io(format!("plugin.json の読み込みに失敗: {}", e)))?;
        let manifest: crate::plugins::PluginManifest = serde_json::from_str(&content)
            .map_err(|e| AppError::invalid_argument(format!("plugin.json の構文が不正です: {}", e)))?;

        if manifest.id.trim().is_empty() || manifest.name.trim().is_empty() {
            return Err(AppError::invalid_argument(
                "plugin.json の id または name が空です",
            ));
        }

        Ok((plugin_src_dir, manifest))
    })();

    let result = match resolve_res {
        Ok((plugin_src_dir, manifest)) => {
            let folder_name = sanitize_plugin_folder_name(&manifest.id);
            let target_dir = app_data_dir.join("plugins").join(&folder_name);

            let src_canon = plugin_src_dir.canonicalize().unwrap_or_else(|_| plugin_src_dir.clone());
            let dst_canon = target_dir.canonicalize().unwrap_or_else(|_| target_dir.clone());

            if src_canon != dst_canon {
                copy_dir_recursive(&plugin_src_dir, &target_dir).map_err(|e| {
                    AppError::io(format!("プラグインファイルのコピーに失敗: {}", e))
                })?;
            }

            Ok(manifest)
        }
        Err(e) => Err(e),
    };

    if temp_extract_dir.exists() {
        let _ = std::fs::remove_dir_all(&temp_extract_dir);
    }

    result
}

/// GUIからプラグイン（ZIPパッケージ・フォルダ・plugin.json）をインストールし即時有効化するコマンド
///
/// @param app Tauri AppHandle
/// @param state アプリケーション状態
/// @param source_path インポート元のパス
/// @return 更新後の導入済みプラグイン一覧
#[command]
pub async fn install_plugin(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    source_path: String,
) -> Result<Vec<crate::plugins::InstalledPluginInfo>, AppError> {
    let manifest = install_plugin_from_path(&state.data_dir, Path::new(&source_path))?;

    // 設定を更新し、対象プラグインが明示的に無効化（!id）されていた場合は解除して有効化リストに追加
    let mut settings = crate::settings::load_settings(&state.data_dir);
    let disable_entry = format!("!{}", manifest.id);
    settings.enabled_plugins.retain(|p| p != &disable_entry);
    if !crate::plugins::format::is_plugin_enabled_by_patterns(&manifest.id, &settings.enabled_plugins) {
        settings.enabled_plugins.push(manifest.id.clone());
    }
    for act in &manifest.actions {
        let disable_act = format!("!{}", act.id);
        settings.enabled_plugins.retain(|p| p != &disable_act);
    }
    let _ = crate::settings::save_settings(&state.data_dir, &settings);

    // プラグインレジストリを即時リロードし、新規拡張子があれば監視フォルダを再走査
    let reload_res = state
        .format_plugins
        .reload(&settings.enabled_plugins, &state.data_dir);

    if !reload_res.added_extensions.is_empty() {
        let app_clone = app.clone();
        let state_clone = Arc::clone(&state);
        tauri::async_runtime::spawn_blocking(move || {
            if let Ok(conn) = state_clone.db.reader() {
                if let Ok(folders) = crate::db::repo::get_watched_folders(&conn) {
                    for folder in folders {
                        let _ = crate::scanner::scan_folder(
                            app_clone.clone(),
                            Arc::clone(&state_clone),
                            folder.id,
                            folder.path,
                        );
                    }
                }
            }
        });
    }

    info!("Plugin installed and enabled: id={}, name={}", manifest.id, manifest.name);

    Ok(state
        .format_plugins
        .list_installed_plugins(&settings.enabled_plugins, &state.data_dir))
}

// -----------------------------------------------------------------------------
// 画像本体のクリップボードコピー & 類似画像検索アップロード & サブフォルダ階層 & タグ管理コマンド
// -----------------------------------------------------------------------------

/// 対象画像パス（通常ファイルまたは `!/` を含むアーカイブ仮想パス）が実在するか検証する
///
/// @param resolved_path 解決済み画像ファイルパス
/// @param resolved_path_str 解決済み画像ファイルパス文字列
/// @return 実在すれば Ok(())、存在しなければ AppError::not_found
fn ensure_image_source_exists(resolved_path: &Path, resolved_path_str: &str) -> Result<(), AppError> {
    if let Some((archive_path, _)) = crate::plugins::split_archive_virtual_path(resolved_path_str) {
        if !Path::new(archive_path).exists() {
            return Err(AppError::not_found(format!(
                "親アーカイブファイルが存在しません: {}",
                archive_path
            )));
        }
    } else if !resolved_path.exists() {
        return Err(AppError::not_found(format!(
            "画像ファイルが存在しません: {}",
            resolved_path.display()
        )));
    }
    Ok(())
}

/// 画像ファイル（アーカイブ仮想パス `!/`、フォーマットプラグイン、通常画像）をデコードし、
/// EXIF Orientation を適用して正立状態の image::DynamicImage を返す共通ヘルパー
///
/// 変更理由: クリップボードコピー処理と類似画像検索アップロード処理で画像デコードおよび
/// EXIF Orientation 適用のロジックが重複しないよう共通化（DRY）するため。
///
/// @param state アプリケーション共有状態
/// @param resolved_path 解決済み画像ファイルパス
/// @param resolved_path_str 解決済み画像ファイルパス文字列（`!/` 仮想パス判定用）
/// @param orientation EXIF Orientation（1〜8）
/// @return EXIF Orientation 適用済みの image::DynamicImage
pub(crate) fn load_oriented_dynamic_image(
    state: &AppState,
    resolved_path: &Path,
    resolved_path_str: &str,
    orientation: i32,
) -> Result<image::DynamicImage, AppError> {
    use std::fs::File;
    use std::io::BufReader;

    ensure_image_source_exists(resolved_path, resolved_path_str)?;

    let ext = resolved_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");

    // アーカイブ仮想パス、フォーマットプラグイン対象、通常画像の順でデコード
    let dyn_img = if let Some((archive_path, inner_path)) =
        crate::plugins::split_archive_virtual_path(resolved_path_str)
    {
        let entry_bytes = state
            .format_plugins
            .extract_archive_entry(Path::new(archive_path), inner_path)
            .map_err(|e| AppError::internal(format!("アーカイブ内画像の抽出に失敗: {}", e)))?;
        image::load_from_memory(&entry_bytes)
            .map_err(|e| AppError::internal(format!("アーカイブ内画像のデコードに失敗: {}", e)))?
    } else if let Some(plugin) = state.format_plugins.get_by_extension(ext) {
        let (preview_bytes, _) = plugin
            .extract_original_preview(resolved_path)
            .map_err(|e| AppError::internal(format!("プラグインプレビュー抽出失敗: {}", e)))?;
        image::load_from_memory(&preview_bytes)
            .map_err(|e| AppError::internal(format!("プレビュー画像のデコードに失敗: {}", e)))?
    } else {
        let file = File::open(resolved_path)
            .map_err(|e| AppError::io(format!("画像ファイルを開けません: {}", e)))?;
        let mut reader = image::ImageReader::new(BufReader::new(file))
            .with_guessed_format()
            .map_err(|e| AppError::io(format!("画像フォーマットの判定に失敗: {}", e)))?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(20_000);
        limits.max_image_height = Some(20_000);
        limits.max_alloc = Some(512 * 1024 * 1024);
        reader.limits(limits);
        reader
            .decode()
            .map_err(|e| AppError::internal(format!("画像のデコードに失敗: {}", e)))?
    };

    let orientation_u32 = u32::try_from(orientation).unwrap_or(1);
    Ok(crate::pipeline::thumbnail::apply_orientation(
        dyn_img,
        orientation_u32,
    ))
}

/// 共有・クリップボード用の一時ファイル保存先ディレクトリ（`imv_share_cache`）を解決・作成する
///
/// 変更理由: Android の FileProvider（file_paths.xml の `<cache-path>`）で参照可能な
/// 書き込み可能キャッシュ領域にクリップボード・類似検索用の一時画像を確実に書き出すため。
///
/// @param app Tauri AppHandle（取得可能な場合）
/// @param state_cache_dir フォールバック用の AppState キャッシュディレクトリ（オプション）
/// @return 作成済みの `imv_share_cache` ディレクトリパス
#[cfg(target_os = "android")]
pub(crate) fn resolve_share_cache_dir(
    app: Option<&AppHandle>,
    state_cache_dir: Option<&Path>,
) -> Result<PathBuf, AppError> {
    use tauri::Manager;
    let base_dir = app
        .and_then(|a| a.path().app_cache_dir().ok())
        .or_else(|| state_cache_dir.map(|p| p.to_path_buf()))
        .or_else(|| {
            app.and_then(|a| a.try_state::<Arc<AppState>>().map(|s| s.cache_dir.clone()))
        })
        .unwrap_or_else(std::env::temp_dir);
    let share_dir = base_dir.join("imv_share_cache");
    std::fs::create_dir_all(&share_dir)
        .map_err(|e| AppError::io(format!("共有キャッシュディレクトリの作成に失敗: {}", e)))?;
    Ok(share_dir)
}

/// デコード済みの DynamicImage を RGBA8 に変換してデスクトップ環境システムクリップボードへ書き込む共通ヘルパー
///
/// 変更理由: 画像ファイルコピーと合成PNGコピーで arboard クリップボード書き込み処理の重複を排除（DRY）するため。
///
/// @param dyn_img クリップボードへ書き込む DynamicImage
/// @return 成功時は書き込んだ画像サイズ `(width, height)`、失敗時は AppError
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn write_dynamic_image_to_desktop_clipboard(
    dyn_img: image::DynamicImage,
) -> Result<(u32, u32), AppError> {
    use std::borrow::Cow;

    let rgba = dyn_img.to_rgba8();
    let (width, height) = rgba.dimensions();
    let raw_bytes = rgba.into_raw();

    let mut clipboard = arboard::Clipboard::new().map_err(|e| {
        AppError::internal(format!("システムクリップボードの初期化に失敗: {}", e))
    })?;

    let img_data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: Cow::Owned(raw_bytes),
    };

    clipboard.set_image(img_data).map_err(|e| {
        AppError::internal(format!("クリップボードへの画像書き込みに失敗: {}", e))
    })?;

    Ok((width, height))
}

/// 画像本体をOSのシステムクリップボードへコピーする内部コア処理（クロップ・反転＋AppHandle 指定版）
///
/// 変更理由: ムードボード上の非破壊クリッピング・左右/上下反転状態を維持したまま、
/// ディスクへ一時保存することなく（デスクトップはオンザフライで RGBA 書き込み、Android は単一キャッシュ上書き）
/// システムクリップボードへコピー可能にするため。
///
/// @param app Tauri AppHandle（デスクトップ環境では未使用、Android では推奨）
/// @param state アプリケーション共有状態
/// @param image_id 対象画像ID（オプション）
/// @param file_path 対象画像ファイルパス（オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか
/// @param flip_v 上下反転を行うかどうか
/// @param rotation 時計回り回転角度（度、オプション）
/// @return 成功時は Ok(())、失敗時は AppError
pub fn copy_image_to_clipboard_with_transform(
    #[allow(unused_variables)] app: Option<&AppHandle>,
    state: &Arc<AppState>,
    image_id: Option<i64>,
    file_path: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
    rotation: Option<f64>,
) -> Result<(), AppError> {
    let (resolved_path, orientation) = if let Some(id) = image_id {
        let conn = state.db.reader()?;
        let src = crate::db::repo::get_thumb_source(&conn, id)?
            .ok_or_else(|| AppError::not_found("指定された画像が見つかりません"))?;
        (PathBuf::from(src.file_path), src.orientation as i32)
    } else if let Some(p) = file_path {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            return Err(AppError::invalid_argument("ファイルパスが空です"));
        }
        (PathBuf::from(trimmed), 1)
    } else {
        return Err(AppError::invalid_argument(
            "imageId または filePath のいずれかを指定してください",
        ));
    };

    let resolved_path_str = resolved_path.to_string_lossy().to_string();
    ensure_image_source_exists(&resolved_path, &resolved_path_str)?;

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let oriented = load_oriented_dynamic_image(
            state,
            &resolved_path,
            &resolved_path_str,
            orientation,
        )?;
        let transformed = crate::similar_search::apply_image_transform(
            oriented,
            crop.as_ref(),
            flip_h,
            flip_v,
            rotation,
        );
        let (width, height) = write_dynamic_image_to_desktop_clipboard(transformed)?;

        info!(
            "Copied image to clipboard: path={:?} ({}x{}, cropped={}, flip_h={}, flip_v={}, rotation={:.2})",
            resolved_path,
            width,
            height,
            crop.as_ref()
                .map_or(false, crate::similar_search::is_effective_crop),
            flip_h,
            flip_v,
            crate::similar_search::normalize_rotation_degrees(rotation)
        );
        Ok(())
    }

    #[cfg(target_os = "android")]
    {
        let fallback_app = if app.is_none() {
            state.app_handle.read().ok().and_then(|g| g.clone())
        } else {
            None
        };
        let app_handle = app.or(fallback_app.as_ref()).ok_or_else(|| {
            AppError::internal("Android クリップボードコピー用の AppHandle を取得できません")
        })?;

        let is_archive = crate::plugins::split_archive_virtual_path(&resolved_path_str).is_some();
        let ext = resolved_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        let is_plugin_format = state.format_plugins.get_by_extension(ext).is_some();
        let needs_transform =
            crop.as_ref()
                .map_or(false, crate::similar_search::is_effective_crop)
                || flip_h
                || flip_v
                || crate::similar_search::is_effective_rotation(rotation);

        // アーカイブ内画像・プラグイン独自形式・回転補正・クロップ/反転/回転が必要な画像は変換後PNGへ単一キャッシュ上書きして共有
        if is_archive || is_plugin_format || orientation != 1 || needs_transform {
            let oriented = load_oriented_dynamic_image(
                state,
                &resolved_path,
                &resolved_path_str,
                orientation,
            )?;
            let transformed = crate::similar_search::apply_image_transform(
                oriented,
                crop.as_ref(),
                flip_h,
                flip_v,
                rotation,
            );
            let share_dir = resolve_share_cache_dir(Some(app_handle), Some(&state.cache_dir))?;
            let temp_png = share_dir.join("clipboard_image.png");
            transformed
                .save_with_format(&temp_png, image::ImageFormat::Png)
                .map_err(|e| AppError::io(format!("一時PNG画像の保存に失敗: {}", e)))?;
            let temp_png_str = temp_png.to_string_lossy().to_string();
            crate::android_native::copy_image(app_handle, &temp_png_str)?;
        } else {
            crate::android_native::copy_image(app_handle, &resolved_path_str)?;
        }
        Ok(())
    }

    #[cfg(target_os = "ios")]
    {
        let _ = (orientation, crop, flip_h, flip_v, rotation);
        Err(AppError::invalid_argument(
            "モバイル環境ではシステムクリップボードへの直接画像コピーはサポートされていません",
        ))
    }
}

/// 画像本体をOSのシステムクリップボードへコピーする内部コア処理（AppHandle 指定版）
///
/// 変更理由: 既存の `copy_image_to_clipboard_core` および既存呼び出し元のシグネチャ互換性を維持しつつ、
/// 変換指定版の `copy_image_to_clipboard_with_transform` へ委譲してロジックを単一化するため。
///
/// @param app Tauri AppHandle（デスクトップ環境では未使用、Android では推奨）
/// @param state アプリケーション共有状態
/// @param image_id 対象画像ID（オプション）
/// @param file_path 対象画像ファイルパス（オプション）
/// @return 成功時は Ok(())、失敗時は AppError
pub fn copy_image_to_clipboard_with_app(
    app: Option<&AppHandle>,
    state: &Arc<AppState>,
    image_id: Option<i64>,
    file_path: Option<String>,
) -> Result<(), AppError> {
    copy_image_to_clipboard_with_transform(app, state, image_id, file_path, None, false, false, None)
}

/// 画像本体をOSのシステムクリップボードへコピーする内部コア処理
///
/// 変更理由: タイムライン・ビューア・ムードボードのすべてにおいて、右クリックメニューおよび
/// Ctrl+C ショートカットから原寸画像（.clip等のプラグイン形式はプレビューPNG）を
/// 外部アプリ（CLIP STUDIO PAINT, Photoshop, Webブラウザ等）へ直接貼り付け可能にするため。
///
/// @param state アプリケーション共有状態
/// @param image_id 対象画像ID（オプション）
/// @param file_path 対象画像ファイルパス（オプション）
/// @return 成功時は Ok(())、失敗時は AppError
pub fn copy_image_to_clipboard_core(
    state: &Arc<AppState>,
    image_id: Option<i64>,
    file_path: Option<String>,
) -> Result<(), AppError> {
    copy_image_to_clipboard_with_transform(None, state, image_id, file_path, None, false, false, None)
}

/// 指定した画像本体（RGBAピクセルデータ、AndroidではFileProvider URI）をOSのシステムクリップボードへコピーするコマンド
///
/// 変更理由: 仕様書§2.3の `id` 引数および既存の `imageId`/`filePath` 引数の両方に対応し後方互換性を維持しつつ、
/// ムードボードの非破壊クロップ矩形・左右/上下反転・回転指定を受け取って反映できるようにするため。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param id 対象画像ID（オプション）
/// @param image_id 対象画像ID（オプション、後方互換用）
/// @param file_path 対象画像ファイルパス（オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか（オプション、未指定時は false）
/// @param flip_v 上下反転を行うかどうか（オプション、未指定時は false）
/// @param rotation 時計回り回転角度（度、オプション）
/// @return 成功時は Ok(())、失敗時は AppError
#[command]
pub async fn copy_image_to_clipboard(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: Option<i64>,
    image_id: Option<i64>,
    file_path: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
) -> Result<(), AppError> {
    let target_id = id.or(image_id);
    let do_flip_h = flip_h.unwrap_or(false);
    let do_flip_v = flip_v.unwrap_or(false);
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        copy_image_to_clipboard_with_transform(
            Some(&app),
            &state_clone,
            target_id,
            file_path,
            crop,
            do_flip_h,
            do_flip_v,
            rotation,
        )
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))?
}

/// PNGバイト列をOSのシステムクリップボードへコピーする内部コア処理（AppHandle 指定版）
///
/// 変更理由: 既存 `copy_png_bytes_to_clipboard_core` のシグネチャ互換性を保ちつつ、
/// Android 環境ではキャッシュディレクトリ (`imv_share_cache/clipboard_board.png`) へ書き出して
/// FileProvider URI 経由でクリップボードへセットできるようにするため。
///
/// @param app Tauri AppHandle（デスクトップ環境では未使用、Android では必須）
/// @param png_bytes PNG画像のバイト列
/// @return 成功時は Ok(())、失敗時は AppError
pub fn copy_png_bytes_to_clipboard_with_app(
    #[allow(unused_variables)] app: Option<&AppHandle>,
    png_bytes: &[u8],
) -> Result<(), AppError> {
    if png_bytes.is_empty() {
        return Err(AppError::invalid_argument("PNGデータが空です"));
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let dyn_img = image::load_from_memory(png_bytes)
            .map_err(|e| AppError::internal(format!("PNG画像のデコードに失敗: {}", e)))?;
        let (width, height) = write_dynamic_image_to_desktop_clipboard(dyn_img)?;

        info!(
            "Copied synthesized PNG bytes to clipboard ({}x{})",
            width, height
        );
        Ok(())
    }

    #[cfg(target_os = "android")]
    {
        let app_handle = app.ok_or_else(|| {
            AppError::internal("Android クリップボードコピー用の AppHandle を取得できません")
        })?;
        let share_dir = resolve_share_cache_dir(Some(app_handle), None)?;
        let temp_png = share_dir.join("clipboard_board.png");
        std::fs::write(&temp_png, png_bytes)
            .map_err(|e| AppError::io(format!("一時PNGファイルの保存に失敗: {}", e)))?;
        let temp_png_str = temp_png.to_string_lossy().to_string();
        crate::android_native::copy_image(app_handle, &temp_png_str)?;
        Ok(())
    }

    #[cfg(target_os = "ios")]
    {
        Err(AppError::invalid_argument(
            "モバイル環境ではシステムクリップボードへの直接画像コピーはサポートされていません",
        ))
    }
}

/// PNGバイト列をデコードしてOSのシステムクリップボードへコピーする内部コア処理
///
/// 変更理由: ムードボードの1枚画像統合レンダリング結果（PNGバイト列）をOSクリップボードへ直接書き込み、
/// ペイントソフトやSNSへそのまま貼り付けられるようにするため。
///
/// @param png_bytes PNG画像のバイト列
/// @return 成功時は Ok(())、失敗時は AppError
pub fn copy_png_bytes_to_clipboard_core(png_bytes: &[u8]) -> Result<(), AppError> {
    copy_png_bytes_to_clipboard_with_app(None, png_bytes)
}

/// フロントエンドで合成したPNGバイト列をOSのシステムクリップボードへコピーするコマンド
///
/// @param app Tauri AppHandle
/// @param png_bytes PNG画像のバイト配列
/// @return 成功時は Ok(())、失敗時は AppError
#[command]
pub async fn copy_png_bytes_to_clipboard(
    app: AppHandle,
    png_bytes: Vec<u8>,
) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        copy_png_bytes_to_clipboard_with_app(Some(&app), &png_bytes)
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))?
}

/// 類似画像検索用に画像を処理し、一時HTML自動POSTフォーム・直接アップロード・Android共有等で検索を実行するコマンド
///
/// 変更理由: 一時HTML自動POSTフォーム送信（Google Lens / Bing / SauceNAO）、強化版直接POST（Yandex等）、
/// および Android ネイティブ共有の統合実装を `crate::similar_search` へ委譲し、
/// エンジン表示名とロケールに加えてムードボード上の非破壊クロップ・左右/上下反転を受け取って
/// オンザフライ変換後に検索を実行できるようにするため。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param id 対象画像ID
/// @param engine_id 検索エンジン識別子（"google_lens", "yandex", "bing", "saucenao" 等）
/// @param paste_url フォールバックやエンジン判定に使用する検索URL（オプション）
/// @param engine_name 検索エンジン表示名（一時HTML UI表示用、オプション）
/// @param locale アプリケーション現在の言語コード（例: "ja", "en", "zh"、オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか（オプション、未指定時は false）
/// @param flip_v 上下反転を行うかどうか（オプション、未指定時は false）
/// @param rotation 時計回り回転角度（度、オプション）
/// @return 実行方式・結果URL・診断情報を含む SimilarSearchUploadResult
#[command]
pub async fn upload_image_for_similar_search(
    #[allow(unused_variables)] app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: i64,
    engine_id: String,
    paste_url: Option<String>,
    engine_name: Option<String>,
    locale: Option<String>,
    crop: Option<crate::models::NormalizedCropRect>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
) -> Result<SimilarSearchUploadResult, AppError> {
    crate::similar_search::execute_similar_search_upload_with_transform(
        app,
        Arc::clone(&state),
        id,
        engine_id,
        paste_url,
        engine_name,
        locale,
        crop,
        flip_h.unwrap_or(false),
        flip_v.unwrap_or(false),
        rotation,
    )
    .await
}

/// ファイル名として安全な文字列にサニタイズするヘルパー
fn sanitize_export_file_stem(raw_name: &str) -> String {
    let trimmed = raw_name.trim().trim_end_matches(".png").trim_end_matches(".PNG");
    let sanitized: String = trimmed
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = sanitized.trim().trim_matches('.');
    if clean.is_empty() {
        "moodboard".to_string()
    } else {
        clean.to_string()
    }
}

/// ムードボードを統合した1枚のPNG画像をファイルとして保存するコマンド
///
/// 変更理由: 仕様書§3.3に基づき、PCでの保存ダイアログ指定パスへの書き出し、
/// およびモバイル・クイック保存時の Pictures/ImageMediaViewer フォルダへの保存を一元処理するため。
///
/// @param state アプリケーション共有状態
/// @param png_bytes PNG画像のバイト配列
/// @param target_path 保存先フルパス（PCの保存ダイアログで指定された場合）
/// @param default_file_name デフォルトファイル名またはボード名
/// @return 保存されたファイルの絶対パス文字列
#[command]
pub async fn save_board_export_png(
    state: State<'_, Arc<AppState>>,
    png_bytes: Vec<u8>,
    target_path: Option<String>,
    default_file_name: String,
) -> Result<String, AppError> {
    if png_bytes.is_empty() {
        return Err(AppError::invalid_argument("保存するPNGデータが空です"));
    }

    let final_path = if let Some(tp) = target_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let mut p = PathBuf::from(&tp);
        if p.extension().is_none() {
            p.set_extension("png");
        }
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AppError::io(format!("保存先フォルダの作成に失敗: {}", e)))?;
            }
        }
        p
    } else {
        let stem = sanitize_export_file_stem(&default_file_name);
        let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let file_name = format!("{}_{}.png", stem, ts);

        #[cfg(target_os = "android")]
        let base_dir = {
            let android_pic = PathBuf::from("/storage/emulated/0/Pictures/ImageMediaViewer");
            if std::fs::create_dir_all(&android_pic).is_ok() {
                android_pic
            } else {
                state.data_dir.join("exports")
            }
        };

        #[cfg(target_os = "ios")]
        let base_dir = state.data_dir.join("exports");

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let base_dir = dirs::picture_dir()
            .map(|d| d.join("ImageMediaViewer"))
            .unwrap_or_else(|| state.data_dir.join("exports"));

        std::fs::create_dir_all(&base_dir)
            .map_err(|e| AppError::io(format!("エクスポート保存先フォルダの作成に失敗: {}", e)))?;
        base_dir.join(file_name)
    };

    std::fs::write(&final_path, &png_bytes)
        .map_err(|e| AppError::io(format!("PNGファイルの書き込みに失敗: {}", e)))?;

    let saved_str = final_path.to_string_lossy().to_string();
    info!("Saved moodboard export PNG: {}", saved_str);
    Ok(saved_str)
}

/// ムードボードを統合した1枚のPNG画像を一時出力し、指定された外部アプリケーション（ドローソフト等）で直接開くコマンド
///
/// 変更理由: 仕様書§3.3に基づき、CLIP STUDIO PAINT等の連携プラグイン、カスタム外部アプリ、またはOS既定アプリへ
/// 統合した1枚の資料シート画像を直接渡して起動できるようにするため。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param png_bytes PNG画像のバイト配列
/// @param board_name ボード名
/// @param app_target 起動ターゲット ("default" | "plugin:<action_id>" | "custom:<app_path>")
/// @param custom_args カスタム外部アプリ用の引数配列（オプション）
/// @return 出力された一時PNGファイルの絶対パス文字列
#[command]
pub async fn open_board_export_in_app(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    png_bytes: Vec<u8>,
    board_name: String,
    app_target: String,
    custom_args: Option<Vec<String>>,
) -> Result<String, AppError> {
    if png_bytes.is_empty() {
        return Err(AppError::invalid_argument("出力するPNGデータが空です"));
    }

    let exports_dir = state.data_dir.join("moodboard_exports");
    std::fs::create_dir_all(&exports_dir)
        .map_err(|e| AppError::io(format!("一時出力フォルダの作成に失敗: {}", e)))?;

    let stem = sanitize_export_file_stem(&board_name);
    let ts = chrono::Local::now().format("%Y%m%d_%H%M%S_%3f");
    let export_path = exports_dir.join(format!("{}_{}.png", stem, ts));
    std::fs::write(&export_path, &png_bytes)
        .map_err(|e| AppError::io(format!("一時PNGファイルの書き出しに失敗: {}", e)))?;
    cleanup_old_temp_files(&exports_dir, 50);

    let path_str = export_path.to_string_lossy().to_string();

    if let Some(action_id) = app_target.strip_prefix("plugin:") {
        execute_plugin_action(
            app,
            state,
            action_id.to_string(),
            None,
            Some(path_str.clone()),
            None,
            None,
            None,
            None,
        )
        .await?;
    } else if let Some(app_path) = app_target.strip_prefix("custom:") {
        open_file_with_app(
            app,
            state,
            app_path.to_string(),
            custom_args,
            None,
            Some(path_str.clone()),
            None,
            None,
            None,
            None,
        )
        .await?;
    } else {
        open_file_with_default_app(
            app,
            state,
            None,
            Some(path_str.clone()),
            None,
            None,
            None,
            None,
        )
        .await?;
    }

    Ok(path_str)
}

/// 指定した監視フォルダ配下のサブフォルダ階層ツリーと各画像枚数を取得するコマンド
///
/// @param state アプリケーション共有状態
/// @param folder_id 監視フォルダID
/// @return SubfolderEntry の配列
#[command]
pub async fn get_subfolder_tree(
    state: State<'_, Arc<AppState>>,
    folder_id: i64,
) -> Result<Vec<SubfolderEntry>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let entries = crate::db::repo::get_subfolder_tree(&conn, folder_id)?;
        Ok::<Vec<SubfolderEntry>, AppError>(entries)
    })
    .await
    .map_err(|e| AppError::internal(format!("サブフォルダ一覧取得タスク失敗: {}", e)))?
}

/// 監視フォルダルート配下にあるアーカイブパスをパストラバーサル検証付きで解決する
///
/// 変更理由: `..` 参照、別ディレクトリへの絶対パス指定、またはシンボリックリンク経由で
/// 監視対象フォルダ外のアーカイブファイルが読み取られるのを防止するため。
///
/// @param root_path 監視フォルダのルートパス
/// @param archive_path_param 指定されたアーカイブパス（相対または絶対、virtual `!/...` 付きも許容）
/// @return ルート配下に限定・正規化されたアーカイブ実ファイルパス
pub fn resolve_archive_path_within_root(
    root_path: &str,
    archive_path_param: &str,
) -> Result<String, AppError> {
    let raw_arch = archive_path_param
        .split_once("!/")
        .map(|(a, _)| a)
        .unwrap_or(archive_path_param)
        .trim();

    if raw_arch.is_empty() {
        return Err(AppError::invalid_argument("アーカイブパスが空です"));
    }

    if Path::new(raw_arch)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(AppError::invalid_argument(
            "アーカイブパスに不正な親ディレクトリ参照（..）が含まれています",
        ));
    }

    let root_norm = normalize_path(root_path);
    let candidate = {
        let p = Path::new(raw_arch);
        if p.is_absolute() {
            normalize_path(&p.to_string_lossy())
        } else {
            let joined = Path::new(&root_norm).join(raw_arch.trim_start_matches(['/', '\\']));
            normalize_path(&joined.to_string_lossy())
        }
    };

    if !is_sub_directory(&root_norm, &candidate) {
        return Err(AppError::invalid_argument(format!(
            "監視フォルダ外のアーカイブパスは開けません: {}",
            raw_arch
        )));
    }

    // シンボリックリンク等によるルート外脱出も canonicalize 後の前方包含で検査
    if let (Ok(root_canon), Ok(cand_canon)) = (
        std::fs::canonicalize(&root_norm),
        std::fs::canonicalize(&candidate),
    ) {
        let rc = normalize_path(&root_canon.to_string_lossy());
        let cc = normalize_path(&cand_canon.to_string_lossy());
        if !is_sub_directory(&rc, &cc) {
            return Err(AppError::invalid_argument(format!(
                "監視フォルダ外を指すアーカイブリンクは開けません: {}",
                raw_arch
            )));
        }
    }

    Ok(candidate)
}

/// 指定した監視フォルダ配下のディレクトリおよびアーカイブ仮想フォルダの再帰階層ツリーを取得するコマンド
///
/// 変更理由: サイドバー上で通常のサブフォルダとアーカイブファイル（.zip, .cbz 等）、および
/// アーカイブ内のサブフォルダを統合された階層ツリーとして表示可能にするため。
///
/// @param state アプリケーション共有状態
/// @param folder_id 監視フォルダID
/// @return ルート直下の FolderTreeNode リスト
#[command]
pub async fn get_folder_hierarchy(
    state: State<'_, Arc<AppState>>,
    folder_id: i64,
) -> Result<Vec<FolderTreeNode>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let archive_exts = state_clone.format_plugins.supported_archive_extensions();
        let conn = state_clone.db.reader()?;
        let tree = crate::db::repo::get_folder_hierarchy(&conn, folder_id, &archive_exts)?;
        Ok::<Vec<FolderTreeNode>, AppError>(tree)
    })
    .await
    .map_err(|e| AppError::internal(format!("階層ツリー取得タスク失敗: {}", e)))?
}

/// アーカイブ（圧縮ファイル）をオンデマンドで走査し、内部画像をカタログDBへ一括インデックスするコア処理
///
/// 変更理由: 通常スキャン時にはアーカイブ内を展開せず、ユーザーがサイドバーで該当アーカイブを
/// 選択した瞬間にのみセントラルディレクトリから O(1) で一覧取得＆自然順ソートして登録するため。
/// 既に未変更のままインデックス済みの場合は 0ms で即座に既存件数を返す。
pub fn open_archive_folder_core(
    state: &Arc<AppState>,
    folder_id: i64,
    archive_path_param: &str,
) -> Result<usize, AppError> {
    // 1. 監視フォルダルートパスを取得し、archive_path_param が相対パスの場合も絶対パスへ解決
    let root_path: String = {
        let conn = state.db.reader()?;
        conn.query_row(
            "SELECT path FROM watched_folders WHERE id = ?1;",
            rusqlite::params![folder_id],
            |r| r.get(0),
        )
        .map_err(|_| AppError::not_found("監視フォルダが見つかりません"))?
    };

    // 1. パストラバーサル防止付きで監視フォルダ配下のアーカイブ実ファイルパスを検証・解決
    let resolved_arch_path = resolve_archive_path_within_root(&root_path, archive_path_param)?;

    let arch_path_obj = Path::new(&resolved_arch_path);
    if !arch_path_obj.is_file() {
        return Err(AppError::not_found(format!(
            "アーカイブファイルが見つかりません: {}",
            resolved_arch_path
        )));
    }

    let meta = std::fs::metadata(arch_path_obj)
        .map_err(|e| AppError::io(format!("アーカイブのメタデータ取得に失敗: {}", e)))?;
    let archive_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // 2. キャッシュヒット判定: アーカイブの mtime が変化しておらず既に登録済みなら 0ms で即座に件数を返す
    {
        let conn = state.db.reader()?;
        if let Ok(Some(existing_count)) = crate::db::repo::get_indexed_archive_count_if_unchanged(
            &conn,
            folder_id,
            &resolved_arch_path,
            archive_mtime,
        ) {
            return Ok(existing_count);
        }
    }

    // 3. アーカイブプラグインから内部エントリ一覧を取得（展開せずセントラルディレクトリのみ走査）
    let entries = state
        .format_plugins
        .list_archive_entries(arch_path_obj)
        .map_err(AppError::internal)?;

    // 対応画像フォーマット（標準画像拡張子または有効なFormatPlugin拡張子）のみを抽出し、自然順（Natural Sort）でソート
    let mut image_entries: Vec<crate::plugins::ArchiveEntryMeta> = entries
        .into_iter()
        .filter(|e| {
            crate::scanner::walker::is_standard_image_extension(&e.extension)
                || state.format_plugins.get_by_extension(&e.extension).is_some()
        })
        .collect();

    image_entries.sort_by(|a, b| crate::plugins::compare_natural(&a.inner_path, &b.inner_path));

    let now = chrono::Utc::now().timestamp();
    let mut new_records = Vec::with_capacity(image_entries.len());

    // taken_at もページ順序が崩れないよう archive_mtime をベースに保持する
    for entry in &image_entries {
        let virtual_path = format!("{}!/{}", resolved_arch_path, entry.inner_path);
        let hash_input = format!(
            "archive_v1:{}:{}:{}:{}",
            resolved_arch_path, archive_mtime, entry.inner_path, entry.uncompressed_size
        );
        let quick_hash = blake3::hash(hash_input.as_bytes()).to_hex().to_string();

        new_records.push(crate::db::repo::NewImageRecord {
            folder_id,
            file_path: virtual_path,
            file_size: entry.uncompressed_size,
            file_mtime: archive_mtime,
            taken_at: entry.mtime_secs.unwrap_or(archive_mtime),
            taken_at_source: 1,
            width: None,
            height: None,
            orientation: 1,
            format: Some(entry.extension.clone()),
            quick_hash,
            indexed_at: now,
            source_url: None,
        });
    }

    let inserted_count = {
        let mut writer = state.db.writer();
        crate::db::repo::upsert_archive_entries(
            &mut writer,
            folder_id,
            &resolved_arch_path,
            &new_records,
        )?
    };

    state.bump_catalog_version();
    state.init_thumb_progress();

    Ok(inserted_count)
}

/// アーカイブ（圧縮ファイル）をオンデマンドで開き、内部画像をDBへインデックス登録するコマンド
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param folder_id 監視フォルダID
/// @param archive_path アーカイブのパス（相対パスまたは絶対パス）
/// @return アーカイブ内の有効画像枚数
#[command]
pub async fn open_archive_folder(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    folder_id: i64,
    archive_path: String,
) -> Result<usize, AppError> {
    let state_clone = Arc::clone(&state);
    let count = tauri::async_runtime::spawn_blocking(move || {
        open_archive_folder_core(&state_clone, folder_id, &archive_path)
    })
    .await
    .map_err(|e| AppError::internal(format!("アーカイブ展開タスク失敗: {}", e)))??;

    let ver = state.current_catalog_version();
    let _ = app.emit("catalog-changed", serde_json::json!({ "version": ver }));
    state.emit_thumb_progress_throttled();

    Ok(count)
}

/// 登録されている全タグ一覧（付与画像数付き）を取得するコマンド
#[command]
pub async fn get_tags(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<TagWithCount>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let tags = crate::db::repo::get_tags(&conn)?;
        Ok::<Vec<TagWithCount>, AppError>(tags)
    })
    .await
    .map_err(|e| AppError::internal(format!("タグ一覧取得タスク失敗: {}", e)))?
}

/// 新規タグを作成するコマンド（同名タグが存在する場合は既存タグを返却）
#[command]
pub async fn create_tag(
    state: State<'_, Arc<AppState>>,
    name: String,
    color: Option<String>,
) -> Result<TagRecord, AppError> {
    let clean = name.trim().to_string();
    if clean.is_empty() {
        return Err(AppError::invalid_argument("タグ名を入力してください"));
    }
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.writer();
        let now = chrono::Utc::now().timestamp();
        let record = crate::db::repo::create_tag(&conn, &clean, color.as_deref(), now)?;
        Ok::<TagRecord, AppError>(record)
    })
    .await
    .map_err(|e| AppError::internal(format!("タグ作成タスク失敗: {}", e)))?
}

/// タグの名前・カラー・表示順を更新するコマンド
///
/// 変更理由: `writer()` ロック解放後に `bump_catalog_version()` および `"catalog-changed"` イベントを
/// 発行し、タグ情報変更をフロントエンドのタイムライン・タグフィルタへ即時同期する。
#[command]
pub async fn update_tag(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: i64,
    name: Option<String>,
    color: Option<String>,
    sort_order: Option<i32>,
) -> Result<TagRecord, AppError> {
    let state_clone = Arc::clone(&state);
    let (record, version) = tauri::async_runtime::spawn_blocking(move || {
        let record = {
            let conn = state_clone.db.writer();
            crate::db::repo::update_tag(
                &conn,
                id,
                name.as_deref(),
                color.as_deref(),
                sort_order,
            )?
        };
        let version = state_clone.bump_catalog_version();
        Ok::<(TagRecord, i64), AppError>((record, version))
    })
    .await
    .map_err(|e| AppError::internal(format!("タグ更新タスク失敗: {}", e)))??;

    let _ = app.emit(
        "catalog-changed",
        crate::models::CatalogChangedPayload { version },
    );
    Ok(record)
}

/// タグを削除するコマンド
///
/// 変更理由: `writer()` ロック解放後に `bump_catalog_version()` および `"catalog-changed"` イベントを
/// 発行し、削除されたタグのタイムライン絞り込み・バッジ表示を即座に同期する。
#[command]
pub async fn delete_tag(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    id: i64,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    let version = tauri::async_runtime::spawn_blocking(move || {
        {
            let conn = state_clone.db.writer();
            crate::db::repo::delete_tag(&conn, id)?;
        }
        let version = state_clone.bump_catalog_version();
        Ok::<i64, AppError>(version)
    })
    .await
    .map_err(|e| AppError::internal(format!("タグ削除タスク失敗: {}", e)))??;

    let _ = app.emit(
        "catalog-changed",
        crate::models::CatalogChangedPayload { version },
    );
    Ok(())
}

/// 複数画像に対する各タグの付与状態（all / some / none）を取得するコマンド
#[command]
pub async fn get_tags_for_images(
    state: State<'_, Arc<AppState>>,
    image_ids: Vec<i64>,
) -> Result<Vec<ImageTagAssignment>, AppError> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let conn = state_clone.db.reader()?;
        let assignments = crate::db::repo::get_tags_for_images(&conn, &image_ids)?;
        Ok::<Vec<ImageTagAssignment>, AppError>(assignments)
    })
    .await
    .map_err(|e| AppError::internal(format!("画像タグ取得タスク失敗: {}", e)))?
}

/// 複数画像に対してタグの一括追加・一括解除を実行するコマンド
#[command]
pub async fn update_images_tags(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    image_ids: Vec<i64>,
    add_tag_ids: Vec<i64>,
    remove_tag_ids: Vec<i64>,
) -> Result<(), AppError> {
    let state_clone = Arc::clone(&state);
    let version = tauri::async_runtime::spawn_blocking(move || {
        {
            let mut conn = state_clone.db.writer();
            let now = chrono::Utc::now().timestamp();
            crate::db::repo::update_images_tags(
                &mut conn,
                &image_ids,
                &add_tag_ids,
                &remove_tag_ids,
                now,
            )?;
        }
        Ok::<i64, AppError>(state_clone.bump_catalog_version())
    })
    .await
    .map_err(|e| AppError::internal(format!("画像タグ更新タスク失敗: {}", e)))??;

    let _ = app.emit(
        "catalog-changed",
        crate::models::CatalogChangedPayload { version },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_find_matching_folder_in_roots_deep_path_and_disambiguation() {
        let temp = tempfile::tempdir().unwrap();
        let wrong_root = temp.path().join("wrong_root");
        let deep_root = temp.path().join("deep_root");

        // 誤爆候補: 浅い位置 (深さ1) に同名フォルダがあるが、中身が異なる
        let wrong_target = wrong_root.join("Photos");
        std::fs::create_dir_all(&wrong_target).unwrap();
        std::fs::write(wrong_target.join("unrelated.txt"), b"x").unwrap();

        // 正解候補: 優先探索ルートの最大深さ3 (deep_root/a/b/Photos) にあり、中身が一致する
        let right_target = deep_root.join("a").join("b").join("Photos");
        std::fs::create_dir_all(&right_target).unwrap();
        std::fs::write(right_target.join("wanted.jpg"), b"img1").unwrap();
        std::fs::write(right_target.join("sub.png"), b"img2").unwrap();

        let priority_roots = vec![wrong_root.clone(), deep_root.clone()];
        let drive_roots = vec![];
        let child_names = vec!["wanted.jpg".to_string(), "sub.png".to_string()];

        let resolved = find_matching_folder_in_roots(
            &[],
            &[],
            &priority_roots,
            &drive_roots,
            "Photos",
            &child_names,
            None,
        );
        assert_eq!(
            resolved.as_deref(),
            Some(right_target.as_path()),
            "浅い不一致フォルダに誤爆せず、深さ3の一致フォルダを特定できること"
        );

        // ドライブ直下ルートは O(1) の直下チェックのみ行い、深い階層 WalkDir (第3段階) は行わないこと
        let drive_sim_root = temp.path().join("drive_sim");
        let direct_drive_target = drive_sim_root.join("ArtRefsDirect");
        std::fs::create_dir_all(&direct_drive_target).unwrap();
        std::fs::write(direct_drive_target.join("pose01.png"), b"p").unwrap();

        let deeper_target = drive_sim_root.join("d1").join("d2").join("d3").join("ArtRefsDeep");
        std::fs::create_dir_all(&deeper_target).unwrap();
        std::fs::write(deeper_target.join("pose02.png"), b"p").unwrap();

        let resolved_direct = find_matching_folder_in_roots(
            &[],
            &[],
            &[],
            &[drive_sim_root.clone()],
            "ArtRefsDirect",
            &["pose01.png".to_string()],
            None,
        );
        assert_eq!(resolved_direct.as_deref(), Some(direct_drive_target.as_path()));

        let resolved_deep_drive = find_matching_folder_in_roots(
            &[],
            &[],
            &[],
            &[drive_sim_root],
            "ArtRefsDeep",
            &["pose02.png".to_string()],
            None,
        );
        assert_eq!(resolved_deep_drive, None);
    }

    #[test]
    fn test_find_matching_folder_empty_child_names_early_return_and_exclusions() {
        let temp = tempfile::tempdir().unwrap();
        let first_root = temp.path().join("first_root");
        let second_root = temp.path().join("second_root");

        // 空フォルダ（child_names が空）の場合、優先順位が先の first_root 直下一致で即早期リターンすること
        let first_empty = first_root.join("EmptyBox");
        let second_empty = second_root.join("EmptyBox");
        std::fs::create_dir_all(&first_empty).unwrap();
        std::fs::create_dir_all(&second_empty).unwrap();

        let resolved = find_matching_folder_in_roots(
            &[],
            &[],
            &[first_root.clone(), second_root],
            &[],
            "EmptyBox",
            &[],
            None,
        );
        assert_eq!(resolved.as_deref(), Some(first_empty.as_path()));

        // score_candidate_dir は child_names 非空で一致ゼロのとき None を返すこと
        let wrong_dir = temp.path().join("MismatchDir");
        std::fs::create_dir_all(&wrong_dir).unwrap();
        std::fs::write(wrong_dir.join("other.txt"), b"x").unwrap();
        assert_eq!(
            score_candidate_dir(&wrong_dir, &["target.png".to_string()], None),
            None
        );

        // is_excluded_search_dir_name はドット始まり・システム・ビルド用ディレクトリを除外すること
        assert!(is_excluded_search_dir_name(".git"));
        assert!(is_excluded_search_dir_name(".hidden"));
        assert!(is_excluded_search_dir_name("$Recycle.Bin"));
        assert!(is_excluded_search_dir_name("node_modules"));
        assert!(!is_excluded_search_dir_name("Photos"));
    }

    #[test]
    fn test_score_candidate_dir_with_probe_relative_path_and_traversal_guard() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("Refs");
        let sub = target.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join("inner.png"), b"img").unwrap();
        std::fs::write(temp.path().join("outside.txt"), b"secret").unwrap();

        // 直下は "sub" のみ、サブディレクトリ配下のプローブファイルが一致すれば +500 加算
        let score = score_candidate_dir(&target, &["sub".to_string()], Some("sub/inner.png"));
        assert_eq!(score, Some(100 + 20 + 10 + 500));

        // 空の child_names でも probe 一致なら 10 + 500 = 510
        assert_eq!(
            score_candidate_dir(&target, &[], Some("sub/inner.png")),
            Some(510)
        );

        // プローブファイルが存在しない場合は別フォルダとみなし None
        assert_eq!(
            score_candidate_dir(&target, &["sub".to_string()], Some("sub/missing.png")),
            None
        );

        // パストラバーサルや絶対パス指定は安全のため拒否されること
        assert_eq!(
            score_candidate_dir(&target, &["sub".to_string()], Some("../outside.txt")),
            None
        );
        assert_eq!(
            score_candidate_dir(&target, &["sub".to_string()], Some("sub/../../outside.txt")),
            None
        );
        assert_eq!(
            score_candidate_dir(&target, &["sub".to_string()], Some(r"C:\Windows\win.ini")),
            None
        );

        // 空文字プローブは未指定と同等に扱われること
        assert_eq!(
            score_candidate_dir(&target, &["sub".to_string()], Some("   ")),
            Some(130)
        );
    }

    #[test]
    fn test_find_matching_folder_stage0_explorer_selected_and_roots_priority() {
        let temp = tempfile::tempdir().unwrap();

        // priority_roots 側にも同じ直下構成のダミーがあるが、explorer_selected 側が最優先で選ばれること
        let priority_dummy = temp.path().join("priority_area").join("Gallery");
        std::fs::create_dir_all(&priority_dummy).unwrap();
        std::fs::write(priority_dummy.join("a.png"), b"a").unwrap();

        let explorer_parent = temp.path().join("custom_drive").join("workspace");
        let explorer_selected_dir = explorer_parent.join("Gallery");
        std::fs::create_dir_all(&explorer_selected_dir).unwrap();
        std::fs::write(explorer_selected_dir.join("a.png"), b"a").unwrap();

        let resolved_selected = find_matching_folder_in_roots(
            &[explorer_selected_dir.clone()],
            &[explorer_parent.clone()],
            &[temp.path().join("priority_area")],
            &[],
            "gallery",
            &["a.png".to_string()],
            None,
        );
        assert_eq!(resolved_selected.as_deref(), Some(explorer_selected_dir.as_path()));

        // explorer_roots の各パターン: (c) 兄弟、(d) 直下1階層サブ配下、(b) 自身、+ probe による曖昧性解消
        let sibling_target = temp.path().join("custom_drive").join("SiblingArt");
        std::fs::create_dir_all(sibling_target.join("nested")).unwrap();
        std::fs::write(sibling_target.join("nested").join("p.clip"), b"clip").unwrap();

        let resolved_sibling = find_matching_folder_in_roots(
            &[],
            &[explorer_parent.clone()],
            &[],
            &[],
            "SiblingArt",
            &["nested".to_string()],
            Some("nested/p.clip"),
        );
        assert_eq!(resolved_sibling.as_deref(), Some(sibling_target.as_path()));

        let sub_child_target = explorer_parent.join("year2025").join("TripShots");
        std::fs::create_dir_all(&sub_child_target).unwrap();
        std::fs::write(sub_child_target.join("shot01.jpg"), b"jpg").unwrap();

        let resolved_sub = find_matching_folder_in_roots(
            &[],
            &[explorer_parent.clone()],
            &[],
            &[],
            "TripShots",
            &["shot01.jpg".to_string()],
            Some("shot01.jpg"),
        );
        assert_eq!(resolved_sub.as_deref(), Some(sub_child_target.as_path()));

        let resolved_self = find_matching_folder_in_roots(
            &[],
            &[sub_child_target.clone()],
            &[],
            &[],
            "TripShots",
            &["shot01.jpg".to_string()],
            None,
        );
        assert_eq!(resolved_self.as_deref(), Some(sub_child_target.as_path()));
    }

    #[test]
    fn test_find_matching_folder_excluded_named_root_and_explorer_parse() {
        let temp = tempfile::tempdir().unwrap();
        // 探索ルート自体が "target" という名前でも、ルート自身がスキップされず配下を発見できること
        let root_named_target = temp.path().join("project").join("target");
        let assets_inside = root_named_target.join("nested").join("Assets");
        std::fs::create_dir_all(&assets_inside).unwrap();
        std::fs::write(assets_inside.join("sprite.png"), b"s").unwrap();

        let resolved = find_matching_folder_in_roots(
            &[],
            &[],
            &[root_named_target.clone()],
            &[],
            "Assets",
            &["sprite.png".to_string()],
            Some("sprite.png"),
        );
        assert_eq!(resolved.as_deref(), Some(assets_inside.as_path()));

        // parse_explorer_query_output: 実在ディレクトリのみを重複排除して抽出すること
        let file_path = temp.path().join("not_a_dir.png");
        std::fs::write(&file_path, b"img").unwrap();
        let nonexistent = temp.path().join("does_not_exist");

        let stdout = format!(
            "ROOT:{root}\nROOT:{root}\nROOT:{nonexistent}\nSEL:{sel}\nSEL:{file}\nSEL:{sel}\n",
            root = root_named_target.display(),
            nonexistent = nonexistent.display(),
            sel = assets_inside.display(),
            file = file_path.display()
        );
        let (sel, roots) = parse_explorer_query_output(&stdout);
        assert_eq!(sel, vec![assets_inside]);
        assert_eq!(roots, vec![root_named_target]);
    }

    #[test]
    fn test_remove_watch_folder_and_sync_state_updates_catalog_version_without_deadlock() {
        let temp = tempfile::tempdir().unwrap();
        let db_path = temp.path().join("catalog.db");
        let data_dir = temp.path().join("data");
        let cache_dir = temp.path().join("cache");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();

        let db = crate::db::Database::open(&db_path).expect("テストDB初期化失敗");
        let thumb_store = Arc::new(
            crate::db::ThumbnailStore::open_in_memory().expect("サムネストア初期化失敗"),
        );
        let pipeline = crate::pipeline::ThumbnailPipeline::new(
            db.clone(),
            Arc::clone(&thumb_store),
            cache_dir.clone(),
        );
        let plugins = Arc::new(crate::plugins::FormatPluginRegistry::new(&[], &data_dir));
        let state = AppState::new(
            db,
            thumb_store,
            data_dir,
            cache_dir,
            pipeline,
            plugins,
        );

        let initial_ver = state.current_catalog_version();

        // 監視フォルダと画像を1件ずつ登録して進捗を初期化
        let folder = {
            let conn = state.db.writer();
            let f = crate::db::repo::add_watched_folder(&conn, "D:/photos/remove_sync", 1700003000)
                .expect("監視フォルダ登録失敗");
            crate::db::repo::upsert_single_image_and_get_id(
                &conn,
                &crate::db::repo::NewImageRecord {
                    folder_id: f.id,
                    file_path: "D:/photos/remove_sync/img1.png".to_string(),
                    file_size: 1234,
                    file_mtime: 1700003001,
                    taken_at: 1700003001,
                    taken_at_source: 1,
                    width: Some(100),
                    height: Some(100),
                    orientation: 1,
                    format: Some("png".to_string()),
                    quick_hash: "h_cmd_rm_1".to_string(),
                    indexed_at: 1700003001,
                    source_url: None,
                },
            )
            .expect("画像登録失敗");
            f
        };
        state.init_thumb_progress();
        assert_eq!(state.thumb_total.load(std::sync::atomic::Ordering::SeqCst), 1);

        // ロック解放後に bump_catalog_version / init_thumb_progress がデッドロックせず完了すること
        let new_ver = remove_watch_folder_and_sync_state(&state, folder.id)
            .expect("remove_watch_folder_and_sync_state 失敗");

        assert!(new_ver > initial_ver);
        assert_eq!(state.current_catalog_version(), new_ver);
        assert_eq!(state.thumb_total.load(std::sync::atomic::Ordering::SeqCst), 0);

        let conn = state.db.reader().expect("reader取得失敗");
        assert!(crate::db::repo::get_watched_folders(&conn).unwrap().is_empty());

        state.thumb_pipeline.shutdown();
    }

    #[test]
    fn test_load_oriented_dynamic_image_applies_orientation_and_checks_missing() {
        let temp = tempfile::tempdir().unwrap();
        let db_path = temp.path().join("catalog.db");
        let data_dir = temp.path().join("data");
        let cache_dir = temp.path().join("cache");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();

        let db = crate::db::Database::open(&db_path).expect("DB初期化失敗");
        let thumb_store = Arc::new(
            crate::db::ThumbnailStore::open_in_memory().expect("サムネストア初期化失敗"),
        );
        let pipeline = crate::pipeline::ThumbnailPipeline::new(
            db.clone(),
            Arc::clone(&thumb_store),
            cache_dir.clone(),
        );
        let plugins = Arc::new(crate::plugins::FormatPluginRegistry::new(&[], &data_dir));
        let state = AppState::new(
            db,
            thumb_store,
            data_dir,
            cache_dir,
            pipeline,
            plugins,
        );

        let img_path = temp.path().join("sample_40x20.png");
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::new(40, 20));
        img.save(&img_path).expect("テストPNG保存失敗");
        let img_path_str = img_path.to_string_lossy().to_string();

        // Orientation=6 (90度回転) により 40x20 -> 20x40 になること
        let oriented = load_oriented_dynamic_image(&state, &img_path, &img_path_str, 6)
            .expect("Orientation適用デコード失敗");
        assert_eq!(oriented.width(), 20);
        assert_eq!(oriented.height(), 40);

        // 存在しないファイルは NotFound エラーになること
        let missing = temp.path().join("missing.png");
        let missing_str = missing.to_string_lossy().to_string();
        let err = load_oriented_dynamic_image(&state, &missing, &missing_str, 1)
            .expect_err("存在しないファイルが成功してしまった");
        assert_eq!(err.code, crate::error::AppErrorCode::NotFound);

        state.thumb_pipeline.shutdown();
    }

    #[test]
    fn test_copy_png_bytes_to_clipboard_core_rejects_empty() {
        let err = copy_png_bytes_to_clipboard_core(&[]).expect_err("空PNGが成功してしまった");
        assert_eq!(err.code, crate::error::AppErrorCode::InvalidArgument);
    }

    #[test]
    fn test_install_plugin_rejects_zip_slip() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("appdata");
        std::fs::create_dir_all(&data_dir).unwrap();
        let zip_path = temp.path().join("evil_slip.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opt = zip::write::SimpleFileOptions::default();
            writer.start_file("../escape.txt", opt).unwrap();
            writer.write_all(b"evil").unwrap();
            writer.finish().unwrap();
        }
        let err = install_plugin_from_path(&data_dir, &zip_path)
            .expect_err("Zip Slip エントリを含む ZIP が拒否されること");
        assert_eq!(err.code, crate::error::AppErrorCode::InvalidArgument);
    }

    #[test]
    fn test_resolve_archive_path_within_root_blocks_traversal() {
        let temp = tempfile::tempdir().unwrap();
        let root_dir = temp.path().join("watched");
        let outside_dir = temp.path().join("outside");
        std::fs::create_dir_all(&root_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        let valid_zip = root_dir.join("manga.cbz");
        let outside_zip = outside_dir.join("secret.zip");
        std::fs::write(&valid_zip, b"PK").unwrap();
        std::fs::write(&outside_zip, b"PK").unwrap();

        let root_str = normalize_path(&root_dir.to_string_lossy());
        assert!(resolve_archive_path_within_root(&root_str, "manga.cbz").is_ok());
        assert!(resolve_archive_path_within_root(&root_str, "manga.cbz!/ch1").is_ok());
        assert!(resolve_archive_path_within_root(&root_str, "../outside/secret.zip").is_err());
        assert!(
            resolve_archive_path_within_root(&root_str, &outside_zip.to_string_lossy()).is_err()
        );
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn test_resolve_external_app_command_and_invocation() {
        // 1. Windows「パスのコピー」形式（前後ダブルクォート付き）
        let copied_path =
            r#""C:\Program Files\CELSYS\CLIP STUDIO 1.5\CLIP STUDIO PAINT\CLIPStudioPaint.exe""#;
        let (exe, args) = build_external_app_invocation(
            copied_path,
            Some(&["{path}".to_string()]),
            r"D:\Illustrations\sample.clip",
        )
        .expect("引用符付きパスの解決に失敗");
        assert_eq!(
            exe,
            r"C:\Program Files\CELSYS\CLIP STUDIO 1.5\CLIP STUDIO PAINT\CLIPStudioPaint.exe"
        );
        assert_eq!(args, vec![r"D:\Illustrations\sample.clip"]);

        // 2. 前後空白付き引用符パス
        let (exe_ws, lead_ws) =
            resolve_external_app_command(r#"  "C:\Tools\Paint Tool\paint.exe"  "#)
                .expect("前後空白付き引用符パスの解決に失敗");
        assert_eq!(exe_ws, r"C:\Tools\Paint Tool\paint.exe");
        assert!(lead_ws.is_empty());

        // 3. シングルクォート囲みパス
        let (exe_sq, lead_sq) =
            resolve_external_app_command(r"'C:\Tools\My App\app.exe'")
                .expect("シングルクォート囲みパスの解決に失敗");
        assert_eq!(exe_sq, r"C:\Tools\My App\app.exe");
        assert!(lead_sq.is_empty());

        // 4. 無引用スペース含有パスは空白分割されないこと
        let unquoted_space =
            r"C:\Program Files\CELSYS\CLIP STUDIO 1.5\CLIP STUDIO PAINT\CLIPStudioPaint.exe";
        let (exe_uq, lead_uq) =
            resolve_external_app_command(unquoted_space).expect("無引用パスの解決に失敗");
        assert_eq!(exe_uq, unquoted_space);
        assert!(lead_uq.is_empty());

        // 5. PATH コマンド名単体
        let (exe_cmd, lead_cmd) =
            resolve_external_app_command("mspaint.exe").expect("コマンド名の解決に失敗");
        assert_eq!(exe_cmd, "mspaint.exe");
        assert!(lead_cmd.is_empty());

        // 6. 引用符付き実行パス＋先頭引数と引数テンプレートの結合
        let (exe_with_flag, args_with_flag) = build_external_app_invocation(
            r#""C:\Program Files\App\app.exe" --new-window"#,
            Some(&["--open {path}".to_string()]),
            r"D:\Images\art.png",
        )
        .expect("引用符＋先頭引数の解決に失敗");
        assert_eq!(exe_with_flag, r"C:\Program Files\App\app.exe");
        assert_eq!(
            args_with_flag,
            vec!["--new-window", "--open", r"D:\Images\art.png"]
        );

        // 7. 引数に {path} が無い場合は末尾に target_path が自動付与されること
        let (_, args_fallback) = build_external_app_invocation(
            "mspaint.exe",
            Some(&["--read-only".to_string()]),
            r"D:\Images\art.png",
        )
        .expect("フォールバック引数構築に失敗");
        assert_eq!(args_fallback, vec!["--read-only", r"D:\Images\art.png"]);

        // 8. 空文字および引用符のみは InvalidArgument
        let err_empty = resolve_external_app_command("   ").expect_err("空文字が成功してしまった");
        assert_eq!(err_empty.code, crate::error::AppErrorCode::InvalidArgument);

        let err_quotes =
            resolve_external_app_command(r#" "" "#).expect_err("引用符のみが成功してしまった");
        assert_eq!(err_quotes.code, crate::error::AppErrorCode::InvalidArgument);
    }

    #[test]
    fn test_cleanup_old_temp_files_keeps_newest_and_ignores_subdirs() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();

        // サブディレクトリは通常ファイルではないため削除されないこと
        let sub = dir.join("subdir");
        std::fs::create_dir_all(&sub).unwrap();

        let base_time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        for i in 0..5u64 {
            let p = dir.join(format!("file_{}.png", i));
            let file = std::fs::File::create(&p).unwrap();
            file.set_modified(base_time + std::time::Duration::from_secs(i * 10))
                .unwrap();
        }

        cleanup_old_temp_files(dir, 2);

        assert!(sub.exists());
        assert!(!dir.join("file_0.png").exists());
        assert!(!dir.join("file_1.png").exists());
        assert!(!dir.join("file_2.png").exists());
        assert!(dir.join("file_3.png").exists());
        assert!(dir.join("file_4.png").exists());
    }

    #[test]
    fn test_build_transformed_temp_filename_deterministic_and_sensitive_to_params() {
        let crop_a = crate::models::NormalizedCropRect {
            x: 0.1,
            y: 0.2,
            w: 0.5,
            h: 0.5,
        };
        let crop_b = crate::models::NormalizedCropRect {
            x: 0.2,
            y: 0.2,
            w: 0.5,
            h: 0.5,
        };
        let full_crop = crate::models::NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        };

        let name1 = build_transformed_temp_filename(
            r"D:\Art\sample:01.png",
            12345,
            Some(&crop_a),
            true,
            false,
            45.0,
        );
        let name2 = build_transformed_temp_filename(
            r"D:\Art\sample:01.png",
            12345,
            Some(&crop_a),
            true,
            false,
            45.0,
        );
        assert_eq!(name1, name2);
        assert!(name1.starts_with("sample_01_"));
        assert!(name1.ends_with(".png"));
        // `{stem}_{hash12}.png` 形式（サニタイズ済みステム + 12桁ハッシュ）
        let stem_and_hash = name1.strip_suffix(".png").unwrap();
        let hash_part = stem_and_hash.rsplit('_').next().unwrap();
        assert_eq!(hash_part.len(), 12);

        // パラメータが異なればハッシュが変化すること
        assert_ne!(
            name1,
            build_transformed_temp_filename(r"D:\Art\sample:01.png", 99999, Some(&crop_a), true, false, 45.0)
        );
        assert_ne!(
            name1,
            build_transformed_temp_filename(r"D:\Art\sample:01.png", 12345, Some(&crop_b), true, false, 45.0)
        );
        assert_ne!(
            name1,
            build_transformed_temp_filename(r"D:\Art\sample:01.png", 12345, Some(&crop_a), false, false, 45.0)
        );
        assert_ne!(
            name1,
            build_transformed_temp_filename(r"D:\Art\sample:01.png", 12345, Some(&crop_a), true, true, 45.0)
        );
        assert_ne!(
            name1,
            build_transformed_temp_filename(r"D:\Art\sample:01.png", 12345, Some(&crop_a), true, false, 90.0)
        );

        // 無効クロップ(全体)と None、および 0.0 / 360.0 は同一名に正規化されること
        assert_eq!(
            build_transformed_temp_filename("a.png", 0, None, false, false, 0.0),
            build_transformed_temp_filename("a.png", 0, Some(&full_crop), false, false, 360.0)
        );
    }

    #[test]
    fn test_resolve_android_plugin_open_params_clip_vs_png() {
        // .clip ファイル + action.open_clip_studio -> application/x-clip + CLIP STUDIO パッケージ
        assert_eq!(
            resolve_android_plugin_open_params("action.open_clip_studio", "/storage/emulated/0/art.CLIP"),
            (
                Some("application/x-clip"),
                Some("jp.co.celsys.clipstudiopaint.googleplay")
            )
        );

        // .png 一時ファイル + action.open_clip_studio -> image/png + CLIP STUDIO パッケージ（既存バグ修正検証）
        assert_eq!(
            resolve_android_plugin_open_params(
                "action.open_clip_studio",
                "/data/user/0/app/cache/board_open_temp/art_123456789abc.png"
            ),
            (
                Some("image/png"),
                Some("jp.co.celsys.clipstudiopaint.googleplay")
            )
        );

        // 他アクション + .clip ファイル -> application/x-clip + CLIP STUDIO パッケージ
        assert_eq!(
            resolve_android_plugin_open_params("action.other", "/tmp/work.clip"),
            (
                Some("application/x-clip"),
                Some("jp.co.celsys.clipstudiopaint.googleplay")
            )
        );

        // 他アクション + .png / .jpg -> MIME のみまたは None、パッケージは None
        assert_eq!(
            resolve_android_plugin_open_params("action.other", "/tmp/work.png"),
            (Some("image/png"), None)
        );
        assert_eq!(
            resolve_android_plugin_open_params("action.other", "/tmp/work.jpg"),
            (None, None)
        );
    }

    #[test]
    fn test_resolve_open_target_path_with_and_without_transform() {
        let temp = tempfile::tempdir().unwrap();
        let db_path = temp.path().join("catalog.db");
        let data_dir = temp.path().join("data");
        let cache_dir = temp.path().join("cache");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();

        let db = crate::db::Database::open(&db_path).expect("DB初期化失敗");
        let thumb_store = Arc::new(
            crate::db::ThumbnailStore::open_in_memory().expect("サムネストア初期化失敗"),
        );
        let pipeline = crate::pipeline::ThumbnailPipeline::new(
            db.clone(),
            Arc::clone(&thumb_store),
            cache_dir.clone(),
        );
        let plugins = Arc::new(crate::plugins::FormatPluginRegistry::new(&[], &data_dir));
        let state = AppState::new(
            db,
            thumb_store,
            data_dir,
            cache_dir.clone(),
            pipeline,
            plugins,
        );

        let img_path = temp.path().join("board_src_40x20.png");
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::new(40, 20));
        img.save(&img_path).expect("テストPNG保存失敗");
        let img_path_str = img_path.to_string_lossy().to_string();

        // 1. 無変換時は元パスがそのまま返り、board_open_temp は作成されないこと
        let no_transform = resolve_open_target_path(
            &state,
            None,
            Some(img_path_str.clone()),
            None,
            false,
            false,
            Some(0.0),
        )
        .expect("無変換パス解決に失敗");
        assert_eq!(no_transform, img_path_str);
        assert!(!cache_dir.join("board_open_temp").exists());

        // 2. クロップ (w=0.5 -> 20x20) + 90度回転 -> board_open_temp 配下に PNG が生成されること
        let crop = crate::models::NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
        };
        let transformed_path = resolve_open_target_path(
            &state,
            None,
            Some(img_path_str),
            Some(&crop),
            true,
            false,
            Some(90.0),
        )
        .expect("変換パス解決に失敗");
        let out_path = Path::new(&transformed_path);
        assert!(out_path.exists());
        assert_eq!(out_path.parent().unwrap(), cache_dir.join("board_open_temp"));
        let decoded = image::open(out_path).expect("生成PNG読み込み失敗");
        assert_eq!(decoded.width(), 20);
        assert_eq!(decoded.height(), 20);

        state.thumb_pipeline.shutdown();
    }
}






