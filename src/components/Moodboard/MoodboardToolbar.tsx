import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  BoxSelect,
  Check,
  ChevronDown,
  ClipboardPaste,
  LayoutGrid,
  Maximize2,
  Pencil,
  Share,
  StickyNote,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "../../locales";
import type { MoodboardLayoutMode } from "../../utils/moodboardLayout";

/**
 * ムードボード上部ツールバーの Props 定義
 *
 * 変更理由: 肥大化していた MoodboardCanvas.tsx からデスクトップ・モバイル共通の上部ツールバー責務を分離し、
 * 並べ替えモード選択メニュー・複数選択モード切替・エクスポート・ズーム操作を統一管理するため。
 */
export interface MoodboardToolbarProps {
  /** コンパクト（モバイル）レイアウトかどうか */
  isCompact: boolean;
  /** 現在表示中のボード名 */
  boardName: string;
  /** 配置済み画像アイテム数 */
  itemsCount: number;
  /** 配置済みメモ数 */
  notesCount: number;
  /** ヘッダーボード名の編集モード中かどうか */
  isRenamingBoard: boolean;
  /** ヘッダーボード名編集入力値 */
  boardNameInput: string;
  /** ボード名編集開始コールバック */
  onStartRenameBoard: () => void;
  /** ボード名入力変更コールバック */
  onChangeBoardNameInput: (value: string) => void;
  /** ボード名編集確定コールバック */
  onCommitRenameBoard: () => void;
  /** ボード名編集キャンセルコールバック */
  onCancelRenameBoard: () => void;
  /** タイムライン画面へ戻るコールバック */
  onBackToTimeline: () => void;
  /** クリップボード画像貼り付けコールバック */
  onPasteClick: () => void;
  /** 新規メモ追加コールバック */
  onCreateNote: () => void;
  /** 複数選択モードが有効かどうか */
  isMultiSelectMode: boolean;
  /** 複数選択モード切替コールバック */
  onToggleMultiSelectMode: () => void;
  /** 自動並べ替え実行コールバック */
  onAutoArrange: (mode: MoodboardLayoutMode) => void;
  /** エクスポートメニューが開いているかどうか */
  isExportMenuOpen: boolean;
  /** エクスポート処理実行中かどうか */
  isExporting: boolean;
  /** エクスポートメニューボタンのラッパーRef */
  exportMenuRef: React.RefObject<HTMLDivElement>;
  /** エクスポートメニュー開閉トグルコールバック */
  onToggleExportMenu: () => void;
  /** デスクトップ表示時にボタン直下へ描画するエクスポートポップオーバー要素 */
  exportPopoverContent?: React.ReactNode;
  /** 現在のズーム倍率 */
  zoom: number;
  /** ズーム拡大コールバック */
  onZoomIn: () => void;
  /** ズーム縮小コールバック */
  onZoomOut: () => void;
  /** 全体表示（Fit All）コールバック */
  onFitAll: () => void;
  /** ズームおよびパン位置リセットコールバック */
  onZoomReset: () => void;
}

/**
 * ムードボード上部ツールバーコンポーネント（デスクトップ・モバイル共通）
 *
 * 変更理由: ボード名変更、貼り付け、メモ追加、複数選択モード、2種類の自動並べ替えメニュー、
 * エクスポート連携、ズーム操作を一貫したUIとして分離し保守性を高めるため。
 *
 * @param props {@link MoodboardToolbarProps}
 * @return レンダリングされたツールバー要素
 */
