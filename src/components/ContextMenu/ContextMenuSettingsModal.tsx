import React, { useState, useEffect, useCallback } from "react";
import {
  Plus,
  Trash2,
  X,
  Check,
  ExternalLink,
  Puzzle,
  FolderOpen,
  FileArchive,
  RefreshCw,
  Layers,
  Search,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAppStore } from "../../store";
import { selectLocalizedText, useTranslation } from "../../locales";
import { backendApi } from "../../lib/ipc";
import { isMobileEnvironment, isTauriEnvironment } from "../../lib/thumbUrl";
import { normalizeExternalAppPath } from "../../utils/path";
import {
  DEFAULT_IMAGE_SEARCH_ENGINES,
  type CustomContextMenuItem,
  type ImageSearchEngineConfig,
} from "../../types/settings";
import type { InstalledPluginInfo } from "../../types/generated/InstalledPluginInfo";

/**
 * プラグイン管理および右クリックメニューのカスタム項目（外部アプリ連携）を設定・管理するモーダル
 *
 * 変更理由: ユーザーが外部開発されたプラグイン（ClipStudioプラグイン等）をZIPやフォルダから
 * ワンクリックで簡単に導入・有効/無効切替できるようにするとともに、
 * 任意のペイントソフトやエディタを右クリックメニューへ登録可能にするため。
 */
