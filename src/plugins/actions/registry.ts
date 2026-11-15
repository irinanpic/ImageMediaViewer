import type { ContextMenuActionPlugin } from "./types";
import type { ImageRecord } from "../../types/generated/ImageRecord";
import type { ImageDetail } from "../../types/generated/ImageDetail";
import {
  DEFAULT_IMAGE_SEARCH_ENGINES,
  type AppSettings,
  type CustomContextMenuItem,
  type ImageSearchEngineConfig,
} from "../../types/settings";
import type { PluginActionDefinition } from "../../types/generated/PluginActionDefinition";
import { backendApi } from "../../lib/ipc";
import { getOriginalImageUrl, getThumbnailUrl, isMobileEnvironment } from "../../lib/thumbUrl";
import { selectLocalizedText } from "../../locales";
import { useAppStore } from "../../store";
import { confirmDialog } from "../../utils/dialog";

/**
 * 指定されたプラグインIDまたはアクションIDが有効化パターンリストに合致するか判定する
 *
 * 変更理由: 特定プラグイン名への依存や複雑な正規表現によるヒューリスティック判定を廃止し、
 * 完全一致、ワイルドカード（"*", "prefix*"）、および明示的無効化（"!id"）のみでクリーンに判定するため。
 *
 * @param id 判定対象のプラグインIDまたはアクションID
 * @param enabledPlugins 有効化プラグインパターン配列
 * @returns 有効であれば true
 */
export function isPluginIdEnabled(id: string, enabledPlugins: string[]): boolean {
  if (enabledPlugins.includes(`!${id}`)) {
    return false;
  }

  return enabledPlugins.some((pattern) => {
    if (pattern.startsWith("!")) return false;
    if (pattern === "*" || pattern === id) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      return id.startsWith(prefix);
    }
    return false;
  });
}

/**
 * 画面下部に一時的なトースト通知を表示する共通ヘルパー
 *
 * 変更理由: パスコピー・画像本体コピー・類似検索ガイド通知時の一貫した視覚フィードバックを提供するため。
 *
 * @param message 表示メッセージ
 * @param durationMs 表示ミリ秒（省略時は 2000ms）
 */
export function showCopyToast(message: string, durationMs = 2000): void {
  if (typeof navigator !== "undefined" && navigator.vibrate) {
    try {
      navigator.vibrate(30);
    } catch {}
  }
  if (typeof document !== "undefined") {
    const existing = document.getElementById("imv-copy-toast");
    if (existing) existing.remove();
    const toast = document.createElement("div");
    toast.id = "imv-copy-toast";
    toast.className =
      "fixed bottom-6 left-1/2 -translate-x-1/2 z-[9999] bg-surface/95 text-textPrimary px-4 py-2 rounded-lg shadow-2xl border border-accent/60 text-xs font-medium flex items-center gap-2 pointer-events-none transition-all duration-300 animate-in fade-in";
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      setTimeout(() => toast.remove(), 300);
    }, durationMs);
  }
}

/**
 * ブラウザ標準の Canvas + navigator.clipboard.write を用いて画像をクリップボードにコピーするフォールバック処理
 *
 * 変更理由: モバイル環境やバックエンドの arboard コピーが失敗した環境でもクリップボードへ画像をコピー可能にするため。
 *
 * @param recordId 画像ID
 * @param recordRev リビジョン
 */
async function copyImageViaBrowserCanvasFallback(
  recordId: number,
  recordRev: number
): Promise<boolean> {
  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== "function" ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }

  const loadImg = (url: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = (err) => reject(err);
      img.src = url;
    });

  let img: HTMLImageElement;
  try {
    img = await loadImg(getOriginalImageUrl(recordId, recordRev));
  } catch {
    try {
      img = await loadImg(getThumbnailUrl(recordId, recordRev));
    } catch {
      return false;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width || 512;
  canvas.height = img.naturalHeight || img.height || 512;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(img, 0, 0);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), "image/png")
  );
  if (!blob) return false;

  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}

/**
 * アプリ設定から有効な検索エンジン一覧とデフォルト検索エンジンを解決するヘルパー
 *
 * @param appSettings アプリケーション設定
 * @returns enabledEngines と defaultEngine
 */
