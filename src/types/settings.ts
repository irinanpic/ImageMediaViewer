/**
 * ユーザー定義のカスタムコンテキストメニュー項目
 *
 * 変更理由: 任意の外部アプリケーション連携を設定ファイルから登録可能にするため。
 * モバイル環境（Android）との互換性を確保するため、デフォルトでは環境依存の項目を配置せず空配列とする。
 */
export interface CustomContextMenuItem {
  /** 項目の一意識別子 */
  id: string;
  /** メニューの表示名 */
  name: string;
  /** 起動対象アプリケーションのパスまたはコマンド名 */
  appPath: string;
  /** コマンドライン引数テンプレート（省略時は "{path}"） */
  args?: string;
  /** 対象ファイル拡張子リスト（空の場合はすべての拡張子に適用） */
  targetExtensions?: string[];
  /** メニュー有効化フラグ */
  enabled: boolean;
}

/**
 * 類似画像Web検索エンジンの設定モデル
 *
 * 変更理由: 選択した画像を元に類似構図や出典をWeb検索する際、Google Lensをデフォルトとしつつ
 * 用途に応じて他エンジン（Yandex, Bing, SauceNAO等）へ切り替えたりカスタムエンジンを追加可能にするため。
 */
export interface ImageSearchEngineConfig {
  /** 一意な識別子 (例: "google_lens", "yandex", "custom-17100000") */
  id: string;
  /** 表示名 (例: "Google Lens", "Yandex Images", "SauceNAO") */
  name: string;
  /**
   * Web由来画像 (sourceUrlあり) 用のURL検索テンプレート。
   * "{url}" が encodeURIComponent(sourceUrl) に置換される。未対応時は空文字または null。
   */
  urlTemplate?: string | null;
  /**
   * ローカル画像 (sourceUrlなし) 用の検索画面URL（ブラウザで開いて Ctrl+V で貼り付けるページ）。
   */
  pasteUrl: string;
  /** 右クリックメニューの切り替え候補に表示するかどうか */
  enabled: boolean;
  /** 組み込みプリセットかどうか（プリセットは削除不可・ON/OFFのみ可能） */
  builtin?: boolean;
}

/**
 * 標準プリセット検索エンジン一覧（初期値）
 */
export const DEFAULT_IMAGE_SEARCH_ENGINES: ImageSearchEngineConfig[] = [
  {
    id: "google_lens",
    name: "Google Lens",
    urlTemplate: "https://lens.google.com/uploadbyurl?url={url}",
    pasteUrl: "https://www.google.com/?olud",
    enabled: true,
    builtin: true,
  },
  {
    id: "yandex",
    name: "Yandex Images",
    urlTemplate: "https://yandex.com/images/search?rpt=imageview&url={url}",
    pasteUrl: "https://yandex.com/images/",
    enabled: true,
    builtin: true,
  },
  {
    id: "bing",
    name: "Bing Visual Search",
    urlTemplate: "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:{url}",
    pasteUrl: "https://www.bing.com/visualsearch",
    enabled: true,
    builtin: true,
  },
  {
    id: "saucenao",
    name: "SauceNAO",
    urlTemplate: "https://saucenao.com/search.php?url={url}",
    pasteUrl: "https://saucenao.com/",
    enabled: true,
    builtin: true,
  },
  {
    id: "ascii2d",
    name: "ascii2d (二次元画像検索)",
    urlTemplate: "https://ascii2d.net/search/url/{url}",
    pasteUrl: "https://ascii2d.net/",
    enabled: false,
    builtin: true,
  },
  {
    id: "pinterest",
    name: "Pinterest",
    urlTemplate: null,
    pasteUrl: "https://www.pinterest.com/",
    enabled: false,
    builtin: true,
  },
];

/**
 * アプリケーション設定データ構造
 *
 * 変更理由: タスクトレイ常駐設定、言語、有効化プラグイン一覧、カスタムメニュー項目、
 * および類似画像検索エンジン設定を一元管理するため。
 */
export interface AppSettings {
  /** メインウィンドウ「×」ボタン時にタスクトレイへ常駐するか */
  stay_in_tray: boolean;
  /** 言語設定 ("ja" | "en") */
  locale: string;
  /** 明示的に有効化されたプラグインID一覧 */
  enabled_plugins: string[];
  /** ユーザー定義のカスタムコンテキストメニュー項目 */
  custom_context_menu_items: CustomContextMenuItem[];
  /** タイムライン一覧にアーカイブをスタック（積み重なりカード）として表示するか */
  show_archive_stacks_in_timeline?: boolean;
  /** デフォルトの類似画像検索エンジンID（デフォルト値: "google_lens"） */
  default_search_engine_id?: string;
  /** 類似画像Web検索エンジン一覧 */
  image_search_engines?: ImageSearchEngineConfig[];
}