export const ContextMenuSettingsModal: React.FC = () => {
  const { locale, t } = useTranslation();
  const L = (ja: string, en: string, zh: string) => selectLocalizedText(locale, { ja, en, zh });
  const isOpen = useAppStore((state) => state.isContextMenuSettingsOpen);
  const close = useAppStore((state) => state.closeContextMenuSettings);
  const appSettings = useAppStore((state) => state.appSettings);
  const updateAppSettings = useAppStore((state) => state.updateAppSettings);
  const loadAppSettings = useAppStore((state) => state.loadAppSettings);
  const refreshTimeline = useAppStore((state) => state.refreshTimeline);
  const showArchiveStacksInTimeline = useAppStore((state) => state.showArchiveStacksInTimeline);
  const setShowArchiveStacksInTimeline = useAppStore((state) => state.setShowArchiveStacksInTimeline);

  const [activeTab, setActiveTab] = useState<"plugins" | "search" | "custom">("plugins");
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPluginInfo[]>([]);
  const [isLoadingPlugins, setIsLoadingPlugins] = useState(false);
  const [items, setItems] = useState<CustomContextMenuItem[]>([]);
  const [searchEngines, setSearchEngines] = useState<ImageSearchEngineConfig[]>(
    DEFAULT_IMAGE_SEARCH_ENGINES
  );
  const [defaultEngineId, setDefaultEngineId] = useState<string>("google_lens");
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [hasAllFilesAccess, setHasAllFilesAccess] = useState<boolean>(true);

  const isMobileEnv = isMobileEnvironment();
  const isTauriEnv = isTauriEnvironment();

  const fetchPlugins = useCallback(async () => {
    setIsLoadingPlugins(true);
    try {
      const list = await backendApi.getInstalledPlugins();
      setInstalledPlugins(list);
    } catch (err) {
      console.warn("導入済みプラグイン一覧の取得に失敗:", err);
    } finally {
      setIsLoadingPlugins(false);
    }
  }, []);

  // モーダルオープン時に現在の設定とプラグイン一覧を同期
  useEffect(() => {
    if (isOpen) {
      if (appSettings) {
        setItems(appSettings.custom_context_menu_items || []);
        setSearchEngines(
          appSettings.image_search_engines && appSettings.image_search_engines.length > 0
            ? appSettings.image_search_engines
            : DEFAULT_IMAGE_SEARCH_ENGINES
        );
        setDefaultEngineId(appSettings.default_search_engine_id || "google_lens");
      } else {
        setSearchEngines(DEFAULT_IMAGE_SEARCH_ENGINES);
        setDefaultEngineId("google_lens");
      }
      setErrorMsg(null);
      setSuccessMsg(null);
      fetchPlugins();
      if (isMobileEnv && isTauriEnv) {
        backendApi
          .checkAllFilesAccess()
          .then((granted) => setHasAllFilesAccess(granted))
          .catch(() => {});
      }
    }
  }, [isOpen, appSettings, fetchPlugins, isMobileEnv, isTauriEnv]);

  // Escapeキー押下でモーダルを閉じる
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, close]);

  if (!isOpen) return null;

  const handleRequestAllFilesAccess = async () => {
    if (!isTauriEnv || !isMobileEnv) return;
    try {
      const granted = await backendApi.requestAllFilesAccess();
      setHasAllFilesAccess(granted);
    } catch (err) {
      console.warn("すべてのファイルアクセス権限画面の起動に失敗:", err);
    }
  };

  /**
   * タイムライン一覧でのアーカイブスタックカード表示のON/OFF切り替え
   *
   * 変更理由: `setShowArchiveStacksInTimeline` が内部で設定反映と `saveAppSettings` 永続化を一括実行するため、
   * 呼び出し元での重複 `updateAppSettings`（二重保存およびプラグイン一覧再読込）を排除する。
   *
   * @param nextEnabled 有効化フラグ
   * @return なし
   */
  const handleToggleArchiveStacks = (nextEnabled: boolean) => {
    setShowArchiveStacksInTimeline(nextEnabled);
  };

  /**
   * プラグインの有効/無効（ON/OFF）トグル切り替え
   *
   * 変更理由: プラグインをON/OFFした直後に監視フォルダを即時再スキャンすることで、
   * Camera RAW 等の対応ファイルがタイムラインへ即座に反映・除外されるようにする。
   *
   * @param plugin 対象プラグイン情報
   * @param nextEnabled 変更後の有効化状態
   * @return 非同期処理の完了Promise
   */
  const handleTogglePlugin = async (plugin: InstalledPluginInfo, nextEnabled: boolean) => {
    if (!appSettings) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    const nextList = new Set(appSettings.enabled_plugins);
    const disableRule = `!${plugin.id}`;

    if (nextEnabled) {
      nextList.delete(disableRule);
      const isCoveredByWildcard =
        nextList.has("*") ||
        (plugin.id.startsWith("format.") && nextList.has("format.*")) ||
        (plugin.id.startsWith("archive.") && nextList.has("archive.*"));
      if (!isCoveredByWildcard) {
        nextList.add(plugin.id);
      }
    } else {
      nextList.delete(plugin.id);
      nextList.add(disableRule);
    }

    try {
      const updated = {
        ...appSettings,
        enabled_plugins: Array.from(nextList),
      };
      await updateAppSettings(updated);
      await fetchPlugins();
      // プラグインON/OFF完了後に監視フォルダを再走査してからタイムラインを更新する
      await backendApi.rescan();
      refreshTimeline();
    } catch (err) {
      console.error("プラグイン状態変更エラー:", err);
      setErrorMsg(
        L(
          "プラグインの有効/無効状態の更新に失敗しました。",
          "Failed to update plugin status.",
          "更新插件启用/禁用状态失败。"
        )
      );
    }
  };

  // ZIPファイルまたは plugin.json からプラグインをインポート
  const handleImportPluginFile = async () => {
    if (!isTauriEnv) {
      setErrorMsg(
        L(
          "プラグインの導入はデスクトップ/モバイルアプリ環境でのみ利用可能です。",
          "Plugin installation is only available in the native app environment.",
          "插件导入仅在原生应用环境中可用。"
        )
      );
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        filters: [
          {
            name: L(
              "プラグインパッケージ (.zip, plugin.json)",
              "Plugin Package (.zip, plugin.json)",
              "插件安装包 (.zip, plugin.json)"
            ),
            extensions: ["zip", "json"],
          },
        ],
      });
      if (!selected || typeof selected !== "string") return;

      setIsLoadingPlugins(true);
      const updatedList = await backendApi.installPlugin(selected);
      setInstalledPlugins(updatedList);
      await loadAppSettings();
      refreshTimeline();
      setSuccessMsg(
        L(
          "プラグインを導入し、有効化しました。",
          "Plugin installed and enabled successfully.",
          "已安装并启用插件。"
        )
      );
    } catch (err: unknown) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setErrorMsg(msg);
    } finally {
      setIsLoadingPlugins(false);
    }
  };

  // フォルダからプラグインをインポート
  const handleImportPluginFolder = async () => {
    if (!isTauriEnv || isMobileEnv) {
      setErrorMsg(
        L(
          "フォルダからのプラグイン導入はデスクトップ環境でのみ利用可能です。",
          "Importing a plugin folder is only available on desktop.",
          "从文件夹导入插件仅支持桌面端。"
        )
      );
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const selected = await openDialog({
        multiple: false,
        directory: true,
      });
      if (!selected || typeof selected !== "string") return;

      setIsLoadingPlugins(true);
      const updatedList = await backendApi.installPlugin(selected);
      setInstalledPlugins(updatedList);
      await loadAppSettings();
      refreshTimeline();
      setSuccessMsg(
        L(
          "プラグインフォルダを導入し、有効化しました。",
          "Plugin folder imported and enabled successfully.",
          "已导入并启用插件文件夹。"
        )
      );
    } catch (err: unknown) {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      setErrorMsg(msg);
    } finally {
      setIsLoadingPlugins(false);
    }
  };

  // プラグインフォルダをエクスプローラーで開く
  const handleOpenPluginsFolder = async () => {
    if (!isTauriEnv || isMobileEnv) return;
    try {
      await backendApi.openPluginsFolder();
    } catch (err) {
      console.error("プラグインフォルダ表示エラー:", err);
    }
  };

  // プラグインの手動再読み込み
  const handleReloadPlugins = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setIsLoadingPlugins(true);
    try {
      if (appSettings) {
        await updateAppSettings(appSettings);
      }
      await fetchPlugins();
      await backendApi.rescan();
      refreshTimeline();
      setSuccessMsg(
        L("プラグインを再読み込みしました。", "Plugins reloaded.", "已重新加载插件。")
      );
    } catch (err) {
      console.error("プラグイン再読み込みエラー:", err);
    } finally {
      setIsLoadingPlugins(false);
    }
  };

  // 新規カスタムメニュー項目の追加
  const handleAddItem = () => {
    const newItem: CustomContextMenuItem = {
      id: `custom-${Date.now()}`,
      name: "",
      appPath: "",
      args: "{path}",
      targetExtensions: [],
      enabled: true,
    };
    setItems([...items, newItem]);
  };

  // 項目の削除
  const handleDeleteItem = (id: string) => {
    setItems(items.filter((item) => item.id !== id));
  };

  // 各フィールドの更新
  const handleUpdateItem = (
    id: string,
    field: keyof CustomContextMenuItem,
    value: unknown
  ) => {
    setItems(
      items.map((item) => {
        if (item.id !== id) return item;
        return { ...item, [field]: value };
      })
    );
  };

  /**
   * 外部アプリケーションの実行ファイルをファイル選択ダイアログから選択する
   *
   * 変更理由: Windows 環境等でエクスプローラーからパスを手入力・コピーする手間と
   * 引用符・タイプミスによる設定エラーを防ぐため。
   *
   * @param id 対象のカスタム項目ID
   * @return 非同期処理の完了Promise
   */
  const handleBrowseCustomApp = async (id: string) => {
    if (!isTauriEnv || isMobileEnv) return;
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        filters: [
          {
            name: L("実行ファイル", "Applications", "应用程序"),
            extensions: ["exe", "bat", "cmd", "lnk", "app", "sh"],
          },
          {
            name: L("すべてのファイル", "All Files", "所有文件"),
            extensions: ["*"],
          },
        ],
      });
      if (selected && typeof selected === "string") {
        handleUpdateItem(id, "appPath", selected);
      }
    } catch (err) {
      console.error("外部アプリ選択ダイアログエラー:", err);
    }
  };

  // 検索エンジンの有効/無効またはフィールド更新
  const handleUpdateSearchEngine = (
    id: string,
    field: keyof ImageSearchEngineConfig,
    value: unknown
  ) => {
    setSearchEngines((prev) =>
      prev.map((eng) => {
        if (eng.id !== id) return eng;
        return { ...eng, [field]: value };
      })
    );
  };

  // カスタム検索エンジンの追加
  const handleAddSearchEngine = () => {
    const newEngine: ImageSearchEngineConfig = {
      id: `custom-search-${Date.now()}`,
      name: "",
      urlTemplate: "https://lens.google.com/uploadbyurl?url={url}",
      pasteUrl: "https://www.google.com/?olud",
      enabled: true,
      builtin: false,
    };
    setSearchEngines((prev) => [...prev, newEngine]);
  };

  // カスタム検索エンジンの削除（プリセットは削除不可）
  const handleDeleteSearchEngine = (id: string) => {
    setSearchEngines((prev) => {
      const next = prev.filter((eng) => eng.id !== id || eng.builtin);
      if (defaultEngineId === id) {
        const firstEnabled = next.find((e) => e.enabled) || next[0];
        if (firstEnabled) setDefaultEngineId(firstEnabled.id);
      }
      return next;
    });
  };

  // カスタムメニュー設定および検索エンジン設定の保存処理
  const handleSave = async () => {
    if (!appSettings) return;

    const normalizedItems = items
      .map((item) => ({
        ...item,
        name: item.name.trim(),
        appPath: normalizeExternalAppPath(item.appPath),
        args: item.args !== undefined ? item.args.trim() : "{path}",
      }))
      .filter((item) => item.name !== "" || item.appPath !== "");

    for (const it of normalizedItems) {
      if (it.name === "" || it.appPath === "") {
        setErrorMsg(
          L(
            "すべての項目で「表示名」と「アプリパス」を入力してください。",
            "Both Name and Application Path are required for each item.",
            "请为每个项目填写“显示名称”和“应用程序路径”。"
          )
        );
        return;
      }
    }

    const validEngines = searchEngines.filter(
      (eng) => eng.builtin || eng.name.trim() !== "" || eng.pasteUrl.trim() !== ""
    );
    for (const eng of validEngines) {
      if (eng.name.trim() === "" || eng.pasteUrl.trim() === "") {
        setErrorMsg(
          L(
            "すべての検索エンジンで「表示名」と「貼り付け検索ページURL」を入力してください。",
            "Both Display Name and Paste Search URL are required for each search engine.",
            "请为每个搜索引擎填写“显示名称”和“粘贴搜索页面 URL”。"
          )
        );
        return;
      }
    }

    const normalizedEngines = validEngines.map((eng) => ({
      ...eng,
      name: eng.name.trim(),
      urlTemplate: eng.urlTemplate?.trim() ? eng.urlTemplate.trim() : null,
      pasteUrl: eng.pasteUrl.trim(),
    }));

    const resolvedDefaultId = normalizedEngines.some((e) => e.id === defaultEngineId)
      ? defaultEngineId
      : normalizedEngines.find((e) => e.enabled)?.id || "google_lens";

    setIsSaving(true);
    setErrorMsg(null);
    try {
      const updated = {
        ...appSettings,
        custom_context_menu_items: normalizedItems,
        default_search_engine_id: resolvedDefaultId,
        image_search_engines: normalizedEngines,
      };
      await updateAppSettings(updated);
      close();
    } catch (err) {
      console.error("設定保存エラー:", err);
      setErrorMsg(
        L(
          "設定の保存に失敗しました。もう一度お試しください。",
          "Failed to save settings. Please try again.",
          "保存设置失败，请重试。"
        )
      );
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={close}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-surface border border-border rounded-xl shadow-2xl w-full max-w-2xl max-h-[85dvh] flex flex-col overflow-hidden text-textPrimary"
      >
        {/* ヘッダー */}
        <div className="px-6 pt-4 pb-3 border-b border-border/60 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold flex items-center gap-2">
              <Puzzle className="w-5 h-5 text-accent" />
              {L(
                "プラグイン・右クリックメニュー設定",
                "Plugins & Context Menu Settings",
                "插件与右键菜单设置"
              )}
            </h2>
            <p className="text-xs text-textSecondary mt-0.5">
              {L(
                "外部プラグインの導入・ON/OFF切替、および右クリックメニューの外部アプリ連携を管理します。",
                "Import format/action plugins or register external apps for the context menu.",
                "管理格式/操作插件的安装与启用状态，以及右键菜单中的外部应用快捷操作。"
              )}
            </p>
          </div>
          <button
            onClick={close}
            className="p-1.5 hover:bg-surfaceLight rounded-full text-textSecondary hover:text-textPrimary transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* タブバー */}
        <div className="px-6 flex items-center gap-2 border-b border-border/60 bg-surfaceLight/20 overflow-x-auto whitespace-nowrap shrink-0">
          <button
            onClick={() => {
              setActiveTab("plugins");
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-1.5 shrink-0 ${
              activeTab === "plugins"
                ? "border-accent text-accent"
                : "border-transparent text-textSecondary hover:text-textPrimary"
            }`}
          >
            <Puzzle className="w-3.5 h-3.5" />
            {L("プラグイン管理", "Installed Plugins", "已安装插件")}
            <span className="ml-1 px-1.5 py-0.5 rounded-full bg-surfaceLight text-[10px]">
              {installedPlugins.length}
            </span>
          </button>
          <button
            onClick={() => {
              setActiveTab("search");
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-1.5 shrink-0 ${
              activeTab === "search"
                ? "border-accent text-accent"
                : "border-transparent text-textSecondary hover:text-textPrimary"
            }`}
          >
            <Search className="w-3.5 h-3.5" />
            {L("類似画像検索", "Similar Image Search", "相似图片搜索")}
            <span className="ml-1 px-1.5 py-0.5 rounded-full bg-surfaceLight text-[10px]">
              {searchEngines.filter((e) => e.enabled).length}
            </span>
          </button>
          <button
            onClick={() => {
              setActiveTab("custom");
              setErrorMsg(null);
              setSuccessMsg(null);
            }}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition flex items-center gap-1.5 shrink-0 ${
              activeTab === "custom"
                ? "border-accent text-accent"
                : "border-transparent text-textSecondary hover:text-textPrimary"
            }`}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            {L("カスタム外部アプリ連携", "Custom App Actions", "自定义外部应用操作")}
            <span className="ml-1 px-1.5 py-0.5 rounded-full bg-surfaceLight text-[10px]">
              {items.length}
            </span>
          </button>
        </div>

        {/* メッセージ表示 */}
        {errorMsg && (
          <div className="mx-6 mt-3 p-2.5 bg-red-500/10 border border-red-500/30 text-red-400 text-xs rounded-lg">
            {errorMsg}
          </div>
        )}
        {successMsg && (
          <div className="mx-6 mt-3 p-2.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs rounded-lg">
            {successMsg}
          </div>
        )}

        {/* タブ1: プラグイン管理 */}
        {activeTab === "plugins" && (
          <div className="p-6 overflow-y-auto flex-1 space-y-4">
            {/* Android 環境での独自形式 (.clip 等) スキャン権限案内 */}
            {isMobileEnv && isTauriEnv && (
              <div className="p-3 rounded-lg bg-surfaceLight/50 border border-border/80 flex flex-col gap-2">
                <p className="text-[11px] text-textSecondary leading-relaxed">
                  {L(
                    "Android 11以降で独自形式ファイル（.clip 等）を検出・削除するには「すべてのファイルへのアクセス」権限が必要です。",
                    "On Android 11+, custom format files (.clip, etc.) and deleting files created by other apps require 'All files access'.",
                    "在 Android 11+ 上扫描专用格式文件（如 .clip）或删除其他应用创建的文件，需要授予“所有文件访问权限”。"
                  )}
                </p>
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-[11px] font-medium ${
                      hasAllFilesAccess ? "text-emerald-400" : "text-amber-400"
                    }`}
                  >
                    {hasAllFilesAccess
                      ? L(
                          "すべてのファイルへのアクセス: 許可済み",
                          "All Files Access: Granted",
                          "所有文件访问权限：已授予"
                        )
                      : L(
                          "すべてのファイルへのアクセス: 未許可",
                          "All Files Access: Not Granted",
                          "所有文件访问权限：未授予"
                        )}
                  </span>
                  {!hasAllFilesAccess && (
                    <button
                      type="button"
                      onClick={handleRequestAllFilesAccess}
                      className="px-2.5 py-1 bg-accent/20 hover:bg-accent/30 text-accent border border-accent/40 rounded text-xs font-medium transition"
                    >
                      {L(
                        "権限設定を開く...",
                        "Open Permission Settings...",
                        "打开权限设置..."
                      )}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* アーカイブスタック表示設定 */}
            <div className="p-3.5 rounded-lg bg-surfaceLight/40 border border-border/80 flex items-center justify-between gap-4">
              <div className="flex items-start gap-3 min-w-0">
                <div className="p-2 rounded-lg bg-amber-500/15 text-amber-400 mt-0.5 shrink-0">
                  <Layers className="w-4 h-4" />
                </div>
                <div>
                  <p className="text-xs font-semibold text-textPrimary">
                    {t("settings.showArchiveStacksTitle")}
                  </p>
                  <p className="text-[11px] text-textSecondary mt-0.5 leading-relaxed">
                    {t("settings.showArchiveStacksDesc")}
                  </p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={showArchiveStacksInTimeline}
                  onChange={(e) => handleToggleArchiveStacks(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-surfaceLight peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-accent"></div>
              </label>
            </div>

            {/* 簡単インポート＆フォルダ操作ツールバー */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-surfaceLight/30 p-3 rounded-lg border border-border/60">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={handleImportPluginFile}
                  disabled={!isTauriEnv || isLoadingPlugins}
                  className="px-3 py-1.5 bg-accent hover:bg-accent/90 text-white text-xs font-medium rounded-lg transition flex items-center gap-1.5 shadow-sm disabled:opacity-50"
                >
                  <FileArchive className="w-3.5 h-3.5" />
                  {L("ZIPから追加...", "Import from ZIP...", "从 ZIP 导入...")}
                </button>
                {isTauriEnv && !isMobileEnv && (
                  <button
                    onClick={handleImportPluginFolder}
                    disabled={isLoadingPlugins}
                    className="px-3 py-1.5 bg-surface hover:bg-surfaceLight border border-border text-textPrimary text-xs font-medium rounded-lg transition flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-accent" />
                    {L("フォルダから追加...", "Import from Folder...", "从文件夹导入...")}
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {isTauriEnv && !isMobileEnv && (
                  <button
                    onClick={handleOpenPluginsFolder}
                    title={L(
                      "ユーザーのプラグイン配置フォルダを開く",
                      "Open user plugins directory in file manager",
                      "在文件管理器中打开用户插件目录"
                    )}
                    className="px-2.5 py-1.5 bg-surface hover:bg-surfaceLight border border-border/80 text-textSecondary hover:text-textPrimary text-xs rounded-lg transition flex items-center gap-1"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    {L("プラグインフォルダを開く", "Open Folder", "打开插件文件夹")}
                  </button>
                )}
                <button
                  onClick={handleReloadPlugins}
                  disabled={isLoadingPlugins}
                  title={L("プラグインを再読み込み", "Reload plugins", "重新加载插件")}
                  className="p-1.5 bg-surface hover:bg-surfaceLight border border-border/80 text-textSecondary hover:text-textPrimary rounded-lg transition disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingPlugins ? "animate-spin" : ""}`} />
                </button>
              </div>
            </div>

            {/* 導入済みプラグイン一覧 */}
            {installedPlugins.length === 0 ? (
              <div className="text-center py-8 text-textSecondary border border-dashed border-border/60 rounded-xl">
                <p className="text-sm">
                  {L(
                    "導入されているプラグインはありません。",
                    "No format/action plugins installed.",
                    "尚未安装任何格式或操作插件。"
                  )}
                </p>
                <p className="text-xs text-textSecondary/70 mt-1">
                  {L(
                    "上の「ZIPから追加...」または「フォルダから追加...」からプラグインを導入できます。",
                    "Use 'Import from ZIP...' or 'Import from Folder...' to add a plugin.",
                    "可通过上方的“从 ZIP 导入...”或“从文件夹导入...”来添加插件。"
                  )}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {installedPlugins.map((plugin) => (
                  <div
                    key={plugin.id}
                    className={`p-4 border rounded-lg transition ${
                      plugin.enabled
                        ? "bg-surfaceLight/40 border-border/80"
                        : "bg-surfaceLight/10 border-border/40 opacity-70"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-sm text-textPrimary">
                            {plugin.name}
                          </span>
                          {plugin.version && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface border border-border/60 text-textSecondary">
                              v{plugin.version}
                            </span>
                          )}
                          <span className="text-[10px] font-mono text-textSecondary/80">
                            ({plugin.id})
                          </span>
                        </div>
                        {plugin.description && (
                          <p className="text-xs text-textSecondary mt-1 leading-relaxed">
                            {plugin.description}
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-3 mt-2.5 text-[11px] text-textSecondary">
                          {plugin.extensions.length > 0 && (
                            <div className="flex items-center gap-1">
                              <span>{L("対応拡張子:", "Formats:", "支持格式：")}</span>
                              {plugin.extensions.map((ext) => (
                                <span
                                  key={ext}
                                  className="px-1.5 py-0.5 bg-accent/15 text-accent rounded font-mono font-medium"
                                >
                                  .{ext}
                                </span>
                              ))}
                            </div>
                          )}
                          {plugin.actionNames.length > 0 && (
                            <div className="flex items-center gap-1">
                              <span>{L("右クリック連携:", "Menu:", "右键菜单：")}</span>
                              <span className="text-textPrimary font-medium">
                                {plugin.actionNames.join(", ")}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>

                      {/* ON/OFF 切替 */}
                      <label className="flex items-center gap-2 cursor-pointer select-none shrink-0">
                        <input
                          type="checkbox"
                          checked={plugin.enabled}
                          onChange={(e) => handleTogglePlugin(plugin, e.target.checked)}
                          className="w-4 h-4 rounded text-accent focus:ring-accent"
                        />
                        <span className="text-xs font-medium">
                          {plugin.enabled
                            ? L("有効", "Enabled", "已启用")
                            : L("無効", "Disabled", "已禁用")}
                        </span>
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* タブ2: 類似画像Web検索エンジン設定 */}
        {activeTab === "search" && (
          <div className="p-6 overflow-y-auto flex-1 space-y-4">
            <div className="p-3.5 rounded-lg bg-surfaceLight/40 border border-border/80 space-y-2">
              <label className="block text-xs font-semibold text-textPrimary">
                {L(
                  "デフォルト検索エンジン（メイン項目クリック時に即座に起動）",
                  "Default Search Engine (1-Click Search)",
                  "默认搜索引擎（单击主菜单项立即搜索）"
                )}
              </label>
              <select
                value={defaultEngineId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setDefaultEngineId(nextId);
                  handleUpdateSearchEngine(nextId, "enabled", true);
                }}
                className="w-full px-3 py-1.5 bg-surface border border-border rounded text-sm text-textPrimary focus:border-accent outline-none"
              >
                {searchEngines.map((eng) => (
                  <option key={eng.id} value={eng.id}>
                    {eng.name || eng.id}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-textSecondary leading-relaxed">
                {L(
                  "公開されている直リンク画像URLはURL指定で直接検索し、ローカル画像やWeb記事ページ由来の画像は Google Lens / Bing / SauceNAO / Yandex でブラウザ自動送信または直接通信により自動検索します。未対応エンジンや送信失敗時は、クリップボードへ画像をコピーした状態で検索ページを開くため、ブラウザ上で Ctrl+V を押して貼り付け検索できます。",
                  "Direct public image URLs are searched via URL template; local images and web page images are automatically searched on Google Lens, Bing, SauceNAO, or Yandex via browser auto-submit or direct upload. If an engine is unsupported or automatic search fails, the image is copied to your clipboard so you can press Ctrl+V in your browser to search.",
                  "公开的图片直链 URL 将直接通过 URL 模板搜索；本地图片及来自网页文章的图片会通过浏览器自动提交或直接上传在 Google Lens / Bing / SauceNAO / Yandex 自动搜索。遇到不支持的引擎或自动搜索失败时，系统会先将图片复制到剪贴板并打开搜索页，随后可在浏览器中按 Ctrl+V 粘贴搜索。"
                )}
              </p>
            </div>

            <div className="space-y-3">
              {searchEngines.map((eng) => {
                const isDefault = eng.id === defaultEngineId;
                return (
                  <div
                    key={eng.id}
                    className={`p-4 border rounded-lg space-y-3 transition ${
                      eng.enabled
                        ? "bg-surfaceLight/40 border-border/80"
                        : "bg-surfaceLight/10 border-border/40 opacity-70"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <input
                          type="checkbox"
                          id={`search-enabled-${eng.id}`}
                          checked={eng.enabled}
                          onChange={(e) =>
                            handleUpdateSearchEngine(eng.id, "enabled", e.target.checked)
                          }
                          className="w-4 h-4 rounded text-accent focus:ring-accent"
                        />
                        <label
                          htmlFor={`search-enabled-${eng.id}`}
                          className="text-sm font-semibold text-textPrimary cursor-pointer"
                        >
                          {eng.name ||
                            L("カスタム検索エンジン", "Custom Engine", "自定义搜索引擎")}
                        </label>
                        {eng.builtin && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface border border-border/60 text-textSecondary">
                            {L("プリセット", "Preset", "预设")}
                          </span>
                        )}
                        {isDefault && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-accent/20 text-accent font-semibold border border-accent/40">
                            {L("デフォルト", "Default", "默认")}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        {!isDefault && (
                          <button
                            type="button"
                            onClick={() => {
                              setDefaultEngineId(eng.id);
                              handleUpdateSearchEngine(eng.id, "enabled", true);
                            }}
                            className="px-2 py-1 text-[11px] bg-surface hover:bg-surfaceLight border border-border rounded text-textSecondary hover:text-textPrimary transition"
                          >
                            {L("デフォルトに設定", "Set as Default", "设为默认")}
                          </button>
                        )}
                        {!eng.builtin && (
                          <button
                            type="button"
                            onClick={() => handleDeleteSearchEngine(eng.id)}
                            title={L("検索エンジンを削除", "Delete engine", "删除搜索引擎")}
                            className="p-1.5 text-textSecondary hover:text-red-400 hover:bg-surfaceLight rounded transition"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    {eng.builtin ? (
                      <div className="text-[11px] text-textSecondary font-mono space-y-0.5 break-all">
                        <div>
                          <span className="text-textSecondary/70">URL: </span>
                          {eng.urlTemplate ||
                            L(
                              "(クリップボード貼り付け専用)",
                              "(Clipboard Paste Only)",
                              "（仅限剪贴板粘贴）"
                            )}
                        </div>
                        <div>
                          <span className="text-textSecondary/70">Paste: </span>
                          {eng.pasteUrl}
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2.5 pt-1">
                        <div>
                          <label className="block text-xs font-medium text-textSecondary mb-1">
                            {L("表示名", "Display Name", "显示名称")}
                            <span className="text-red-400 ml-0.5">*</span>
                          </label>
                          <input
                            type="text"
                            value={eng.name}
                            placeholder={L("例: TinEye", "e.g. TinEye", "例如：TinEye")}
                            onChange={(e) =>
                              handleUpdateSearchEngine(eng.id, "name", e.target.value)
                            }
                            className="w-full px-3 py-1.5 bg-surface border border-border rounded text-sm focus:border-accent outline-none"
                          />
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-medium text-textSecondary mb-1">
                              {L(
                                "URL検索テンプレート（{url} 任意）",
                                "URL Search Template ({url} optional)",
                                "URL 搜索模板（可选填 {url}）"
                              )}
                            </label>
                            <input
                              type="text"
                              value={eng.urlTemplate ?? ""}
                              placeholder="https://example.com/search?url={url}"
                              onChange={(e) =>
                                handleUpdateSearchEngine(eng.id, "urlTemplate", e.target.value)
                              }
                              className="w-full px-3 py-1.5 bg-surface border border-border rounded text-xs font-mono focus:border-accent outline-none"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-textSecondary mb-1">
                              {L(
                                "貼り付け検索ページURL (pasteUrl)",
                                "Paste Search Page URL",
                                "粘贴搜索页面 URL"
                              )}
                              <span className="text-red-400 ml-0.5">*</span>
                            </label>
                            <input
                              type="text"
                              value={eng.pasteUrl}
                              placeholder="https://example.com/"
                              onChange={(e) =>
                                handleUpdateSearchEngine(eng.id, "pasteUrl", e.target.value)
                              }
                              className="w-full px-3 py-1.5 bg-surface border border-border rounded text-xs font-mono focus:border-accent outline-none"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              onClick={handleAddSearchEngine}
              className="w-full py-2.5 border border-dashed border-border/80 hover:border-accent/80 hover:bg-accent/5 text-textSecondary hover:text-accent rounded-lg flex items-center justify-center gap-2 text-sm font-medium transition"
            >
              <Plus className="w-4 h-4" />
              {L("＋ 検索エンジンを追加", "Add Search Engine", "＋ 添加搜索引擎")}
            </button>
          </div>
        )}

        {/* タブ3: カスタム外部アプリ連携 */}
        {activeTab === "custom" && (
          <div className="p-6 overflow-y-auto flex-1 space-y-4">
            {items.length === 0 ? (
              <div className="text-center py-8 text-textSecondary border border-dashed border-border/60 rounded-xl">
                <p className="text-sm">
                  {L(
                    "カスタムメニュー項目はまだ登録されていません。",
                    "No custom menu items registered.",
                    "尚未注册任何自定义菜单项。"
                  )}
                </p>
                <p className="text-xs text-textSecondary/70 mt-1">
                  {L(
                    "「+ 項目を追加」ボタンを押して外部アプリケーションを登録できます。",
                    "Click the button below to add an external application.",
                    "点击下方按钮即可添加外部应用程序。"
                  )}
                </p>
              </div>
            ) : (
              items.map((item, idx) => (
                <div
                  key={item.id}
                  className="p-4 bg-surfaceLight/40 border border-border/60 rounded-lg space-y-3 relative group"
                >
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        id={`enabled-${item.id}`}
                        checked={item.enabled}
                        onChange={(e) =>
                          handleUpdateItem(item.id, "enabled", e.target.checked)
                        }
                        className="w-4 h-4 rounded text-accent focus:ring-accent"
                      />
                      <label
                        htmlFor={`enabled-${item.id}`}
                        className="text-xs font-medium cursor-pointer"
                      >
                        {L("有効", "Enabled", "已启用")}
                      </label>
                      <span className="text-xs text-textSecondary ml-2">
                        #{idx + 1}
                      </span>
                    </div>

                    <button
                      onClick={() => handleDeleteItem(item.id)}
                      title={L("項目を削除", "Delete item", "删除项目")}
                      className="p-1.5 text-textSecondary hover:text-red-400 hover:bg-surfaceLight rounded transition"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-textSecondary mb-1">
                        {L("表示名", "Display Name", "显示名称")}
                        <span className="text-red-400 ml-0.5">*</span>
                      </label>
                      <input
                        type="text"
                        value={item.name}
                        placeholder={L(
                          "例: ペイントで開く",
                          "e.g. PaintTool SAI",
                          "例如：用画图打开"
                        )}
                        onChange={(e) =>
                          handleUpdateItem(item.id, "name", e.target.value)
                        }
                        className="w-full px-3 py-1.5 bg-surface border border-border rounded text-sm focus:border-accent outline-none"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-textSecondary mb-1">
                        {L(
                          "アプリパス / 実行コマンド",
                          "Application Path / Command",
                          "应用路径 / 执行命令"
                        )}
                        <span className="text-red-400 ml-0.5">*</span>
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={item.appPath}
                          placeholder={L(
                            "例: mspaint.exe または フルパス",
                            "e.g. mspaint.exe or C:\\...",
                            "例如：mspaint.exe 或完整路径"
                          )}
                          onChange={(e) =>
                            handleUpdateItem(item.id, "appPath", e.target.value)
                          }
                          className="flex-1 min-w-0 px-3 py-1.5 bg-surface border border-border rounded text-sm focus:border-accent outline-none"
                        />
                        {isTauriEnv && !isMobileEnv && (
                          <button
                            type="button"
                            onClick={() => handleBrowseCustomApp(item.id)}
                            title={L(
                              "実行ファイルを選択",
                              "Browse executable file",
                              "选择可执行文件"
                            )}
                            className="px-2.5 py-1.5 bg-surface hover:bg-surfaceLight border border-border rounded text-xs text-textSecondary hover:text-textPrimary transition shrink-0"
                          >
                            {L("参照...", "Browse...", "浏览...")}
                          </button>
                        )}
                      </div>
                      <p className="text-[10px] text-textSecondary mt-0.5">
                        {L(
                          'フルパスまたはコマンド名を入力（前後の " は保存時に自動除去されます）',
                          'Enter full path or command name (surrounding quotes are stripped on save)',
                          '输入完整路径或命令名（保存时会自动去除首尾引号）'
                        )}
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-textSecondary mb-1">
                        {L("引数テンプレート", "Arguments Template", "参数模板")}
                      </label>
                      <input
                        type="text"
                        value={item.args ?? "{path}"}
                        placeholder="{path}"
                        onChange={(e) =>
                          handleUpdateItem(item.id, "args", e.target.value)
                        }
                        className="w-full px-3 py-1.5 bg-surface border border-border rounded text-sm focus:border-accent outline-none font-mono text-xs"
                      />
                      <p className="text-[10px] text-textSecondary mt-0.5">
                        {L(
                          '"{path}" が実際のファイルパスに置換されます',
                          '"{path}" is replaced with the image file path',
                          '"{path}" 将被替换为实际图片文件路径'
                        )}
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-textSecondary mb-1">
                        {L(
                          "対象拡張子（カンマ区切り）",
                          "Target Extensions (comma separated)",
                          "目标扩展名（逗号分隔）"
                        )}
                      </label>
                      <input
                        type="text"
                        value={(item.targetExtensions || []).join(", ")}
                        placeholder={L(
                          "例: png, jpg, clip（空欄で全形式）",
                          "e.g. png, jpg, clip (blank for all)",
                          "例如：png, jpg, clip（留空表示全部格式）"
                        )}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const exts = raw
                            .split(",")
                            .map((s) => s.trim())
                            .filter((s) => s.length > 0);
                          handleUpdateItem(item.id, "targetExtensions", exts);
                        }}
                        className="w-full px-3 py-1.5 bg-surface border border-border rounded text-sm focus:border-accent outline-none"
                      />
                      <p className="text-[10px] text-textSecondary mt-0.5">
                        {L(
                          "空欄の場合は全フォーマットで表示されます",
                          "Leave blank to match all supported formats",
                          "留空时将对所有支持的格式显示"
                        )}
                      </p>
                    </div>
                  </div>
                </div>
              ))
            )}

            <button
              onClick={handleAddItem}
              className="w-full py-2.5 border border-dashed border-border/80 hover:border-accent/80 hover:bg-accent/5 text-textSecondary hover:text-accent rounded-lg flex items-center justify-center gap-2 text-sm font-medium transition"
            >
              <Plus className="w-4 h-4" />
              {L("項目を追加", "Add Custom Item", "添加自定义项")}
            </button>
          </div>
        )}

        {/* フッター */}
        <div className="px-6 py-3.5 border-t border-border/60 bg-surface/50 flex items-center justify-end gap-3">
          {activeTab === "plugins" ? (
            <button
              onClick={close}
              className="px-5 py-2 bg-accent hover:bg-accent/90 text-white text-sm font-medium rounded-lg transition"
            >
              {L("閉じる", "Done", "完成")}
            </button>
          ) : (
            <>
              <button
                onClick={close}
                disabled={isSaving}
                className="px-4 py-2 text-sm text-textSecondary hover:text-textPrimary transition"
              >
                {L("キャンセル", "Cancel", "取消")}
              </button>
              <button
                onClick={handleSave}
                disabled={isSaving}
                className="px-5 py-2 bg-accent hover:bg-accent/90 text-white text-sm font-medium rounded-lg transition flex items-center gap-1.5 disabled:opacity-50"
              >
                <Check className="w-4 h-4" />
                {isSaving
                  ? L("保存中...", "Saving...", "保存中...")
                  : L("設定を保存", "Save Settings", "保存设置")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