export function resolveSearchEngines(appSettings?: AppSettings | null): {
  allEngines: ImageSearchEngineConfig[];
  enabledEngines: ImageSearchEngineConfig[];
  defaultEngine: ImageSearchEngineConfig;
} {
  const allEngines =
    appSettings?.image_search_engines && appSettings.image_search_engines.length > 0
      ? appSettings.image_search_engines
      : DEFAULT_IMAGE_SEARCH_ENGINES;

  const enabledEngines = allEngines.filter((e) => e.enabled);
  const preferredId = appSettings?.default_search_engine_id || "google_lens";

  const defaultEngine =
    enabledEngines.find((e) => e.id === preferredId) ||
    allEngines.find((e) => e.id === preferredId) ||
    enabledEngines[0] ||
    DEFAULT_IMAGE_SEARCH_ENGINES[0];

  return { allEngines, enabledEngines, defaultEngine };
}

/**
 * 指定された検索エンジンで類似画像Web検索を実行するヘルパー関数
 *
 * 変更理由: 仕様書§2.1および§2.4に基づき、プライバシーを守りつつWeb由来画像（sourceUrlあり）は
 * URLテンプレートで直接検索し、ローカル画像はクリップボードへ自動コピーしたうえで貼り付け検索ページを開く2段階ルーティングを実現するため。
 *
 * @param recordId 対象画像ID
 * @param recordRev 対象画像リビジョン
 * @param detail 画像詳細情報（未取得時は内部で自動取得）
 * @param engine 使用する検索エンジン設定
 * @param locale 表示言語 ("ja" | "en" | "zh")
 */
export async function executeSimilarImageSearch(
  recordId: number,
  recordRev: number,
  detail: ImageDetail | undefined,
  engine: ImageSearchEngineConfig,
  locale: string
): Promise<void> {
  // 1. 対象画像本体をOSクリップボードへコピー（失敗時やモバイル環境はCanvasフォールバック）
  try {
    if (isMobileEnvironment()) {
      await copyImageViaBrowserCanvasFallback(recordId, recordRev);
    } else {
      await backendApi.copyImageToClipboard(recordId);
    }
  } catch {
    await copyImageViaBrowserCanvasFallback(recordId, recordRev);
  }

  // 2. detail が未取得なら取得
  let resolvedDetail = detail;
  if (!resolvedDetail) {
    try {
      resolvedDetail = await backendApi.getImageDetail(recordId);
    } catch {
      // 詳細取得失敗時はローカル画像ルートへフォールバック
    }
  }

  // 3. sourceUrl が http(s):// で始まり、かつ engine.urlTemplate が存在する場合はURL指定検索を開く
  const rawSourceUrl = resolvedDetail?.sourceUrl?.trim();
  const hasHttpSourceUrl =
    Boolean(rawSourceUrl) &&
    (rawSourceUrl!.startsWith("http://") || rawSourceUrl!.startsWith("https://"));
  const urlTemplate = engine.urlTemplate?.trim();

  if (hasHttpSourceUrl && urlTemplate) {
    const targetUrl = urlTemplate.replace("{url}", encodeURIComponent(rawSourceUrl!));
    await backendApi.openSourceUrl(targetUrl);
    return;
  }

  // 4. それ以外（ローカル画像またはURL検索非対応エンジン）の場合は pasteUrl を開き、4.5秒間トースト案内を表示
  const pasteUrl = engine.pasteUrl?.trim() || "https://www.google.com/?olud";
  await backendApi.openSourceUrl(pasteUrl);

  const toastMessage = selectLocalizedText(locale, {
    en: `🔍 Copied image and opened ${engine.name}. Press Ctrl+V in your browser to search.`,
    ja: `🔍 画像をコピーして ${engine.name} を開きました。ブラウザ画面で Ctrl+V を押して検索してください`,
    zh: `🔍 已复制图片并打开 ${engine.name}，请在浏览器中按 Ctrl+V 进行搜索。`,
  });
  showCopyToast(toastMessage, 4500);
}

/**
 * 指定された画像ID（またはファイルパス）の画像本体をシステムクリップボードへコピーしトースト通知する共通関数
 *
 * @param params imageId およびオプションの filePath
 */
export async function copyImageWithToast(params: {
  imageId?: number;
  filePath?: string;
}): Promise<void> {
  if (isMobileEnvironment()) return;
  const locale = useAppStore.getState().locale ?? "ja";
  try {
    await backendApi.copyImageToClipboard(params);
    showCopyToast(
      selectLocalizedText(locale, {
        en: "🖼️ Copied image to clipboard",
        ja: "🖼️ 画像をクリップボードにコピーしました",
        zh: "🖼️ 已将图片复制到剪贴板",
      })
    );
  } catch (err: any) {
    console.error("画像クリップボードコピー失敗:", err);
    showCopyToast(
      selectLocalizedText(locale, {
        en: `⚠️ Failed to copy image: ${err?.message || err}`,
        ja: `⚠️ 画像のコピーに失敗しました: ${err?.message || err}`,
        zh: `⚠️ 复制图片失败：${err?.message || err}`,
      })
    );
  }
}