export const MoodboardToolbar: React.FC<MoodboardToolbarProps> = ({
  isCompact,
  boardName,
  itemsCount,
  notesCount,
  isRenamingBoard,
  boardNameInput,
  onStartRenameBoard,
  onChangeBoardNameInput,
  onCommitRenameBoard,
  onCancelRenameBoard,
  onBackToTimeline,
  onPasteClick,
  onCreateNote,
  isMultiSelectMode,
  onToggleMultiSelectMode,
  onAutoArrange,
  isExportMenuOpen,
  isExporting,
  exportMenuRef,
  onToggleExportMenu,
  exportPopoverContent,
  zoom,
  onZoomIn,
  onZoomOut,
  onFitAll,
  onZoomReset,
}) => {
  const { t } = useTranslation();
  const [isArrangeMenuOpen, setIsArrangeMenuOpen] = useState(false);
  const arrangeMenuRef = useRef<HTMLDivElement>(null);
  const arrangePopoverRef = useRef<HTMLDivElement>(null);

  // 並べ替えメニュー外クリックおよび Esc キーでメニューを閉じる
  useEffect(() => {
    if (!isArrangeMenuOpen) return;

    const handlePointerDownOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      const inTrigger = arrangeMenuRef.current?.contains(target);
      const inPopover = arrangePopoverRef.current?.contains(target);
      if (!inTrigger && !inPopover) {
        setIsArrangeMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setIsArrangeMenuOpen(false);
      }
    };

    window.addEventListener("pointerdown", handlePointerDownOutside);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isArrangeMenuOpen]);

  const hasElements = itemsCount > 0 || notesCount > 0;

  const handleSelectArrangeMode = (mode: MoodboardLayoutMode) => {
    setIsArrangeMenuOpen(false);
    onAutoArrange(mode);
  };

  /**
   * 並べ替えモード選択メニューの内容
   */
  const renderArrangeMenuItems = () => (
    <div className="py-1" data-allow-scroll="true">
      <button
        type="button"
        onClick={() => handleSelectArrangeMode("preserveSize")}
        className={`w-full text-left flex flex-col gap-0.5 hover:bg-accent/15 hover:text-textPrimary transition-colors cursor-pointer ${
          isCompact ? "px-4 py-3 min-h-[48px]" : "px-3 py-2"
        }`}
      >
        <span className="font-medium text-xs text-textPrimary">
          {t("moodboard.arrangePreserveSize")}
        </span>
        <span className="text-[10px] leading-snug text-textSecondary">
          {t("moodboard.arrangePreserveSizeDesc")}
        </span>
      </button>
      <div className="my-1 border-t border-border/50" />
      <button
        type="button"
        onClick={() => handleSelectArrangeMode("uniformWidth")}
        className={`w-full text-left flex flex-col gap-0.5 hover:bg-accent/15 hover:text-textPrimary transition-colors cursor-pointer ${
          isCompact ? "px-4 py-3 min-h-[48px]" : "px-3 py-2"
        }`}
      >
        <span className="font-medium text-xs text-textPrimary">
          {t("moodboard.arrangeUniformWidth")}
        </span>
        <span className="text-[10px] leading-snug text-textSecondary">
          {t("moodboard.arrangeUniformWidthDesc")}
        </span>
      </button>
    </div>
  );

  if (isCompact) {
    return (
      <>
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute z-50 flex items-center justify-between gap-2 bg-surface/95 backdrop-blur-md px-3 py-1.5 rounded-xl border border-border/50 shadow-xl text-xs"
          style={{
            top: "calc(0.5rem + var(--sat))",
            left: "calc(0.5rem + var(--sal))",
            right: "calc(0.5rem + var(--sar))",
          }}
        >
          {/* 左側: タイムラインに戻る & ボード名 */}
          <div className="flex items-center gap-2 min-w-0 truncate">
            <button
              type="button"
              onClick={onBackToTimeline}
              className="flex items-center gap-1 text-xs text-textSecondary hover:text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight px-2 py-1 rounded transition shrink-0 active:scale-95"
              title={t("moodboard.backToTimeline")}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            {isRenamingBoard ? (
              <input
                type="text"
                autoFocus
                value={boardNameInput}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => onChangeBoardNameInput(e.target.value)}
                onBlur={onCommitRenameBoard}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCommitRenameBoard();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    onCancelRenameBoard();
                  }
                  e.stopPropagation();
                }}
                className="min-w-0 w-32 bg-background border border-accent rounded px-1.5 py-0.5 text-xs font-semibold text-textPrimary focus:outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={onStartRenameBoard}
                title={t("moodboard.renameBoardTooltip")}
                className="flex items-center gap-1 font-semibold text-xs text-textPrimary hover:text-accent truncate transition cursor-pointer"
              >
                <span className="truncate">{boardName || t("moodboard.defaultBoardName")}</span>
                <Pencil className="w-3 h-3 opacity-60 shrink-0" />
              </button>
            )}
            <span className="text-[10px] text-textSecondary shrink-0">({itemsCount})</span>
          </div>

          {/* 右側: 貼り付け、メモ追加、複数選択、並べ替え、エクスポート、ズーム */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onPasteClick}
              className="flex items-center gap-1 text-xs text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border border-border/60 px-2 py-1 rounded transition active:scale-95 shrink-0"
              title={t("moodboard.pasteTooltip")}
            >
              <ClipboardPaste className="w-3.5 h-3.5 text-accent" />
              <span className="hidden sm:inline">{t("moodboard.pasteBtn")}</span>
            </button>

            <button
              type="button"
              onClick={onCreateNote}
              className="flex items-center gap-1 text-xs text-white bg-accent hover:bg-accent/90 px-2 py-1 rounded shadow-sm transition active:scale-95 font-medium shrink-0"
              title={t("moodboard.addNoteTooltip")}
            >
              <StickyNote className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t("moodboard.addNoteBtn")}</span>
            </button>

            <button
              type="button"
              onClick={onToggleMultiSelectMode}
              className={`flex items-center gap-1 p-1.5 border rounded transition active:scale-95 shrink-0 ${
                isMultiSelectMode
                  ? "bg-accent text-white border-accent shadow-sm"
                  : "text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border-border/60"
              }`}
              title={t("moodboard.multiSelectModeTooltip")}
            >
              <BoxSelect className={`w-3.5 h-3.5 ${isMultiSelectMode ? "text-white" : "text-accent"}`} />
              <span className="hidden md:inline text-xs">{t("moodboard.multiSelectModeBtn")}</span>
            </button>

            {hasElements && (
              <>
                <div ref={arrangeMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => setIsArrangeMenuOpen((prev) => !prev)}
                    className={`flex items-center gap-0.5 p-1.5 text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border rounded transition active:scale-95 shrink-0 ${
                      isArrangeMenuOpen ? "border-accent bg-surfaceLight" : "border-border/60"
                    }`}
                    title={t("moodboard.autoArrangeTooltip")}
                  >
                    <LayoutGrid className="w-3.5 h-3.5 text-accent" />
                    <ChevronDown className="w-3 h-3 opacity-70" />
                  </button>
                </div>

                {/* モバイル時は backdrop-blur-md の外側にポップオーバー描画するためトリガーのみ配置 */}
                <div ref={exportMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    onClick={onToggleExportMenu}
                    disabled={isExporting}
                    className={`flex items-center gap-1 p-1.5 text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border rounded transition active:scale-95 shrink-0 ${
                      isExportMenuOpen ? "border-accent bg-surfaceLight" : "border-border/60"
                    }`}
                    title={t("moodboard.exportTooltip")}
                  >
                    <Share className="w-3.5 h-3.5 text-accent" />
                    <span className="hidden md:inline text-xs">{t("moodboard.exportBtn")}</span>
                    <ChevronDown className="w-3 h-3 opacity-70" />
                  </button>
                </div>
              </>
            )}

            <button
              type="button"
              onClick={onZoomReset}
              title={t("moodboard.zoomResetTooltip")}
              className="flex items-center gap-1 px-2 py-1 bg-surfaceLight/60 hover:bg-surfaceLight rounded text-textSecondary hover:text-textPrimary font-mono text-[11px] transition active:scale-95 shrink-0 border border-border/40"
            >
              <span>{Math.round(zoom * 100)}%</span>
              <span className="text-[9px] text-textSecondary/70 font-sans">
                {t("moodboard.zoomResetBtn")}
              </span>
            </button>
          </div>
        </div>

        {/* モバイル用並べ替えメニュー（backdrop-blur-md 外側で描画し fixed 基準ズレを防ぐ） */}
        {isArrangeMenuOpen && (
          <>
            <div
              onPointerDown={(e) => {
                e.stopPropagation();
                setIsArrangeMenuOpen(false);
              }}
              className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px]"
            />
            <div
              ref={arrangePopoverRef}
              onPointerDown={(e) => e.stopPropagation()}
              style={{
                top: "calc(3.75rem + var(--sat))",
              }}
              className="fixed inset-x-3 z-[51] max-w-sm mx-auto bg-surface border border-border rounded-xl shadow-2xl text-textPrimary select-none animate-in fade-in duration-100"
            >
              {renderArrangeMenuItems()}
            </div>
          </>
        )}
      </>
    );
  }

  return (
    <>
      {/* 1. デスクトップ用上部コントロールバー */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute z-50 flex items-center gap-3 bg-surface/90 backdrop-blur-md px-4 py-2 rounded-lg border border-border/40 shadow-xl"
        style={{
          top: "calc(1rem + var(--sat))",
          left: "calc(1rem + var(--sal))",
        }}
      >
        <button
          type="button"
          onClick={onBackToTimeline}
          className="flex items-center gap-1.5 text-xs text-textSecondary hover:text-textPrimary bg-surfaceLight/30 hover:bg-surfaceLight/60 px-3 py-1.5 rounded transition cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          {t("moodboard.backToTimeline")}
        </button>

        <div className="h-4 w-px bg-border/40" />

        <div className="flex items-center gap-2">
          {isRenamingBoard ? (
            <div className="flex items-center gap-1" onPointerDown={(e) => e.stopPropagation()}>
              <input
                type="text"
                autoFocus
                value={boardNameInput}
                onChange={(e) => onChangeBoardNameInput(e.target.value)}
                onBlur={onCommitRenameBoard}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCommitRenameBoard();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    onCancelRenameBoard();
                  }
                  e.stopPropagation();
                }}
                className="w-44 bg-background border border-accent rounded px-2 py-0.5 text-sm font-semibold text-textPrimary focus:outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={onCommitRenameBoard}
                className="p-1 text-accent hover:bg-accent/15 rounded transition"
              >
                <Check className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onStartRenameBoard}
              title={t("moodboard.renameBoardTooltip")}
              className="group flex items-center gap-1.5 font-semibold text-sm text-textPrimary hover:text-accent transition cursor-pointer"
            >
              <span>{boardName || t("moodboard.defaultBoardName")}</span>
              <Pencil className="w-3.5 h-3.5 opacity-40 group-hover:opacity-100 transition-opacity" />
            </button>
          )}
          <span className="text-xs text-textSecondary">
            {t("moodboard.itemCountSummary", {
              images: itemsCount,
              notes: notesCount > 0 ? t("moodboard.notesCountSuffix", { count: notesCount }) : "",
            })}
          </span>
        </div>

        <div className="h-4 w-px bg-border/40" />

        {/* クリップボード貼り付けボタン */}
        <button
          type="button"
          onClick={onPasteClick}
          className="flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border border-border/60 hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium"
          title={t("moodboard.pasteTooltip")}
        >
          <ClipboardPaste className="w-3.5 h-3.5 text-accent" />
          {t("moodboard.pasteBtn")}
        </button>

        {/* メモ追加ボタン */}
        <button
          type="button"
          onClick={onCreateNote}
          className="flex items-center gap-1.5 text-xs text-white bg-accent hover:bg-accent/90 px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium"
          title={t("moodboard.addNoteTooltip")}
        >
          <StickyNote className="w-3.5 h-3.5" />
          {t("moodboard.addNoteBtn")}
        </button>

        {/* 複数選択モードトグルボタン */}
        <button
          type="button"
          onClick={onToggleMultiSelectMode}
          className={`flex items-center gap-1.5 text-xs border px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium ${
            isMultiSelectMode
              ? "bg-accent text-white border-accent shadow-accent/25"
              : "text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border-border/60 hover:border-accent"
          }`}
          title={t("moodboard.multiSelectModeTooltip")}
        >
          <BoxSelect className={`w-3.5 h-3.5 ${isMultiSelectMode ? "text-white" : "text-accent"}`} />
          {t("moodboard.multiSelectModeBtn")}
        </button>

        {/* 並べ替えドロップダウン ＆ 1枚画像エクスポート */}
        {hasElements && (
          <>
            <div ref={arrangeMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setIsArrangeMenuOpen((prev) => !prev)}
                className={`flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium ${
                  isArrangeMenuOpen ? "border-accent bg-surfaceLight/80" : "border-border/60"
                }`}
                title={t("moodboard.autoArrangeTooltip")}
              >
                <LayoutGrid className="w-3.5 h-3.5 text-accent" />
                <span>{t("moodboard.arrangeMenuBtn")}</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-70" />
              </button>
              {isArrangeMenuOpen && (
                <div
                  ref={arrangePopoverRef}
                  onPointerDown={(e) => e.stopPropagation()}
                  className="absolute top-full left-0 mt-1.5 w-72 bg-surface border border-border rounded-xl shadow-2xl z-50 text-xs text-textPrimary select-none animate-in fade-in duration-100"
                >
                  {renderArrangeMenuItems()}
                </div>
              )}
            </div>

            <div ref={exportMenuRef} className="relative">
              <button
                type="button"
                onClick={onToggleExportMenu}
                disabled={isExporting}
                className={`flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium ${
                  isExportMenuOpen ? "border-accent bg-surfaceLight/80" : "border-border/60"
                }`}
                title={t("moodboard.exportTooltip")}
              >
                <Share className="w-3.5 h-3.5 text-accent" />
                <span>{t("moodboard.exportBtn")}</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-70" />
              </button>
              {exportPopoverContent}
            </div>
          </>
        )}
      </div>

      {/* 2. デスクトップ用ズーム & ツールバー（右上） */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute z-50 flex items-center gap-2 bg-surface/90 backdrop-blur-md px-3 py-1.5 rounded-lg border border-border/40 shadow-xl text-xs"
        style={{
          top: "calc(1rem + var(--sat))",
          right: "calc(1rem + var(--sar))",
        }}
      >
        <button
          type="button"
          onClick={onZoomOut}
          title={t("moodboard.zoomOutTooltip")}
          className="p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
        >
          <ZoomOut className="w-4 h-4" />
        </button>
        <span className="w-12 text-center text-textSecondary font-mono">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={onZoomIn}
          title={t("moodboard.zoomInTooltip")}
          className="p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
        >
          <ZoomIn className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={onFitAll}
          title={t("moodboard.fitAllTooltip")}
          className="flex items-center gap-1 px-2 py-0.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
        >
          <Maximize2 className="w-3.5 h-3.5" />
          <span>{t("moodboard.fitAllLabel")}</span>
        </button>
        <button
          type="button"
          onClick={onZoomReset}
          title={t("moodboard.zoomResetTooltip")}
          className="px-2 py-0.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition ml-1 cursor-pointer"
        >
          {t("moodboard.zoomResetBtn")}
        </button>
      </div>
    </>
  );
};
