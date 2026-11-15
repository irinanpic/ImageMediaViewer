use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

/// ドロップパス解決リクエストを識別するための固定メッセージ種別
const DROP_RESOLVE_MESSAGE_KIND: &str = "imv_resolve_drop_paths";

/// バックエンドからフロントエンドへ解決済みパスを通知する Tauri イベント名
#[cfg(target_os = "windows")]
const DROP_PATHS_RESOLVED_EVENT: &str = "imv://drop-paths-resolved";

/// フロントエンドから `postMessageWithAdditionalObjects` の第1引数で渡されるパス解決リクエスト
///
/// 変更理由: `"dragDropEnabled": false` 環境下で HTML5 DataTransfer のセキュリティ制限により
/// 欠落するローカル絶対パスを、WebView2 の `ICoreWebView2File` 経由で直接解決するため。
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeDropResolveRequest {
    /// メッセージ種別識別子（`"imv_resolve_drop_paths"` 以外は無視する）
    pub kind: String,
    /// フロントエンド側の待機 Promise と結果を紐付ける一意なリクエスト ID
    pub request_id: String,
    /// `AdditionalObjects` 配列内の各要素に対応するドロップメタ情報一覧
    pub entries: Vec<DropObjectMeta>,
}

/// `AdditionalObjects` 内の1オブジェクトと元ドロップ項目の対応関係を表すメタ情報
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DropObjectMeta {
    /// 元の `DataTransferItemList` 上の項目インデックス（0始まり）
    pub item_index: usize,
    /// ドロップ項目がフォルダ（ディレクトリ）かどうか
    pub is_directory: bool,
    /// `AdditionalObjects` 配列内でのインデックス
    pub object_index: usize,
    /// ルート項目からの階層深さ（ファイル自身・フォルダ直接は 0、直下プローブファイルは 1、孫は 2...）
    pub parent_levels: usize,
}

/// フロントエンドへ Tauri イベント `"imv://drop-paths-resolved"` で返却する解決結果ペイロード
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeDropResolveResponse {
    /// 対応するリクエスト ID
    pub request_id: String,
    /// 解決に成功したドロップ項目一覧（`item_index` 昇順・重複排除済み）
    pub resolved_items: Vec<ResolvedDropItem>,
}

/// 解決された個々のローカルファイルまたはフォルダの絶対パス情報
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDropItem {
    /// 元のドロップ項目インデックス
    pub item_index: usize,
    /// 解決されたローカル絶対パス（または UNC パス）
    pub path: String,
    /// ドロップ項目がフォルダかどうか
    pub is_directory: bool,
}

/// JSON 文字列リテラル（二重クォートでエスケープされた形式）を必要に応じてアンラップする
///
/// 変更理由: `WebMessageAsJson` は JS 側が文字列を送った場合に JSON 文字列リテラルとして
/// 二重クォートされた JSON を返すため、オブジェクト送信時と統一的にデシリアライズできるようにする。
///
/// @param raw WebView2 から取得した生のメッセージ文字列
/// @return 二重クォート解除後の JSON 本文
fn unwrap_json_string_if_quoted(raw: String) -> String {
    if raw.starts_with('"') {
        if let Ok(unwrapped) = serde_json::from_str::<String>(&raw) {
            return unwrapped;
        }
    }
    raw
}

/// `Path` から指定回数だけ `.parent()` を遡り、ディレクトリパス文字列を算出する
fn resolve_ancestor_path(file_path: &str, parent_levels: usize) -> Option<String> {
    let mut current = Path::new(file_path);
    for _ in 0..parent_levels {
        current = current.parent()?;
    }
    let resolved = current.to_string_lossy().into_owned();
    if resolved.trim().is_empty() {
        None
    } else {
        Some(resolved)
    }
}