/**
 * 組み込み標準アクションプラグイン群
 *
 * 変更理由: 仕様書§2.2(F-12)および右クリックメニュー標準機能の実装。
 * 外部プラグイン固有のアクション（CLIP STUDIO PAINT等）は本体にハードコードせず、
 * すべて plugin.json からの動的登録（createDynamicPluginAction）に一元化する。
 */
export const builtInActionPlugins: ContextMenuActionPlugin[] = [
  {
    id: "action.open_default",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Open with Default App",
        ja: "既定のアプリで開く",
        zh: "使用默认应用打开",
      }),
    icon: "ExternalLink",
    order: 10,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.open_default", enabledPlugins),
    execute: async (context) => {
      await backendApi.openFileWithDefaultApp({ id: context.record.id });
    },
  },
  {
    id: "action.show_in_folder",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Reveal in File Manager",
        ja: "フォルダで表示",
        zh: "在文件管理器中显示",
      }),
    icon: "FolderOpen",
    order: 30,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.show_in_folder", enabledPlugins),
    execute: async (context) => {
      await backendApi.showInFolder({ id: context.record.id });
    },
  },
  {
    id: "action.copy_image",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Copy Image",
        ja: "画像をコピー",
        zh: "复制图片",
      }),
    icon: "Image",
    order: 35,
    isAvailable: (_record, enabledPlugins) =>
      !isMobileEnvironment() && isPluginIdEnabled("action.copy_image", enabledPlugins),
    execute: async (context) => {
      await copyImageWithToast({
        imageId: context.record.id,
        filePath: context.detail?.filePath,
      });
    },
  },
  {
    id: "action.copy_path",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Copy File Path",
        ja: "ファイルパスをコピー",
        zh: "复制文件路径",
      }),
    icon: "Copy",
    order: 40,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.copy_path", enabledPlugins),
    execute: async (context) => {
      let path = context.detail?.filePath;
      if (!path) {
        const detail = await backendApi.getImageDetail(context.record.id);
        path = detail.filePath;
      }
      if (path && navigator.clipboard) {
        await navigator.clipboard.writeText(path);
        const fileName = path.split(/[\\/]/).pop() || path;
        const locale = useAppStore.getState().locale ?? "ja";
        showCopyToast(
          selectLocalizedText(locale, {
            en: `📋 Copied path: ${fileName}`,
            ja: `📋 パスをコピーしました: ${fileName}`,
            zh: `📋 已复制路径：${fileName}`,
          })
        );
      }
    },
  },
  {
    id: "action.edit_tags",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Edit Tags...",
        ja: "タグを編集...",
        zh: "编辑标签...",
      }),
    icon: "Tag",
    order: 45,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.edit_tags", enabledPlugins),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const selected = storeState.selectedImageIds;
      const targetIds =
        selected.length > 1 && selected.includes(context.record.id)
          ? selected
          : [context.record.id];
      if (context.openTagEditModal) {
        context.openTagEditModal(targetIds);
      } else {
        storeState.openTagEditModal(targetIds);
      }
    },
  },
  {
    id: "action.open_source_url",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Open Original Web Page",
        ja: "元のWebページを開く",
        zh: "打开来源网页",
      }),
    icon: "ExternalLink",
    order: 25,
    isAvailable: (_record, _enabledPlugins, detail) => Boolean(detail?.sourceUrl),
    execute: async (context) => {
      let url = context.detail?.sourceUrl;
      if (!url) {
        const detail = await backendApi.getImageDetail(context.record.id);
        url = detail.sourceUrl ?? undefined;
      }
      if (url) {
        await backendApi.openSourceUrl(url);
      }
    },
  },
  {
    id: "action.search_similar_web",
    label: (locale) => {
      const appSettings = useAppStore.getState().appSettings;
      const { defaultEngine } = resolveSearchEngines(appSettings);
      return selectLocalizedText(locale, {
        en: `Search Similar on Web (${defaultEngine.name})`,
        ja: `類似画像をWeb検索 (${defaultEngine.name})`,
        zh: `网页以图搜图 (${defaultEngine.name})`,
      });
    },
    icon: "Search",
    order: 28,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.search_similar_web", enabledPlugins),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const locale = storeState.locale ?? "ja";
      const { defaultEngine } = resolveSearchEngines(storeState.appSettings);
      await executeSimilarImageSearch(
        context.record.id,
        context.record.rev,
        context.detail,
        defaultEngine,
        locale
      );
    },
  },
  {
    id: "action.add_to_board",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Add to Moodboard...",
        ja: "ボードに追加...",
        zh: "添加到情绪板...",
      }),
    icon: "LayoutGrid",
    order: 50,
    isAvailable: () => true,
    execute: async (context) => {
      if (context.openAddToBoardModal) {
        context.openAddToBoardModal([context.record.id]);
      }
    },
  },
  {
    id: "action.trash_file",
    label: (locale) => {
      if (isMobileEnvironment()) {
        return selectLocalizedText(locale, {
          en: "Delete from Device",
          ja: "端末から削除",
          zh: "从设备删除",
        });
      }
      return selectLocalizedText(locale, {
        en: "Move to Trash",
        ja: "ゴミ箱へ移動",
        zh: "移至回收站",
      });
    },
    icon: "Trash2",
    order: 90,
    isAvailable: (_record, enabledPlugins, detail) =>
      isPluginIdEnabled("action.trash_file", enabledPlugins) &&
      !detail?.filePath?.includes("!/"),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const locale = storeState.locale ?? "ja";
      const isMobile = isMobileEnvironment();
      const fileName =
        context.detail?.filePath?.split(/[\\/]/).pop() ||
        `#${context.record.id}`;

      const confirmMessage = isMobile
        ? selectLocalizedText(locale, {
            en: `Permanently delete "${fileName}" from your device?\n(This action cannot be undone.)`,
            ja: `「${fileName}」を端末から完全に削除しますか？\n（この操作は元に戻せません）`,
            zh: `确定要从设备永久删除“${fileName}”吗？\n（此操作无法撤销）`,
          })
        : selectLocalizedText(locale, {
            en: `Move "${fileName}" to the Trash?`,
            ja: `「${fileName}」をゴミ箱へ移動しますか？`,
            zh: `确定要将“${fileName}”移至回收站吗？`,
          });

      // 変更理由: Tauri v2 の window.confirm 不具合を回避するため共通の confirmDialog を使用
      if (!(await confirmDialog(confirmMessage))) {
        return;
      }

      await backendApi.trashFile(context.record.id);

      // 削除完了後にビューアで表示中であれば閉じ、複数選択に含まれていれば除外する
      const latestState = useAppStore.getState();
      if (latestState.activeImageId === context.record.id) {
        latestState.closeViewer();
      }
      if (latestState.selectedImageIds.includes(context.record.id)) {
        latestState.setSelectedImageIds(
          latestState.selectedImageIds.filter((id) => id !== context.record.id)
        );
      }

      if (context.refreshTimeline) {
        context.refreshTimeline();
      }
    },
  },
];

