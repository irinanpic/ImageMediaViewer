// =============================================================================
// ImageMediaViewer - Android Native Media Plugin Bridge
// =============================================================================

use tauri::{Runtime, plugin::TauriPlugin};

#[cfg(target_os = "android")]
use tauri::Manager;
#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[cfg(target_os = "android")]
pub struct AndroidMediaHandle<R: Runtime>(pub PluginHandle<R>);

/// Android ネイティブ連携プラグインの初期化
///
/// 変更理由: Android 7+ における FileUriExposedException の回避、
/// FileProvider による安全な content:// URI 生成、OS アプリ選択シート（Intent Chooser）の表示、
/// DocumentsContract を用いた Files アプリ内フォルダのダイレクト表示、
/// および Scoped Storage 環境下での確実なファイル削除を Android ネイティブ（Kotlin）層と連携して実現するため。
#[cfg(target_os = "android")]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android_media")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.imagemediaviewer.desktop", "AndroidMediaPlugin")?;
            app.manage(AndroidMediaHandle(handle));
            Ok(())
        })
        .build()
}

#[cfg(not(target_os = "android"))]
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("android_media").build()
}

/// Android 環境でファイルを既定または指定アプリ（CLIP STUDIO PAINT 等）で開く
#[cfg(target_os = "android")]
pub fn open_file(
    app: &tauri::AppHandle,
    path: &str,
    mime_type: Option<&str>,
    package_name: Option<&str>,
) -> Result<(), crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    handle
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "openFile",
            serde_json::json!({
                "path": path,
                "mimeType": mime_type,
                "packageName": package_name,
            }),
        )
        .map_err(|e| crate::error::AppError::internal(format!("外部アプリでのファイルオープンに失敗: {}", e)))?;

    Ok(())
}

/// Android 環境でファイルが属する親フォルダをシステムファイルマネージャで開く
#[cfg(target_os = "android")]
pub fn open_folder(
    app: &tauri::AppHandle,
    path: &str,
) -> Result<(), crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    handle
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "openFolder",
            serde_json::json!({
                "path": path,
            }),
        )
        .map_err(|e| crate::error::AppError::internal(format!("フォルダの表示に失敗: {}", e)))?;

    Ok(())
}

/// Android 環境でファイルを安全に削除する（Scoped Storage / MediaStore フォールバック対応）
#[cfg(target_os = "android")]
pub fn trash_file(
    app: &tauri::AppHandle,
    path: &str,
) -> Result<(), crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    handle
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "trashFile",
            serde_json::json!({
                "path": path,
            }),
        )
        .map_err(|e| crate::error::AppError::internal(format!("ファイルの削除に失敗: {}", e)))?;

    Ok(())
}

/// Android 11+ (API 30+) の「すべてのファイルへのアクセス（MANAGE_EXTERNAL_STORAGE）」権限状態を確認する
#[cfg(target_os = "android")]
pub fn check_all_files_access(
    app: &tauri::AppHandle,
) -> Result<bool, crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    #[derive(serde::Deserialize)]
    struct AccessResp {
        granted: bool,
    }

    let resp = handle
        .0
        .run_mobile_plugin::<AccessResp>("checkAllFilesAccess", serde_json::json!({}))
        .map_err(|e| crate::error::AppError::internal(format!("権限状態の確認に失敗: {}", e)))?;

    Ok(resp.granted)
}

/// Android 11+ (API 30+) の「すべてのファイルへのアクセス」権限設定画面を開く
#[cfg(target_os = "android")]
pub fn request_all_files_access(
    app: &tauri::AppHandle,
) -> Result<bool, crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    #[derive(serde::Deserialize)]
    struct AccessResp {
        granted: bool,
    }

    let resp = handle
        .0
        .run_mobile_plugin::<AccessResp>("requestAllFilesAccess", serde_json::json!({}))
        .map_err(|e| crate::error::AppError::internal(format!("権限設定画面の起動に失敗: {}", e)))?;

    Ok(resp.granted)
}

/// AndroidMediaPlugin の戻り値なしコマンドを呼び出す共通ヘルパー
///
/// 変更理由: Android ネイティブプラグイン呼び出し時のハンドル取得・エラー整形の重複を排除（DRY）するため。
///
/// @param app Tauri AppHandle
/// @param command Kotlin 側 AndroidMediaPlugin のコマンド名
/// @param payload シリアライズ可能な引数ペイロード
/// @param error_context エラーメッセージ接頭辞
/// @return 成功時は Ok(())、失敗時は AppError
#[cfg(target_os = "android")]
fn call_android_media_plugin<P: serde::Serialize>(
    app: &tauri::AppHandle,
    command: &str,
    payload: P,
    error_context: &str,
) -> Result<(), crate::error::AppError> {
    let handle = app
        .try_state::<AndroidMediaHandle<tauri::Wry>>()
        .ok_or_else(|| crate::error::AppError::internal("AndroidMediaPlugin が初期化されていません"))?;

    handle
        .0
        .run_mobile_plugin::<serde_json::Value>(command, payload)
        .map_err(|e| crate::error::AppError::internal(format!("{}: {}", error_context, e)))?;

    Ok(())
}

/// Android 環境で画像ファイルを FileProvider URI 経由でシステムクリップボードへコピーする
///
/// 変更理由: Kotlin 側 `copyImage` コマンドを呼び出し、Android でも画像を他アプリへ貼り付け可能にするため。
///
/// @param app Tauri AppHandle
/// @param path クリップボードへコピーする画像ファイルの実パス
/// @return 成功時は Ok(())、失敗時は AppError（プラグイン未初期化・ファイル不在・URI生成失敗等）
#[cfg(target_os = "android")]
pub fn copy_image(app: &tauri::AppHandle, path: &str) -> Result<(), crate::error::AppError> {
    call_android_media_plugin(
        app,
        "copyImage",
        serde_json::json!({
            "path": path,
        }),
        "クリップボードへの画像コピーに失敗",
    )
}

/// Android 環境で類似画像検索用に画像ファイルを共有インテント（Google Lens / Chooser）で送信する
///
/// 変更理由: Kotlin 側 `shareImageForSearch` コマンドを呼び出し、直接アップロードに頼らず
/// Android ネイティブの類似画像検索連携を実現するため。
///
/// @param app Tauri AppHandle
/// @param path 共有する画像ファイルの実パス
/// @param engine_id 検索エンジン識別子（オプション、例: "google_lens"）
/// @return 成功時は Ok(())、失敗時は AppError（プラグイン未初期化・ファイル不在・Intent起動失敗等）
#[cfg(target_os = "android")]
pub fn share_image_for_search(
    app: &tauri::AppHandle,
    path: &str,
    engine_id: Option<&str>,
) -> Result<(), crate::error::AppError> {
    call_android_media_plugin(
        app,
        "shareImageForSearch",
        serde_json::json!({
            "path": path,
            "engineId": engine_id,
        }),
        "類似画像検索アプリの起動に失敗",
    )
}
