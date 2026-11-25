use rayon::prelude::*;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Emitter};
use tracing::{info, warn};
use walkdir::WalkDir;

use crate::db::repo::NewImageRecord;
use crate::error::AppError;
use crate::models::{ScanPhase, ScanProgress};
use crate::pipeline::JobPriority;
use crate::state::AppState;

const BATCH_SIZE: usize = 500;
const SUPPORTED_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "bmp"];

/// パスを正規化する（Windowsの拡張プレフィックス除去、ドライブ文字大文字化、セパレータ統一）
///
/// 変更理由: 仕様書§2.2(F-01)「パスは正規化して保存（Windowsは\\?\プレフィックス除去・ドライブレター大文字化）」
/// POSIX（macOS/Linux）環境ではバックスラッシュ変換を行わず、スラッシュ区切りで正規化する。
///
/// @param path_str 入力パス文字列
/// @return 正規化済みパス文字列
pub fn normalize_path(path_str: &str) -> String {
    let trimmed = path_str.trim();
    #[cfg(target_os = "windows")]
    {
        let mut p = trimmed.replace('/', "\\");

        // 変更理由: `\\?\UNC\server\share` から単純に先頭4文字を削ると `UNC\server\share` へ破損するため、
        // 先に `\\?\UNC\` を `\\` へ変換し、通常の `\\?\` はその後に除去する。
        if p.get(..8)
            .map(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
            .unwrap_or(false)
        {
            p = format!(r"\\{}", &p[8..]);
        } else if p.starts_with(r"\\?\") {
            p = p[4..].to_string();
        }

        // ドライブレターの大文字化 (例: c:\ -> C:\)
        let bytes = p.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            let drive = (bytes[0] as char).to_ascii_uppercase();
            p = format!("{}{}", drive, &p[1..]);
        }

        // 末尾の連続バックスラッシュを除去（ドライブルート `C:\` や UNC プレフィックス `\\` は保護）
        while p.len() > 2 && p.ends_with('\\') {
            let b = p.as_bytes();
            if b.len() == 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
                break;
            }
            p.pop();
        }

        p
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut p = trimmed.to_string();
        while p.len() > 1 && p.ends_with('/') {
            p.pop();
        }
        p
    }
}

/// 2つのパスの親子関係判定（共通ユーティリティ）
///
/// 変更理由: commands.rs と server.rs で重複していた実装を集約し、
/// パス区切り文字と Windows の大文字小文字の違いを吸収した上で正確な前方ディレクトリ一致を行う。
///
/// @param parent_candidate 親の候補パス
/// @param child_candidate 子の候補パス
/// @return child_candidate が parent_candidate の真のサブディレクトリであれば true
pub fn is_sub_directory(parent_candidate: &str, child_candidate: &str) -> bool {
    let norm_parent = normalize_path(parent_candidate);
    let norm_child = normalize_path(child_candidate);

    #[cfg(target_os = "windows")]
    let (p_cmp, c_cmp) = (norm_parent.to_lowercase(), norm_child.to_lowercase());
    #[cfg(not(target_os = "windows"))]
    let (p_cmp, c_cmp) = (norm_parent, norm_child);

    let parent = Path::new(&p_cmp);
    let child = Path::new(&c_cmp);

    if let Ok(diff) = child.strip_prefix(parent) {
        !diff.as_os_str().is_empty()
    } else {
        false
    }
}

/// 拡張子が標準対応画像フォーマットであるか判定
pub fn is_standard_image_extension(ext: &str) -> bool {
    SUPPORTED_EXTENSIONS.contains(&ext)
}

/// 拡張子が対応画像フォーマット（標準または有効化プラグイン形式）であるか判定
pub fn is_supported_image(path: &Path, plugins: &crate::plugins::FormatPluginRegistry) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            let lower = ext.to_ascii_lowercase();
            is_standard_image_extension(&lower) || plugins.get_by_extension(&lower).is_some()
        })
        .unwrap_or(false)
}

