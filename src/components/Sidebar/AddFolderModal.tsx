import React, { useState, useEffect } from "react";
import { useTranslation } from "../../locales";
import { backendApi } from "../../lib/ipc";
import { isMobileEnvironment } from "../../lib/thumbUrl";
import type { PresetFolder } from "../../types/generated/PresetFolder";

interface AddFolderModalProps {
  /** モーダルが開いているかどうか */
  isOpen: boolean;
  /** モーダルを閉じるハンドラ */
  onClose: () => void;
  /** フォルダパスが選択または入力された際のコールバック */
  onSelectPath: (path: string) => Promise<void>;
}

/**
 * フォルダ追加モーダルコンポーネント（モバイル向けプリセット＋デスクトップ・Web向け手動パス入力対応）
 *
 * 変更理由: Android 等のモバイル環境において、ネイティブのフォルダ選択ダイアログ
 * （Folder picker is not implemented on mobile）が利用できない制約を解消し、
 * またブラウザ／自動特定失敗時にも手動パス入力で監視フォルダを追加できるようにするため。
 * デスクトップ／ブラウザ環境では Android 固有の表記や権限設定を非表示にする。
 */
export const AddFolderModal: React.FC<AddFolderModalProps> = ({
  isOpen,
  onClose,
  onSelectPath,
}) => {
  const { t } = useTranslation();
  const isMobile = isMobileEnvironment();
  const [presets, setPresets] = useState<PresetFolder[]>([]);
  const [customPath, setCustomPath] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allFilesGranted, setAllFilesGranted] = useState<boolean>(false);

  // プラットフォーム推奨プリセットおよび全ファイルアクセス権限状態の取得
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (!isMobile) {
      setPresets([]);
      setAllFilesGranted(true);
      return;
    }

    backendApi
      .checkAllFilesAccess()
      .then((granted) => setAllFilesGranted(Boolean(granted)))
      .catch(() => setAllFilesGranted(false));

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        backendApi
          .checkAllFilesAccess()
          .then((granted) => setAllFilesGranted(Boolean(granted)))
          .catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    backendApi.getPlatformInfo()
      .then((info) => {
        if (info.presets && info.presets.length > 0) {
          setPresets(info.presets);
        } else {
          // デフォルトのAndroid標準候補
          setPresets([
            { name: "📷 カメラ (Camera)", path: "/storage/emulated/0/DCIM/Camera", exists: true },
            { name: "📁 DCIM 全体", path: "/storage/emulated/0/DCIM", exists: true },
            { name: "🖼️ ピクチャ (Pictures)", path: "/storage/emulated/0/Pictures", exists: true },
            { name: "📥 ダウンロード (Download)", path: "/storage/emulated/0/Download", exists: true },
            { name: "💾 内部ストレージ", path: "/storage/emulated/0", exists: true },
          ]);
        }
      })
      .catch(() => {
        setPresets([
          { name: "📷 カメラ (Camera)", path: "/storage/emulated/0/DCIM/Camera", exists: true },
          { name: "📁 DCIM 全体", path: "/storage/emulated/0/DCIM", exists: true },
          { name: "🖼️ ピクチャ (Pictures)", path: "/storage/emulated/0/Pictures", exists: true },
          { name: "📥 ダウンロード (Download)", path: "/storage/emulated/0/Download", exists: true },
        ]);
      });

    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [isOpen, isMobile]);

  // Escapeキーで閉じる
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleRequestAllFilesAccess = async () => {
    try {
      const granted = await backendApi.requestAllFilesAccess();
      setAllFilesGranted(Boolean(granted));
    } catch (err: any) {
      setError(err?.message || String(err));
    }
  };

  // プリセットクリック時の処理
  const handleSelectPreset = async (path: string) => {
    try {
      setIsSubmitting(true);
      setError(null);
      await onSelectPath(path);
      onClose();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  // 手動入力パス追加時の処理
  const handleCustomSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customPath.trim();
    if (!trimmed) return;
    try {
      setIsSubmitting(true);
      setError(null);
      await onSelectPath(trimmed);
      setCustomPath("");
      onClose();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fadeIn"
    >
      <div
        className="w-full max-w-lg bg-neutral-900 border border-neutral-800 rounded-xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* モーダルヘッダー */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-neutral-800">
          <div className="flex items-center gap-2">
            <span className="text-xl">📂</span>
            <h3 className="font-semibold text-neutral-100 text-base">
              {isMobile ? t("sidebar.mobileAddFolderTitle") : t("sidebar.addFolder")}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-neutral-400 hover:text-neutral-200 hover:bg-neutral-800 transition-colors"
            title={t("common.close")}
          >
            ✕
          </button>
        </div>

        {/* モーダル本体 */}
        <div className="p-5 overflow-y-auto space-y-5">
          {error && (
            <div className="p-3 text-xs bg-red-950/60 border border-red-800/80 text-red-200 rounded-lg">
              {error}
            </div>
          )}

          {/* プリセット候補一覧（モバイル環境または候補がある場合のみ表示） */}
          {(isMobile || presets.length > 0) && (
            <div>
              <div className="text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2.5">
                {t("sidebar.mobilePresetsTitle")}
              </div>
              <div className="space-y-2">
                {presets.map((preset) => (
                  <button
                    key={preset.path}
                    disabled={isSubmitting}
                    onClick={() => handleSelectPreset(preset.path)}
                    className="w-full text-left p-3 rounded-lg border border-neutral-800 bg-neutral-800/40 hover:bg-neutral-800 hover:border-neutral-700 transition-all flex items-center justify-between group active:scale-[0.99] disabled:opacity-50"
                  >
                    <div className="min-w-0 pr-3">
                      <div className="font-medium text-sm text-neutral-200 group-hover:text-white flex items-center gap-2">
                        <span>{preset.name}</span>
                      </div>
                      <div className="text-xs text-neutral-400 truncate mt-0.5 font-mono">
                        {preset.path}
                      </div>
                    </div>
                    <span className="shrink-0 text-xs px-2 py-0.5 rounded border border-indigo-500/30 bg-indigo-500/10 text-indigo-400 font-medium">
                      {t("common.add")}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 手動パス入力フォーム */}
          <div className={isMobile || presets.length > 0 ? "pt-2 border-t border-neutral-800/80" : ""}>
            <div className="text-xs font-semibold text-neutral-400 uppercase tracking-wider mb-2.5">
              {t("sidebar.mobileCustomPathTitle")}
            </div>
            <form onSubmit={handleCustomSubmit} className="flex gap-2">
              <input
                type="text"
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
                placeholder={isMobile ? t("sidebar.mobileCustomPathPlaceholder") : "C:\\Pictures"}
                disabled={isSubmitting}
                className="flex-1 px-3 py-2 text-sm bg-neutral-950 border border-neutral-800 rounded-lg text-neutral-100 placeholder-neutral-500 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="submit"
                disabled={isSubmitting || !customPath.trim()}
                className="px-4 py-2 text-sm font-medium bg-indigo-600 text-white rounded-lg hover:bg-indigo-500 disabled:opacity-50 transition-colors shrink-0"
              >
                {t("common.add")}
              </button>
            </form>
          </div>

          {/* 権限に関する注釈および全ファイルアクセス設定ボタン（モバイル環境のみ） */}
          {isMobile && (
            <div className="p-3 bg-neutral-800/30 border border-neutral-800/50 rounded-lg space-y-2.5">
              <p className="text-xs text-neutral-400 leading-relaxed">
                {t("sidebar.mobilePermissionNotice")}
              </p>
              {allFilesGranted ? (
                <div className="text-xs text-emerald-400 font-medium">
                  {t("sidebar.mobileAllFilesGranted")}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleRequestAllFilesAccess}
                  className="w-full py-2 px-3 text-xs font-medium bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/40 rounded-lg transition-colors"
                >
                  {t("sidebar.mobileGrantAllFilesBtn")}
                </button>
              )}
            </div>
          )}
        </div>

        {/* モーダルフッター */}
        <div className="px-5 py-3 border-t border-neutral-800 bg-neutral-900/50 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-neutral-300 hover:text-white bg-neutral-800 hover:bg-neutral-700 rounded-lg transition-colors"
          >
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
};
