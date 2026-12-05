use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tracing::{debug, info, warn};

use crate::error::AppError;
use crate::models::NormalizedCropRect;
use crate::state::AppState;

/// 一時自動POSTフォームHTMLファイル名の一意性を担保する連番カウンタ
static SEARCH_FORM_SEQ: AtomicU64 = AtomicU64::new(0);

/// multipart/form-data バウンダリ文字列の一意性を担保する連番カウンタ
static MULTIPART_SEQ: AtomicU64 = AtomicU64::new(0);

/// 一時自動POSTフォームHTMLを格納するキャッシュサブディレクトリ名
const SEARCH_FORMS_SUBDIR: &str = "imv_search_forms";

/// 一時自動POSTフォームHTMLの自動削除TTL（秒：10分）
const SEARCH_FORM_TTL_SECS: u64 = 600;

/// 類似画像検索アップロード時の最大画像長辺ピクセル数
const SIMILAR_SEARCH_MAX_EDGE_PX: u32 = 1000;

/// 類似画像検索アップロード時の JPEG 圧縮品質（1〜100）
const SIMILAR_SEARCH_JPEG_QUALITY: u8 = 85;

/// 正規化クロップを実質的に有効とみなす閾値（微小誤差を全体表示として扱うため）
const CROP_EPSILON: f64 = 0.001;

/// 回転角度を実質的に有効とみなす閾値（微小誤差や 360° 近傍を 0° とみなすため）
const ROTATION_EPSILON: f64 = 0.01;

/// 正規化クロップ座標 (x, y) の上限値および全体相当幅/高さの閾値
const MAX_CROP_ORIGIN: f64 = 0.999;

/// 正規化クロップ幅・高さ (w, h) の最小値
const MIN_CROP_SIZE: f64 = 0.001;

/// 直接HTTPアップロードのタイムアウト秒数
const HTTP_TIMEOUT_SECS: u64 = 8;

/// 直接HTTPアップロード応答の最大読み取りサイズ（4MB）
const MAX_HTTP_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;

/// Google Lens 直接アップロードのベースエンドポイント
const GOOGLE_LENS_DIRECT_UPLOAD_BASE: &str = "https://lens.google.com/v3/upload?ep=gisb&re=df";

/// Yandex Images 直接アップロードのエンドポイント
const YANDEX_DIRECT_UPLOAD_URL: &str = "https://yandex.com/images-apphost/image-download?cbird=111&images_avatars_size=preview&images_avatars_namespace=images-cbir";

/// Bing Visual Search 直接アップロードのエンドポイント
const BING_DIRECT_UPLOAD_URL: &str = "https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP";

/// Google Lens 抽出結果から除外すべき同意画面・認証画面・CAPTCHA URLパターン
const EXCLUDED_GOOGLE_URL_PATTERNS: &[&str] =
    &["consent.google.", "accounts.google.", "/sorry/"];

/// Google Lens 検索結果 URL を識別するためのクエリパラメータキー一覧
const GOOGLE_LENS_RESULT_QUERY_KEYS: &[&str] =
    &["vsrid", "udm", "lns_mode", "gsessionid", "p"];

/// Windows で HTML/URL 起動時に既定ブラウザとして採用を拒否する汎用ホスト実行ファイル名一覧
#[cfg(any(target_os = "windows", test))]
const DISALLOWED_WINDOWS_HOST_EXES: &[&str] = &[
    "rundll32.exe",
    "explorer.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "mshta.exe",
    "wscript.exe",
    "cscript.exe",
    "openwith.exe",
];

/// 類似画像検索アップロード処理の結果
///
/// 変更理由: 一時 HTML 自動 POST フォーム起動（`browser_form`）、直接 POST アップロード（`direct_upload`）、
/// Android ネイティブ共有（`android_share`）、および手動貼り付けフォールバック（`fallback`）の
/// 実行経路と診断メッセージをフロントエンドへ統一的に返却するため。
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SimilarSearchUploadResult {
    /// 直接開くことが可能な検索結果ページの URL（一時HTML起動・Android共有・失敗時は None）
    pub result_url: Option<String>,
    /// Android ネイティブ共有インテントを起動したかどうか
    pub shared_natively: bool,
    /// デスクトップ等において一時 HTML 自動POSTフォーム経由で既定ブラウザを起動したかどうか
    pub opened_via_form: bool,
    /// 実行された検索方式の識別子 ("browser_form" | "direct_upload" | "android_share" | "fallback")
    pub method: String,
    /// フォールバック時または失敗時の診断メッセージ（正常完了時は None）
    pub diagnostic: Option<String>,
}

/// 類似画像検索の対応エンジン種別
///
/// 変更理由: SauceNAO を含む各エンジンの判定・フォーム仕様・HTTPアップロード仕様を
/// 型安全かつデータ駆動で一元管理するため。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SimilarSearchEngine {
    GoogleLens,
    Yandex,
    Bing,
    SauceNao,
}

/// エンジンID・URL判定ルール定義（データとロジックの分離）
struct EngineMatchRule {
    engine: SimilarSearchEngine,
    default_display_name: &'static str,
    id_patterns: &'static [&'static str],
    url_patterns: &'static [&'static str],
}

/// 対応エンジンごとの識別パターンテーブル
const ENGINE_MATCH_RULES: &[EngineMatchRule] = &[
    EngineMatchRule {
        engine: SimilarSearchEngine::GoogleLens,
        default_display_name: "Google Lens",
        id_patterns: &["google_lens"],
        url_patterns: &["lens.google.", "google."],
    },
    EngineMatchRule {
        engine: SimilarSearchEngine::Yandex,
        default_display_name: "Yandex Images",
        id_patterns: &["yandex"],
        url_patterns: &["yandex."],
    },
    EngineMatchRule {
        engine: SimilarSearchEngine::Bing,
        default_display_name: "Bing Visual Search",
        id_patterns: &["bing"],
        url_patterns: &["bing.com"],
    },
    EngineMatchRule {
        engine: SimilarSearchEngine::SauceNao,
        default_display_name: "SauceNAO",
        id_patterns: &["saucenao"],
        url_patterns: &["saucenao.com"],
    },
];

/// 一時HTML自動POSTフォームで送信する画像ペイロードの形式種別
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserFormPayloadKind {
    /// `<input type="file">` へ DataTransfer 経由で JPEG バイナリファイルを注入して送信する形式
    BinaryFileField {
        /// フォームの `name` 属性値
        field_name: &'static str,
        /// 送信ファイル名
        filename: &'static str,
        /// MIME タイプ
        mime_type: &'static str,
    },
    /// `<input type="hidden">` へ Base64 文字列を直接設定して送信する形式
    Base64HiddenField {
        /// フォームの `name` 属性値
        field_name: &'static str,
    },
}

/// 一時HTML自動POSTフォームのエンジン別仕様定義
///
/// 変更理由: 送信先 URL・パラメータ有無・入力フィールド構造を検索エンジンごとのデータ定義へ分離し、
/// HTML 生成ロジックの重複や条件分岐の肥大化を防止するため。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrowserFormSpec {
    /// 対象検索エンジン
    pub engine: SimilarSearchEngine,
    /// POST 先ベース URL
    pub action_base_url: &'static str,
    /// Google Lens 用のロケールパラメータ (`hl=...`) を付与するかどうか
    pub append_locale_param: bool,
    /// 送信直前にタイムスタンプ (`st=<Date.now()>`) を付与するかどうか
    pub append_timestamp_param: bool,
    /// 送信ペイロードのフィールド定義
    pub payload: BrowserFormPayloadKind,
    /// 外部入力のフォールバックURLが不正な場合に使用する安全な既定 URL
    pub default_paste_url: &'static str,
}

/// 一時HTML自動POSTフォーム対応エンジンの仕様テーブル
const BROWSER_FORM_SPECS: &[BrowserFormSpec] = &[
    BrowserFormSpec {
        engine: SimilarSearchEngine::GoogleLens,
        action_base_url: "https://lens.google.com/v3/upload?re=df&ep=gisb",
        append_locale_param: true,
        append_timestamp_param: true,
        payload: BrowserFormPayloadKind::BinaryFileField {
            field_name: "encoded_image",
            filename: "image.jpg",
            mime_type: "image/jpeg",
        },
        default_paste_url: "https://www.google.com/?olud",
    },
    BrowserFormSpec {
        engine: SimilarSearchEngine::Bing,
        action_base_url: "https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP",
        append_locale_param: false,
        append_timestamp_param: false,
        payload: BrowserFormPayloadKind::Base64HiddenField {
            field_name: "imageBin",
        },
        default_paste_url: "https://www.bing.com/visualsearch",
    },
    BrowserFormSpec {
        engine: SimilarSearchEngine::SauceNao,
        action_base_url: "https://saucenao.com/search.php",
        append_locale_param: false,
        append_timestamp_param: false,
        payload: BrowserFormPayloadKind::BinaryFileField {
            field_name: "file",
            filename: "image.jpg",
            mime_type: "image/jpeg",
        },
        default_paste_url: "https://saucenao.com/",
    },
];

/// 一時HTML待機・エラー画面用の多言語メッセージテーブル
struct HtmlUiMessages {
    lang_attr: &'static str,
    title_suffix: &'static str,
    sending_prefix: &'static str,
    sending_suffix: &'static str,
    desc_sending: &'static str,
    heading_back: &'static str,
    desc_back: &'static str,
    heading_error: &'static str,
    desc_error: &'static str,
    retry_button: &'static str,
    open_page_link: &'static str,
    noscript_title: &'static str,
    noscript_desc: &'static str,
}

const HTML_UI_JA: HtmlUiMessages = HtmlUiMessages {
    lang_attr: "ja",
    title_suffix: "類似画像検索",
    sending_prefix: "",
    sending_suffix: " へ画像を送信しています...",
    desc_sending: "まもなく検索結果ページへ自動的に移動します。切り替わらない場合は下のリンクをお試しください。",
    heading_back: "検索結果ページから戻りました",
    desc_back: "ブラウザの「戻る」操作による再送信ループを防ぐため、自動送信を停止しました。",
    heading_error: "自動送信を開始できませんでした",
    desc_error: "ブラウザ側の制限等により自動送信に失敗しました。検索ページを直接開いてクリップボードの画像を貼り付けてください。",
    retry_button: "再検索する",
    open_page_link: "検索ページを開く",
    noscript_title: "JavaScript が無効になっています",
    noscript_desc: "自動画像送信には JavaScript が必要です。下のリンクから検索ページを開き、画像を貼り付けて検索してください。",
};

const HTML_UI_ZH: HtmlUiMessages = HtmlUiMessages {
    lang_attr: "zh-CN",
    title_suffix: "相似图片搜索",
    sending_prefix: "正在将图片发送至 ",
    sending_suffix: "...",
    desc_sending: "即将自动跳转至搜索结果页面。如未跳转，请点击下方链接。",
    heading_back: "已从搜索结果页返回",
    desc_back: "为防止浏览器的“后退”操作触发无限自动提交，已暂停自动发送。",
    heading_error: "无法开始自动提交",
    desc_error: "由于浏览器限制等原因未能自动提交。请直接打开搜索页面并粘贴剪贴板中的图片。",
    retry_button: "重新搜索",
    open_page_link: "打开搜索页面",
    noscript_title: "JavaScript 已被禁用",
    noscript_desc: "自动上传图片需要启用 JavaScript。请点击下方链接打开搜索页面并粘贴图片。",
};

const HTML_UI_EN: HtmlUiMessages = HtmlUiMessages {
    lang_attr: "en",
    title_suffix: "Similar Image Search",
    sending_prefix: "Sending image to ",
    sending_suffix: "...",
    desc_sending: "You will be redirected to the search results shortly. If nothing happens, use the link below.",
    heading_back: "Returned from search results",
    desc_back: "Automatic submission was paused to prevent an infinite loop when navigating back.",
    heading_error: "Could not start automatic upload",
    desc_error: "Automatic submission failed due to browser restrictions. Open the search page directly and paste your image.",
    retry_button: "Search Again",
    open_page_link: "Open Search Page",
    noscript_title: "JavaScript is disabled",
    noscript_desc: "JavaScript is required for automatic image submission. Open the search page below and paste the copied image.",
};

/// ロケール文字列に対応する一時 HTML 画面 UI 言語リソースを取得する
fn get_html_ui_messages(locale: &str) -> &'static HtmlUiMessages {
    let lower = locale.trim().to_ascii_lowercase();
    if lower == "ja" || lower.starts_with("ja-") || lower.starts_with("ja_") {
        &HTML_UI_JA
    } else if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_") {
        &HTML_UI_ZH
    } else {
        &HTML_UI_EN
    }
}

/// multipart/form-data の1パート定義
pub(crate) struct MultipartPart<'a> {
    pub name: &'a str,
    pub filename: Option<&'a str>,
    pub content_type: Option<&'a str>,
    pub data: &'a [u8],
}

/// HTTP 直接アップロード時に付与するエンジン別ヘッダ設定
struct UploadRequestHeaders<'a> {
    accept: &'a str,
    accept_language: &'a str,
    origin: &'a str,
    referer: &'a str,
}