/// 通常画像または対応アーカイブファイル（.zip, .cbz等）であるか判定
///
/// 変更理由: アーカイブファイルを通常画像と同一のタイムライン一覧へ混在表示するため、
/// 走査対象に有効なアーカイブ形式を含める。
pub fn is_supported_image_or_archive(path: &Path, plugins: &crate::plugins::FormatPluginRegistry) -> bool {
    is_supported_image(path, plugins) || plugins.is_supported_archive_path(path)
}

/// スキップすべき隠しディレクトリ・ファイルか判定
fn is_hidden_or_ignored(entry: &walkdir::DirEntry) -> bool {
    // 監視ルート自身（depth == 0）は、名前がドット（.tmp等）で始まっていてもスキップしない
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    if name.starts_with('.') {
        return true;
    }
    let upper = name.to_ascii_uppercase();
    if upper == "$RECYCLE.BIN" || upper == "@EADIR" || upper == "SYSTEM VOLUME INFORMATION" {
        return true;
    }
    // シンボリックリンクはスキップ (§2.2 F-02)
    entry.path_is_symlink()
}

/// フォルダの再帰走査およびDBインデックス処理を実行する（共通コアロジック）
///
/// 変更理由: Tauri UI起動時およびHTTPサーバー経由の両方からヘッドレス走査を安全に実行可能にするため。
/// また、アイドル時バックグラウンド走査ではスロットリングによりCPU使用率とファン稼働を極小化する
///
/// @param app Tauri AppHandle（UI通知用、ヘッドレス時はNone）
/// @param state アプリケーション共有状態
/// @param folder_id 監視フォルダID
/// @param folder_path フォルダの絶対パス
/// @param is_background バックグラウンド省電力走査フラグ（true時はスロットリングを適用しユーザー操作時に即座に中断）
pub fn scan_folder_core(
    app: Option<&AppHandle>,
    state: Arc<AppState>,
    folder_id: i64,
    folder_path: String,
    is_background: bool,
) -> Result<(), AppError> {
    let root = Path::new(&folder_path);
    if !root.exists() {
        warn!("Root folder for scanning does not exist: {}", folder_path);
        return Ok(());
    }

    let cancel_flag = &state.is_scan_cancelled;
    cancel_flag.store(false, Ordering::SeqCst);

    // 1. Walking フェーズ
    if let Some(app) = app {
        let _ = app.emit(
            "scan-progress",
            ScanProgress {
                folder_id,
                phase: ScanPhase::Walking,
                discovered: 0,
                processed: 0,
            },
        );
    }

    // 既存の (path -> (size, mtime)) キャッシュをDBから取得
    let mut existing_map: HashMap<String, (u64, i64)> = {
        let conn = state.db.reader()?;
        let mut stmt = conn
            .prepare_cached("SELECT file_path, file_size, file_mtime FROM images WHERE folder_id = ?1;")?;
        let rows = stmt.query_map([folder_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)?),
            ))
        })?;
        let mut map = HashMap::new();
        for r in rows {
            let (p, sm) = r?;
            map.insert(p, sm);
        }
        map
    };

    let mut discovered_files = Vec::new();
    let mut file_count = 0usize;

    for entry in WalkDir::new(root)
        .into_iter()
        .filter_entry(|e| !is_hidden_or_ignored(e))
    {
        if cancel_flag.load(Ordering::SeqCst) {
            info!("Scan was cancelled");
            return Ok(());
        }

        // バックグラウンド走査時: ユーザーのサムネイル要求が発生したら即座に中断してCPUを譲る
        if is_background && file_count % 50 == 0 && !state.thumb_pipeline.is_idle() {
            info!("User action or thumbnail requests detected: Pausing background scan");
            return Ok(());
        }

        // バックグラウンド走査時: 100ファイル毎に5ms休止し、CPU使用率の急上昇とファンの回転を防止
        file_count += 1;
        if is_background && file_count % 100 == 0 {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                warn!("Directory entry read warning: {:?}", e);
                continue;
            }
        };

        if entry.file_type().is_file() {
            let path = entry.path();
            if is_supported_image_or_archive(path, &state.format_plugins) {
                let norm = normalize_path(&path.to_string_lossy());
                let ex = existing_map.remove(&norm);

                if let Ok(meta) = fs::metadata(path) {
                    let size = meta.len();
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);

                    // 差分判定: DBに存在し、sizeとmtimeが同一ならスキップ (§6)
                    // existing_map から remove することで、探索終了時に残ったキーが削除ファイルとなる（メモリ半減）
                    if let Some((ex_size, ex_mtime)) = ex {
                        if ex_size == size && ex_mtime == mtime {
                            continue;
                        }
                    }

                    discovered_files.push((path.to_path_buf(), norm, size, mtime));
                }
            }
        }
    }

    let total_discovered = discovered_files.len() as u64;
    info!(
        "Found {} changed images in [{}]",
        total_discovered, folder_path
    );

    // 2. Indexing フェーズ (並列ヘッダ読み + quick_hash + バッチ書き込み)
    if let Some(app) = app {
        let _ = app.emit(
            "scan-progress",
            ScanProgress {
                folder_id,
                phase: ScanPhase::Indexing,
                discovered: total_discovered,
                processed: 0,
            },
        );
    }

    let mut processed_count = 0u64;

    let chunk_size = if is_background { 100 } else { BATCH_SIZE };

    for chunk in discovered_files.chunks(chunk_size) {
        if cancel_flag.load(Ordering::SeqCst) {
            info!("Scan was cancelled");
            return Ok(());
        }

        // バックグラウンド走査時: ユーザー操作発生時は直ちに中断
        if is_background && !state.thumb_pipeline.is_idle() {
            info!("User action or thumbnail requests detected: Pausing indexing");
            return Ok(());
        }

        // rayon による並列メタデータ抽出（File::open を1回に集約）
        let parsed_records: Vec<NewImageRecord> = chunk
            .par_iter()
            .filter_map(|(path, norm_path, size, mtime)| {
                let mut file = std::fs::File::open(path).ok()?;
                let quick_hash = crate::pipeline::hash::calculate_quick_hash_from_file(&mut file, *size).ok()?;
                let meta = crate::pipeline::exif::extract_metadata_from_file_with_plugins(
                    path,
                    &mut file,
                    *mtime,
                    Some(&state.format_plugins),
                );
                let now = chrono::Utc::now().timestamp();

                Some(NewImageRecord {
                    folder_id,
                    file_path: norm_path.clone(),
                    file_size: *size,
                    file_mtime: *mtime,
                    taken_at: meta.taken_at,
                    taken_at_source: meta.taken_at_source,
                    width: meta.width,
                    height: meta.height,
                    orientation: meta.orientation,
                    format: meta.format,
                    quick_hash,
                    indexed_at: now,
                    source_url: None,
                })
            })
            .collect();

        // DBへバッチUPSERT
        {
            let mut conn = state.db.writer();
            if let Err(e) = crate::db::repo::upsert_images(&mut conn, &parsed_records) {
                warn!("Batch UPSERT failed: {:?}", e);
            }
        }

        processed_count += chunk.len() as u64;
        // 変更理由: 走査ループ中に bump_catalog_version() を呼ぶと thumb_lookup_cache と timeline_summary_cache が
        // 毎回全消去され、10万枚規模で重い GROUP BY 再計算とページ再フェッチのスパイクが発生するため、
        // ループ中は scan-progress のみ通知し、カタログ変更通知は Cleanup 完了後の1回に集約する。
        if let Some(app) = app {
            let _ = app.emit(
                "scan-progress",
                ScanProgress {
                    folder_id,
                    phase: ScanPhase::Indexing,
                    discovered: total_discovered,
                    processed: processed_count,
                },
            );
        }

        // バックグラウンド走査時: バッチ毎に30ms休止し、CPUコアの過熱とファンの回転を防止
        if is_background {
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
    }

    // 3. Cleanup フェーズ: 削除されたファイルの検知（existing_map に残った未検出パス）
    if let Some(app) = app {
        let _ = app.emit(
            "scan-progress",
            ScanProgress {
                folder_id,
                phase: ScanPhase::Cleanup,
                discovered: total_discovered,
                processed: processed_count,
            },
        );
    }

    // 変更理由:
    // 1. オンデマンド展開されたアーカイブ内仮想パス（`<archive_path>!/<inner_path>`）は親アーカイブが実在する限り残す。
    // 2. プラグインを一時無効化した際に対象拡張子が WalkDir で除外されても、ディスク上に実ファイルが存在する場合は
    //    CASCADE 削除（タグ・ボード紐づけ喪失）を防ぎ保護する。
    let deleted_paths: Vec<String> = existing_map
        .into_keys()
        .filter(|path| {
            if let Some((archive_path, _)) = crate::plugins::split_archive_virtual_path(path) {
                !Path::new(archive_path).exists()
            } else {
                !Path::new(path).exists()
            }
        })
        .collect();

    if !deleted_paths.is_empty() {
        info!("Removed {} deleted files from database", deleted_paths.len());
        let conn = state.db.writer();
        for chunk in deleted_paths.chunks(500) {
            let placeholders = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "DELETE FROM images WHERE folder_id = ?1 AND file_path IN ({});",
                placeholders
            );
            let mut params_vec: Vec<&dyn rusqlite::ToSql> = Vec::new();
            params_vec.push(&folder_id);
            for p in chunk {
                params_vec.push(p);
            }
            conn.execute(&sql, params_vec.as_slice()).ok();
        }
    }

    // 変更があった場合は最終的なカタログ変更イベントおよびサムネイル進捗カウンタを確定通知
    if total_discovered > 0 || !deleted_paths.is_empty() {
        let ver = state.bump_catalog_version();
        if let Some(app) = app {
            let _ = app.emit("catalog-changed", serde_json::json!({ "version": ver }));
        }
        state.init_thumb_progress();
        state.emit_thumb_progress_throttled();
    }

    // 4. 未生成サムネイルをパイプライン（優先度 LOW）に投入
    // 変更理由: バックグラウンドアイドル走査で新規ファイルが0件の場合は無駄な大量再投入を回避
    let should_enqueue_thumbs = !is_background || total_discovered > 0;
    if should_enqueue_thumbs {
        let fetch_limit = if is_background { 100 } else { 2000 };
        let pending_thumbs = {
            let conn = state.db.reader()?;
            crate::db::repo::get_pending_thumb_sources(&conn, 0, fetch_limit)?
        };

        for src in pending_thumbs {
            state.thumb_pipeline.enqueue_source(&src, JobPriority::Low);
        }
    }

    // 走査完了記録
    let now = chrono::Utc::now().timestamp();
    {
        let conn = state.db.writer();
        crate::db::repo::update_last_scanned(&conn, folder_id, now).ok();
    }

    if let Some(app) = app {
        let _ = app.emit(
            "scan-progress",
            ScanProgress {
                folder_id,
                phase: ScanPhase::Done,
                discovered: total_discovered,
                processed: processed_count,
            },
        );
    }

    Ok(())
}