/// ドロップメタ情報と抽出済み生パス配列から、各ドロップ項目の実パスを確定する純粋関数
///
/// 変更理由: WebView2 ランタイムのバージョンによってはフォルダ自身の `File` オブジェクトが
/// `ICoreWebView2File` へのキャストに失敗しパスが空になるため、直接パス取得（`parent_levels == 0`）を
/// 優先しつつ、未確定時は同梱された子プローブファイルのパス（`parent_levels > 0`）から親ディレクトリを
/// 逆算する 2 段ハイブリッド解決を副作用なしにテスト可能な純粋関数として提供する。
///
/// @param entries フロントエンドから渡されたオブジェクト対応メタ情報配列
/// @param raw_paths `AdditionalObjects` 各インデックスに対応する生パス（未取得時は `None`）
/// @return パス文字列の重複を排除し `item_index` 昇順に並べた解決済み項目配列
pub fn resolve_drop_items_from_raw_paths(
    entries: &[DropObjectMeta],
    raw_paths: &[Option<String>],
) -> Vec<ResolvedDropItem> {
    let mut resolved_by_item: BTreeMap<usize, ResolvedDropItem> = BTreeMap::new();

    // (a) 直接解決パス（parent_levels == 0）を最優先で確定する
    for entry in entries.iter().filter(|e| e.parent_levels == 0) {
        if resolved_by_item.contains_key(&entry.item_index) {
            continue;
        }
        let Some(Some(raw_path)) = raw_paths.get(entry.object_index) else {
            continue;
        };
        if raw_path.trim().is_empty() {
            continue;
        }
        if !entry.is_directory || Path::new(raw_path).is_dir() {
            resolved_by_item.insert(
                entry.item_index,
                ResolvedDropItem {
                    item_index: entry.item_index,
                    path: raw_path.clone(),
                    is_directory: entry.is_directory,
                },
            );
        }
    }

    // (b) 直接解決できなかった項目について、子プローブファイル（parent_levels > 0）から親を辿る
    for entry in entries.iter().filter(|e| e.parent_levels > 0) {
        if resolved_by_item.contains_key(&entry.item_index) {
            continue;
        }
        let Some(Some(raw_path)) = raw_paths.get(entry.object_index) else {
            continue;
        };
        if raw_path.trim().is_empty() {
            continue;
        }
        if let Some(ancestor_path) = resolve_ancestor_path(raw_path, entry.parent_levels) {
            resolved_by_item.insert(
                entry.item_index,
                ResolvedDropItem {
                    item_index: entry.item_index,
                    path: ancestor_path,
                    is_directory: entry.is_directory,
                },
            );
        }
    }

    // item_index 昇順を保ったまま、同一パスの重複を排除する
    let mut seen_paths = HashSet::new();
    resolved_by_item
        .into_values()
        .filter(|item| seen_paths.insert(item.path.clone()))
        .collect()
}

/// WebView2 メッセージ引数からメッセージ文字列（失敗時・空文字時は JSON 文字列）を取得する
#[cfg(target_os = "windows")]
fn extract_web_message_text(
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebMessageReceivedEventArgs,
) -> Option<String> {
    use webview2_com::take_pwstr;
    use windows::core::PWSTR;

    let mut msg_ptr = PWSTR::null();
    if unsafe { args.TryGetWebMessageAsString(&mut msg_ptr) }.is_ok() {
        let msg = take_pwstr(msg_ptr);
        if !msg.is_empty() {
            return Some(msg);
        }
    } else if !msg_ptr.is_null() {
        let _ = take_pwstr(msg_ptr);
    }

    let mut json_ptr = PWSTR::null();
    if unsafe { args.WebMessageAsJson(&mut json_ptr) }.is_ok() {
        let json = take_pwstr(json_ptr);
        if !json.is_empty() {
            return Some(unwrap_json_string_if_quoted(json));
        }
    } else if !json_ptr.is_null() {
        let _ = take_pwstr(json_ptr);
    }

    None
}