/// エンジンIDおよび貼り付け用URLから対応する類似検索エンジンを判定する
///
/// 変更理由: 組み込みプリセットIDだけでなくカスタム登録エンジンの URL からも
/// 対応エンジン（Google Lens / Yandex / Bing / SauceNAO）を確実に判定するため。
///
/// @param engine_id エンジン識別子（例: "google_lens", "saucenao"）
/// @param paste_url 貼り付け検索用 URL（オプション）
/// @return 対応エンジンであれば `Some(SimilarSearchEngine)`、未対応時は `None`
pub fn detect_similar_search_engine(
    engine_id: &str,
    paste_url: Option<&str>,
) -> Option<SimilarSearchEngine> {
    let eid = engine_id.trim().to_ascii_lowercase();
    for rule in ENGINE_MATCH_RULES {
        if rule.id_patterns.contains(&eid.as_str()) {
            return Some(rule.engine);
        }
    }

    let url_lower = paste_url
        .map(|u| u.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if url_lower.is_empty() {
        return None;
    }

    for rule in ENGINE_MATCH_RULES {
        if rule
            .url_patterns
            .iter()
            .any(|pattern| url_lower.contains(pattern))
        {
            return Some(rule.engine);
        }
    }

    None
}

/// 指定エンジンに対応する一時 HTML 自動 POST フォーム仕様を返す
///
/// 変更理由: フォーム自動送信で扱うエンジン仕様（Google Lens / Bing / SauceNAO）と
/// 直接 JSON API 送信を優先する Yandex（`None`）をデータテーブルから取得するため。
///
/// @param engine 対象検索エンジン種別
/// @return フォーム送信に対応する場合は `Some(BrowserFormSpec)`、非対応時は `None`
pub fn browser_form_spec(engine: SimilarSearchEngine) -> Option<BrowserFormSpec> {
    BROWSER_FORM_SPECS
        .iter()
        .find(|spec| spec.engine == engine)
        .copied()
}

/// エンジン種別に対応する既定表示名を返す
fn default_engine_display_name(engine: SimilarSearchEngine) -> &'static str {
    ENGINE_MATCH_RULES
        .iter()
        .find(|rule| rule.engine == engine)
        .map(|rule| rule.default_display_name)
        .unwrap_or("Similar Search")
}

/// HTML 属性・テキスト文脈用のエスケープを行う
fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// `<script>` 内へ文字列を安全に埋め込むための JavaScript 文字列リテラル生成ヘルパー
///
/// 変更理由: `serde_json::to_string` による標準 JSON エスケープに加え、
/// `</script>` 早期終了攻撃や Unicode 行区切り文字 (`U+2028`/`U+2029`)、HTML コメント構文による
/// スクリプト破壊・XSS を確実に防止するため。
fn js_string_literal(input: &str) -> String {
    let json = serde_json::to_string(input).unwrap_or_else(|_| "\"\"".to_string());
    json.replace("</", "<\\/")
        .replace("<!--", "\\u003c!--")
        .replace("-->", "--\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// フォールバック URL が安全な `http://` または `https://` か検証し、不正時は既定 URL へフォールバックする
fn sanitize_fallback_paste_url<'a>(raw_url: &'a str, default_url: &'a str) -> &'a str {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return default_url;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        trimmed
    } else {
        default_url
    }
}

/// アプリのロケール文字列を Google Lens の `hl` クエリ値へ正規化する
fn normalize_google_hl_locale(locale: &str) -> String {
    let trimmed = locale.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.is_empty() {
        return "en".to_string();
    }
    if lower == "ja" || lower.starts_with("ja-") || lower.starts_with("ja_") {
        return "ja".to_string();
    }
    if lower == "zh" || lower == "zh-cn" || lower == "zh_cn" || lower == "zh-hans" {
        return "zh-CN".to_string();
    }
    if lower == "zh-tw" || lower == "zh_tw" || lower == "zh-hant" {
        return "zh-TW".to_string();
    }
    if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") {
        return "en".to_string();
    }

    let sanitized: String = trimmed
        .chars()
        .map(|c| if c == '_' { '-' } else { c })
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(16)
        .collect();
    if sanitized.len() >= 2 {
        sanitized
    } else {
        "en".to_string()
    }
}

/// ロケール文字列から `Accept-Language` ヘッダ値を生成する
fn build_accept_language_header(locale: &str) -> &'static str {
    let lower = locale.trim().to_ascii_lowercase();
    if lower == "ja" || lower.starts_with("ja-") || lower.starts_with("ja_") {
        "ja,en-US;q=0.9,en;q=0.8"
    } else if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_") {
        "zh-CN,zh;q=0.9,en;q=0.8"
    } else {
        "en-US,en;q=0.9"
    }
}

/// フォーム仕様とロケールから POST 先のベースアクション URL を構築する
fn build_form_action_url(spec: &BrowserFormSpec, locale: &str) -> String {
    if spec.append_locale_param {
        let hl = normalize_google_hl_locale(locale);
        let sep = if spec.action_base_url.contains('?') {
            '&'
        } else {
            '?'
        };
        format!("{}{}hl={}", spec.action_base_url, sep, hl)
    } else {
        spec.action_base_url.to_string()
    }
}

/// 一時自動 POST フォーム HTML を生成する
///
/// 変更理由: Google Lens / Bing / SauceNAO のブラウザ上直接 POST フォームをローカル一時 HTML として構築し、
/// ユーザの既定ブラウザセッション（Cookie / ログイン状態 / 同意済み状態）をそのまま活かして
/// Bot ブロックや 400/429 エラーを回避しつつシームレスに検索結果ページへ遷移させるため。
/// `no-referrer` 指定、XSS/スクリプトインジェクション対策、「戻る」ボタン無限ループ防止、
/// `<noscript>` および手動フォールバック UI を同梱する。
///
/// @param spec 対象検索エンジンのフォーム仕様
/// @param jpeg_bytes エンコード済み JPEG バイト列
/// @param engine_display_name 画面表示用の検索エンジン名
/// @param fallback_paste_url 失敗時・手動リンク用の検索ページ URL（`http://`/`https://` のみ許可）
/// @param locale UI 表示および `hl=` パラメータ用の言語コード
/// @return 生成された自己完結型 HTML ドキュメント文字列
pub fn build_auto_submit_html(
    spec: &BrowserFormSpec,
    jpeg_bytes: &[u8],
    engine_display_name: &str,
    fallback_paste_url: &str,
    locale: &str,
) -> String {
    use base64::Engine;

    let ui = get_html_ui_messages(locale);
    let safe_display_name = {
        let trimmed = engine_display_name.trim();
        if trimmed.is_empty() {
            default_engine_display_name(spec.engine)
        } else {
            trimmed
        }
    };
    let safe_paste_url = sanitize_fallback_paste_url(fallback_paste_url, spec.default_paste_url);
    let action_url = build_form_action_url(spec, locale);
    let b64_jpeg = base64::engine::general_purpose::STANDARD.encode(jpeg_bytes);

    let sending_heading = format!(
        "{}{}{}",
        ui.sending_prefix, safe_display_name, ui.sending_suffix
    );
    let title_text = format!("{} - {}", safe_display_name, ui.title_suffix);

    let (input_html, is_binary_file, file_name, mime_type) = match spec.payload {
        BrowserFormPayloadKind::BinaryFileField {
            field_name,
            filename,
            mime_type,
        } => (
            format!(
                r#"<input id="payload-input" type="file" name="{}" accept="image/*">"#,
                html_escape(field_name)
            ),
            true,
            filename,
            mime_type,
        ),
        BrowserFormPayloadKind::Base64HiddenField { field_name } => (
            format!(
                r#"<input id="payload-input" type="hidden" name="{}" value="">"#,
                html_escape(field_name)
            ),
            false,
            "",
            "",
        ),
    };

    format!(
        r#"<!DOCTYPE html>
<html lang="{lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>{title}</title>
<style>
:root {{ color-scheme: dark; }}
* {{ box-sizing: border-box; }}
body {{
  margin: 0;
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: #0f1115;
  color: #e5e7eb;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans JP", "Microsoft YaHei", sans-serif;
}}
.card {{
  width: 100%;
  max-width: 460px;
  background: #181b22;
  border: 1px solid #2a2f3a;
  border-radius: 14px;
  padding: 28px 24px;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
  text-align: center;
}}
.spinner {{
  width: 36px;
  height: 36px;
  margin: 0 auto 18px;
  border: 3px solid #2d3340;
  border-top-color: #3b82f6;
  border-radius: 50%;
  animation: imv-spin 0.85s linear infinite;
}}
@keyframes imv-spin {{ to {{ transform: rotate(360deg); }} }}
h1 {{
  margin: 0 0 10px;
  font-size: 1.1rem;
  font-weight: 600;
  line-height: 1.45;
  color: #f3f4f6;
}}
p {{
  margin: 0 0 20px;
  font-size: 0.9rem;
  line-height: 1.6;
  color: #9ca3af;
}}
.actions {{
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  justify-content: center;
}}
.btn {{
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 10px 16px;
  border-radius: 8px;
  font-size: 0.875rem;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  border: 1px solid transparent;
  transition: background-color 0.15s ease, border-color 0.15s ease;
}}
.btn-primary {{
  background: #3b82f6;
  color: #ffffff;
}}
.btn-primary:hover {{ background: #2563eb; }}
.btn-secondary {{
  background: #232834;
  color: #e5e7eb;
  border-color: #353c4b;
}}
.btn-secondary:hover {{ background: #2d3342; }}
.hidden {{ display: none; }}
.noscript-box {{
  margin-top: 18px;
  padding: 14px;
  border-radius: 10px;
  background: #221d1a;
  border: 1px solid #5c4328;
  color: #fcd34d;
  font-size: 0.85rem;
  line-height: 1.55;
}}
</style>
</head>
<body>
<main class="card">
  <div id="spinner" class="spinner" aria-hidden="true"></div>
  <h1 id="status-title">{heading_sending}</h1>
  <p id="status-desc">{desc_sending}</p>
  <div class="actions">
    <button id="retry-btn" type="button" class="btn btn-primary hidden">{retry_button}</button>
    <a id="fallback-link" href="{paste_href}" rel="noopener noreferrer" class="btn btn-secondary">{open_page_link}</a>
  </div>
  <noscript>
    <div class="noscript-box">
      <strong>{noscript_title}</strong><br>
      {noscript_desc}<br><br>
      <a href="{paste_href}" rel="noopener noreferrer" class="btn btn-secondary">{open_page_link}</a>
    </div>
  </noscript>
  <form id="search-form" method="POST" enctype="multipart/form-data" action="{action_attr}" style="display:none">
    {input_html}
  </form>
</main>
<script>
(function () {{
  var form = document.getElementById("search-form");
  var input = document.getElementById("payload-input");
  var titleEl = document.getElementById("status-title");
  var descEl = document.getElementById("status-desc");
  var spinnerEl = document.getElementById("spinner");
  var retryBtn = document.getElementById("retry-btn");
  var baseAction = {js_action};
  var appendTimestamp = {js_append_ts};
  var isBinaryFile = {js_is_binary};
  var fileName = {js_file_name};
  var mimeType = {js_mime_type};
  var b64 = {js_b64};
  var textBackTitle = {js_back_title};
  var textBackDesc = {js_back_desc};
  var textErrTitle = {js_err_title};
  var textErrDesc = {js_err_desc};
  var textSendTitle = {js_send_title};
  var textSendDesc = {js_send_desc};
  var storageKey = "imv_search_submitted:" + String((window.location && window.location.pathname) || "");
  var payloadPrepared = false;

  function showManualState(title, desc) {{
    if (spinnerEl) spinnerEl.style.display = "none";
    if (titleEl) titleEl.textContent = title;
    if (descEl) descEl.textContent = desc;
    if (retryBtn) retryBtn.classList.remove("hidden");
  }}

  function showSendingState() {{
    if (spinnerEl) spinnerEl.style.display = "";
    if (titleEl) titleEl.textContent = textSendTitle;
    if (descEl) descEl.textContent = textSendDesc;
    if (retryBtn) retryBtn.classList.add("hidden");
  }}

  function preparePayload() {{
    if (payloadPrepared) return true;
    if (!form || !input) return false;
    if (isBinaryFile) {{
      var binStr = atob(b64);
      var len = binStr.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) {{
        bytes[i] = binStr.charCodeAt(i);
      }}
      var file = new File([bytes], fileName, {{ type: mimeType }});
      var dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
    }} else {{
      input.value = b64;
    }}
    payloadPrepared = true;
    return true;
  }}

  function submitSearchForm() {{
    if (!preparePayload()) {{
      showManualState(textErrTitle, textErrDesc);
      return;
    }}
    if (appendTimestamp) {{
      var sep = baseAction.indexOf("?") >= 0 ? "&" : "?";
      form.action = baseAction + sep + "st=" + String(Date.now());
    }} else {{
      form.action = baseAction;
    }}
    try {{
      if (window.sessionStorage) {{
        window.sessionStorage.setItem(storageKey, "1");
      }}
    }} catch (_e) {{}}
    form.submit();
  }}

  function isBackForwardNavigation() {{
    try {{
      var navType = window.performance && window.performance.getEntriesByType
        ? window.performance.getEntriesByType("navigation")[0]?.type
        : undefined;
      if (navType === "back_forward") {{
        return true;
      }}
      if (window.performance && window.performance.navigation && window.performance.navigation.type === 2) {{
        return true;
      }}
    }} catch (_e) {{}}
    try {{
      if (window.sessionStorage && window.sessionStorage.getItem(storageKey) === "1") {{
        return true;
      }}
    }} catch (_e) {{}}
    return false;
  }}

  window.addEventListener("pageshow", function (ev) {{
    if (ev && ev.persisted) {{
      showManualState(textBackTitle, textBackDesc);
    }}
  }});

  if (retryBtn) {{
    retryBtn.addEventListener("click", function () {{
      try {{
        showSendingState();
        submitSearchForm();
      }} catch (_err) {{
        showManualState(textErrTitle, textErrDesc);
      }}
    }});
  }}

  if (isBackForwardNavigation()) {{
    showManualState(textBackTitle, textBackDesc);
    return;
  }}

  try {{
    submitSearchForm();
  }} catch (_err) {{
    showManualState(textErrTitle, textErrDesc);
  }}
}})();
</script>
</body>
</html>
"#,
        lang = html_escape(ui.lang_attr),
        title = html_escape(&title_text),
        heading_sending = html_escape(&sending_heading),
        desc_sending = html_escape(ui.desc_sending),
        retry_button = html_escape(ui.retry_button),
        open_page_link = html_escape(ui.open_page_link),
        paste_href = html_escape(safe_paste_url),
        noscript_title = html_escape(ui.noscript_title),
        noscript_desc = html_escape(ui.noscript_desc),
        action_attr = html_escape(&action_url),
        input_html = input_html,
        js_action = js_string_literal(&action_url),
        js_append_ts = spec.append_timestamp_param,
        js_is_binary = is_binary_file,
        js_file_name = js_string_literal(file_name),
        js_mime_type = js_string_literal(mime_type),
        js_b64 = js_string_literal(&b64_jpeg),
        js_back_title = js_string_literal(ui.heading_back),
        js_back_desc = js_string_literal(ui.desc_back),
        js_err_title = js_string_literal(ui.heading_error),
        js_err_desc = js_string_literal(ui.desc_error),
        js_send_title = js_string_literal(&sending_heading),
        js_send_desc = js_string_literal(ui.desc_sending),
    )
}

/// 一時自動 POST フォーム HTML をキャッシュディレクトリ配下に保存する
///
/// 変更理由: 既定ブラウザを起動するまでの間だけ一時 HTML を保持し、
/// 同時に期限切れの古い一時ファイルを清掃してディスク肥大化を防止するため。
///
/// @param cache_dir アプリケーションキャッシュディレクトリ
/// @param html_content 保存する HTML 文字列
/// @return 保存された HTML ファイルの絶対パス
/// @throws AppError ディレクトリ作成またはファイル書き込みに失敗した場合
pub fn save_search_form_html(cache_dir: &Path, html_content: &str) -> Result<PathBuf, AppError> {
    cleanup_expired_search_forms(cache_dir);

    let forms_dir = cache_dir.join(SEARCH_FORMS_SUBDIR);
    std::fs::create_dir_all(&forms_dir).map_err(|e| {
        AppError::io(format!(
            "検索フォーム一時ディレクトリの作成に失敗しました: {}",
            e
        ))
    })?;

    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEARCH_FORM_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_path = forms_dir.join(format!("search_{}_{}.html", unix_ms, seq));
    std::fs::write(&file_path, html_content.as_bytes()).map_err(|e| {
        AppError::io(format!(
            "検索フォーム一時HTMLの書き込みに失敗しました: {}",
            e
        ))
    })?;

    Ok(file_path)
}

/// 既定 TTL（600秒）を超過した一時検索フォーム HTML ファイルを削除する
///
/// 変更理由: アプリ起動直後や検索実行時に古い一時ファイルを自動清掃し、
/// ユーザ画像データやキャッシュ領域が残留し続けるのを防ぐため。
///
/// @param cache_dir アプリケーションキャッシュディレクトリ
pub fn cleanup_expired_search_forms(cache_dir: &Path) {
    cleanup_expired_search_forms_with_ttl(cache_dir, Duration::from_secs(SEARCH_FORM_TTL_SECS));
}

/// 指定した有効期限（TTL）を超過した一時検索フォーム HTML ファイルを削除する
///
/// 変更理由: 単体テストから任意の TTL（例: 数秒や 1 時間）を与えて
/// 清掃境界を高速かつ決定的に検証可能にするため。
///
/// @param cache_dir アプリケーションキャッシュディレクトリ
/// @param ttl ファイルの有効期限（これ以上の経過時間で削除対象）
pub fn cleanup_expired_search_forms_with_ttl(cache_dir: &Path, ttl: Duration) {
    let forms_dir = cache_dir.join(SEARCH_FORMS_SUBDIR);
    if !forms_dir.exists() {
        return;
    }

    let entries = match std::fs::read_dir(&forms_dir) {
        Ok(e) => e,
        Err(err) => {
            debug!("検索フォームディレクトリの読み取りをスキップ: {}", err);
            return;
        }
    };

    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("search_") || !name.ends_with(".html") {
            continue;
        }

        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let Ok(ts) = meta.modified().or_else(|_| meta.created()) else {
            continue;
        };
        let Ok(elapsed) = now.duration_since(ts) else {
            continue;
        };
        if elapsed >= ttl {
            match std::fs::remove_file(&path) {
                Ok(()) => {
                    debug!(
                        "期限切れの一時検索フォームを削除しました: file={}",
                        name
                    );
                }
                Err(err) => {
                    debug!(
                        "期限切れの一時検索フォーム削除に失敗しました: file={}, err={}",
                        name, err
                    );
                }
            }
        }
    }
}

/// ローカルファイルパスを RFC 8089 準拠の `file:///` URL へ変換する
///
/// 変更理由: 日本語ユーザー名や空白を含むWindows/POSIXパスをパーセントエンコードし、
/// 既定ブラウザへコマンドライン引数として安全に渡せる `file:///` URI を生成するため。
///
/// @param path 変換対象のファイルパス
/// @return RFC 8089 準拠の `url::Url`
/// @throws AppError パスの絶対パス化または `file://` URL 変換に失敗した場合
pub(crate) fn path_to_file_url(path: &Path) -> Result<url::Url, AppError> {
    let abs_path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| AppError::io(format!("カレントディレクトリの取得に失敗: {}", e)))?
            .join(path)
    };
    url::Url::from_file_path(&abs_path).map_err(|()| {
        AppError::invalid_argument(format!(
            "ローカルパスから file:// URL への変換に失敗しました: {}",
            abs_path.display()
        ))
    })
}