/**
 * ユーザー定義のカスタムメニュー設定項目から動的プラグインを生成する
 *
 * @param item カスタムメニュー設定項目
 * @param index インデックス
 * @return ContextMenuActionPlugin
 */
export function createCustomActionPlugin(
  item: CustomContextMenuItem,
  index: number
): ContextMenuActionPlugin {
  return {
    id: `custom.${item.id}`,
    label: () => item.name,
    icon: "Play",
    order: 100 + index,
    isAvailable: (_record, _enabledPlugins, detail) => {
      if (!item.enabled) return false;
      if (!item.targetExtensions || item.targetExtensions.length === 0) return true;
      if (!detail) return true; // detail取得前は表示許可

      const ext =
        detail.filePath.split(".").pop()?.toLowerCase() ||
        detail.format?.toLowerCase() ||
        "";
      return item.targetExtensions
        .map((e) => e.toLowerCase().trim().replace(/^\./, ""))
        .includes(ext);
    },
    execute: async (context) => {
      let filePath = context.detail?.filePath;
      if (!filePath) {
        const detail = await backendApi.getImageDetail(context.record.id);
        filePath = detail.filePath;
      }
      const args = item.args ? [item.args] : undefined;
      await backendApi.openFileWithApp({
        appPath: item.appPath,
        filePath,
        args,
      });
    },
  };
}

/**
 * プラグインマニフェストのアクション定義から動的コンテキストメニュープラグインを生成する
 *
 * 変更理由: plugin.json に記載されたアクションを動的にコンテキストメニューに登録可能にするため。
 * バックエンドが PluginActionDefinition に付与する親 pluginId を参照することで、
 * 複雑な文字列正規化を行うことなく正確に有効/無効判定を行う。
 *
 * @param def プラグインアクション定義
 * @return ContextMenuActionPlugin
 */