/// 既存Tauriコマンド用ラッパー
pub fn scan_folder(
    app: AppHandle,
    state: Arc<AppState>,
    folder_id: i64,
    folder_path: String,
) -> Result<(), AppError> {
    scan_folder_core(Some(&app), state, folder_id, folder_path, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_path_and_is_sub_directory_unc_and_case() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                normalize_path(r"\\?\UNC\fileserver\Photos\2024\\\"),
                r"\\fileserver\Photos\2024"
            );
            assert_eq!(
                normalize_path(r"\\?\c:\Users\Arr\Pictures\\"),
                r"C:\Users\Arr\Pictures"
            );
            assert_eq!(normalize_path(r"d:///"), r"D:\");
            assert_eq!(normalize_path(r"\\?\UNC\server\share"), r"\\server\share");

            assert!(is_sub_directory(r"d:\photos\gallery", r"D:\Photos\Gallery\sub\img.png"));
            assert!(!is_sub_directory(r"D:\Photos", r"D:\Photos2\img.png"));
            assert!(!is_sub_directory(r"D:\Photos", r"d:\photos\"));
            assert!(is_sub_directory(r"\\fileserver\Photos", r"\\FILESERVER\photos\vol1\01.jpg"));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(normalize_path("/var/photos///"), "/var/photos");
            assert_eq!(normalize_path("///"), "/");
            assert!(is_sub_directory("/var/photos", "/var/photos/sub/a.png"));
            assert!(!is_sub_directory("/var/photos", "/var/photos2/a.png"));
        }
    }

    #[test]
    fn test_scan_cleanup_protects_existing_files_when_plugin_disabled() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let cache_dir = temp.path().join("cache");
        let watch_dir = temp.path().join("watch");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::create_dir_all(&watch_dir).unwrap();

        let existing_clip = watch_dir.join("drawing.clip");
        let existing_png = watch_dir.join("keep.png");
        let deleted_png = watch_dir.join("removed.png");
        std::fs::write(&existing_clip, b"CLIP_STUB").unwrap();
        let img = image::RgbImage::new(16, 16);
        img.save(&existing_png).unwrap();

        let clip_norm = normalize_path(&existing_clip.to_string_lossy());
        let deleted_norm = normalize_path(&deleted_png.to_string_lossy());
        let watch_norm = normalize_path(&watch_dir.to_string_lossy());

        let db = crate::db::Database::open(temp.path().join("catalog.db")).unwrap();
        let thumb_store = Arc::new(crate::db::ThumbnailStore::open(&cache_dir).unwrap());
        let pipeline = crate::pipeline::ThumbnailPipeline::new(
            db.clone(),
            Arc::clone(&thumb_store),
            cache_dir.clone(),
        );
        // .clip プラグインが無効（未ロード）な状態を再現
        let plugins = Arc::new(crate::plugins::FormatPluginRegistry::new(&[], &data_dir));
        let state = Arc::new(AppState::new(
            db,
            thumb_store,
            data_dir,
            cache_dir,
            pipeline,
            plugins,
        ));

        let folder = {
            let conn = state.db.writer();
            let f = crate::db::repo::add_watched_folder(&conn, &watch_norm, 1700000000).unwrap();
            crate::db::repo::upsert_single_image_and_get_id(
                &conn,
                &crate::db::repo::NewImageRecord {
                    folder_id: f.id,
                    file_path: clip_norm.clone(),
                    file_size: 9,
                    file_mtime: 1700000001,
                    taken_at: 1700000001,
                    taken_at_source: 1,
                    width: Some(100),
                    height: Some(100),
                    orientation: 1,
                    format: Some("clip".to_string()),
                    quick_hash: "h_clip".to_string(),
                    indexed_at: 1700000001,
                    source_url: None,
                },
            )
            .unwrap();
            crate::db::repo::upsert_single_image_and_get_id(
                &conn,
                &crate::db::repo::NewImageRecord {
                    folder_id: f.id,
                    file_path: deleted_norm.clone(),
                    file_size: 100,
                    file_mtime: 1700000002,
                    taken_at: 1700000002,
                    taken_at_source: 1,
                    width: Some(16),
                    height: Some(16),
                    orientation: 1,
                    format: Some("png".to_string()),
                    quick_hash: "h_deleted".to_string(),
                    indexed_at: 1700000002,
                    source_url: None,
                },
            )
            .unwrap();
            f
        };

        scan_folder_core(None, Arc::clone(&state), folder.id, watch_norm, false)
            .expect("スキャン実行成功");

        let conn = state.db.reader().unwrap();
        let count_for_clip: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images WHERE file_path = ?1;",
                [&clip_norm],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count_for_clip, 1, "プラグイン無効中も実在 .clip ファイルは削除保護されること");

        let count_for_deleted: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images WHERE file_path = ?1;",
                [&deleted_norm],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count_for_deleted, 0, "実ファイルが消えた removed.png は Cleanup されること");

        let count_for_png: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM images WHERE file_path = ?1;",
                [normalize_path(&existing_png.to_string_lossy())],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count_for_png, 1, "新規 keep.png が登録されること");

        state.thumb_pipeline.shutdown();
    }
}