/// Windows 汎用ホスト実行ファイル名（ブラウザ本体ではない中継プロセス）かどうかを判定する
#[cfg(any(target_os = "windows", test))]
fn is_disallowed_windows_host_exe(file_name_lower: &str) -> bool {
    DISALLOWED_WINDOWS_HOST_EXES.contains(&file_name_lower)
}

/// 解決されたブラウザ実行ファイルパス文字列が安全かつ実在するファイルかを検証する
#[cfg(any(target_os = "windows", test))]
pub(crate) fn validate_windows_browser_executable(raw_path: &str) -> Option<PathBuf> {
    let cleaned = raw_path.trim().trim_matches('"').trim();
    if cleaned.is_empty() {
        return None;
    }
    let path = PathBuf::from(cleaned);
    if !path.is_file() {
        return None;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    if is_disallowed_windows_host_exe(&file_name) {
        warn!(
            "Windows 既定ブラウザ解決結果が汎用ホストプロセスのため拒否しました: exe={}",
            file_name
        );
        return None;
    }
    Some(path)
}

/// Windows レジストリ/シェル関連付けから `"https"` プロトコル既定ブラウザの実行ファイルパスを取得する
///
/// 変更理由: `.html` のファイル関連付けが VS Code 等のテキストエディタになっている環境でも、
/// 一時検索 HTML をエディタではなく必ず Web ブラウザで開けるようにするため。
#[cfg(target_os = "windows")]
pub(crate) fn resolve_windows_default_https_browser() -> Option<PathBuf> {
    use windows::core::{w, PWSTR};
    use windows::Win32::Foundation::{S_FALSE, S_OK};
    use windows::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_NONE, ASSOCSTR_EXECUTABLE};

    let mut len: u32 = 0;
    // 第1段階: "https" プロトコルの "open" 動詞に必要な UTF-16 バッファ長（NUL 終端含む）を取得
    // 注意: pszextra に NULL を渡すと環境により ERROR_NO_ASSOCIATION (0x80070483) になるため "open" を明示指定する
    let hr_size = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            w!("https"),
            w!("open"),
            None,
            &mut len,
        )
    };
    if (hr_size != S_OK && hr_size != S_FALSE) || len == 0 || len > 32_768 {
        debug!(
            "Windows 既定 HTTPS ブラウザのサイズ取得に失敗: hr={:?}, len={}",
            hr_size, len
        );
        return None;
    }

    // 第2段階: バッファへ実行ファイルパスを取得
    let mut buf: Vec<u16> = vec![0u16; len as usize];
    let mut actual_len = len;
    let hr_val = unsafe {
        AssocQueryStringW(
            ASSOCF_NONE,
            ASSOCSTR_EXECUTABLE,
            w!("https"),
            w!("open"),
            Some(PWSTR(buf.as_mut_ptr())),
            &mut actual_len,
        )
    };
    if hr_val.is_err() || actual_len == 0 {
        debug!(
            "Windows 既定 HTTPS ブラウザのパス取得に失敗: hr={:?}, actual_len={}",
            hr_val, actual_len
        );
        return None;
    }

    // actual_len とバッファ長、さらに NUL 終端位置で安全にスライス境界を決定
    let max_idx = (actual_len as usize).min(buf.len());
    let bounded = &buf[..max_idx];
    let nul_pos = bounded.iter().position(|&c| c == 0).unwrap_or(bounded.len());
    let raw_path = String::from_utf16_lossy(&bounded[..nul_pos]);

    validate_windows_browser_executable(&raw_path)
}

/// 生成した一時検索フォーム HTML を OS の既定ブラウザで直接起動する
///
/// 変更理由: Windows 環境では `.html` が開発用エディタへ関連付けられている場合があるため、
/// `https` 関連付けから解決したブラウザ実行ファイルへ RFC 8089 `file:///` URL を直接渡して起動する。
/// 解決・起動に失敗した場合のみ `tauri-plugin-opener` へ安全にフォールバックする。
///
/// @param app Tauri AppHandle
/// @param html_path 生成済み一時 HTML ファイルのパス
/// @return ブラウザ起動成功時は `Ok(())`、すべての起動手段が失敗した場合は `AppError`
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn open_local_html_in_default_browser(
    app: &AppHandle,
    html_path: &Path,
) -> Result<(), AppError> {
    use tauri_plugin_opener::OpenerExt;

    let file_url = path_to_file_url(html_path)?;
    let html_path_str = html_path.to_string_lossy().into_owned();

    #[cfg(target_os = "windows")]
    {
        if let Some(browser_exe) = resolve_windows_default_https_browser() {
            match std::process::Command::new(&browser_exe)
                .arg(file_url.as_str())
                .spawn()
            {
                Ok(_) => {
                    info!(
                        "Windows 既定 HTTPS ブラウザで一時検索フォームを起動しました: exe={:?}",
                        browser_exe.file_name().unwrap_or_default()
                    );
                    return Ok(());
                }
                Err(err) => {
                    warn!(
                        "Windows 既定 HTTPS ブラウザの直接起動に失敗したため opener へフォールバックします: exe={:?}, err={}",
                        browser_exe.file_name().unwrap_or_default(),
                        err
                    );
                }
            }
        } else {
            warn!("Windows 既定 HTTPS ブラウザを特定できなかったため opener.open_path へフォールバックします");
        }

        app.opener()
            .open_path(&html_path_str, None::<&str>)
            .map_err(|e| {
                AppError::internal(format!("一時検索HTMLの起動に失敗しました: {}", e))
            })?;
        info!("opener.open_path で一時検索フォームを起動しました");
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Err(err) = app.opener().open_url(file_url.as_str(), None::<&str>) {
            warn!(
                "opener.open_url での file:// 起動に失敗したため open_path へフォールバックします: err={}",
                err
            );
            app.opener()
                .open_path(&html_path_str, None::<&str>)
                .map_err(|e| {
                    AppError::internal(format!("一時検索HTMLの起動に失敗しました: {}", e))
                })?;
            info!("opener.open_path で一時検索フォームを起動しました");
        } else {
            info!("opener.open_url で一時検索フォームを起動しました");
        }
        Ok(())
    }
}

/// 正規化クロップ矩形を安全範囲へクランプ・フォールバック正規化する
///
/// 変更理由: 非有限値（NaN / Infinity）や負の幅・高さを安全な既定値へフォールバックし、
/// ゼロ除算や画像サイズ超過・パニックを防止するため（`is_effective_crop` と `apply_image_crop_and_flip` で共通利用）。
///
/// @param crop 検証・クランプ対象の正規化クロップ矩形
/// @return 正規化・クランプ済みの `(cx, cy, cw, ch)` タプル
fn normalize_crop_rect(crop: &NormalizedCropRect) -> (f64, f64, f64, f64) {
    let raw_x = if crop.x.is_finite() { crop.x } else { 0.0 };
    let raw_y = if crop.y.is_finite() { crop.y } else { 0.0 };
    let cx = raw_x.clamp(0.0, MAX_CROP_ORIGIN);
    let cy = raw_y.clamp(0.0, MAX_CROP_ORIGIN);

    let raw_w = if crop.w.is_finite() && crop.w > 0.0 {
        crop.w
    } else {
        1.0
    };
    let raw_h = if crop.h.is_finite() && crop.h > 0.0 {
        crop.h
    } else {
        1.0
    };
    let max_w = (1.0 - cx).max(MIN_CROP_SIZE);
    let max_h = (1.0 - cy).max(MIN_CROP_SIZE);
    let cw = raw_w.clamp(MIN_CROP_SIZE, max_w);
    let ch = raw_h.clamp(MIN_CROP_SIZE, max_h);

    (cx, cy, cw, ch)
}

/// 正規化クロップ矩形が実質的な切り抜き（全体表示以外）を表しているかを判定する
///
/// 変更理由: 全範囲 `(0, 0, 1, 1)` や浮動小数点誤差レベルの微小指定では
/// 無駄なクロップ処理や無変換時の加工を回避するため。
///
/// @param crop 判定対象の正規化クロップ矩形
/// @return 実質的な切り抜きが行われる場合は `true`、全体相当または無変換時は `false`
pub fn is_effective_crop(crop: &NormalizedCropRect) -> bool {
    let (cx, cy, cw, ch) = normalize_crop_rect(crop);
    cx > CROP_EPSILON || cy > CROP_EPSILON || cw < MAX_CROP_ORIGIN || ch < MAX_CROP_ORIGIN
}

/// デコード済み画像に対し、オンザフライで正規化クロップおよび左右/上下反転を適用する
///
/// 変更理由: ムードボード上で非破壊クリッピング・反転されたアイテムを、ディスクへ一時保存することなく
/// メモリ上で即座に「切り抜き→可視領域その場反転」した画像へ変換し、類似検索やクリップボードコピーへ渡すため。
///
/// @param img EXIF Orientation 適用済みの元画像 `image::DynamicImage`
/// @param crop 適用する正規化クロップ矩形（None または全体相当なら切り抜きを行わない）
/// @param flip_h 左右反転を適用するかどうか
/// @param flip_v 上下反転を適用するかどうか
/// @return 変換後の `image::DynamicImage`（無変換時は加工・コピーを行わず元画像をそのまま返却）
pub fn apply_image_crop_and_flip(
    img: image::DynamicImage,
    crop: Option<&NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
) -> image::DynamicImage {
    let effective_crop = crop.filter(|c| is_effective_crop(c));
    if effective_crop.is_none() && !flip_h && !flip_v {
        return img;
    }

    let mut out = img;
    if let Some(c) = effective_crop {
        let (img_w, img_h) = (out.width(), out.height());
        if img_w > 0 && img_h > 0 {
            let (cx, cy, cw, ch) = normalize_crop_rect(c);
            let px = ((cx * img_w as f64).round() as u32).min(img_w.saturating_sub(1));
            let py = ((cy * img_h as f64).round() as u32).min(img_h.saturating_sub(1));
            let pw = ((cw * img_w as f64).round() as u32).clamp(1, img_w - px);
            let ph = ((ch * img_h as f64).round() as u32).clamp(1, img_h - py);
            out = out.crop_imm(px, py, pw, ph);
        }
    }

    // 切り抜き後の可視領域そのものをその場で反転する（順序厳守）
    if flip_h {
        out = out.fliph();
    }
    if flip_v {
        out = out.flipv();
    }
    out
}