export function createDynamicPluginAction(
  def: PluginActionDefinition
): ContextMenuActionPlugin {
  const englishName = def.nameEn ?? (def as unknown as { name_en?: string | null }).name_en;
  return {
    id: def.id,
    label: (locale) => (locale !== "ja" && englishName ? englishName : def.name),
    icon: def.icon ?? "Play",
    order: def.order ?? 25,
    isAvailable: (_record, enabledPlugins, detail) => {
      // 1. 明示的にアクションまたは親プラグインが無効化("!id")されている場合は false
      if (enabledPlugins.includes(`!${def.id}`)) return false;
      if (def.pluginId && enabledPlugins.includes(`!${def.pluginId}`)) return false;

      // 2. アクションID、親プラグインID、またはフォーマットプラグイン一括指定("format.*")で有効か判定
      const isActionEnabled = isPluginIdEnabled(def.id, enabledPlugins);
      const isParentPluginEnabled = def.pluginId
        ? isPluginIdEnabled(def.pluginId, enabledPlugins)
        : isPluginIdEnabled("format.*", enabledPlugins);

      if (!isActionEnabled && !isParentPluginEnabled) return false;

      // 3. 対象拡張子の判定
      if (!def.extensions || def.extensions.length === 0) return true;
      if (!detail) return false;

      const ext =
        detail.filePath.split(".").pop()?.toLowerCase() ||
        detail.format?.toLowerCase() ||
        "";
      return def.extensions
        .map((e) => e.toLowerCase().trim().replace(/^\./, ""))
        .includes(ext);
    },
    execute: async (context) => {
      let filePath = context.detail?.filePath;
      if (!filePath) {
        const detail = await backendApi.getImageDetail(context.record.id);
        filePath = detail.filePath;
      }
      await backendApi.executePluginAction({
        actionId: def.id,
        id: context.record.id,
        path: filePath,
      });
    },
  };
}

/**
 * コンテキストメニューアクションプラグインレジストリ
 *
 * 変更理由: 設定ファイル（app_settings.json）で有効化されたプラグインおよび
 * 登録されたカスタム項目のみを動的に抽出し、安全に実行可能にするため。
 */
export class ContextMenuRegistry {
  private static plugins: ContextMenuActionPlugin[] = [...builtInActionPlugins];
  private static dynamicPluginActions: ContextMenuActionPlugin[] = [];

  /**
   * プラグインマニフェストから読み込んだアクション定義群を動的登録する
   *
   * @param defs プラグインアクション定義配列
   */
  public static loadPluginActions(defs: PluginActionDefinition[]): void {
    this.dynamicPluginActions = defs.map(createDynamicPluginAction);
  }

  /**
   * 追加のアクションプラグインを手動登録する
   *
   * @param plugin 追加プラグイン
   */
  public static register(plugin: ContextMenuActionPlugin): void {
    if (!this.plugins.some((p) => p.id === plugin.id)) {
      this.plugins.push(plugin);
    }
  }

  /**
   * 現在のコンテキストおよび設定に基づいて、表示可能なアクション一覧を取得する
   *
   * @param record 対象画像レコード
   * @param appSettings アプリケーション設定（有効プラグイン一覧・カスタム項目含む）
   * @param detail 対象画像の詳細情報（オプション）
   * @return ソート済みの利用可能アクションリスト
   */
  public static getAvailableActions(
    record: ImageRecord,
    appSettings: AppSettings | null,
    detail?: ImageDetail
  ): ContextMenuActionPlugin[] {
    const enabledPlugins = appSettings?.enabled_plugins ?? [
      "*",
      "format.*",
      "archive.*",
      "action.open_default",
      "action.show_in_folder",
      "action.copy_path",
      "action.search_similar_web",
      "action.trash_file",
    ];

    // 1. 標準組み込みプラグインから利用可能なものを抽出
    const available = this.plugins.filter((p) =>
      p.isAvailable(record, enabledPlugins, detail)
    );

    // 2. マニフェストから動的に読み込まれたアクションプラグインを追加
    for (const action of this.dynamicPluginActions) {
      if (
        !available.some((a) => a.id === action.id) &&
        action.isAvailable(record, enabledPlugins, detail)
      ) {
        available.push(action);
      }
    }

    // 3. カスタムメニュー項目を動的プラグイン化して追加
    if (appSettings?.custom_context_menu_items) {
      appSettings.custom_context_menu_items.forEach((item, idx) => {
        const customPlugin = createCustomActionPlugin(item, idx);
        if (customPlugin.isAvailable(record, enabledPlugins, detail)) {
          available.push(customPlugin);
        }
      });
    }

    // 4. order 順に昇順ソート
    return available.sort((a, b) => a.order - b.order);
  }
}
