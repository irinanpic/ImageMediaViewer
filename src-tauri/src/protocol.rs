use std::fs;
use std::path::Path;
use std::sync::Arc;
use tauri::http::{header, Method, Response, StatusCode};
use tracing::warn;

use crate::pipeline::thumbnail::get_thumbnail_path;
use crate::state::AppState;

/// CORSヘッダー付きのレスポンスビルダーを作成する
///
/// 変更理由: WebView2からのクロスオリジン（tauri.localhost -> thumb.localhost）リクエストを
/// ブラウザエンジン側でブロックさせず、確実に画像を表示させるため。
fn cors_response_builder(status: StatusCode) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
        .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "*")
}

/// URIから画像IDを抽出するヘルパー
///
/// 変更理由: WindowsのWebView2や各種環境下で、URIが絶対URL（http://thumb.localhost/42?v=1）、
/// カスタムスキーム（thumb://localhost/42）、あるいは相対パス（/42?v=1）など多様な形式で渡されるため、
/// いかなる形式からでも確実に画像IDを抽出できるようにする。
fn extract_image_id(uri: &str) -> Option<i64> {
    // 1. スキーム付き絶対URLとしてパースを試みる
    if let Ok(parsed) = url::Url::parse(uri) {
        let path = parsed.path().trim_matches('/');
        if let Ok(id) = path.parse::<i64>() {
            return Some(id);
        }
    }

    // 2. クエリパラメータを除去
    let path = uri.split('?').next().unwrap_or(uri);

    // 3. 既知のプレフィックスを除去
    let trimmed = path
        .strip_prefix("thumb://localhost/").unwrap_or(path);
    let trimmed = trimmed
        .strip_prefix("original://localhost/").unwrap_or(trimmed);
    let trimmed = trimmed
        .strip_prefix("http://thumb.localhost/").unwrap_or(trimmed);
    let trimmed = trimmed
        .strip_prefix("http://original.localhost/").unwrap_or(trimmed);
    let trimmed = trimmed
        .strip_prefix("thumb:").unwrap_or(trimmed);
    let trimmed = trimmed
        .strip_prefix("original:").unwrap_or(trimmed);

    // 4. 前後のスラッシュを除去して数値パース
    let trimmed = trimmed.trim_matches('/');
    trimmed.parse::<i64>().ok()
}

/// MIMEタイプを判定する
fn get_mime_type(format: Option<&str>, path: &Path) -> &'static str {
    if let Some(fmt) = format {
        match fmt.to_lowercase().as_str() {
            "jpeg" | "jpg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            _ => "application/octet-stream",
        }
    } else {
        match path.extension().and_then(|ext| ext.to_str()).unwrap_or("").to_lowercase().as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            _ => "application/octet-stream",
        }
    }
}

