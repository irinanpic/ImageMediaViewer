import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  Clipboard,
  Download,
  ExternalLink,
  Palette,
  Send,
  Settings,
  X,
} from "lucide-react";
import { useTranslation } from "../../locales";
import {
  computeFloatingMenuPosition,
  readViewportMetrics,
  type FloatingMenuPositionResult,
} from "../../utils/menuPosition";
import type { BoardSendAppTarget } from "../../utils/moodboardAppTargets";

/**
 * 送信・出力メニュー内の共通セクション群の Props 定義
 *
 * 変更理由: 送信メニュー単体（{@link MoodboardSendMenu}）だけでなく、グループ枠右クリックメニューや
 * キャンバス右クリックメニュー内にも同一の「アプリで開く」「連携アプリ設定」「1枚画像出力」「出力オプション」
 * UIを重複なく埋め込めるようにするため。
 */
export interface MoodboardSendMenuSectionsProps {
  /** コンパクト（モバイル）レイアウトかどうか */
  isCompact: boolean;
  /** エクスポート処理を実行中かどうか */
  isExporting: boolean;
  /** 送信先候補の外部アプリ一覧 */
  appTargets: BoardSendAppTarget[];
  /** 背景を透過にするオプションの現在値 */
  transparentBg: boolean;
  /** 背景透過オプション変更コールバック */
  onChangeTransparentBg: (value: boolean) => void;
  /** 「グループ枠・タイトルを含める」オプションを表示するかどうか */
  showGroupFrameOption?: boolean;
  /** グループ枠・タイトルを含めるかの現在値 */
  includeGroupFrame?: boolean;
  /** グループ枠・タイトルオプション変更コールバック */
  onChangeIncludeGroupFrame?: (value: boolean) => void;
  /** グループ枠内に重なる付箋メモ件数（1件以上のときのみオプションを表示） */
  groupNotesCount?: number;
  /** 重なりメモを含めるかの現在値 */
  includeGroupNotes?: boolean;
  /** 重なりメモオプション変更コールバック */
  onChangeIncludeGroupNotes?: (value: boolean) => void;
  /** 外部アプリ・ドローソフト送信実行コールバック */
  onSendToApp: (target: BoardSendAppTarget) => void;
  /** クリップボードへの1枚画像コピーコールバック */
  onCopyClipboard: () => void;
  /** PNGファイル保存コールバック */
  onSavePng: () => void;
  /** 外部アプリ連携設定画面を開くコールバック */
  onOpenAppSettings: () => void;
  /** メニューを閉じるコールバック */
  onClose: () => void;
  /** 外部アプリセクションの見出しラベル（省略時は既定の翻訳文言） */
  appHeaderLabel?: string;
}

/**
 * 「ドローソフト・外部アプリで開く」「1枚画像として出力」「出力オプション」を描画する共通セクションコンポーネント
 *
 * @param props {@link MoodboardSendMenuSectionsProps}
 * @return メニューセクション群
 */