/// `ICoreWebView2WebMessageReceivedEventArgs2::AdditionalObjects()` から各要素のローカルパスを抽出する
#[cfg(target_os = "windows")]
fn extract_additional_file_paths(
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebMessageReceivedEventArgs,
) -> Vec<Option<String>> {
    use webview2_com::take_pwstr;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2,
    };
    use windows::core::{Interface, PWSTR};

    let Ok(args2) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() else {
        return Vec::new();
    };
    let Ok(collection) = (unsafe { args2.AdditionalObjects() }) else {
        return Vec::new();
    };

    let mut count: u32 = 0;
    if unsafe { collection.Count(&mut count) }.is_err() {
        return Vec::new();
    }

    let mut raw_paths = Vec::with_capacity(count as usize);
    for index in 0..count {
        let extracted = unsafe { collection.GetValueAtIndex(index) }
            .ok()
            .and_then(|obj| obj.cast::<ICoreWebView2File>().ok())
            .and_then(|file_obj| {
                let mut path_ptr = PWSTR::null();
                if unsafe { file_obj.Path(&mut path_ptr) }.is_ok() && !path_ptr.is_null() {
                    let path_str = take_pwstr(path_ptr);
                    if !path_str.trim().is_empty() {
                        Some(path_str)
                    } else {
                        None
                    }
                } else {
                    if !path_ptr.is_null() {
                        let _ = take_pwstr(path_ptr);
                    }
                    None
                }
            });
        raw_paths.push(extracted);
    }
    raw_paths
}

/// 受信した WebView2 メッセージを検査し、ドロップパス解決要求であれば結果をイベント通知する
#[cfg(target_os = "windows")]
fn handle_web_message(
    app_handle: &tauri::AppHandle,
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebMessageReceivedEventArgs,
) {
    use tauri::Emitter;

    let Some(message_text) = extract_web_message_text(args) else {
        return;
    };
    // Tauri 標準 IPC など無関係なメッセージを高速スキップする
    if !message_text.contains(DROP_RESOLVE_MESSAGE_KIND) {
        return;
    }

    let Ok(request) = serde_json::from_str::<NativeDropResolveRequest>(&message_text) else {
        return;
    };
    if request.kind != DROP_RESOLVE_MESSAGE_KIND {
        return;
    }

    let raw_paths = extract_additional_file_paths(args);
    let resolved_items = resolve_drop_items_from_raw_paths(&request.entries, &raw_paths);
    let valid_raw_count = raw_paths.iter().filter(|p| p.is_some()).count();
    // 変更理由: 実機環境で WebView2 AdditionalObjects のパス解決数・欠落数を
    // ログから即座に追跡できるようにするため。
    tracing::info!(
        "WebView2 ドロップパス解決要求を処理しました: request_id={}, entries={}, raw_paths={} (有効={}), resolved_items={}",
        request.request_id,
        request.entries.len(),
        raw_paths.len(),
        valid_raw_count,
        resolved_items.len()
    );
    let response = NativeDropResolveResponse {
        request_id: request.request_id,
        resolved_items,
    };

    if let Err(err) = app_handle.emit(DROP_PATHS_RESOLVED_EVENT, response) {
        tracing::warn!(
            "WebView2 ドロップパス解決結果のイベント送信に失敗しました: {:?}",
            err
        );
    }
}

/// Windows WebView2 インスタンスにネイティブドロップパス解決用 `WebMessageReceived` ハンドラを登録する
///
/// 変更理由: `tauri.conf.json` で `"dragDropEnabled": false` を維持したまま、
/// JS 側の `window.chrome.webview.postMessageWithAdditionalObjects` 経由で送信される `File` オブジェクトから
/// `ICoreWebView2File::Path()` でローカル絶対パスを 0ms で取得し、`"imv://drop-paths-resolved"` イベントとして返却するため。
/// 非 Windows 環境では何もしない（no-op）。
///
/// @param webview_window ハンドラを登録する対象の Tauri メイン WebView ウィンドウ
/// @return なし（登録に失敗した場合は警告ログを出力して安全に継続する）
#[cfg(target_os = "windows")]
pub fn register_webview2_drop_handler(webview_window: &tauri::WebviewWindow) {
    use tauri::Manager;
    use webview2_com::WebMessageReceivedEventHandler;

    let app_handle = webview_window.app_handle().clone();
    if let Err(err) = webview_window.with_webview(move |platform_webview| {
        let controller = platform_webview.controller();
        let core_webview = match unsafe { controller.CoreWebView2() } {
            Ok(wv) => wv,
            Err(err) => {
                tracing::warn!("CoreWebView2 の取得に失敗しました: {:?}", err);
                return;
            }
        };

        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_sender, args| {
            if let Some(args) = args {
                handle_web_message(&app_handle, &args);
            }
            Ok(())
        }));

        let mut token: i64 = 0;
        if let Err(err) = unsafe { core_webview.add_WebMessageReceived(&handler, &mut token) } {
            tracing::warn!(
                "WebView2 add_WebMessageReceived の登録に失敗しました: {:?}",
                err
            );
        } else {
            tracing::info!("WebView2 ドロップパス解決用 WebMessageReceived ハンドラを登録しました");
        }
    }) {
        tracing::warn!(
            "with_webview による WebView2 ハンドラ登録呼び出しに失敗しました: {:?}",
            err
        );
    }
}