/// 回転角度を `[0.0, 360.0)` の範囲へ正規化し、0° 近傍を `0.0` へ丸める
///
/// 変更理由: 負角・360° 超・浮動小数点誤差（±0.01° 未満）・非有限値（NaN / Infinity）を
/// 安全かつ一貫して正規化し、無回転時の不要な再サンプリングや変換を回避するため。
///
/// @param rotation 時計回りの回転角度（度、オプション）
/// @return 正規化済みの回転角度（`0.0` または `[ROTATION_EPSILON, 360.0 - ROTATION_EPSILON]`）
pub fn normalize_rotation_degrees(rotation: Option<f64>) -> f64 {
    let Some(deg) = rotation else {
        return 0.0;
    };
    if !deg.is_finite() {
        return 0.0;
    }
    let d = deg.rem_euclid(360.0);
    if d < ROTATION_EPSILON || (360.0 - d).abs() < ROTATION_EPSILON {
        0.0
    } else {
        d
    }
}

/// 指定された回転角度が実質的に有効（0° 以外）であるかを判定する
///
/// 変更理由: `None` や `0°` / `360°` 近傍の微小値では回転変換および一時ファイル書き出しを
/// スキップして元画像をそのまま利用できるようにするため。
///
/// @param rotation 判定対象の回転角度（度、オプション）
/// @return 実質的な回転が必要な場合は `true`、無回転相当時は `false`
pub fn is_effective_rotation(rotation: Option<f64>) -> bool {
    normalize_rotation_degrees(rotation) != 0.0
}

/// RGBA 画像に対してバイリニア補間＋透過背景で任意角度の時計回り回転を行う
///
/// 変更理由: 90° 単位以外の自由角度回転（45° 等）を新規外部クレートを追加せず純粋 Rust で実現し、
/// 類似画像検索・クリップボードコピー・外部アプリ起動のいずれでも同一の回転結果を得るため。
///
/// @param rgba 回転対象の RGBA 画像
/// @param deg 時計回りの回転角度（度）
/// @return 外接矩形（AABB）サイズに拡張され、境界外が完全透過 `[0, 0, 0, 0]` で埋められた回転後画像
fn rotate_rgba_arbitrary(rgba: &image::RgbaImage, deg: f64) -> image::RgbaImage {
    let src_w = rgba.width();
    let src_h = rgba.height();
    if src_w == 0 || src_h == 0 {
        return image::RgbaImage::new(src_w.max(1), src_h.max(1));
    }

    let w = src_w as f64;
    let h = src_h as f64;
    let rad = deg.to_radians();
    let cos_t = rad.cos();
    let sin_t = rad.sin();

    let out_w = ((w * cos_t.abs() + h * sin_t.abs()).ceil() as u32).max(1);
    let out_h = ((w * sin_t.abs() + h * cos_t.abs()).ceil() as u32).max(1);

    let src_cx = (w - 1.0) / 2.0;
    let src_cy = (h - 1.0) / 2.0;
    let dst_cx = (out_w as f64 - 1.0) / 2.0;
    let dst_cy = (out_h as f64 - 1.0) / 2.0;
    let max_sx = (src_w - 1) as f64;
    let max_sy = (src_h - 1) as f64;

    let mut out = image::RgbaImage::new(out_w, out_h);

    for dy_u in 0..out_h {
        let dy = dy_u as f64 - dst_cy;
        for dx_u in 0..out_w {
            let dx = dx_u as f64 - dst_cx;

            // 画面座標系（+x 右, +y 下）での時計回り回転に対する逆写像
            let sx = src_cx + dx * cos_t + dy * sin_t;
            let sy = src_cy - dx * sin_t + dy * cos_t;

            if sx < 0.0 || sx > max_sx || sy < 0.0 || sy > max_sy {
                out.put_pixel(dx_u, dy_u, image::Rgba([0, 0, 0, 0]));
                continue;
            }

            let x0 = sx.floor() as u32;
            let y0 = sy.floor() as u32;
            let x1 = (x0 + 1).min(src_w - 1);
            let y1 = (y0 + 1).min(src_h - 1);

            let fx = sx - x0 as f64;
            let fy = sy - y0 as f64;

            let w00 = (1.0 - fx) * (1.0 - fy);
            let w10 = fx * (1.0 - fy);
            let w01 = (1.0 - fx) * fy;
            let w11 = fx * fy;

            let p00 = rgba.get_pixel(x0, y0).0;
            let p10 = rgba.get_pixel(x1, y0).0;
            let p01 = rgba.get_pixel(x0, y1).0;
            let p11 = rgba.get_pixel(x1, y1).0;

            let mut px = [0u8; 4];
            for c in 0..4 {
                let v = p00[c] as f64 * w00
                    + p10[c] as f64 * w10
                    + p01[c] as f64 * w01
                    + p11[c] as f64 * w11;
                px[c] = v.round().clamp(0.0, 255.0) as u8;
            }
            out.put_pixel(dx_u, dy_u, image::Rgba(px));
        }
    }

    out
}

/// デコード済み画像に対し、正規化クロップ・左右/上下反転・任意角度回転を一括適用する
///
/// 変更理由: ムードボード上の非破壊変換（クロップ → 反転 → 時計回り回転）を順序通りに適用し、
/// 90°/180°/270° は無劣化の高速回転、任意角度はバイリニア補間＋透過背景回転で処理するため。
///
/// @param img EXIF Orientation 適用済みの元画像 `image::DynamicImage`
/// @param crop 適用する正規化クロップ矩形（None または全体相当なら切り抜きを行わない）
/// @param flip_h 左右反転を適用するかどうか
/// @param flip_v 上下反転を適用するかどうか
/// @param rotation 時計回りの回転角度（度、オプション）
/// @return 変換後の `image::DynamicImage`（すべて無変換時は元画像をそのまま返却）
pub fn apply_image_transform(
    img: image::DynamicImage,
    crop: Option<&NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
    rotation: Option<f64>,
) -> image::DynamicImage {
    let out = apply_image_crop_and_flip(img, crop, flip_h, flip_v);
    let norm_deg = normalize_rotation_degrees(rotation);
    if norm_deg == 0.0 {
        out
    } else if (norm_deg - 90.0).abs() < ROTATION_EPSILON {
        out.rotate90()
    } else if (norm_deg - 180.0).abs() < ROTATION_EPSILON {
        out.rotate180()
    } else if (norm_deg - 270.0).abs() < ROTATION_EPSILON {
        out.rotate270()
    } else {
        let rgba = out.to_rgba8();
        image::DynamicImage::ImageRgba8(rotate_rgba_arbitrary(&rgba, norm_deg))
    }
}

/// 類似画像検索用に画像を指定長辺上限（1000px）へ縮小し JPEG（品質85）へエンコードする
///
/// 変更理由: 巨大画像のアップロードによるタイムアウトや転送失敗を防ぎつつ、
/// 類似画像検索の精度に十分な解像度・画質を保つため。
///
/// @param img EXIF Orientation 適用済みの `image::DynamicImage`
/// @return エンコード済み JPEG バイト列
/// @throws AppError JPEG エンコードに失敗した場合
pub fn encode_image_for_similar_search(img: image::DynamicImage) -> Result<Vec<u8>, AppError> {
    let resized = if img.width() > SIMILAR_SEARCH_MAX_EDGE_PX
        || img.height() > SIMILAR_SEARCH_MAX_EDGE_PX
    {
        img.thumbnail(SIMILAR_SEARCH_MAX_EDGE_PX, SIMILAR_SEARCH_MAX_EDGE_PX)
    } else {
        img
    };
    let rgb = resized.to_rgb8();
    let mut buf = Vec::new();
    {
        let mut encoder =
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, SIMILAR_SEARCH_JPEG_QUALITY);
        encoder
            .encode_image(&rgb)
            .map_err(|e| AppError::internal(format!("検索用JPEGエンコードに失敗: {}", e)))?;
    }
    Ok(buf)
}

/// ユニークな multipart/form-data バウンダリ文字列を生成する
pub(crate) fn generate_multipart_boundary() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = MULTIPART_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("----ImageMediaViewerBoundary{:x}{:x}", nanos, seq)
}

/// RFC 7578 準拠の multipart/form-data ボディバイト列を構築する
///
/// 変更理由: 外部 multipart クレートを増やさず（最小限の依存関係）、
/// Google Lens および Bing Visual Search の両フォーム送信を単一ロジックで構築するため。
///
/// @param boundary バウンダリ文字列
/// @param parts 送信パート一覧
/// @return 構築済み multipart リクエストボディ
pub(crate) fn build_multipart_form_data(
    boundary: &str,
    parts: &[MultipartPart<'_>],
) -> Vec<u8> {
    let mut body = Vec::new();
    for part in parts {
        body.extend_from_slice(b"--");
        body.extend_from_slice(boundary.as_bytes());
        body.extend_from_slice(b"\r\n");
        body.extend_from_slice(b"Content-Disposition: form-data; name=\"");
        body.extend_from_slice(part.name.as_bytes());
        body.extend_from_slice(b"\"");
        if let Some(filename) = part.filename {
            body.extend_from_slice(b"; filename=\"");
            body.extend_from_slice(filename.as_bytes());
            body.extend_from_slice(b"\"");
        }
        body.extend_from_slice(b"\r\n");
        if let Some(ct) = part.content_type {
            body.extend_from_slice(b"Content-Type: ");
            body.extend_from_slice(ct.as_bytes());
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"\r\n");
        body.extend_from_slice(part.data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"--\r\n");
    body
}

/// ログ出力用に URL のホスト＋パス概要のみを安全に抽出する（機密クエリを除去）
fn summarize_url_for_log(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "<empty>".to_string();
    }
    if let Ok(parsed) = url::Url::parse(trimmed) {
        let host = parsed.host_str().unwrap_or("<no-host>");
        return format!("{}://{}{}", parsed.scheme(), host, parsed.path());
    }
    // 相対パス等の場合はクエリ・フラグメント以降を除去して記録
    trimmed
        .split(['?', '#'])
        .next()
        .unwrap_or("<relative>")
        .to_string()
}

/// テキスト内から指定プレフィックスで始まる URL 候補文字列をすべて抽出するヘルパー
fn extract_url_candidates(text: &str, prefix: &str) -> Vec<String> {
    let mut results = Vec::new();
    let mut rest = text;
    while let Some(idx) = rest.find(prefix) {
        let candidate_slice = &rest[idx..];
        let end = candidate_slice
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '"' | '\'' | '<' | '>' | '\\' | '`' | ')' | ']' | '}' | ';')
            })
            .unwrap_or(candidate_slice.len());
        let cleaned = candidate_slice[..end].trim_end_matches(',');
        if !cleaned.is_empty() {
            results.push(cleaned.to_string());
        }
        let advance = idx + prefix.len().max(1);
        if advance >= rest.len() {
            break;
        }
        rest = &rest[advance..];
    }
    results
}

/// 同意画面・アカウントログイン画面・CAPTCHA 等、Google Lens の結果ではない除外 URL かを判定する
fn is_excluded_google_url(url_str: &str) -> bool {
    let lower = url_str.trim().to_ascii_lowercase();
    EXCLUDED_GOOGLE_URL_PATTERNS
        .iter()
        .any(|pattern| lower.contains(pattern))
}

/// Google 検索結果 URL に Lens 結果固有のクエリパラメータが含まれるか判定する
fn has_google_lens_result_query(parsed: &url::Url) -> bool {
    parsed.query_pairs().any(|(k, v)| {
        !v.is_empty() && GOOGLE_LENS_RESULT_QUERY_KEYS.contains(&k.as_ref())
    })
}

/// 相対 `/search?...` パスを適切な Google 検索ベースドメイン付き絶対 URL へ解決する
fn resolve_relative_google_search_url(rel: &str) -> String {
    let lower = rel.to_ascii_lowercase();
    // 新形式パラメータ（udm= / lns_mode=）を伴う場合は www.google.com を補完し、
    // 従来の p= 等のみの場合は lens.google.com へ補完して後方互換性を維持する
    if lower.contains("udm=") || lower.contains("lns_mode=") {
        format!("https://www.google.com{}", rel)
    } else {
        format!("https://lens.google.com{}", rel)
    }
}

/// 候補 URL が有効な Google Lens 検索結果ページ URL（旧形式または新形式）であるかを検証する
fn validate_google_lens_result_candidate(raw: &str, allow_bare_lens_search: bool) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if is_excluded_google_url(trimmed) {
        warn!(
            "Google Lens 応答から除外対象 URL（同意・認証・CAPTCHA）を検出しスキップしました: summary={}",
            summarize_url_for_log(trimmed)
        );
        return None;
    }

    let resolved = if trimmed.starts_with("/search?") {
        resolve_relative_google_search_url(trimmed)
    } else {
        trimmed.to_string()
    };

    let parsed = url::Url::parse(&resolved).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if parsed.path() != "/search" {
        return None;
    }

    let is_lens_host = host == "lens.google.com";
    let is_google_country_host = host.starts_with("www.google.") && host.len() > "www.google.".len();
    if !is_lens_host && !is_google_country_host {
        return None;
    }

    if is_lens_host && allow_bare_lens_search {
        return Some(resolved);
    }

    if has_google_lens_result_query(&parsed) {
        Some(resolved)
    } else {
        None
    }
}