export const MoodboardSendMenuSections: React.FC<MoodboardSendMenuSectionsProps> = ({
  isCompact,
  isExporting,
  appTargets,
  transparentBg,
  onChangeTransparentBg,
  showGroupFrameOption = false,
  includeGroupFrame = true,
  onChangeIncludeGroupFrame,
  groupNotesCount = 0,
  includeGroupNotes = true,
  onChangeIncludeGroupNotes,
  onSendToApp,
  onCopyClipboard,
  onSavePng,
  onOpenAppSettings,
  onClose,
  appHeaderLabel,
}) => {
  const { t } = useTranslation();

  const primaryBtnClass = isCompact
    ? "w-full px-4 py-2.5 min-h-[44px] text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50"
    : "w-full px-3 py-1.5 text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50";

  const optionLabelClass = `flex items-center gap-2 text-textSecondary hover:text-textPrimary cursor-pointer ${
    isCompact ? "min-h-[44px] py-2.5 px-4 text-xs" : "py-1.5 px-3 text-[11px]"
  }`;

  const sectionHeaderClass = `${
    isCompact ? "px-4 py-1.5 text-[11px]" : "px-3 py-1 text-[10px]"
  } font-semibold text-textSecondary flex items-center gap-1.5`;

  const hasGroupNotesOption = groupNotesCount > 0;

  return (
    <>
      {/* ドローソフト・外部アプリで開くセクション */}
      <div className={sectionHeaderClass}>
        <Palette className="w-3 h-3 text-accent shrink-0" />
        <span>{appHeaderLabel || t("moodboard.exportOpenInAppHeader")}</span>
      </div>

      {appTargets.map((target) => (
        <button
          key={target.key}
          type="button"
          onClick={() => onSendToApp(target)}
          disabled={isExporting}
          className={primaryBtnClass}
        >
          <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-80" />
          <span className="truncate">{target.label}</span>
        </button>
      ))}

      <button
        type="button"
        onClick={() => {
          onClose();
          onOpenAppSettings();
        }}
        disabled={isExporting}
        className={`w-full text-left flex items-center gap-2 text-textSecondary hover:text-textPrimary hover:bg-surfaceLight/70 transition-colors cursor-pointer disabled:opacity-50 ${
          isCompact ? "px-4 py-2.5 min-h-[44px] text-xs" : "px-3 py-1.5 text-[11px]"
        }`}
      >
        <Settings className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">{t("moodboard.exportConfigureApps")}</span>
      </button>

      {/* 1枚画像として出力セクション */}
      <div className="my-1 border-t border-border/50" />
      <div className={sectionHeaderClass}>
        <span>{t("moodboard.exportSectionOutput")}</span>
      </div>

      <button
        type="button"
        onClick={onCopyClipboard}
        disabled={isExporting}
        className={primaryBtnClass}
      >
        <Clipboard className="w-4 h-4 shrink-0 text-accent" />
        <span className="truncate font-medium">{t("moodboard.exportCopyClipboard")}</span>
      </button>

      <button
        type="button"
        onClick={onSavePng}
        disabled={isExporting}
        className={primaryBtnClass}
      >
        <Download className="w-4 h-4 shrink-0 text-accent" />
        <span className="truncate font-medium">{t("moodboard.exportSavePng")}</span>
      </button>

      {/* 出力オプションセクション */}
      <div className="my-1 border-t border-border/50" />
      <label className={optionLabelClass}>
        <input
          type="checkbox"
          checked={transparentBg}
          onChange={(e) => onChangeTransparentBg(e.target.checked)}
          className="rounded border-border text-accent focus:ring-accent cursor-pointer"
        />
        <span>{t("moodboard.exportTransparentBg")}</span>
      </label>

      {showGroupFrameOption && onChangeIncludeGroupFrame && (
        <label className={optionLabelClass}>
          <input
            type="checkbox"
            checked={includeGroupFrame}
            onChange={(e) => onChangeIncludeGroupFrame(e.target.checked)}
            className="rounded border-border text-accent focus:ring-accent cursor-pointer"
          />
          <span>{t("moodboard.exportIncludeGroupFrame")}</span>
        </label>
      )}

      {hasGroupNotesOption && onChangeIncludeGroupNotes && (
        <label className={optionLabelClass}>
          <input
            type="checkbox"
            checked={includeGroupNotes}
            onChange={(e) => onChangeIncludeGroupNotes(e.target.checked)}
            className="rounded border-border text-accent focus:ring-accent cursor-pointer"
          />
          <span>{t("moodboard.exportIncludeGroupNotes", { count: groupNotesCount })}</span>
        </label>
      )}
    </>
  );
};

/**
 * ムードボードの送信・1枚画像出力メニューの Props 定義
 *
 * 変更理由: ボード全体（ツールバー）・グループ枠・複数選択範囲の3つのスコープで
 * 「ドローソフト・外部アプリで開く」「1枚画像としてコピー／PNG保存」「出力オプション」の
 * UI・レイアウト・タップ貫通防止ロジックを単一コンポーネントへ統合し重複を排除するため。
 */