/// `thumb://` プロトコルの非同期ハンドラ
///
/// 変更理由: 仕様書§5.5「thumb://localhost/{imageId}?v={rev} サムネWebPを返す。未生成なら最優先でキューに積み、生成完了後に応答する」
pub async fn handle_thumb_protocol(
    state: Arc<AppState>,
    uri: String,
) -> Result<Response<Vec<u8>>, Box<dyn std::error::Error + Send + Sync>> {
    let image_id = match extract_image_id(&uri) {
        Some(id) => id,
        None => {
            warn!("Invalid thumbnail URI: {}", uri);
            return Ok(cors_response_builder(StatusCode::BAD_REQUEST)
                .body(b"Invalid image id".to_vec())?);
        }
    };

    // 1. 最速パス: lookupキャッシュ & LRUバイナリキャッシュの両方がヒット時は spawn_blocking なしで即座に返却
    if let Some(mem_source) = state.try_get_thumb_source_memory(image_id) {
        if let Some(cached_bytes) = state.get_thumbnail_bytes(&mem_source.quick_hash) {
            return Ok(cors_response_builder(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/webp")
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .body((*cached_bytes).clone())?);
        }
    }

    // 2. メモリミス時のみ単一 spawn_blocking 内で DB参照・thumb_store・旧キャッシュ・原寸存在確認をまとめて実施
    enum LookupOutcome {
        ImageNotFound,
        OriginalNotFound(String),
        Hit(Vec<u8>),
        NeedGenerate(crate::db::repo::ThumbSource),
    }

    let lookup = {
        let state_clone = Arc::clone(&state);
        tokio::task::spawn_blocking(move || {
            let source = match state_clone.get_thumb_source_cached(image_id) {
                Some(s) => s,
                None => return LookupOutcome::ImageNotFound,
            };

            if let Some(cached_bytes) = state_clone.get_thumbnail_bytes(&source.quick_hash) {
                return LookupOutcome::Hit((*cached_bytes).clone());
            }

            if let Ok(Some(bytes)) = state_clone.thumb_store.get(&source.quick_hash) {
                let arc_bytes = Arc::new(bytes.clone());
                state_clone.put_thumbnail_bytes(source.quick_hash.clone(), arc_bytes);
                return LookupOutcome::Hit(bytes);
            }

            // 旧ディスクキャッシュが存在する場合は読み込んで thumbnails.db へ移行しつつ返却
            let thumb_path = get_thumbnail_path(&state_clone.cache_dir, &source.quick_hash);
            if thumb_path.exists() {
                if let Ok(bytes) = fs::read(&thumb_path) {
                    state_clone.thumb_store.put(&source.quick_hash, &bytes).ok();
                    let arc_bytes = Arc::new(bytes.clone());
                    state_clone.put_thumbnail_bytes(source.quick_hash.clone(), arc_bytes);
                    return LookupOutcome::Hit(bytes);
                }
            }

            let file_exists =
                if let Some((archive_path, _)) = crate::plugins::split_archive_virtual_path(&source.file_path) {
                    Path::new(archive_path).exists()
                } else {
                    Path::new(&source.file_path).exists()
                };
            if !file_exists {
                return LookupOutcome::OriginalNotFound(source.file_path);
            }

            LookupOutcome::NeedGenerate(source)
        })
        .await?
    };

    let source = match lookup {
        LookupOutcome::ImageNotFound => {
            warn!("Thumbnail target image record not found: id={}", image_id);
            return Ok(cors_response_builder(StatusCode::NOT_FOUND)
                .body(b"Image not found".to_vec())?);
        }
        LookupOutcome::OriginalNotFound(path) => {
            warn!("Thumbnail original file not found: path={}", path);
            return Ok(cors_response_builder(StatusCode::NOT_FOUND)
                .body(b"Original file not found".to_vec())?);
        }
        LookupOutcome::Hit(bytes) => {
            return Ok(cors_response_builder(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/webp")
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .body(bytes)?);
        }
        LookupOutcome::NeedGenerate(src) => src,
    };

    let file_path = Path::new(&source.file_path);
    let success = state
        .thumb_pipeline
        .request_and_wait(
            image_id,
            file_path.to_path_buf(),
            source.quick_hash.clone(),
            source.orientation,
            source.width,
            source.height,
        )
        .await;

    if success {
        // 3. 完了通知直後はワーカースレッドが格納済みのメモリキャッシュから即座に直接返却（二重 thumb_store.get() 回避）
        if let Some(cached_bytes) = state.get_thumbnail_bytes(&source.quick_hash) {
            return Ok(cors_response_builder(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/webp")
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .body((*cached_bytes).clone())?);
        }

        // キャッシュから追い出された極稀なケースのみ DB フォールバック
        let blob_res = {
            let thumb_store = Arc::clone(&state.thumb_store);
            let q_hash = source.quick_hash.clone();
            tokio::task::spawn_blocking(move || thumb_store.get(&q_hash)).await?
        };
        if let Ok(Some(bytes)) = blob_res {
            let arc_bytes = Arc::new(bytes.clone());
            state.put_thumbnail_bytes(source.quick_hash, arc_bytes);
            return Ok(cors_response_builder(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/webp")
                .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
                .body(bytes)?);
        }
    }

    warn!("Failed to generate thumbnail: id={}, path={}", image_id, source.file_path);
    Ok(cors_response_builder(StatusCode::NOT_FOUND)
        .body(b"Failed to generate thumbnail".to_vec())?)
}

/// `original://` プロトコルの非同期ハンドラ
///
/// 変更理由: 仕様書§5.5「original://localhost/{imageId} 原寸画像を返す」
/// 同期I/OおよびSQLite読込を spawn_blocking 化し、実アクセス時のmtime更新検知を移植。
pub async fn handle_original_protocol(
    state: Arc<AppState>,
    uri: String,
) -> Result<Response<Vec<u8>>, Box<dyn std::error::Error + Send + Sync>> {
    let image_id = match extract_image_id(&uri) {
        Some(id) => id,
        None => {
            warn!("Invalid original image URI: {}", uri);
            return Ok(cors_response_builder(StatusCode::BAD_REQUEST)
                .body(b"Invalid image id".to_vec())?);
        }
    };

    let info = {
        let state_clone = Arc::clone(&state);
        tokio::task::spawn_blocking(move || {
            let conn = state_clone.db.reader()?;
            crate::db::repo::get_image_file_info(&conn, image_id)
        })
        .await?
    }?;

    let (file_path_str, orig_hash, orig_mtime, format) = match info {
        Some(item) => item,
        None => {
            warn!("Original image record not found: id={}", image_id);
            return Ok(cors_response_builder(StatusCode::NOT_FOUND)
                .body(b"Image not found".to_vec())?);
        }
    };

    // アーカイブ仮想パス（`<archive_path>!/<inner_path>`）の場合はプラグイン経由でメモリ上に直接抽出して返却
    if let Some((archive_path_str, inner_path_str)) =
        crate::plugins::split_archive_virtual_path(&file_path_str)
    {
        let archive_path = std::path::PathBuf::from(archive_path_str);
        let inner_path = inner_path_str.to_string();
        let state_clone = Arc::clone(&state);
        let extract_res = tokio::task::spawn_blocking(move || {
            let bytes = state_clone
                .format_plugins
                .extract_archive_entry(&archive_path, &inner_path)?;
            if let Ok(sz) = imagesize::blob_size(&bytes) {
                let conn = state_clone.db.writer();
                let _ = crate::db::repo::update_image_dimensions_if_empty(
                    &conn,
                    image_id,
                    sz.width as u32,
                    sz.height as u32,
                );
            }
            Ok::<Vec<u8>, String>(bytes)
        })
        .await?;

        return match extract_res {
            Ok(bytes) => {
                let mime = get_mime_type(format.as_deref(), Path::new(inner_path_str));
                Ok(cors_response_builder(StatusCode::OK)
                    .header(header::CONTENT_TYPE, mime)
                    .body(bytes)?)
            }
            Err(e) => {
                warn!(
                    "Archive entry extraction failed: path={}, error={}",
                    file_path_str, e
                );
                Ok(cors_response_builder(StatusCode::NOT_FOUND)
                    .body(b"Archive entry not found".to_vec())?)
            }
        };
    }

    let file_path = std::path::PathBuf::from(&file_path_str);
    let fp_clone = file_path.clone();
    let meta_res = tokio::task::spawn_blocking(move || fs::metadata(&fp_clone)).await?;

    let meta = match meta_res {
        Ok(m) => m,
        Err(e) => {
            warn!("Original image file not found: {:?}, error: {:?}", file_path, e);
            return Ok(cors_response_builder(StatusCode::NOT_FOUND)
                .body(b"Original file not found".to_vec())?);
        }
    };

    let cur_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let cur_size = meta.len();

    // 実アクセス時更新検知: mtime に差分があればメタデータを再抽出してDB・キャッシュを更新
    if cur_mtime != orig_mtime {
        let state_clone = Arc::clone(&state);
        let fp_for_update = file_path.clone();
        let old_hash = orig_hash.clone();
        tokio::task::spawn_blocking(move || {
            if let Ok(mut file) = std::fs::File::open(&fp_for_update) {
                if let Ok(new_hash) = crate::pipeline::hash::calculate_quick_hash_from_file(&mut file, cur_size) {
                    let new_meta = crate::pipeline::exif::extract_metadata_from_file_with_plugins(
                        &fp_for_update,
                        &mut file,
                        cur_mtime,
                        Some(&state_clone.format_plugins),
                    );
                    let conn = state_clone.db.writer();
                    let _ = crate::db::repo::update_image_on_file_changed(
                        &conn,
                        image_id,
                        cur_size,
                        cur_mtime,
                        &new_hash,
                        new_meta.width,
                        new_meta.height,
                        new_meta.orientation,
                    );
                    // 変更理由: bump_catalog_version() 内部でも db.writer() をロックするため、先に解放して自己デッドロックを防ぐ
                    drop(conn);
                    state_clone.invalidate_thumbnail_cache(&old_hash);
                    if let Some(mut updated_src) = state_clone.get_thumb_source_cached(image_id) {
                        updated_src.file_size = cur_size;
                        updated_src.file_mtime = cur_mtime;
                        updated_src.quick_hash = new_hash.clone();
                        updated_src.width = new_meta.width;
                        updated_src.height = new_meta.height;
                        updated_src.orientation = new_meta.orientation;
                        updated_src.thumb_status = 0;
                        state_clone.update_cached_thumb_source(updated_src.clone());
                        state_clone.thumb_pipeline.enqueue_source(&updated_src, crate::pipeline::JobPriority::Low);
                    }
                    state_clone.bump_catalog_version();
                }
            }
        });
    }

    let fp_for_read = file_path.clone();

    // 拡張子に対応するプラグインが存在する場合、内蔵プレビュー画像（.clip 内蔵高解像度PNG等）を抽出して返却
    let ext = file_path.extension().and_then(|e| e.to_str()).unwrap_or("");
    if let Some(plugin) = state.format_plugins.get_by_extension(ext) {
        let plugin_clone = plugin.clone();
        let fp = file_path.clone();
        let preview_res = tokio::task::spawn_blocking(move || plugin_clone.extract_original_preview(&fp)).await?;
        match preview_res {
            Ok((bytes, mime)) => {
                return Ok(cors_response_builder(StatusCode::OK)
                    .header(header::CONTENT_TYPE, mime)
                    .body(bytes)?);
            }
            Err(e) => {
                warn!("Plugin preview extraction failed: {:?}, error: {}", file_path, e);
            }
        }
    }

    let read_result = tokio::task::spawn_blocking(move || fs::read(&fp_for_read)).await?;
    match read_result {
        Ok(bytes) => {
            let mime = get_mime_type(format.as_deref(), &file_path);
            Ok(cors_response_builder(StatusCode::OK)
                .header(header::CONTENT_TYPE, mime)
                .body(bytes)?)
        }
        Err(e) => {
            warn!("Failed to read original image: {:?}, error: {:?}", file_path, e);
            Ok(cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR)
                .body(b"Failed to read image".to_vec())?)
        }
    }
}

/// Tauri Builder にサムネイルおよび原寸画像プロトコルを登録する
///
/// 変更理由: TCP/IPポートを介さず、WebViewから直接メモリ内IPCハンドラを呼び出し
/// WebPサムネイルおよび原寸画像バイナリを高速返却するため。
///
/// @param builder Tauri Builder インスタンス
/// @param state アプリケーション状態
/// @return プロトコル登録後の Tauri Builder
pub fn register_protocols<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    state: Arc<AppState>,
) -> tauri::Builder<R> {
    let state_thumb = Arc::clone(&state);
    let builder = builder.register_asynchronous_uri_scheme_protocol("thumb", move |_ctx, request, responder| {
        if request.method() == Method::OPTIONS {
            let resp = cors_response_builder(StatusCode::OK).body(Vec::new()).unwrap_or_default();
            responder.respond(resp);
            return;
        }
        let uri = request.uri().to_string();
        let s = Arc::clone(&state_thumb);
        tauri::async_runtime::spawn(async move {
            match handle_thumb_protocol(s, uri).await {
                Ok(resp) => responder.respond(resp),
                Err(e) => {
                    let err_resp = cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR)
                        .body(e.to_string().into_bytes())
                        .unwrap_or_default();
                    responder.respond(err_resp);
                }
            }
        });
    });

    let state_orig = Arc::clone(&state);
    builder.register_asynchronous_uri_scheme_protocol("original", move |_ctx, request, responder| {
        if request.method() == Method::OPTIONS {
            let resp = cors_response_builder(StatusCode::OK).body(Vec::new()).unwrap_or_default();
            responder.respond(resp);
            return;
        }
        let uri = request.uri().to_string();
        let s = Arc::clone(&state_orig);
        tauri::async_runtime::spawn(async move {
            match handle_original_protocol(s, uri).await {
                Ok(resp) => responder.respond(resp),
                Err(e) => {
                    let err_resp = cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR)
                        .body(e.to_string().into_bytes())
                        .unwrap_or_default();
                    responder.respond(err_resp);
                }
            }
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_image_id() {
        assert_eq!(extract_image_id("http://thumb.localhost/42?v=123"), Some(42));
        assert_eq!(extract_image_id("thumb://localhost/42?v=123"), Some(42));
        assert_eq!(extract_image_id("http://original.localhost/100"), Some(100));
        assert_eq!(extract_image_id("original://localhost/100"), Some(100));
        assert_eq!(extract_image_id("thumb://localhost/42"), Some(42));
        assert_eq!(extract_image_id("thumb:42"), Some(42));
        assert_eq!(extract_image_id("/42?v=123"), Some(42));
        assert_eq!(extract_image_id("/42"), Some(42));
        assert_eq!(extract_image_id("42"), Some(42));
    }

    #[test]
    fn test_handle_thumb_protocol_not_found() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let db_path = dir.path().join("catalog.db");
            let cache_dir = dir.path().join("cache");
            std::fs::create_dir_all(&cache_dir).unwrap();

            let db = crate::db::Database::open(&db_path).unwrap();
            let thumb_store = Arc::new(crate::db::ThumbnailStore::open(&cache_dir).unwrap());
            let thumb_pipeline = crate::pipeline::ThumbnailPipeline::new(db.clone(), Arc::clone(&thumb_store), cache_dir.clone());
            let format_plugins = Arc::new(crate::plugins::FormatPluginRegistry::empty());
            let app_state = Arc::new(AppState::new(db, thumb_store, dir.path().to_path_buf(), cache_dir, thumb_pipeline, format_plugins));

            // 存在しない画像ID 9999 に対するリクエスト
            let resp = handle_thumb_protocol(app_state, "thumb://localhost/9999".to_string()).await.unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        });
    }
}