/// Google Lens のアップロード応答（Location ヘッダまたは本文）から検索結果 URL を抽出する
///
/// 変更理由: 従来の `lens.google.com/search?...` 形式に加え、新形式 `www.google.<tld>/search?...`
/// （`vsrid=`, `udm=`, `lns_mode=`, `gsessionid=`, `p=` 等を含む）を確実に抽出し、
/// 同意・認証・CAPTCHA (`/sorry/`) リダイレクトを明示除外してログ可視化するため。
///
/// @param status HTTP ステータスコード
/// @param location Location レスポンスヘッダ値
/// @param body レスポンス本文テキスト
/// @return 抽出成功時は検索結果 URL
pub fn extract_google_lens_result_url(
    status: u16,
    location: Option<&str>,
    body: &str,
) -> Option<String> {
    if (300..400).contains(&status) {
        if let Some(loc) = location.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            if let Some(valid) = validate_google_lens_result_candidate(loc, true) {
                return Some(valid);
            }
        }
    }

    if !(200..400).contains(&status) || body.is_empty() {
        return None;
    }

    let normalized = body
        .replace("\\u0026", "&")
        .replace("\\x26", "&")
        .replace("\\u003d", "=")
        .replace("\\x3d", "=")
        .replace("\\u002f", "/")
        .replace("\\x2f", "/")
        .replace("\\/", "/")
        .replace("&amp;", "&");

    for prefix in [
        "https://lens.google.com/search?",
        "https://www.google.",
        "/search?",
    ] {
        for cand in extract_url_candidates(&normalized, prefix) {
            if let Some(valid) = validate_google_lens_result_candidate(&cand, false) {
                return Some(valid);
            }
        }
    }

    None
}

/// JSON 値内を再帰走査して Yandex の `cbir_id` を抽出するヘルパー
fn find_yandex_cbir_id(val: &serde_json::Value) -> Option<String> {
    match val {
        serde_json::Value::Object(map) => {
            if let Some(cbir) = map
                .get("cbir_id")
                .or_else(|| map.get("cbirId"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                return Some(cbir.to_string());
            }

            if let (Some(shard_val), Some(image_id)) = (
                map.get("image_shard"),
                map.get("image_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty()),
            ) {
                let shard_str = match shard_val {
                    serde_json::Value::Number(n) => n.to_string(),
                    serde_json::Value::String(s) => s.trim().to_string(),
                    _ => String::new(),
                };
                if !shard_str.is_empty() {
                    return Some(format!("{}/{}", shard_str, image_id));
                }
            }

            if let Some(url_str) = map.get("url").and_then(|v| v.as_str()) {
                if let Some(idx) = url_str.find("/get-images-cbir/") {
                    let tail = &url_str[idx + "/get-images-cbir/".len()..];
                    let mut segs = tail.split('/').filter(|s| !s.is_empty());
                    if let (Some(shard), Some(img_id)) = (segs.next(), segs.next()) {
                        return Some(format!("{}/{}", shard, img_id));
                    }
                }
            }

            for v in map.values() {
                if let Some(found) = find_yandex_cbir_id(v) {
                    return Some(found);
                }
            }
            None
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                if let Some(found) = find_yandex_cbir_id(v) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

/// Yandex Images の JSON レスポンスから検索結果 URL を生成する
///
/// @param body レスポンス JSON 文字列
/// @return 生成成功時は `https://yandex.com/images/search?rpt=imageview&cbir_id={cbir_id}`
pub fn extract_yandex_result_url(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let cbir_id = find_yandex_cbir_id(&json)?;
    let trimmed = cbir_id.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '&' || c == '#')
    {
        return None;
    }
    Some(format!(
        "https://yandex.com/images/search?rpt=imageview&cbir_id={}",
        trimmed
    ))
}

/// Bing Visual Search の 3xx 応答 Location ヘッダから検索結果 URL を抽出・補完する
///
/// @param status HTTP ステータスコード
/// @param location Location レスポンスヘッダ値
/// @return 補完済みの検索結果 URL
pub fn extract_bing_result_url(status: u16, location: Option<&str>) -> Option<String> {
    if !(300..400).contains(&status) {
        return None;
    }
    let loc = location?.trim();
    if loc.is_empty() {
        return None;
    }
    if loc.starts_with("http://") || loc.starts_with("https://") {
        Some(loc.to_string())
    } else if loc.starts_with("//") {
        Some(format!("https:{}", loc))
    } else if loc.starts_with('/') {
        Some(format!("https://www.bing.com{}", loc))
    } else {
        Some(format!("https://www.bing.com/{}", loc))
    }
}

/// ureq 2.10 を用いて類似画像検索エンドポイントへ同期 POST リクエストを送信する共通ヘルパー
///
/// 変更理由: ステータスコード・リダイレクト先概要・失敗理由を `app.log` へ詳細記録し、
/// かつブラウザ互換の `Accept` / `Accept-Language` / `Origin` / `Referer` ヘッダを付与するため。
///
/// @param url リクエスト先 URL
/// @param content_type Content-Type ヘッダ値
/// @param headers エンジン別 HTTP リクエストヘッダ設定
/// @param body 送信バイナリデータ
/// @param read_body レスポンス本文を読み取る必要があるか（Location のみで完結する場合は false）
/// @return 成功時は `Ok((status, location_header, body_text))`、通信・HTTPエラー時は診断用エラー文字列
fn post_similar_search_request(
    url: &str,
    content_type: &str,
    headers: &UploadRequestHeaders<'_>,
    body: &[u8],
    read_body: bool,
) -> Result<(u16, Option<String>, String), String> {
    let url_summary = summarize_url_for_log(url);
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
        .redirects(0)
        .build();

    let resp = match agent
        .post(url)
        .set("User-Agent", crate::commands::CHROME_USER_AGENT)
        .set("Content-Type", content_type)
        .set("Accept", headers.accept)
        .set("Accept-Language", headers.accept_language)
        .set("Origin", headers.origin)
        .set("Referer", headers.referer)
        .send_bytes(body)
    {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            if !(300..400).contains(&code) {
                let loc_summary = r
                    .header("Location")
                    .map(summarize_url_for_log)
                    .unwrap_or_else(|| "<none>".to_string());
                warn!(
                    "類似画像検索 HTTP ステータスエラー: target={}, status={}, location={}",
                    url_summary, code, loc_summary
                );
                return Err(format!("HTTPステータスエラー ({})", code));
            }
            r
        }
        Err(e) => {
            warn!(
                "類似画像検索 HTTP 通信エラー: target={}, err={}",
                url_summary, e
            );
            return Err(format!("HTTP通信エラー: {}", e));
        }
    };

    let status = resp.status();
    let location = resp.header("Location").map(|s| s.to_string());
    let loc_summary = location
        .as_deref()
        .map(summarize_url_for_log)
        .unwrap_or_else(|| "<none>".to_string());

    info!(
        "類似画像検索 HTTP 応答受信: target={}, status={}, location={}",
        url_summary, status, loc_summary
    );

    if !read_body {
        return Ok((status, location, String::new()));
    }

    let mut reader = resp.into_reader().take(MAX_HTTP_RESPONSE_BYTES);
    let mut raw = Vec::new();
    let _ = reader.read_to_end(&mut raw);
    let body_text = String::from_utf8_lossy(&raw).into_owned();
    Ok((status, location, body_text))
}

/// 指定エンジンへ JPEG バイト列を直接アップロードし、検索結果 URL または診断理由を返す
///
/// @param engine 対象検索エンジン種別
/// @param jpeg_bytes エンコード済み JPEG バイト列
/// @param locale アプリ現在の言語コード
/// @return 成功時は `Ok(検索結果URL)`、失敗時は診断メッセージ `Err(String)`
pub(crate) fn try_upload_similar_search(
    engine: SimilarSearchEngine,
    jpeg_bytes: &[u8],
    locale: &str,
) -> Result<String, String> {
    let accept_language = build_accept_language_header(locale);

    let result = match engine {
        SimilarSearchEngine::GoogleLens => {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let upload_url = format!("{}&st={}", GOOGLE_LENS_DIRECT_UPLOAD_BASE, now_ms);
            let boundary = generate_multipart_boundary();
            let body = build_multipart_form_data(
                &boundary,
                &[MultipartPart {
                    name: "encoded_image",
                    filename: Some("image.jpg"),
                    content_type: Some("image/jpeg"),
                    data: jpeg_bytes,
                }],
            );
            let content_type = format!("multipart/form-data; boundary={}", boundary);
            let headers = UploadRequestHeaders {
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                accept_language,
                origin: "https://www.google.com",
                referer: "https://www.google.com/",
            };
            let (status, location, resp_body) =
                post_similar_search_request(&upload_url, &content_type, &headers, &body, true)?;
            extract_google_lens_result_url(status, location.as_deref(), &resp_body).ok_or_else(
                || {
                    let loc_summary = location
                        .as_deref()
                        .map(summarize_url_for_log)
                        .unwrap_or_else(|| "<none>".to_string());
                    format!(
                        "Google Lens 応答から結果URLを抽出できませんでした (status={}, location={})",
                        status, loc_summary
                    )
                },
            )
        }
        SimilarSearchEngine::Yandex => {
            let headers = UploadRequestHeaders {
                accept: "application/json",
                accept_language,
                origin: "https://yandex.com",
                referer: "https://yandex.com/images/",
            };
            let (status, _location, resp_body) = post_similar_search_request(
                YANDEX_DIRECT_UPLOAD_URL,
                "image/jpeg",
                &headers,
                jpeg_bytes,
                true,
            )?;
            if !(200..300).contains(&status) {
                Err(format!("Yandex 予期しないステータス ({})", status))
            } else {
                extract_yandex_result_url(&resp_body).ok_or_else(|| {
                    "Yandex 応答 JSON から cbir_id を抽出できませんでした".to_string()
                })
            }
        }
        SimilarSearchEngine::Bing => {
            use base64::Engine;
            let b64 = base64::engine::general_purpose::STANDARD.encode(jpeg_bytes);
            let boundary = generate_multipart_boundary();
            let body = build_multipart_form_data(
                &boundary,
                &[MultipartPart {
                    name: "imageBin",
                    filename: None,
                    content_type: None,
                    data: b64.as_bytes(),
                }],
            );
            let content_type = format!("multipart/form-data; boundary={}", boundary);
            let headers = UploadRequestHeaders {
                accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                accept_language,
                origin: "https://www.bing.com",
                referer: "https://www.bing.com/visualsearch",
            };
            let (status, location, _resp_body) = post_similar_search_request(
                BING_DIRECT_UPLOAD_URL,
                &content_type,
                &headers,
                &body,
                false,
            )?;
            extract_bing_result_url(status, location.as_deref()).ok_or_else(|| {
                format!(
                    "Bing 応答から結果URLを抽出できませんでした (status={})",
                    status
                )
            })
        }
        SimilarSearchEngine::SauceNao => {
            // SauceNAO はリダイレクト先 GET URL ではなく POST 応答本文自体が検索結果ページとなるため直接URL抽出非対応
            Err("SauceNAO は直接結果URL抽出に非対応のため一時HTMLフォームまたは貼り付けへ移行します".to_string())
        }
    };

    match &result {
        Ok(url) => {
            info!(
                "類似画像検索の直接アップロードに成功しました: engine={:?}, result={}",
                engine,
                summarize_url_for_log(url)
            );
        }
        Err(reason) => {
            warn!(
                "類似画像検索の直接アップロードに失敗しました: engine={:?}, reason={}",
                engine, reason
            );
        }
    }
    result
}

/// 類似画像検索の統合実行エントリポイント
///
/// 変更理由:
/// - デスクトップ環境では、ブラウザのCookie・同意状態・セッションをそのまま利用できる
///   「一時HTML自動POSTフォーム + 既定ブラウザ直接起動」（Google Lens / Bing / SauceNAO）を最優先し、
///   Yandex およびフォーム失敗時は強化版 `ureq` 直接 POST、全滅時は診断理由付きで `fallback` を返す。
/// - Android 環境では、Google Lens 選択時に HTTP 待機をスキップして即座にネイティブ共有インテントを起動し、
///   Yandex / Bing は強化版直接 POST 試行後に失敗時は共有インテントへフォールバックする。
/// - ムードボード上の非破壊クロップ・左右/上下反転が指定された場合は、ディスク保存なしで
///   オンザフライ切り抜き・反転を適用してから検索用 JPEG へエンコードする。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param id 対象画像ID
/// @param engine_id 検索エンジン識別子（"google_lens", "yandex", "bing", "saucenao" 等）
/// @param paste_url フォールバックやエンジン判定に使用する検索ページ URL（オプション）
/// @param engine_name UI 表示用の検索エンジン名（オプション）
/// @param locale アプリ現在のロケールコード（オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか
/// @param flip_v 上下反転を行うかどうか
/// @return 実行結果と診断情報を含む `SimilarSearchUploadResult`
/// @throws AppError 対象画像が存在しない場合やデコード・JPEG化・Android共有起動に失敗した場合
pub async fn execute_similar_search_upload(
    app: AppHandle,
    state: Arc<AppState>,
    id: i64,
    engine_id: String,
    paste_url: Option<String>,
    engine_name: Option<String>,
    locale: Option<String>,
    crop: Option<NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
) -> Result<SimilarSearchUploadResult, AppError> {
    execute_similar_search_upload_with_transform(
        app,
        state,
        id,
        engine_id,
        paste_url,
        engine_name,
        locale,
        crop,
        flip_h,
        flip_v,
        None,
    )
    .await
}

/// 類似画像検索アップロード処理の回転対応本体
///
/// 変更理由: 既存の `execute_similar_search_upload` の引数互換を維持しつつ、
/// ムードボードの任意角度回転指定（`rotation`）を受け取って `apply_image_transform` で
/// オンザフライ変換してから検索用 JPEG へエンコードできるようにするため。
///
/// @param app Tauri AppHandle
/// @param state アプリケーション共有状態
/// @param id 対象画像ID
/// @param engine_id 検索エンジン識別子（"google_lens", "yandex", "bing", "saucenao" 等）
/// @param paste_url フォールバックやエンジン判定に使用する検索ページ URL（オプション）
/// @param engine_name UI 表示用の検索エンジン名（オプション）
/// @param locale アプリ現在のロケールコード（オプション）
/// @param crop 適用する正規化クロップ矩形（オプション）
/// @param flip_h 左右反転を行うかどうか
/// @param flip_v 上下反転を行うかどうか
/// @param rotation 時計回り回転角度（度、オプション）
/// @return 実行結果と診断情報を含む `SimilarSearchUploadResult`
/// @throws AppError 対象画像が存在しない場合やデコード・JPEG化・Android共有起動に失敗した場合
pub async fn execute_similar_search_upload_with_transform(
    #[allow(unused_variables)] app: AppHandle,
    state: Arc<AppState>,
    id: i64,
    engine_id: String,
    paste_url: Option<String>,
    engine_name: Option<String>,
    locale: Option<String>,
    crop: Option<NormalizedCropRect>,
    flip_h: bool,
    flip_v: bool,
    rotation: Option<f64>,
) -> Result<SimilarSearchUploadResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        // 1. DB から対象画像パス・Orientation を取得してデコード・正立化
        let src = {
            let conn = state.db.reader()?;
            crate::db::repo::get_thumb_source(&conn, id)?
                .ok_or_else(|| AppError::not_found("指定された画像が見つかりません"))?
        };
        let resolved_path = PathBuf::from(&src.file_path);
        let dyn_img = crate::commands::load_oriented_dynamic_image(
            &state,
            &resolved_path,
            &src.file_path,
            src.orientation as i32,
        )?;
        let transformed_img =
            apply_image_transform(dyn_img, crop.as_ref(), flip_h, flip_v, rotation);

        // 2. 長辺1000px上限へ縮小し品質85のJPEGバイト列を生成
        let jpeg_bytes = encode_image_for_similar_search(transformed_img)?;

        // 3. エンジン・表示名・ロケールを確定
        let detected = detect_similar_search_engine(&engine_id, paste_url.as_deref());
        let resolved_locale = locale
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| crate::settings::load_settings(&state.data_dir).locale);
        let display_name = engine_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                detected
                    .map(|e| default_engine_display_name(e).to_string())
                    .unwrap_or_else(|| engine_id.clone())
            });

        // 4. プラットフォーム別の検索実行フロー
        #[cfg(target_os = "android")]
        {
            // Android: Google Lens 指定時は HTTP 待機をスキップして即座にネイティブ共有インテントを起動
            if detected == Some(SimilarSearchEngine::GoogleLens) {
                return launch_android_native_share(&app, &state, &engine_id, &jpeg_bytes, None);
            }

            // Yandex / Bing は強化版直接アップロードを優先し、失敗時のみ共有インテントへフォールバック
            let mut prior_diagnostic: Option<String> = None;
            if let Some(engine) = detected {
                if matches!(
                    engine,
                    SimilarSearchEngine::Yandex | SimilarSearchEngine::Bing
                ) {
                    match try_upload_similar_search(engine, &jpeg_bytes, &resolved_locale) {
                        Ok(result_url) => {
                            return Ok(SimilarSearchUploadResult {
                                result_url: Some(result_url),
                                shared_natively: false,
                                opened_via_form: false,
                                method: "direct_upload".to_string(),
                                diagnostic: None,
                            });
                        }
                        Err(reason) => {
                            prior_diagnostic = Some(reason);
                        }
                    }
                }
            }

            launch_android_native_share(&app, &state, &engine_id, &jpeg_bytes, prior_diagnostic)
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let mut diagnostics: Vec<String> = Vec::new();

            if let Some(engine) = detected {
                // ステップ1: 一時 HTML 自動 POST フォーム対応エンジン（Google Lens / Bing / SauceNAO）
                if let Some(spec) = browser_form_spec(engine) {
                    let fallback_url = paste_url.as_deref().unwrap_or(spec.default_paste_url);
                    let html = build_auto_submit_html(
                        &spec,
                        &jpeg_bytes,
                        &display_name,
                        fallback_url,
                        &resolved_locale,
                    );
                    match save_search_form_html(&state.cache_dir, &html)
                        .and_then(|html_path| open_local_html_in_default_browser(&app, &html_path))
                    {
                        Ok(()) => {
                            return Ok(SimilarSearchUploadResult {
                                result_url: None,
                                shared_natively: false,
                                opened_via_form: true,
                                method: "browser_form".to_string(),
                                diagnostic: None,
                            });
                        }
                        Err(err) => {
                            let reason = format!("browser_form 起動失敗: {}", err.message);
                            warn!(
                                "一時HTML自動POSTフォーム経由のブラウザ起動に失敗したため直接POSTへ移行します: engine_id={}, err={}",
                                engine_id, err.message
                            );
                            diagnostics.push(reason);
                        }
                    }
                }

                // ステップ2: 直接 POST アップロード（Yandex、またはステップ1失敗時）
                match try_upload_similar_search(engine, &jpeg_bytes, &resolved_locale) {
                    Ok(result_url) => {
                        return Ok(SimilarSearchUploadResult {
                            result_url: Some(result_url),
                            shared_natively: false,
                            opened_via_form: false,
                            method: "direct_upload".to_string(),
                            diagnostic: None,
                        });
                    }
                    Err(reason) => {
                        diagnostics.push(reason);
                    }
                }
            } else {
                diagnostics.push(format!("直接アップロード未対応のエンジンです: {}", engine_id));
            }

            // ステップ3: フォールバック（クリップボード貼り付け誘導）
            let combined_reason = diagnostics.join(" / ");
            warn!(
                "類似画像検索はクリップボード貼り付けフォールバックへ移行します: engine_id={}, diagnostic={}",
                engine_id, combined_reason
            );
            Ok(SimilarSearchUploadResult {
                result_url: None,
                shared_natively: false,
                opened_via_form: false,
                method: "fallback".to_string(),
                diagnostic: Some(combined_reason),
            })
        }

        #[cfg(target_os = "ios")]
        {
            let mut diagnostics: Vec<String> = Vec::new();
            if let Some(engine) = detected {
                match try_upload_similar_search(engine, &jpeg_bytes, &resolved_locale) {
                    Ok(result_url) => {
                        return Ok(SimilarSearchUploadResult {
                            result_url: Some(result_url),
                            shared_natively: false,
                            opened_via_form: false,
                            method: "direct_upload".to_string(),
                            diagnostic: None,
                        });
                    }
                    Err(reason) => diagnostics.push(reason),
                }
            }
            Ok(SimilarSearchUploadResult {
                result_url: None,
                shared_natively: false,
                opened_via_form: false,
                method: "fallback".to_string(),
                diagnostic: if diagnostics.is_empty() {
                    None
                } else {
                    Some(diagnostics.join(" / "))
                },
            })
        }
    })
    .await
    .map_err(|e| AppError::internal(format!("スレッド実行エラー: {}", e)))?
}