export interface MoodboardSendMenuProps {
  /** メニューが表示されているかどうか */
  isOpen: boolean;
  /** コンパクト（モバイル）レイアウトかどうか */
  isCompact: boolean;
  /** エクスポート処理を実行中かどうか */
  isExporting: boolean;
  /** メニュー最上部に表示する対象スコープタイトル */
  title: string;
  /** 送信先候補の外部アプリ一覧 */
  appTargets: BoardSendAppTarget[];
  /** 背景を透過にするオプションの現在値 */
  transparentBg: boolean;
  /** 背景透過オプション変更コールバック */
  onChangeTransparentBg: (value: boolean) => void;
  /** 「グループ枠・タイトルを含める」オプションを表示するかどうか */
  showGroupFrameOption?: boolean;
  /** グループ枠・タイトルを含めるかの現在値 */
  includeGroupFrame?: boolean;
  /** グループ枠・タイトルオプション変更コールバック */
  onChangeIncludeGroupFrame?: (value: boolean) => void;
  /** グループ枠内に重なる付箋メモ件数（1件以上のときのみオプションを表示） */
  groupNotesCount?: number;
  /** 重なりメモを含めるかの現在値 */
  includeGroupNotes?: boolean;
  /** 重なりメモオプション変更コールバック */
  onChangeIncludeGroupNotes?: (value: boolean) => void;
  /** 外部アプリ・ドローソフト送信実行コールバック */
  onSendToApp: (target: BoardSendAppTarget) => void;
  /** クリップボードへの1枚画像コピーコールバック */
  onCopyClipboard: () => void;
  /** PNGファイル保存コールバック */
  onSavePng: () => void;
  /** 外部アプリ連携設定画面を開くコールバック */
  onOpenAppSettings: () => void;
  /** メニューを閉じるコールバック */
  onClose: () => void;
  /** デスクトップ表示時の配置モード（既定: `"bottom-right"`） */
  placement?: "bottom-right" | "top-center" | "floating";
  /** `placement === "floating"` 時のアンカー座標（クライアント座標系） */
  floatingPosition?: { x: number; y: number };
  /** 外部クリック判定用に親コンポーネントへ渡すメニューコンテナRef */
  menuRef?: React.RefObject<HTMLDivElement>;
  /** モバイル時バックドロップへ付与するカスタムイベントハンドラ群 */
  backdropHandlers?: React.HTMLAttributes<HTMLDivElement>;
}

/** `floating` 配置モード時の初期クランプ結果 */
const INITIAL_FLOATING_POSITION: FloatingMenuPositionResult = {
  x: 0,
  y: 0,
  maxWidth: 288,
  maxHeight: 480,
  needsScroll: false,
  submenuPlacement: "right",
};

/**
 * ボード全体・グループ・複数選択範囲で共通利用する「アプリに送る / 1枚画像出力」メニュー
 *
 * 変更理由:
 * - Rules of Hooks 準拠のためすべてのフック評価後に早期 return を配置する。
 * - `isCompact`（モバイル）時はタップ貫通防止付きバックドロップ＋ボトムシートとして表示し、
 *   デスクトップ `floating` 時は `computeFloatingMenuPosition` と `ResizeObserver` で画面端クランプを行う。
 *
 * @param props {@link MoodboardSendMenuProps}
 * @return 非表示時は `null`、表示時は現在のレイアウトに応じたメニュー要素
 */