/// Windows 以外の環境向けフォールバック実装（no-op）
///
/// @param _webview_window 対象の Tauri WebView ウィンドウ（未使用）
/// @return なし
#[cfg(not(target_os = "windows"))]
pub fn register_webview2_drop_handler(_webview_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_direct_file_paths() {
        let entries = vec![
            DropObjectMeta {
                item_index: 0,
                is_directory: false,
                object_index: 0,
                parent_levels: 0,
            },
            DropObjectMeta {
                item_index: 1,
                is_directory: false,
                object_index: 1,
                parent_levels: 0,
            },
        ];
        let raw_paths = vec![
            Some(r"D:\Art\sample.clip".to_string()),
            Some(r"C:\Photos\img_001.png".to_string()),
        ];

        let resolved = resolve_drop_items_from_raw_paths(&entries, &raw_paths);
        assert_eq!(
            resolved,
            vec![
                ResolvedDropItem {
                    item_index: 0,
                    path: r"D:\Art\sample.clip".to_string(),
                    is_directory: false,
                },
                ResolvedDropItem {
                    item_index: 1,
                    path: r"C:\Photos\img_001.png".to_string(),
                    is_directory: false,
                },
            ]
        );
    }

    #[test]
    fn test_resolve_directory_via_probe_parent_levels_1_and_3() {
        let temp = tempfile::tempdir().unwrap();
        let root_a = temp.path().join("FolderA");
        let probe_a = root_a.join("img.jpg");
        let root_b = temp.path().join("FolderB");
        let probe_b = root_b.join("sub1").join("sub2").join("deep.clip");

        std::fs::create_dir_all(probe_b.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&root_a).unwrap();
        std::fs::write(&probe_a, b"a").unwrap();
        std::fs::write(&probe_b, b"b").unwrap();

        // parent_levels == 0 のフォルダ直接オブジェクトが None（未取得）でもプローブから逆算できること
        let entries = vec![
            DropObjectMeta {
                item_index: 0,
                is_directory: true,
                object_index: 0,
                parent_levels: 0,
            },
            DropObjectMeta {
                item_index: 0,
                is_directory: true,
                object_index: 1,
                parent_levels: 1,
            },
            DropObjectMeta {
                item_index: 1,
                is_directory: true,
                object_index: 2,
                parent_levels: 0,
            },
            DropObjectMeta {
                item_index: 1,
                is_directory: true,
                object_index: 3,
                parent_levels: 3,
            },
        ];
        let raw_paths = vec![
            None,
            Some(probe_a.to_string_lossy().into_owned()),
            None,
            Some(probe_b.to_string_lossy().into_owned()),
        ];

        let resolved = resolve_drop_items_from_raw_paths(&entries, &raw_paths);
        assert_eq!(
            resolved,
            vec![
                ResolvedDropItem {
                    item_index: 0,
                    path: root_a.to_string_lossy().into_owned(),
                    is_directory: true,
                },
                ResolvedDropItem {
                    item_index: 1,
                    path: root_b.to_string_lossy().into_owned(),
                    is_directory: true,
                },
            ]
        );
    }

    #[test]
    fn test_resolve_mixed_ordering_direct_priority_and_dedup() {
        let temp = tempfile::tempdir().unwrap();
        let real_dir = temp.path().join("RealDir");
        let probe_in_dir = real_dir.join("inner").join("photo.png");
        let bogus_file_for_dir = temp.path().join("not_a_dir.txt");
        let fallback_dir = temp.path().join("FallbackDir");
        let fallback_probe = fallback_dir.join("pic.webp");

        std::fs::create_dir_all(probe_in_dir.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&fallback_dir).unwrap();
        std::fs::write(&probe_in_dir, b"1").unwrap();
        std::fs::write(&bogus_file_for_dir, b"x").unwrap();
        std::fs::write(&fallback_probe, b"2").unwrap();

        let real_dir_str = real_dir.to_string_lossy().into_owned();
        let fallback_dir_str = fallback_dir.to_string_lossy().into_owned();

        // 順序が逆順（item_index: 2, 0, 1）かつ重複エントリ・不正なフォルダ直接パスを含むケース
        let entries = vec![
            // item 2: 同一フォルダへの重複エントリ（重複排除されること）
            DropObjectMeta {
                item_index: 2,
                is_directory: true,
                object_index: 0,
                parent_levels: 0,
            },
            // item 1: フォルダ直接は実在ディレクトリではないファイルパスなので弾かれ、プローブ(parent_levels: 1)が採用される
            DropObjectMeta {
                item_index: 1,
                is_directory: true,
                object_index: 1,
                parent_levels: 0,
            },
            DropObjectMeta {
                item_index: 1,
                is_directory: true,
                object_index: 2,
                parent_levels: 1,
            },
            // item 0: 直接フォルダとプローブ両方あり -> 直接解決(parent_levels: 0)が優先され、プローブと重複しないこと
            DropObjectMeta {
                item_index: 0,
                is_directory: true,
                object_index: 3,
                parent_levels: 2,
            },
            DropObjectMeta {
                item_index: 0,
                is_directory: true,
                object_index: 0,
                parent_levels: 0,
            },
            // item 3: 通常ファイル
            DropObjectMeta {
                item_index: 3,
                is_directory: false,
                object_index: 4,
                parent_levels: 0,
            },
        ];

        let raw_paths = vec![
            Some(real_dir_str.clone()),
            Some(bogus_file_for_dir.to_string_lossy().into_owned()),
            Some(fallback_probe.to_string_lossy().into_owned()),
            Some(probe_in_dir.to_string_lossy().into_owned()),
            Some(r"E:\Works\sketch.psd".to_string()),
        ];

        let resolved = resolve_drop_items_from_raw_paths(&entries, &raw_paths);
        assert_eq!(
            resolved,
            vec![
                ResolvedDropItem {
                    item_index: 0,
                    path: real_dir_str,
                    is_directory: true,
                },
                ResolvedDropItem {
                    item_index: 1,
                    path: fallback_dir_str,
                    is_directory: true,
                },
                ResolvedDropItem {
                    item_index: 3,
                    path: r"E:\Works\sketch.psd".to_string(),
                    is_directory: false,
                },
            ]
        );
    }

    #[test]
    fn test_unwrap_json_string_if_quoted() {
        let quoted = r#""{\"kind\":\"imv_resolve_drop_paths\",\"requestId\":\"r1\",\"entries\":[]}""#.to_string();
        let unwrapped = unwrap_json_string_if_quoted(quoted);
        let parsed: NativeDropResolveRequest = serde_json::from_str(&unwrapped).unwrap();
        assert_eq!(parsed.kind, "imv_resolve_drop_paths");
        assert_eq!(parsed.request_id, "r1");
        assert!(parsed.entries.is_empty());

        let direct = r#"{"kind":"imv_resolve_drop_paths","requestId":"r2","entries":[]}"#.to_string();
        assert_eq!(unwrap_json_string_if_quoted(direct.clone()), direct);
    }
}