/// Android 環境向けに共有用一時 JPEG を書き出して `shareImageForSearch` を起動する共通ヘルパー
#[cfg(target_os = "android")]
fn launch_android_native_share(
    app: &AppHandle,
    state: &AppState,
    engine_id: &str,
    jpeg_bytes: &[u8],
    diagnostic: Option<String>,
) -> Result<SimilarSearchUploadResult, AppError> {
    let share_dir = crate::commands::resolve_share_cache_dir(Some(app), Some(&state.cache_dir))?;
    let temp_jpg = share_dir.join("search_share.jpg");
    std::fs::write(&temp_jpg, jpeg_bytes)
        .map_err(|e| AppError::io(format!("検索共有用JPEGの保存に失敗: {}", e)))?;
    let temp_jpg_str = temp_jpg.to_string_lossy().into_owned();
    crate::android_native::share_image_for_search(app, &temp_jpg_str, Some(engine_id))?;
    Ok(SimilarSearchUploadResult {
        result_url: None,
        shared_natively: true,
        opened_via_form: false,
        method: "android_share".to_string(),
        diagnostic,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_multipart_form_data_rfc7578_structure() {
        let body = build_multipart_form_data(
            "TEST_BOUNDARY_123",
            &[
                MultipartPart {
                    name: "encoded_image",
                    filename: Some("image.jpg"),
                    content_type: Some("image/jpeg"),
                    data: &[0xFF, 0xD8, 0xFF, 0xD9],
                },
                MultipartPart {
                    name: "imageBin",
                    filename: None,
                    content_type: None,
                    data: b"AQID",
                },
            ],
        );

        let expected: Vec<u8> = [
            b"--TEST_BOUNDARY_123\r\n".as_slice(),
            b"Content-Disposition: form-data; name=\"encoded_image\"; filename=\"image.jpg\"\r\n",
            b"Content-Type: image/jpeg\r\n\r\n",
            &[0xFF, 0xD8, 0xFF, 0xD9],
            b"\r\n--TEST_BOUNDARY_123\r\n",
            b"Content-Disposition: form-data; name=\"imageBin\"\r\n\r\n",
            b"AQID",
            b"\r\n--TEST_BOUNDARY_123--\r\n",
        ]
        .concat();

        assert_eq!(body, expected);
    }

    #[test]
    fn test_detect_similar_search_engine_variants() {
        assert_eq!(
            detect_similar_search_engine("google_lens", None),
            Some(SimilarSearchEngine::GoogleLens)
        );
        assert_eq!(
            detect_similar_search_engine("custom", Some("https://lens.google.com/upload")),
            Some(SimilarSearchEngine::GoogleLens)
        );
        assert_eq!(
            detect_similar_search_engine("custom", Some("https://www.google.co.jp/imghp")),
            Some(SimilarSearchEngine::GoogleLens)
        );
        assert_eq!(
            detect_similar_search_engine("yandex", None),
            Some(SimilarSearchEngine::Yandex)
        );
        assert_eq!(
            detect_similar_search_engine("custom", Some("https://yandex.ru/images/")),
            Some(SimilarSearchEngine::Yandex)
        );
        assert_eq!(
            detect_similar_search_engine("bing", None),
            Some(SimilarSearchEngine::Bing)
        );
        assert_eq!(
            detect_similar_search_engine("custom", Some("https://www.bing.com/visualsearch")),
            Some(SimilarSearchEngine::Bing)
        );
        assert_eq!(
            detect_similar_search_engine("saucenao", None),
            Some(SimilarSearchEngine::SauceNao)
        );
        assert_eq!(
            detect_similar_search_engine("custom", Some("https://saucenao.com/")),
            Some(SimilarSearchEngine::SauceNao)
        );
        assert_eq!(
            detect_similar_search_engine("ascii2d", Some("https://ascii2d.net/")),
            None
        );
    }

    #[test]
    fn test_browser_form_spec_table() {
        let lens = browser_form_spec(SimilarSearchEngine::GoogleLens).expect("GoogleLens 仕様あり");
        assert_eq!(lens.action_base_url, "https://lens.google.com/v3/upload?re=df&ep=gisb");
        assert!(lens.append_locale_param);
        assert!(lens.append_timestamp_param);
        assert_eq!(
            lens.payload,
            BrowserFormPayloadKind::BinaryFileField {
                field_name: "encoded_image",
                filename: "image.jpg",
                mime_type: "image/jpeg",
            }
        );

        let bing = browser_form_spec(SimilarSearchEngine::Bing).expect("Bing 仕様あり");
        assert_eq!(
            bing.action_base_url,
            "https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP"
        );
        assert!(!bing.append_locale_param);
        assert!(!bing.append_timestamp_param);
        assert_eq!(
            bing.payload,
            BrowserFormPayloadKind::Base64HiddenField {
                field_name: "imageBin",
            }
        );

        let saucenao = browser_form_spec(SimilarSearchEngine::SauceNao).expect("SauceNAO 仕様あり");
        assert_eq!(saucenao.action_base_url, "https://saucenao.com/search.php");
        assert_eq!(
            saucenao.payload,
            BrowserFormPayloadKind::BinaryFileField {
                field_name: "file",
                filename: "image.jpg",
                mime_type: "image/jpeg",
            }
        );

        assert_eq!(browser_form_spec(SimilarSearchEngine::Yandex), None);
    }

    #[test]
    fn test_build_auto_submit_html_google_lens_bing_saucenao() {
        let jpeg_sample = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];

        // Google Lens (ja)
        let lens_spec = browser_form_spec(SimilarSearchEngine::GoogleLens).unwrap();
        let lens_html = build_auto_submit_html(
            &lens_spec,
            &jpeg_sample,
            "Google Lens",
            "https://www.google.com/?olud",
            "ja",
        );
        assert!(lens_html.contains(r#"<meta charset="utf-8">"#));
        assert!(lens_html.contains(r#"<meta name="viewport" content="width=device-width,initial-scale=1">"#));
        assert!(lens_html.contains(r#"<meta name="referrer" content="no-referrer">"#));
        assert!(lens_html.contains("https://lens.google.com/v3/upload?re=df&amp;ep=gisb&amp;hl=ja"));
        assert!(lens_html.contains(r#"name="encoded_image""#));
        assert!(lens_html.contains("new DataTransfer()"));
        assert!(lens_html.contains("new File("));
        assert!(lens_html.contains("appendTimestamp = true"));
        assert!(lens_html.contains(r#"getEntriesByType("navigation")[0]?.type"#));
        assert!(lens_html.contains("back_forward"));
        assert!(lens_html.contains("pageshow"));
        assert!(lens_html.contains("ev.persisted"));
        assert!(lens_html.contains("<noscript>"));
        assert!(lens_html.contains("再検索する"));
        assert!(lens_html.contains("検索ページを開く"));

        // Google Lens (zh -> hl=zh-CN)
        let lens_zh = build_auto_submit_html(
            &lens_spec,
            &jpeg_sample,
            "Google Lens",
            "https://www.google.com/?olud",
            "zh",
        );
        assert!(lens_zh.contains("hl=zh-CN"));

        // Bing (Base64 hidden input)
        let bing_spec = browser_form_spec(SimilarSearchEngine::Bing).unwrap();
        let bing_html = build_auto_submit_html(
            &bing_spec,
            &jpeg_sample,
            "Bing Visual Search",
            "https://www.bing.com/visualsearch",
            "en",
        );
        assert!(bing_html.contains(r#"type="hidden" name="imageBin""#));
        assert!(bing_html.contains("appendTimestamp = false"));
        assert!(bing_html.contains("isBinaryFile = false"));
        assert!(bing_html.contains("Search Again"));

        // SauceNAO (file binary input)
        let sn_spec = browser_form_spec(SimilarSearchEngine::SauceNao).unwrap();
        let sn_html = build_auto_submit_html(
            &sn_spec,
            &jpeg_sample,
            "SauceNAO",
            "https://saucenao.com/",
            "ja",
        );
        assert!(sn_html.contains(r#"action="https://saucenao.com/search.php""#));
        assert!(sn_html.contains(r#"type="file" name="file""#));
        assert!(sn_html.contains("isBinaryFile = true"));
    }

    #[test]
    fn test_build_auto_submit_html_xss_and_invalid_paste_url() {
        let sn_spec = browser_form_spec(SimilarSearchEngine::SauceNao).unwrap();
        let malicious_name = "Evil</script><img src=x onerror=alert(1)>\u{2028}\u{2029}";
        let malicious_url = "javascript:alert(document.cookie)";

        let html = build_auto_submit_html(
            &sn_spec,
            &[0xFF, 0xD8, 0xFF, 0xD9],
            malicious_name,
            malicious_url,
            "ja",
        );

        // </script> がそのまま生出力されてスクリプトタグが破壊されないこと
        assert!(!html.contains("Evil</script>"));
        assert!(html.contains(r"Evil<\/script>"));
        assert_eq!(
            html.to_ascii_lowercase().matches("</script>").count(),
            1,
            "本来の終端 </script> 以外のスクリプト終了タグが含まれてはならない"
        );
        // HTML 領域（<script> より前）でタグがエスケープされていること
        let (html_part, _script_part) = html
            .split_once("<script>")
            .expect("<script> タグが見つかりません");
        assert!(!html_part.contains("<img src=x"));
        assert!(html_part.contains("&lt;img src=x onerror=alert(1)&gt;"));
        // Unicode 行区切り文字がリテラルとして埋め込まれないこと
        assert!(!html.contains('\u{2028}'));
        assert!(!html.contains('\u{2029}'));
        // javascript: スキームが拒否され既定 URL へフォールバックすること
        assert!(!html.contains("javascript:alert"));
        assert!(html.contains(r#"href="https://saucenao.com/""#));

        // 制御文字・空文字の paste_url も既定 URL へフォールバックすること
        let html_empty = build_auto_submit_html(&sn_spec, &[0xFF, 0xD8], "SauceNAO", "   ", "en");
        assert!(html_empty.contains(r#"href="https://saucenao.com/""#));
    }

    #[test]
    fn test_save_and_cleanup_expired_search_forms_with_ttl() {
        let temp = tempfile::tempdir().expect("一時ディレクトリの作成に失敗");
        let cache_dir = temp.path();

        let fresh_path = save_search_form_html(cache_dir, "<html>fresh</html>")
            .expect("新規一時HTML保存失敗");
        assert!(fresh_path.is_file());
        assert_eq!(
            fresh_path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()),
            Some(SEARCH_FORMS_SUBDIR)
        );
        let fresh_name = fresh_path.file_name().unwrap().to_string_lossy();
        assert!(fresh_name.starts_with("search_"));
        assert!(fresh_name.ends_with(".html"));

        // 古い更新時刻を持つ期限切れファイルと、無関係なファイルを作成
        let expired_path = cache_dir
            .join(SEARCH_FORMS_SUBDIR)
            .join("search_1000_99.html");
        std::fs::write(&expired_path, b"<html>expired</html>").unwrap();
        let old_time = SystemTime::now() - Duration::from_secs(1200);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&expired_path)
            .unwrap()
            .set_modified(old_time)
            .expect("古い更新時刻の設定に失敗");

        let unrelated_path = cache_dir
            .join(SEARCH_FORMS_SUBDIR)
            .join("keep_me.html");
        std::fs::write(&unrelated_path, b"<html>keep</html>").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&unrelated_path)
            .unwrap()
            .set_modified(old_time)
            .expect("無関係ファイルの時刻設定に失敗");

        cleanup_expired_search_forms_with_ttl(cache_dir, Duration::from_secs(600));

        assert!(!expired_path.exists(), "600秒超過の一時検索HTMLが削除されること");
        assert!(fresh_path.exists(), "新しい一時検索HTMLは保持されること");
        assert!(unrelated_path.exists(), "search_*.html 以外のファイルは削除されないこと");
    }

    #[test]
    fn test_path_to_file_url_japanese_and_spaces() {
        let temp = tempfile::tempdir().expect("一時ディレクトリの作成に失敗");
        let jp_dir = temp.path().join("日本語 ユーザー").join("imv_search_forms");
        std::fs::create_dir_all(&jp_dir).unwrap();
        let html_file = jp_dir.join("search_12345_0.html");
        std::fs::write(&html_file, b"<html>ok</html>").unwrap();

        let file_url = path_to_file_url(&html_file).expect("file:// URL 変換に失敗");
        assert_eq!(file_url.scheme(), "file");
        let url_str = file_url.as_str();
        assert!(url_str.starts_with("file:///"));
        assert!(url_str.contains("%E6%97%A5%E6%9C%AC%E8%AA%9E%20%E3%83%A6%E3%83%BC%E3%82%B6%E3%83%BC"));

        let round_trip = file_url.to_file_path().expect("file:// URL の逆変換に失敗");
        assert_eq!(round_trip, html_file);
    }

    #[test]
    fn test_windows_browser_executable_filtering() {
        let temp = tempfile::tempdir().expect("一時ディレクトリの作成に失敗");

        // 汎用ホスト実行ファイル名は実在しても拒否されること
        for host_name in [
            "rundll32.exe",
            "explorer.exe",
            "cmd.exe",
            "powershell.exe",
            "pwsh.exe",
            "mshta.exe",
        ] {
            let fake_host = temp.path().join(host_name);
            std::fs::write(&fake_host, b"dummy").unwrap();
            assert_eq!(
                validate_windows_browser_executable(&fake_host.to_string_lossy()),
                None,
                "汎用ホスト {} が誤って許可された",
                host_name
            );
        }

        // 通常のブラウザ実行ファイル名（引用符付き含む）は実在すれば許可されること
        let fake_browser = temp.path().join("chrome.exe");
        std::fs::write(&fake_browser, b"dummy").unwrap();
        let quoted = format!("\"{}\"", fake_browser.to_string_lossy());
        assert_eq!(
            validate_windows_browser_executable(&quoted),
            Some(fake_browser.clone())
        );

        // 存在しないパスは拒否されること
        let missing = temp.path().join("missing_browser.exe");
        assert_eq!(
            validate_windows_browser_executable(&missing.to_string_lossy()),
            None
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_resolve_windows_default_https_browser_safe_check() {
        if let Some(browser_path) = resolve_windows_default_https_browser() {
            assert!(browser_path.is_file());
            let name = browser_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            assert!(!is_disallowed_windows_host_exe(&name));
        }
    }

    #[test]
    fn test_extract_google_lens_result_url_location_and_body() {
        // 旧形式 3xx Location 絶対URL
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://lens.google.com/search?ep=subb&re=df&p=AbrfA8test"),
                "",
            ),
            Some("https://lens.google.com/search?ep=subb&re=df&p=AbrfA8test".to_string())
        );

        // 新形式 3xx Location 絶対URL（www.google.com / 各国ドメイン）
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://www.google.com/search?vsrid=NewToken123&udm=26"),
                "",
            ),
            Some("https://www.google.com/search?vsrid=NewToken123&udm=26".to_string())
        );
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://www.google.co.jp/search?lns_mode=un&gsessionid=Sess99"),
                "",
            ),
            Some("https://www.google.co.jp/search?lns_mode=un&gsessionid=Sess99".to_string())
        );

        // 3xx Location 相対URL（旧形式および新形式）
        assert_eq!(
            extract_google_lens_result_url(303, Some("/search?p=RelToken123"), ""),
            Some("https://lens.google.com/search?p=RelToken123".to_string())
        );
        assert_eq!(
            extract_google_lens_result_url(302, Some("/search?vsrid=RelNew&udm=26"), ""),
            Some("https://www.google.com/search?vsrid=RelNew&udm=26".to_string())
        );

        // 同意画面・認証画面・CAPTCHA は除外
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://consent.google.com/m?continue=https://lens.google.com/search?p=X"),
                "",
            ),
            None
        );
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://accounts.google.com/ServiceLogin?continue=https://www.google.com/search?vsrid=X"),
                "",
            ),
            None
        );
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://www.google.com/sorry/index?continue=https://www.google.com/search?vsrid=X"),
                "",
            ),
            None
        );

        // Lens パラメータのない通常 Google 検索は除外
        assert_eq!(
            extract_google_lens_result_url(
                302,
                Some("https://www.google.com/search?q=cats"),
                "",
            ),
            None
        );

        // 200 本文のエスケープ済み URL（旧形式および新形式）
        let html_legacy = r#"<script>var u="https:\/\/lens.google.com\/search?ep\u003dsubb\u0026p\u003dBodyToken99";</script>"#;
        assert_eq!(
            extract_google_lens_result_url(200, None, html_legacy),
            Some("https://lens.google.com/search?ep=subb&p=BodyToken99".to_string())
        );

        let html_new = r#"<meta http-equiv="refresh" content="0;url=https://www.google.com/search?vsrid=BodyNew77&amp;udm=26">"#;
        assert_eq!(
            extract_google_lens_result_url(200, None, html_new),
            Some("https://www.google.com/search?vsrid=BodyNew77&udm=26".to_string())
        );

        // 本文内に /sorry/ と有効 URL が混在していても除外対象をスキップして有効 URL を抽出すること
        let html_mixed = r#"<a href="https://www.google.com/sorry/index">cap</a><script>location="https:\/\/www.google.de\/search?vsrid\u003dMixedOk\u0026udm\u003d26";</script>"#;
        assert_eq!(
            extract_google_lens_result_url(200, None, html_mixed),
            Some("https://www.google.de/search?vsrid=MixedOk&udm=26".to_string())
        );

        // 4xx/5xx エラー時は抽出しない
        assert_eq!(
            extract_google_lens_result_url(
                429,
                None,
                "https://www.google.com/search?vsrid=ShouldIgnore&udm=26",
            ),
            None
        );
    }

    #[test]
    fn test_extract_yandex_result_url_json_formats() {
        // cbir_id 直接返却
        assert_eq!(
            extract_yandex_result_url(r#"{"cbir_id":"123456/abcdef01"}"#),
            Some("https://yandex.com/images/search?rpt=imageview&cbir_id=123456/abcdef01".to_string())
        );

        // image_shard + image_id ペア
        assert_eq!(
            extract_yandex_result_url(r#"{"image_shard":987654,"image_id":"xyz999"}"#),
            Some("https://yandex.com/images/search?rpt=imageview&cbir_id=987654/xyz999".to_string())
        );

        // ネスト JSON / url 内の get-images-cbir
        assert_eq!(
            extract_yandex_result_url(
                r#"{"data":{"url":"https://avatars.mds.yandex.net/get-images-cbir/555/hash777/preview"}}"#
            ),
            Some("https://yandex.com/images/search?rpt=imageview&cbir_id=555/hash777".to_string())
        );

        // 不正JSON・ID欠損
        assert_eq!(extract_yandex_result_url("not json"), None);
        assert_eq!(extract_yandex_result_url(r#"{"cbir_id":"  "}"#), None);
    }

    #[test]
    fn test_extract_bing_result_url_location_resolution() {
        assert_eq!(
            extract_bing_result_url(302, Some("https://www.bing.com/images/search?view=detailv2&id=1")),
            Some("https://www.bing.com/images/search?view=detailv2&id=1".to_string())
        );
        assert_eq!(
            extract_bing_result_url(302, Some("/images/search?view=detailv2&insightsToken=abc")),
            Some("https://www.bing.com/images/search?view=detailv2&insightsToken=abc".to_string())
        );
        assert_eq!(
            extract_bing_result_url(302, Some("//www.bing.com/images/search?id=2")),
            Some("https://www.bing.com/images/search?id=2".to_string())
        );
        assert_eq!(extract_bing_result_url(200, Some("/images/search")), None);
        assert_eq!(extract_bing_result_url(302, Some("   ")), None);
    }

    #[test]
    fn test_encode_image_for_similar_search_resize_and_jpeg() {
        // 長辺 1000px 超は長辺 1000px 以内に縮小されること
        let large = image::DynamicImage::ImageRgb8(image::RgbImage::new(2000, 1000));
        let large_jpeg = encode_image_for_similar_search(large).expect("大画像JPEGエンコード失敗");
        assert!(large_jpeg.starts_with(&[0xFF, 0xD8]));
        let decoded_large = image::load_from_memory(&large_jpeg).expect("JPEGデコード失敗");
        assert_eq!(decoded_large.width(), 1000);
        assert_eq!(decoded_large.height(), 500);

        // 長辺 1000px 以下は元サイズを維持すること
        let small = image::DynamicImage::ImageRgba8(image::RgbaImage::new(320, 240));
        let small_jpeg = encode_image_for_similar_search(small).expect("小画像JPEGエンコード失敗");
        let decoded_small = image::load_from_memory(&small_jpeg).expect("JPEGデコード失敗");
        assert_eq!(decoded_small.width(), 320);
        assert_eq!(decoded_small.height(), 240);
    }

    #[test]
    fn test_similar_search_upload_result_camel_case_serialization() {
        let form_res = SimilarSearchUploadResult {
            result_url: None,
            shared_natively: false,
            opened_via_form: true,
            method: "browser_form".to_string(),
            diagnostic: None,
        };
        let json = serde_json::to_value(&form_res).expect("シリアライズ失敗");
        assert_eq!(
            json,
            serde_json::json!({
                "resultUrl": null,
                "sharedNatively": false,
                "openedViaForm": true,
                "method": "browser_form",
                "diagnostic": null
            })
        );

        let fallback_res = SimilarSearchUploadResult {
            result_url: None,
            shared_natively: false,
            opened_via_form: false,
            method: "fallback".to_string(),
            diagnostic: Some("HTTPステータスエラー (429)".to_string()),
        };
        let fallback_json = serde_json::to_value(&fallback_res).expect("シリアライズ失敗");
        assert_eq!(
            fallback_json,
            serde_json::json!({
                "resultUrl": null,
                "sharedNatively": false,
                "openedViaForm": false,
                "method": "fallback",
                "diagnostic": "HTTPステータスエラー (429)"
            })
        );
    }

    #[test]
    fn test_is_effective_crop_boundaries_and_invalid_inputs() {
        // 全体指定および微小誤差はクロップ無効とみなされること
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0005,
            y: 0.0005,
            w: 0.9995,
            h: 0.9995,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.001,
            y: 0.001,
            w: 0.999,
            h: 0.999,
        }));

        // x / y / w / h のいずれかが有効な切り抜きを示せば true
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 0.05,
            y: 0.0,
            w: 0.95,
            h: 1.0,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.05,
            w: 1.0,
            h: 0.95,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 0.5,
        }));

        // 非有限値（NaN / Infinity）および w<=0 / h<=0 は安全フォールバックすること
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: f64::NAN,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: f64::INFINITY,
            w: 1.0,
            h: 1.0,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: f64::NAN,
            h: 1.0,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 0.0,
            h: 1.0,
        }));
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: -0.2,
        }));

        // 負値・超過範囲の安全クランプ検証
        assert!(!is_effective_crop(&NormalizedCropRect {
            x: -0.2,
            y: -0.3,
            w: 1.5,
            h: 1.5,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: -0.1,
            y: 0.0,
            w: 0.5,
            h: 1.0,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 0.5,
            y: 0.0,
            w: 0.9,
            h: 1.0,
        }));
        assert!(is_effective_crop(&NormalizedCropRect {
            x: 1.5,
            y: 1.5,
            w: 0.5,
            h: 0.5,
        }));
    }

    #[test]
    fn test_apply_image_crop_and_flip_quadrants_and_clamping() {
        use image::GenericImageView;

        // 4象限で色相が異なり、各象限内の4ピクセルも互いに識別可能な 4x4 テスト画像を生成
        let mut buf = image::RgbImage::new(4, 4);
        for y in 0..4u32 {
            for x in 0..4u32 {
                let rgb = match (x < 2, y < 2) {
                    // 左上: 赤系
                    (true, true) => image::Rgb([200 + (x * 20) as u8, (y * 40) as u8, 0]),
                    // 右上: 緑系
                    (false, true) => {
                        image::Rgb([0, 200 + ((x - 2) * 20) as u8, (y * 40) as u8])
                    }
                    // 左下: 青系
                    (true, false) => {
                        image::Rgb([(x * 20) as u8, 0, 200 + ((y - 2) * 40) as u8])
                    }
                    // 右下: 黄系
                    (false, false) => image::Rgb([
                        200 + ((x - 2) * 20) as u8,
                        200 + ((y - 2) * 40) as u8,
                        0,
                    ]),
                };
                buf.put_pixel(x, y, rgb);
            }
        }
        let base_img = image::DynamicImage::ImageRgb8(buf);

        // 1. 無変換（None および全体指定）はそのまま元画像を返すこと
        let noop_none = apply_image_crop_and_flip(base_img.clone(), None, false, false);
        assert_eq!(noop_none.dimensions(), (4, 4));
        assert_eq!(noop_none.get_pixel(0, 0), image::Rgba([200, 0, 0, 255]));
        assert_eq!(noop_none.get_pixel(3, 3), image::Rgba([220, 240, 0, 255]));

        let full_crop = NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        };
        let noop_full =
            apply_image_crop_and_flip(base_img.clone(), Some(&full_crop), false, false);
        assert_eq!(noop_full.dimensions(), (4, 4));
        assert_eq!(noop_full.get_pixel(2, 0), image::Rgba([0, 200, 0, 255]));

        // 2. クロップ単体（右上象限）
        let top_right = NormalizedCropRect {
            x: 0.5,
            y: 0.0,
            w: 0.5,
            h: 0.5,
        };
        let cropped = apply_image_crop_and_flip(base_img.clone(), Some(&top_right), false, false);
        assert_eq!(cropped.dimensions(), (2, 2));
        assert_eq!(cropped.get_pixel(0, 0), image::Rgba([0, 200, 0, 255]));
        assert_eq!(cropped.get_pixel(1, 0), image::Rgba([0, 220, 0, 255]));
        assert_eq!(cropped.get_pixel(0, 1), image::Rgba([0, 200, 40, 255]));
        assert_eq!(cropped.get_pixel(1, 1), image::Rgba([0, 220, 40, 255]));

        // 3. クロップ + flip_h（切り抜き後の緑象限内部のみが左右反転すること）
        let cropped_fh =
            apply_image_crop_and_flip(base_img.clone(), Some(&top_right), true, false);
        assert_eq!(cropped_fh.dimensions(), (2, 2));
        assert_eq!(cropped_fh.get_pixel(0, 0), image::Rgba([0, 220, 0, 255]));
        assert_eq!(cropped_fh.get_pixel(1, 0), image::Rgba([0, 200, 0, 255]));
        assert_eq!(cropped_fh.get_pixel(0, 1), image::Rgba([0, 220, 40, 255]));
        assert_eq!(cropped_fh.get_pixel(1, 1), image::Rgba([0, 200, 40, 255]));

        // 4. クロップ + flip_v（切り抜き後の緑象限内部のみが上下反転すること）
        let cropped_fv =
            apply_image_crop_and_flip(base_img.clone(), Some(&top_right), false, true);
        assert_eq!(cropped_fv.dimensions(), (2, 2));
        assert_eq!(cropped_fv.get_pixel(0, 0), image::Rgba([0, 200, 40, 255]));
        assert_eq!(cropped_fv.get_pixel(1, 0), image::Rgba([0, 220, 40, 255]));
        assert_eq!(cropped_fv.get_pixel(0, 1), image::Rgba([0, 200, 0, 255]));
        assert_eq!(cropped_fv.get_pixel(1, 1), image::Rgba([0, 220, 0, 255]));

        // 5. クロップ + flip_h + flip_v（左下象限を切り抜き後に上下左右反転すること）
        let bottom_left = NormalizedCropRect {
            x: 0.0,
            y: 0.5,
            w: 0.5,
            h: 0.5,
        };
        let cropped_both =
            apply_image_crop_and_flip(base_img.clone(), Some(&bottom_left), true, true);
        assert_eq!(cropped_both.dimensions(), (2, 2));
        assert_eq!(cropped_both.get_pixel(0, 0), image::Rgba([20, 0, 240, 255]));
        assert_eq!(cropped_both.get_pixel(1, 0), image::Rgba([0, 0, 240, 255]));
        assert_eq!(cropped_both.get_pixel(0, 1), image::Rgba([20, 0, 200, 255]));
        assert_eq!(cropped_both.get_pixel(1, 1), image::Rgba([0, 0, 200, 255]));

        // 6. 反転のみ（クロップなし）
        let flip_only = apply_image_crop_and_flip(base_img.clone(), None, true, false);
        assert_eq!(flip_only.dimensions(), (4, 4));
        assert_eq!(flip_only.get_pixel(0, 0), image::Rgba([0, 220, 0, 255]));
        assert_eq!(flip_only.get_pixel(3, 0), image::Rgba([200, 0, 0, 255]));

        // 7. 極小 1x1 画像に対するクロップ・反転がパニックせず 1x1 を保つこと
        let mut tiny_buf = image::RgbImage::new(1, 1);
        tiny_buf.put_pixel(0, 0, image::Rgb([12, 34, 56]));
        let tiny_img = image::DynamicImage::ImageRgb8(tiny_buf);
        let tiny_out = apply_image_crop_and_flip(
            tiny_img,
            Some(&NormalizedCropRect {
                x: 0.3,
                y: 0.4,
                w: 0.2,
                h: 0.2,
            }),
            true,
            true,
        );
        assert_eq!(tiny_out.dimensions(), (1, 1));
        assert_eq!(tiny_out.get_pixel(0, 0), image::Rgba([12, 34, 56, 255]));

        // 8. 右下境界超過クランプ（px/py が img_w-1/img_h-1 へ丸められ、最低 1x1 切り出されること）
        let edge_crop = NormalizedCropRect {
            x: 1.5,
            y: 1.5,
            w: 0.5,
            h: 0.5,
        };
        let edge_out =
            apply_image_crop_and_flip(base_img.clone(), Some(&edge_crop), false, false);
        assert_eq!(edge_out.dimensions(), (1, 1));
        assert_eq!(edge_out.get_pixel(0, 0), image::Rgba([220, 240, 0, 255]));

        // 9. NaN / w<=0 の不正クロップは無変換として全体を維持すること
        let invalid_crop = NormalizedCropRect {
            x: f64::NAN,
            y: 0.0,
            w: 0.0,
            h: 1.0,
        };
        let invalid_out = apply_image_crop_and_flip(base_img, Some(&invalid_crop), false, false);
        assert_eq!(invalid_out.dimensions(), (4, 4));
    }

    #[test]
    fn test_normalize_and_is_effective_rotation() {
        assert_eq!(normalize_rotation_degrees(None), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(f64::NAN)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(f64::INFINITY)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(0.0)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(360.0)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(0.005)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(359.995)), 0.0);
        assert_eq!(normalize_rotation_degrees(Some(-90.0)), 270.0);
        assert_eq!(normalize_rotation_degrees(Some(405.0)), 45.0);

        assert!(!is_effective_rotation(None));
        assert!(!is_effective_rotation(Some(0.0)));
        assert!(!is_effective_rotation(Some(359.999)));
        assert!(is_effective_rotation(Some(90.0)));
        assert!(is_effective_rotation(Some(45.0)));
        assert!(is_effective_rotation(Some(-15.0)));
    }

    #[test]
    fn test_apply_image_transform_crop_flip_and_rotations() {
        use image::GenericImageView;

        // 4象限で異なる色（左上=赤, 右上=緑, 左下=青, 右下=黄）の 4x4 テスト画像
        let mut buf = image::RgbaImage::new(4, 4);
        for y in 0..4u32 {
            for x in 0..4u32 {
                let rgba = match (x < 2, y < 2) {
                    (true, true) => image::Rgba([255, 0, 0, 255]),
                    (false, true) => image::Rgba([0, 255, 0, 255]),
                    (true, false) => image::Rgba([0, 0, 255, 255]),
                    (false, false) => image::Rgba([255, 255, 0, 255]),
                };
                buf.put_pixel(x, y, rgba);
            }
        }
        let base_img = image::DynamicImage::ImageRgba8(buf);

        // 1. 無回転 (None / 0.0 / 360.0) はそのまま
        let no_rot = apply_image_transform(base_img.clone(), None, false, false, Some(360.0));
        assert_eq!(no_rot.dimensions(), (4, 4));
        assert_eq!(no_rot.get_pixel(0, 0), image::Rgba([255, 0, 0, 255]));
        assert_eq!(no_rot.get_pixel(3, 3), image::Rgba([255, 255, 0, 255]));

        // 2. 非正方形（左半分 2x4: 上=赤, 下=青）を左右反転して 90°/180°/270° 回転
        let left_half = NormalizedCropRect {
            x: 0.0,
            y: 0.0,
            w: 0.5,
            h: 1.0,
        };
        // 90° 時計回り: 2x4 -> 4x2 (左半分の上が右、下が左になる)
        let rot90 = apply_image_transform(
            base_img.clone(),
            Some(&left_half),
            true,
            false,
            Some(90.0),
        );
        assert_eq!(rot90.dimensions(), (4, 2));
        assert_eq!(rot90.get_pixel(0, 0), image::Rgba([0, 0, 255, 255]));
        assert_eq!(rot90.get_pixel(3, 0), image::Rgba([255, 0, 0, 255]));

        // 180° 回転（全体）: 左上(赤) <-> 右下(黄), 右上(緑) <-> 左下(青)
        let rot180 = apply_image_transform(base_img.clone(), None, false, false, Some(180.0));
        assert_eq!(rot180.dimensions(), (4, 4));
        assert_eq!(rot180.get_pixel(0, 0), image::Rgba([255, 255, 0, 255]));
        assert_eq!(rot180.get_pixel(3, 0), image::Rgba([0, 0, 255, 255]));
        assert_eq!(rot180.get_pixel(0, 3), image::Rgba([0, 255, 0, 255]));
        assert_eq!(rot180.get_pixel(3, 3), image::Rgba([255, 0, 0, 255]));

        // 270° 時計回り (=-90°): 2x4 -> 4x2 (元の上が左、下が右になる)
        let rot270 = apply_image_transform(
            base_img.clone(),
            Some(&left_half),
            false,
            false,
            Some(-90.0),
        );
        assert_eq!(rot270.dimensions(), (4, 2));
        assert_eq!(rot270.get_pixel(0, 0), image::Rgba([255, 0, 0, 255]));
        assert_eq!(rot270.get_pixel(3, 0), image::Rgba([0, 0, 255, 255]));

        // 3. 45° 任意回転: 4x4 -> ceil(4*|cos45| + 4*|sin45|) = 6x6、四隅が完全透過 [0,0,0,0]
        //    さらにクロップなし+左右反転(右上=赤, 左上=緑, 右下=青, 左下=黄) -> 45°時計回り
        //    上辺中央付近は元の左上(緑)が時計回りに移動し、右辺中央付近には赤が来る
        let rot45 = apply_image_transform(base_img, None, true, false, Some(45.0));
        assert_eq!(rot45.dimensions(), (6, 6));
        assert_eq!(rot45.get_pixel(0, 0), image::Rgba([0, 0, 0, 0]));
        assert_eq!(rot45.get_pixel(5, 0), image::Rgba([0, 0, 0, 0]));
        assert_eq!(rot45.get_pixel(0, 5), image::Rgba([0, 0, 0, 0]));
        assert_eq!(rot45.get_pixel(5, 5), image::Rgba([0, 0, 0, 0]));

        // 中心付近ピクセルは不透明で補間されていること
        let center_px = rot45.get_pixel(3, 2);
        assert_eq!(center_px[3], 255);
        // 時計回り 45° により、上方向(x=2..3, y=1)には元の左上象限（左右反転後なので緑）が寄る
        let top_mid = rot45.get_pixel(2, 1);
        assert!(top_mid[3] > 0);
        assert!(top_mid[1] > top_mid[0] && top_mid[1] > top_mid[2]);
    }
}