export const MoodboardSendMenu: React.FC<MoodboardSendMenuProps> = ({
  isOpen,
  isCompact,
  isExporting,
  title,
  appTargets,
  transparentBg,
  onChangeTransparentBg,
  showGroupFrameOption = false,
  includeGroupFrame = true,
  onChangeIncludeGroupFrame,
  groupNotesCount = 0,
  includeGroupNotes = true,
  onChangeIncludeGroupNotes,
  onSendToApp,
  onCopyClipboard,
  onSavePng,
  onOpenAppSettings,
  onClose,
  placement = "bottom-right",
  floatingPosition,
  menuRef,
  backdropHandlers,
}) => {
  const { t } = useTranslation();
  const internalMenuRef = useRef<HTMLDivElement | null>(null);
  const internalBackdropTouchStartedRef = useRef(false);
  const [floatingClamped, setFloatingClamped] = useState<FloatingMenuPositionResult>(
    INITIAL_FLOATING_POSITION
  );

  // 内部Refと外部から渡された menuRef の両方を同期させる
  const assignMenuRef = useCallback(
    (node: HTMLDivElement | null) => {
      internalMenuRef.current = node;
      if (menuRef && "current" in menuRef) {
        (menuRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
      }
    },
    [menuRef]
  );

  // デスクトップ floating 時の画面端クランプ・最大高さ追従
  useLayoutEffect(() => {
    if (!isOpen || isCompact || placement !== "floating" || !floatingPosition) {
      return;
    }

    const updatePosition = () => {
      const el = internalMenuRef.current;
      const metrics = readViewportMetrics();
      const borderH = el ? Math.max(0, el.offsetHeight - el.clientHeight) : 2;
      const measuredWidth = el?.offsetWidth || 288;
      const measuredHeight = el
        ? Math.max(el.offsetHeight, el.scrollHeight + borderH) || 360
        : 360;

      const next = computeFloatingMenuPosition({
        anchorX: floatingPosition.x,
        anchorY: floatingPosition.y,
        menuWidth: measuredWidth,
        menuHeight: measuredHeight,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        safeArea: metrics.safeArea,
        isCompact: false,
      });

      setFloatingClamped((prev) => {
        if (
          prev.x === next.x &&
          prev.y === next.y &&
          prev.maxWidth === next.maxWidth &&
          prev.maxHeight === next.maxHeight &&
          prev.needsScroll === next.needsScroll &&
          prev.submenuPlacement === next.submenuPlacement
        ) {
          return prev;
        }
        return next;
      });
    };

    updatePosition();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && internalMenuRef.current) {
      observer = new ResizeObserver(() => {
        updatePosition();
      });
      observer.observe(internalMenuRef.current);
    }

    return () => {
      observer?.disconnect();
    };
  }, [
    isOpen,
    isCompact,
    placement,
    floatingPosition?.x,
    floatingPosition?.y,
    appTargets.length,
    showGroupFrameOption,
    groupNotesCount,
  ]);

  // すべてのフック評価後に早期 return
  if (!isOpen) return null;

  // 既定のタップ貫通防止バックドロップハンドラ（外部未指定時に使用）
  const resolvedBackdropHandlers: React.HTMLAttributes<HTMLDivElement> = backdropHandlers ?? {
    onPointerDown: (e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onTouchStart: (e) => {
      if (e.target !== e.currentTarget) return;
      internalBackdropTouchStartedRef.current = true;
      e.stopPropagation();
    },
    onTouchEnd: (e) => {
      const started = internalBackdropTouchStartedRef.current;
      internalBackdropTouchStartedRef.current = false;
      if (e.target !== e.currentTarget || !started) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    },
    onTouchCancel: () => {
      internalBackdropTouchStartedRef.current = false;
    },
    onClick: (e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    },
  };

  /**
   * 共通メニュー本体（1. スコープヘッダー → 2. アプリで開く → 3. 1枚画像出力 → 4. 出力オプション）
   */
  const renderMenuBody = (includeDesktopHeader: boolean) => (
    <>
      {includeDesktopHeader && (
        <div className="px-3 py-1.5 text-[11px] font-semibold text-textPrimary border-b border-border/50 flex items-center gap-1.5 mb-1">
          <Send className="w-3.5 h-3.5 text-accent shrink-0" />
          <span className="truncate">{title}</span>
        </div>
      )}
      <MoodboardSendMenuSections
        isCompact={isCompact}
        isExporting={isExporting}
        appTargets={appTargets}
        transparentBg={transparentBg}
        onChangeTransparentBg={onChangeTransparentBg}
        showGroupFrameOption={showGroupFrameOption}
        includeGroupFrame={includeGroupFrame}
        onChangeIncludeGroupFrame={onChangeIncludeGroupFrame}
        groupNotesCount={groupNotesCount}
        includeGroupNotes={includeGroupNotes}
        onChangeIncludeGroupNotes={onChangeIncludeGroupNotes}
        onSendToApp={onSendToApp}
        onCopyClipboard={onCopyClipboard}
        onSavePng={onSavePng}
        onOpenAppSettings={onOpenAppSettings}
        onClose={onClose}
      />
    </>
  );

  // モバイル（isCompact）時はタップ貫通防止バックドロップ付きボトムシートを表示
  if (isCompact) {
    return (
      <div
        {...resolvedBackdropHandlers}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-[1px] flex items-end justify-center"
      >
        <div
          ref={assignMenuRef}
          data-allow-scroll="true"
          onPointerDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            paddingBottom: "max(0.75rem, var(--sab))",
            touchAction: "pan-y",
          }}
          className="w-full max-w-lg bg-surface border-t border-border rounded-t-2xl shadow-2xl max-h-[75dvh] overflow-y-auto overscroll-contain text-sm text-textPrimary select-none animate-in fade-in duration-100"
        >
          <div className="sticky top-0 z-10 bg-surface border-b border-border/50 pt-2 pb-1.5 px-4">
            <div className="w-10 h-1 rounded-full bg-border mx-auto mb-2" />
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-textPrimary min-w-0">
                <Send className="w-3.5 h-3.5 text-accent shrink-0" />
                <span className="truncate">{title}</span>
              </div>
              <button
                type="button"
                onClick={onClose}
                title={t("common.close")}
                className="p-2 -mr-2 rounded-full text-textSecondary hover:text-textPrimary hover:bg-surfaceLight/60 transition cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="py-1.5">{renderMenuBody(false)}</div>
        </div>
      </div>
    );
  }

  // デスクトップ: floating 配置モード（computeFloatingMenuPosition による画面端クランプ）
  if (placement === "floating") {
    return (
      <div
        ref={assignMenuRef}
        data-allow-scroll="true"
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          position: "fixed",
          left: floatingClamped.x,
          top: floatingClamped.y,
          maxWidth: floatingClamped.maxWidth,
          maxHeight: floatingClamped.maxHeight,
          zIndex: 9999,
        }}
        className="w-72 bg-surface border border-border rounded-xl shadow-2xl py-1.5 text-xs text-textPrimary select-none animate-in fade-in duration-100 overflow-y-auto"
      >
        {renderMenuBody(true)}
      </div>
    );
  }

  // デスクトップ: 下部アクションバー上側配置モード（backdrop-blur / overflow-x-auto 外側から描画）
  if (placement === "top-center") {
    return (
      <div
        ref={assignMenuRef}
        data-allow-scroll="true"
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          bottom: "calc(5.25rem + var(--sab))",
          left: "50%",
          transform: "translateX(-50%)",
          maxHeight: "calc(100dvh - 7.5rem - var(--sat) - var(--sab))",
        }}
        className="fixed z-[60] w-72 bg-surface border border-border rounded-xl shadow-2xl py-1.5 text-xs text-textPrimary select-none animate-in fade-in duration-100 overflow-y-auto"
      >
        {renderMenuBody(true)}
      </div>
    );
  }

  // デスクトップ: 上部ツールバーボタン直下（既定 "bottom-right"）
  return (
    <div
      ref={assignMenuRef}
      data-allow-scroll="true"
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute top-full right-0 mt-1.5 w-72 bg-surface border border-border rounded-xl shadow-2xl py-1.5 z-50 text-xs text-textPrimary select-none animate-in fade-in duration-100 max-h-[70vh] overflow-y-auto"
    >
      {renderMenuBody(true)}
    </div>
  );
};
