import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpDown,
  Bookmark as BookmarkIcon,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Copy,
  Crop,
  Eye,
  ExternalLink,
  FileImage,
  FilterX,
  FlipHorizontal,
  FlipVertical,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Lock,
  Palette,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Tag,
  Trash2,
  Unlock,
  X,
  XCircle,
} from "lucide-react";
import { useAppStore } from "../../store";
import { selectLocalizedText, useTranslation } from "../../locales";
import {
  ContextMenuRegistry,
  executeSimilarImageSearch,
  resolveSearchEngines,
  showCopyToast,
} from "../../plugins/actions/registry";
import { backendApi } from "../../lib/ipc";
import { isTimelineFilterActive } from "../../types/filter";
import { useResponsiveLayout } from "../../hooks/useResponsiveLayout";
import {
  hasEffectiveImageTransform,
  isCropActive,
  type ImageTransformParams,
} from "../../utils/boardCrop";
import {
  computeFloatingMenuPosition,
  computeSubmenuPosition,
  readViewportMetrics,
  type FloatingMenuPositionResult,
  type SubmenuPositionResult,
} from "../../utils/menuPosition";
import type { ImageDetail } from "../../types/generated/ImageDetail";
import type { TimelineSort } from "../../types/generated/TimelineSort";
import type { ActionContext } from "../../plugins/actions/types";
import type { ImageSearchEngineConfig } from "../../types/settings";

// アイコンマッピング
const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  ExternalLink,
  Palette,
  FolderOpen,
  Image: ImageIcon,
  Copy,
  Tag,
  LayoutGrid,
  Trash2,
  Play,
  Search,
};

/** グループカラー識別子からプレビュー用ドット色へのフォールバックマップ */
const GROUP_DOT_COLOR_MAP: Record<string, string> = {
  slate: "#94a3b8",
  warmGray: "#a8a29e",
  sage: "#84a98c",
  steelBlue: "#7aa2c4",
  mauve: "#b497bd",
  sand: "#c2b280",
};

/**
 * グループカラー識別子またはCSSカラー文字列から表示用のドット色文字列を解決する
 *
 * @param color グループカラー識別子またはCSS色文字列
 * @return CSS backgroundColor に適用可能な色文字列
 */
function resolveGroupDotColor(color: string): string {
  return GROUP_DOT_COLOR_MAP[color] || color || "#94a3b8";
}

/** 初期フローティングメニュー位置状態 */
const INITIAL_MENU_POSITION: FloatingMenuPositionResult = {
  x: 0,
  y: 0,
  maxWidth: 300,
  maxHeight: 480,
  needsScroll: false,
  submenuPlacement: "right",
};

/**
 * 右クリック（長押し）時にカーソル位置（またはモバイル時ボトムシート）へ出現するコンテキストメニュー
 *
 * 変更理由: モバイル環境での画面はみ出しやクリック貫通、長大メニューの操作不能を防ぐため、
 * `isCompact` 時は背景バックドロップ付きのボトムシート型UI＋インラインアコーディオン展開を採用し、
 * デスクトップ時は `computeFloatingMenuPosition` と `ResizeObserver` による動的クランプ・サブメニュー方向制御を適用する。
 */
export const ContextMenu: React.FC = () => {
  const { t, locale } = useTranslation();
  const { isCompact } = useResponsiveLayout();
  const L = (ja: string, en: string, zh: string) => selectLocalizedText(locale, { ja, en, zh });
  const contextMenu = useAppStore((state) => state.contextMenu);
  const closeContextMenu = useAppStore((state) => state.closeContextMenu);
  const openContextMenuSettings = useAppStore((state) => state.openContextMenuSettings);
  const appSettings = useAppStore((state) => state.appSettings);
  const refreshTimeline = useAppStore((state) => state.refreshTimeline);
  const openViewer = useAppStore((state) => state.openViewer);
  const openAddToBoardModal = useAppStore((state) => state.openAddToBoardModal);
  const openTagEditModal = useAppStore((state) => state.openTagEditModal);
  const addBookmark = useAppStore((state) => state.addBookmark);
  const currentVisibleInfo = useAppStore((state) => state.currentVisibleInfo);
  const selectedFolderId = useAppStore((state) => state.selectedFolderId);
  const folders = useAppStore((state) => state.folders);
  const timelineSort = useAppStore((state) => state.timelineSort);
  const setTimelineSort = useAppStore((state) => state.setTimelineSort);
  const filterState = useAppStore((state) => state.filterState);
  const clearFilterState = useAppStore((state) => state.clearFilterState);
  const selectedImageIds = useAppStore((state) => state.selectedImageIds);
  const toggleSelectImageId = useAppStore((state) => state.toggleSelectImageId);
  const clearSelectedImageIds = useAppStore((state) => state.clearSelectedImageIds);

  const menuRef = useRef<HTMLDivElement>(null);
  const searchRowRef = useRef<HTMLDivElement>(null);
  const groupRowRef = useRef<HTMLDivElement>(null);
  const activeSubmenuRef = useRef<HTMLDivElement>(null);
  const submenuCloseTimerRef = useRef<number | null>(null);
  const backdropTouchStartedRef = useRef<boolean>(false);

  const [detail, setDetail] = useState<ImageDetail | undefined>(undefined);
  const [menuPosition, setMenuPosition] = useState<FloatingMenuPositionResult>(INITIAL_MENU_POSITION);
  const [submenuPosition, setSubmenuPosition] = useState<SubmenuPositionResult | null>(null);
  const [isSearchSubmenuOpen, setIsSearchSubmenuOpen] = useState<boolean>(false);
  const [isGroupSubmenuOpen, setIsGroupSubmenuOpen] = useState<boolean>(false);

  // サブメニュー遅延クローズタイマーの解除
  const clearSubmenuCloseTimer = () => {
    if (submenuCloseTimerRef.current !== null) {
      window.clearTimeout(submenuCloseTimerRef.current);
      submenuCloseTimerRef.current = null;
    }
  };

  // アンマウント時のタイマークリーンアップ
  useEffect(() => {
    return () => {
      clearSubmenuCloseTimer();
    };
  }, []);

  // 画像詳細情報を非同期取得（拡張子判定や実ファイルパス解決用）
  useEffect(() => {
    setIsSearchSubmenuOpen(false);
    setIsGroupSubmenuOpen(false);
    setSubmenuPosition(null);
    backdropTouchStartedRef.current = false;
    clearSubmenuCloseTimer();

    if (!contextMenu.isOpen || !contextMenu.record) {
      setDetail(undefined);
      return;
    }

    let isMounted = true;
    backendApi
      .getImageDetail(contextMenu.record.id)
      .then((d) => {
        if (isMounted) setDetail(d);
      })
      .catch((err) => {
        console.warn("コンテキストメニュー表示時の詳細取得失敗:", err);
      });

    return () => {
      isMounted = false;
    };
  }, [contextMenu.isOpen, contextMenu.record?.id]);

  // デスクトップ表示時の画面端クランプ・最大寸法・サブメニュー方向算出（detail取得や寸法変化に即時追従）
  // 変更理由: 横展開サブメニューは Portal で document.body へ描画するため、開閉状態は依存配列から除外し親メニューの座標・寸法を不変に保つ。
  useLayoutEffect(() => {
    if (!contextMenu.isOpen || isCompact) return;

    const updatePosition = () => {
      const el = menuRef.current;
      if (!el) return;

      const metrics = readViewportMetrics();
      const borderH = Math.max(0, el.offsetHeight - el.clientHeight);
      const measuredWidth = el.offsetWidth || 240;
      const measuredHeight = Math.max(el.offsetHeight, el.scrollHeight + borderH) || 320;

      const next = computeFloatingMenuPosition({
        anchorX: contextMenu.x,
        anchorY: contextMenu.y,
        menuWidth: measuredWidth,
        menuHeight: measuredHeight,
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        safeArea: metrics.safeArea,
        submenuWidth: 200,
        isCompact: false,
      });

      setMenuPosition((prev) => {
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
    if (typeof ResizeObserver !== "undefined" && menuRef.current) {
      observer = new ResizeObserver(() => {
        updatePosition();
      });
      observer.observe(menuRef.current);
    }

    return () => {
      observer?.disconnect();
    };
  }, [
    contextMenu.isOpen,
    contextMenu.x,
    contextMenu.y,
    contextMenu.record,
    detail,
    isCompact,
  ]);

  const activeSubmenuKind: "group" | "search" | null =
    !contextMenu.isOpen ||
    !contextMenu.record ||
    isCompact ||
    menuPosition.submenuPlacement === "inline"
      ? null
      : isGroupSubmenuOpen
      ? "group"
      : isSearchSubmenuOpen
      ? "search"
      : null;

  // 横展開サブメニュー（Portal）の位置算出・親メニュー内部スクロール追従・可視枠外自動クローズ
  // 変更理由: backdrop-blur-md / overflow-y-auto を持つ親メニューの影響を受けずに実測寸法ベースで正確配置するため。
  useLayoutEffect(() => {
    if (!activeSubmenuKind) {
      setSubmenuPosition((prev) => (prev === null ? prev : null));
      return;
    }

    const updateSubmenuPosition = () => {
      const rowEl = activeSubmenuKind === "group" ? groupRowRef.current : searchRowRef.current;
      const submenuEl = activeSubmenuRef.current;
      if (!rowEl || !submenuEl) return;

      const menuEl = menuRef.current;
      const rowRect = rowEl.getBoundingClientRect();
      if (menuEl) {
        const menuRect = menuEl.getBoundingClientRect();
        if (
          menuRect.bottom > menuRect.top &&
          (rowRect.bottom <= menuRect.top || rowRect.top >= menuRect.bottom)
        ) {
          setIsSearchSubmenuOpen(false);
          setIsGroupSubmenuOpen(false);
          setSubmenuPosition(null);
          return;
        }
      }

      const metrics = readViewportMetrics();
      const borderH = Math.max(0, submenuEl.offsetHeight - submenuEl.clientHeight);
      const measuredWidth = submenuEl.offsetWidth || 200;
      const measuredHeight =
        Math.max(submenuEl.offsetHeight, submenuEl.scrollHeight + borderH) || 120;

      const next = computeSubmenuPosition({
        anchorRect: {
          left: rowRect.left,
          right: rowRect.right,
          top: rowRect.top,
          bottom: rowRect.bottom,
        },
        submenuWidth: measuredWidth,
        submenuHeight: measuredHeight,
        preferredPlacement: menuPosition.submenuPlacement === "left" ? "left" : "right",
        viewportWidth: metrics.viewportWidth,
        viewportHeight: metrics.viewportHeight,
        safeArea: metrics.safeArea,
      });

      setSubmenuPosition((prev) => {
        if (
          prev &&
          prev.x === next.x &&
          prev.y === next.y &&
          prev.maxWidth === next.maxWidth &&
          prev.maxHeight === next.maxHeight &&
          prev.needsScroll === next.needsScroll &&
          prev.placement === next.placement
        ) {
          return prev;
        }
        return next;
      });
    };

    updateSubmenuPosition();

    const menuEl = menuRef.current;
    menuEl?.addEventListener("scroll", updateSubmenuPosition, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && activeSubmenuRef.current) {
      observer = new ResizeObserver(() => {
        updateSubmenuPosition();
      });
      observer.observe(activeSubmenuRef.current);
    }

    return () => {
      menuEl?.removeEventListener("scroll", updateSubmenuPosition);
      observer?.disconnect();
    };
  }, [
    activeSubmenuKind,
    menuPosition.x,
    menuPosition.y,
    menuPosition.submenuPlacement,
    detail,
    contextMenu.record,
    appSettings,
  ]);

  /**
   * イベントターゲットが親メニューまたは Portal 描画されたサブメニューの内部にあるか判定する
   *
   * 変更理由: document.body 直下へ Portal 描画したサブメニュー内のクリックやスクロールで
   * メニュー全体が誤って閉じないようにするため。
   *
   * @param target 判定対象のイベントターゲット
   * @return メニューツリー内のノードであれば true
   */
  const isInsideMenuTree = (target: EventTarget | null): boolean => {
    if (!(target instanceof Node)) return false;
    return Boolean(
      menuRef.current?.contains(target) || activeSubmenuRef.current?.contains(target)
    );
  };

  // 外部クリック、ウィンドウリサイズ、スクロール、Escapeキーで自動クローズ
  useEffect(() => {
    if (!contextMenu.isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeContextMenu();
      }
    };

    window.addEventListener("keydown", handleKeyDown);

    // モバイルボトムシート表示時は背景バックドロップで制御し、スクロールやリサイズによる誤クローズを抑止
    if (isCompact) {
      return () => {
        window.removeEventListener("keydown", handleKeyDown);
      };
    }

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (!isInsideMenuTree(e.target)) {
        closeContextMenu();
      }
    };

    const handleScroll = (e: Event) => {
      // メニュー本体またはポータル側サブメニューの内部スクロールでは閉じない
      if (isInsideMenuTree(e.target)) {
        return;
      }
      closeContextMenu();
    };

    const handleResize = () => {
      closeContextMenu();
    };

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("touchstart", handlePointerDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("touchstart", handlePointerDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [contextMenu.isOpen, isCompact, closeContextMenu]);

  // すべての React フック評価後に早期リターンを行う（Rules of Hooks 準拠）
  if (!contextMenu.isOpen) {
    return null;
  }

  const currentFolderName = selectedFolderId
    ? folders.find((f) => f.id === selectedFolderId)?.path?.split(/[\\/]/).pop() ||
      t("bookmark.all")
    : t("bookmark.all");

  // メニュー種別に応じたボタン共通クラス
  const itemBtnPadding = isCompact ? "min-h-[44px] py-2.5 px-4 text-sm" : "px-3 py-1.5";
  const subItemBtnPadding = isCompact ? "min-h-[44px] py-2.5 pl-9 pr-4 text-sm" : "px-3 py-1.5";

  // モバイル用ボトムシートのバックドロップ貫通防止イベント群
  const handleBackdropPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    e.stopPropagation();
  };

  const handleBackdropTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    backdropTouchStartedRef.current = true;
    e.stopPropagation();
  };

  const handleBackdropTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || !backdropTouchStartedRef.current) return;
    backdropTouchStartedRef.current = false;
    e.preventDefault();
    e.stopPropagation();
    closeContextMenu();
  };

  const handleBackdropTouchCancel = () => {
    backdropTouchStartedRef.current = false;
  };

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    e.stopPropagation();
    closeContextMenu();
  };

  /**
   * 画面状態（モバイルボトムシート / デスクトップフローティング）に応じた外側コンテナでメニューを描画する
   */
  const renderMenuContainer = (title: string, body: React.ReactNode, desktopMinWidthClass: string) => {
    if (isCompact) {
      return (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-end justify-center animate-in fade-in duration-150"
          onPointerDown={handleBackdropPointerDown}
          onTouchStart={handleBackdropTouchStart}
          onTouchEnd={handleBackdropTouchEnd}
          onTouchCancel={handleBackdropTouchCancel}
          onClick={handleBackdropClick}
        >
          <div
            ref={menuRef}
            role="menu"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            style={{ paddingBottom: "max(0.75rem, var(--sab))" }}
            className="w-full max-w-lg bg-surface border-t border-border rounded-t-2xl shadow-2xl max-h-[75dvh] flex flex-col overflow-hidden text-textPrimary text-sm select-none animate-in slide-in-from-bottom-4 duration-150"
          >
            {/* 固定ヘッダー（ドラッグハンドル装飾＋タイトル＋閉じるボタン） */}
            <div className="shrink-0 border-b border-border/50 bg-surface">
              <div className="pt-2.5 pb-1 flex justify-center">
                <div className="w-10 h-1 rounded-full bg-border" />
              </div>
              <div className="px-4 pb-2.5 pt-0.5 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-textSecondary truncate">
                  {title}
                </span>
                <button
                  type="button"
                  onClick={closeContextMenu}
                  aria-label={t("common.close")}
                  className="p-1.5 -mr-1.5 rounded-lg text-textSecondary hover:text-textPrimary hover:bg-surfaceLight/80 transition shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* スクロール可能なメニュー項目リスト */}
            <div className="overflow-y-auto flex-1 overscroll-contain py-1">
              {body}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        ref={menuRef}
        role="menu"
        style={{
          left: `${menuPosition.x}px`,
          top: `${menuPosition.y}px`,
          maxWidth: `${menuPosition.maxWidth}px`,
          maxHeight: `${menuPosition.maxHeight}px`,
        }}
        className={`fixed z-50 ${desktopMinWidthClass} bg-surface/95 backdrop-blur-md border border-border shadow-2xl rounded-lg py-1.5 text-textPrimary text-sm overflow-y-auto animate-in fade-in zoom-in-95 duration-100 select-none`}
      >
        <div className="px-3 py-1 text-xs text-textSecondary font-medium truncate border-b border-border/40 mb-1">
          {title}
        </div>
        {body}
      </div>
    );
  };

  // タイムライン空きスペース右クリック時のアプリ専用コンテキストメニュー
  if (!contextMenu.record) {
    const sortOptions: Array<{ value: TimelineSort; label: string }> = [
      { value: "folder", label: t("timeline.sortFolder") },
      { value: "takenAtDesc", label: t("timeline.sortTakenAtDesc") },
      { value: "takenAtAsc", label: t("timeline.sortTakenAtAsc") },
      { value: "nameAsc", label: t("timeline.sortNameAsc") },
      { value: "nameDesc", label: t("timeline.sortNameDesc") },
    ];
    const hasFilter = isTimelineFilterActive(filterState);

    const timelineBody = (
      <>
        <button
          role="menuitem"
          disabled={!currentVisibleInfo}
          onClick={() => {
            closeContextMenu();
            if (!currentVisibleInfo) return;
            const title = `${currentFolderName} (${currentVisibleInfo.dayLabel})`;
            addBookmark({
              title,
              folderId: selectedFolderId,
              folderName: currentFolderName,
              sort: timelineSort,
              scrollTop: currentVisibleInfo.scrollTop,
              rowIndex: currentVisibleInfo.rowIndex,
              imageIndex: currentVisibleInfo.imageIndex,
              imageId: currentVisibleInfo.imageId ?? null,
              filePath: currentVisibleInfo.filePath ?? null,
              dayLabel: currentVisibleInfo.dayLabel,
            });
            showCopyToast(t("contextMenu.bookmarkAddedToast", { title }), 2500);
          }}
          className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary disabled:opacity-40 transition-colors`}
        >
          <BookmarkIcon className="w-4 h-4 flex-shrink-0 text-accent" />
          <span className="truncate">{t("contextMenu.bookmarkCurrentPosition")}</span>
        </button>

        <button
          role="menuitem"
          onClick={() => {
            closeContextMenu();
            window.dispatchEvent(new CustomEvent("imv:timeline-select-all"));
          }}
          className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
        >
          <CheckSquare className="w-4 h-4 flex-shrink-0" />
          <span className="truncate">{t("contextMenu.selectAllLoaded")}</span>
        </button>

        {selectedImageIds.length > 0 && (
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              clearSelectedImageIds();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <XCircle className="w-4 h-4 flex-shrink-0" />
            <span className="truncate">
              {t("contextMenu.clearSelection", { count: selectedImageIds.length })}
            </span>
          </button>
        )}

        <button
          role="menuitem"
          onClick={() => {
            closeContextMenu();
            refreshTimeline();
          }}
          className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
        >
          <RefreshCw className="w-4 h-4 flex-shrink-0" />
          <span className="truncate">{t("contextMenu.refreshTimeline")}</span>
        </button>

        <div className="h-px bg-border/40 my-1" />

        <div
          className={`${
            isCompact ? "px-4 py-1.5" : "px-3 py-0.5"
          } text-[10px] font-semibold uppercase tracking-wider text-textSecondary/80 flex items-center gap-1.5`}
        >
          <ArrowUpDown className="w-3 h-3" />
          <span>{t("contextMenu.sortSectionHeader")}</span>
        </div>
        {sortOptions.map((opt) => (
          <button
            key={opt.value}
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              setTimelineSort(opt.value);
            }}
            className={`w-full text-left ${
              isCompact ? "min-h-[44px] py-2.5 px-4 text-sm" : "px-3 py-1 text-xs"
            } flex items-center justify-between gap-2 hover:bg-accent/20 hover:text-accent transition-colors ${
              timelineSort === opt.value ? "text-accent font-semibold" : "text-textPrimary"
            }`}
          >
            <span className="truncate">{opt.label}</span>
            {timelineSort === opt.value && <Check className="w-3.5 h-3.5 shrink-0" />}
          </button>
        ))}

        {hasFilter && (
          <>
            <div className="h-px bg-border/40 my-1" />
            <button
              role="menuitem"
              onClick={() => {
                closeContextMenu();
                clearFilterState();
              }}
              className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-amber-500/20 text-amber-400 transition-colors`}
            >
              <FilterX className="w-4 h-4 flex-shrink-0" />
              <span className="truncate">{t("contextMenu.clearActiveFilters")}</span>
            </button>
          </>
        )}

        <div className="h-px bg-border/40 my-1" />

        <button
          role="menuitem"
          onClick={() => {
            closeContextMenu();
            openContextMenuSettings();
          }}
          className={`w-full text-left ${
            isCompact ? "min-h-[44px] py-2.5 px-4 text-sm" : "px-3 py-1.5 text-xs"
          } flex items-center gap-2.5 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary transition-colors`}
        >
          <Settings className="w-3.5 h-3.5 flex-shrink-0" />
          <span className="truncate">
            {L(
              "プラグイン・メニュー設定...",
              "Plugins & Menu Settings...",
              "插件与菜单设置..."
            )}
          </span>
        </button>
      </>
    );

    return renderMenuContainer(t("contextMenu.timelineHeader"), timelineBody, "min-w-[230px]");
  }

  const boardCtx = contextMenu.boardItemContext;
  const hasBoardCrop = Boolean(boardCtx?.crop && isCropActive(boardCtx.crop));
  const rawBoardTransform: ImageTransformParams | undefined = boardCtx
    ? {
        crop: hasBoardCrop ? boardCtx.crop : undefined,
        flipH: Boolean(boardCtx.flipH),
        flipV: Boolean(boardCtx.flipV),
        rotation: boardCtx.rotation,
      }
    : undefined;
  const boardTransform =
    rawBoardTransform && hasEffectiveImageTransform(rawBoardTransform)
      ? rawBoardTransform
      : undefined;

  const actions = ContextMenuRegistry.getAvailableActions(
    contextMenu.record,
    appSettings,
    detail
  ).filter((action) => !(boardCtx && action.id === "action.open_source_url"));

  /**
   * コンテキストメニュー内のアクション実行エラーをトースト通知する共通ヘルパー
   *
   * 変更理由: 通常アクション実行と「元ファイルを開く」実行でエラーメッセージ整形・通知ロジックの重複を防ぐため。
   *
   * @param err 捕捉したエラーオブジェクト
   */
  const showActionErrorToast = (err: unknown) => {
    const errMsg =
      err && typeof err === "object" && "message" in err
        ? String((err as { message: unknown }).message)
        : err instanceof Error
        ? err.message
        : String(err);
    showCopyToast(
      L(
        `実行に失敗しました: ${errMsg}`,
        `Failed to execute: ${errMsg}`,
        `执行失败：${errMsg}`
      ),
      5000,
      "error"
    );
  };

  const handleActionClick = async (action: (typeof actions)[0]) => {
    closeContextMenu();
    if (!contextMenu.record) return;

    const actionContext: ActionContext = {
      record: contextMenu.record,
      detail,
      refreshTimeline,
      openViewer,
      openAddToBoardModal,
      openTagEditModal,
      transform: boardTransform,
    };

    try {
      await action.execute(actionContext);
    } catch (err: unknown) {
      console.error(`アクション [${action.id}] の実行に失敗しました:`, err);
      showActionErrorToast(err);
    }
  };

  /**
   * ムードボード上の変換済み画像に対して変換パラメータ無しの元ファイル実体を既定アプリで開く
   *
   * 変更理由: クロップ・反転・回転適用中でもワンクリックで未加工の元ファイル（.clip等）を開けるようにするため。
   */
  const handleOpenOriginalFileClick = async () => {
    const targetId = contextMenu.record?.id;
    closeContextMenu();
    if (!targetId) return;

    try {
      await backendApi.openFileWithDefaultApp({ id: targetId });
    } catch (err: unknown) {
      console.error("元ファイルを開く処理に失敗しました:", err);
      showActionErrorToast(err);
    }
  };

  const isRecordSelected = selectedImageIds.includes(contextMenu.record.id);
  const effectiveSubmenuPlacement: "right" | "left" | "inline" = isCompact
    ? "inline"
    : menuPosition.submenuPlacement;
  const enableHoverSubmenu = !isCompact && effectiveSubmenuPlacement !== "inline";

  const openSearchSubmenuWithCancel = () => {
    clearSubmenuCloseTimer();
    setIsGroupSubmenuOpen(false);
    if (!isSearchSubmenuOpen) {
      setSubmenuPosition(null);
    }
    setIsSearchSubmenuOpen(true);
  };

  const openGroupSubmenuWithCancel = () => {
    clearSubmenuCloseTimer();
    setIsSearchSubmenuOpen(false);
    if (!isGroupSubmenuOpen) {
      setSubmenuPosition(null);
    }
    setIsGroupSubmenuOpen(true);
  };

  const scheduleCloseSubmenu = () => {
    clearSubmenuCloseTimer();
    submenuCloseTimerRef.current = window.setTimeout(() => {
      setIsSearchSubmenuOpen(false);
      setIsGroupSubmenuOpen(false);
      setSubmenuPosition(null);
    }, 180);
  };

  // 初回計測前は画面外かつ不可視でマウントして左上チラつきを防止し、実測後に確定座標を適用
  const portalSubmenuStyle: React.CSSProperties = submenuPosition
    ? {
        position: "fixed",
        left: `${submenuPosition.x}px`,
        top: `${submenuPosition.y}px`,
        maxWidth: `${submenuPosition.maxWidth}px`,
        maxHeight: `${submenuPosition.maxHeight}px`,
      }
    : {
        position: "fixed",
        left: "-9999px",
        top: "-9999px",
        visibility: "hidden",
      };

  const itemTitle = detail?.filePath
    ? detail.filePath.split(/[\\/]/).pop() || `Image #${contextMenu.record.id}`
    : `Image #${contextMenu.record.id}`;

  const itemBody = (
    <>
      {/* ムードボード上のアイテム右クリック時専用操作セクション */}
      {boardCtx && (
        <>
          <div
            className={`${
              isCompact ? "px-4 py-1.5" : "px-3 py-0.5"
            } text-[10px] font-semibold uppercase tracking-wider text-textSecondary/70`}
          >
            {L("ボード配置操作", "Board Item", "画板项目操作")}
          </div>
          {(boardCtx.sourceUrl || detail?.sourceUrl) && (
            <button
              role="menuitem"
              onClick={() => {
                const targetUrl = boardCtx.sourceUrl || detail?.sourceUrl;
                closeContextMenu();
                if (targetUrl) {
                  backendApi.openSourceUrl(targetUrl).catch(console.error);
                }
              }}
              className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-accent transition-colors font-medium`}
            >
              <ExternalLink className="w-4 h-4 flex-shrink-0" />
              <span className="truncate flex-1">
                {L("元のWebページを開く", "Open Original Web Page", "打开来源网页")}
              </span>
            </button>
          )}
          <button
            role="menuitem"
            onClick={() => {
              const targetId = contextMenu.record?.id;
              closeContextMenu();
              if (boardCtx.onViewImage) {
                boardCtx.onViewImage();
              } else if (targetId !== undefined) {
                openViewer(targetId, null);
              }
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors font-medium`}
          >
            <Eye className="w-4 h-4 flex-shrink-0 text-accent" />
            <span className="truncate flex-1">
              {L("画像を表示", "View Image", "查看大图")}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onBringToFront();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <ChevronsUp className="w-4 h-4 flex-shrink-0" />
            <span className="truncate flex-1">
              {L("最前面へ移動", "Bring to Front", "置于顶层")}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onSendToBack();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <ChevronsDown className="w-4 h-4 flex-shrink-0" />
            <span className="truncate flex-1">
              {L("最背面へ移動", "Send to Back", "置于底层")}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onToggleFlipH();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <FlipHorizontal className="w-4 h-4 flex-shrink-0" />
            <span className="truncate flex-1">
              {L("左右反転", "Flip Horizontal", "水平翻转")}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onToggleFlipV();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <FlipVertical className="w-4 h-4 flex-shrink-0" />
            <span className="truncate flex-1">
              {L("上下反転", "Flip Vertical", "垂直翻转")}
            </span>
          </button>
          {!boardCtx.isLocked && boardCtx.onStartCrop && (
            <button
              role="menuitem"
              onClick={() => {
                closeContextMenu();
                boardCtx.onStartCrop?.();
              }}
              className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
            >
              <Crop className="w-4 h-4 flex-shrink-0" />
              <span className="truncate flex-1">
                {L("クリッピングを編集", "Edit Crop", "编辑裁剪")}
              </span>
            </button>
          )}
          {!boardCtx.isLocked && hasBoardCrop && boardCtx.onResetCrop && (
            <button
              role="menuitem"
              onClick={() => {
                closeContextMenu();
                boardCtx.onResetCrop?.();
              }}
              className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
            >
              <RotateCcw className="w-4 h-4 flex-shrink-0" />
              <span className="truncate flex-1">
                {L("クリッピングをリセット", "Reset Crop", "重置裁剪")}
              </span>
            </button>
          )}
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onToggleLock();
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            {boardCtx.isLocked ? (
              <Unlock className="w-4 h-4 flex-shrink-0 text-accent" />
            ) : (
              <Lock className="w-4 h-4 flex-shrink-0" />
            )}
            <span className="truncate flex-1">
              {boardCtx.isLocked
                ? L("ロックを解除", "Unlock Position", "解锁位置")
                : L("位置をロック", "Lock Position", "锁定位置")}
            </span>
          </button>

          {/* グループ操作（既存グループへの追加、新規グループ作成、グループ解除） */}
          {(boardCtx.onAddToGroup ||
            boardCtx.onCreateGroupFromItem ||
            (boardCtx.groupId != null && boardCtx.onRemoveFromGroup)) && (() => {
            const availableGroups = boardCtx.availableGroups ?? [];
            const isInlineGroupSubmenu = effectiveSubmenuPlacement === "inline";

            const renderGroupSubmenuItems = (btnPadding: string) => (
              <>
                {availableGroups.length === 0 ? (
                  <div className="px-3 py-1.5 text-xs text-textSecondary/70 italic">
                    {t("moodboard.noGroupsAvailable")}
                  </div>
                ) : (
                  availableGroups.map((group) => {
                    const isCurrentGroup = boardCtx.groupId === group.id;
                    return (
                      <button
                        key={group.id}
                        role="menuitem"
                        disabled={isCurrentGroup}
                        onClick={() => {
                          closeContextMenu();
                          boardCtx.onAddToGroup?.(group.id);
                        }}
                        className={`w-full text-left ${btnPadding} flex items-center justify-between gap-2 transition-colors ${
                          isCurrentGroup
                            ? "text-accent bg-accent/10 cursor-default"
                            : "hover:bg-accent/20 hover:text-accent text-textPrimary"
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0 flex-1">
                          <span
                            className="w-2.5 h-2.5 rounded-full shrink-0 border border-white/20"
                            style={{ backgroundColor: resolveGroupDotColor(group.color) }}
                          />
                          <span className="truncate font-medium">
                            {group.name || t("moodboard.defaultGroupName")}
                          </span>
                        </span>
                        {isCurrentGroup && <Check className="w-3.5 h-3.5 text-accent shrink-0" />}
                      </button>
                    );
                  })
                )}
                {boardCtx.onCreateGroupFromItem && (
                  <>
                    <div className="h-px bg-border/40 my-1" />
                    <button
                      role="menuitem"
                      onClick={() => {
                        closeContextMenu();
                        boardCtx.onCreateGroupFromItem?.();
                      }}
                      className={`w-full text-left ${btnPadding} flex items-center gap-2 hover:bg-accent/20 hover:text-accent text-accent transition-colors font-medium`}
                    >
                      <Plus className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{t("moodboard.newGroupFromItemMenu")}</span>
                    </button>
                  </>
                )}
              </>
            );

            return (
              <>
                {(boardCtx.onAddToGroup || boardCtx.onCreateGroupFromItem) && (
                  <div
                    ref={groupRowRef}
                    className="relative"
                    onMouseLeave={enableHoverSubmenu ? scheduleCloseSubmenu : undefined}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      aria-expanded={isGroupSubmenuOpen}
                      onMouseEnter={enableHoverSubmenu ? openGroupSubmenuWithCancel : undefined}
                      onClick={(e) => {
                        e.stopPropagation();
                        clearSubmenuCloseTimer();
                        setIsSearchSubmenuOpen(false);
                        setSubmenuPosition(null);
                        setIsGroupSubmenuOpen((prev) => !prev);
                      }}
                      className={`w-full text-left ${itemBtnPadding} flex items-center justify-between gap-2 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0 flex-1">
                        <Layers className="w-4 h-4 flex-shrink-0 text-accent" />
                        <span className="truncate">{t("moodboard.addToGroupMenu")}</span>
                      </span>
                      {isInlineGroupSubmenu ? (
                        <ChevronDown
                          className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
                            isGroupSubmenuOpen ? "rotate-180" : ""
                          }`}
                        />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 shrink-0 text-textSecondary" />
                      )}
                    </button>

                    {isGroupSubmenuOpen && isInlineGroupSubmenu && (
                      <div
                        role="menu"
                        className="bg-background/50 border-y border-border/40 py-1 animate-in fade-in duration-100"
                      >
                        {renderGroupSubmenuItems(subItemBtnPadding)}
                      </div>
                    )}

                    {isGroupSubmenuOpen &&
                      !isCompact &&
                      effectiveSubmenuPlacement !== "inline" &&
                      typeof document !== "undefined" &&
                      createPortal(
                        <div
                          ref={activeSubmenuRef}
                          role="menu"
                          style={portalSubmenuStyle}
                          onMouseEnter={enableHoverSubmenu ? openGroupSubmenuWithCancel : undefined}
                          onMouseLeave={enableHoverSubmenu ? scheduleCloseSubmenu : undefined}
                          className="z-[60] min-w-[200px] bg-surface/95 backdrop-blur-md border border-border shadow-2xl rounded-lg py-1 text-xs text-textPrimary overflow-y-auto animate-in fade-in duration-100"
                        >
                          {renderGroupSubmenuItems("px-3 py-1.5")}
                        </div>,
                        document.body
                      )}
                  </div>
                )}

                {boardCtx.groupId != null && boardCtx.onRemoveFromGroup && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      closeContextMenu();
                      boardCtx.onRemoveFromGroup?.();
                    }}
                    className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-amber-500/20 text-amber-300 hover:text-amber-200 transition-colors`}
                  >
                    <XCircle className="w-4 h-4 flex-shrink-0" />
                    <span className="truncate flex-1">{t("moodboard.removeFromGroupMenu")}</span>
                  </button>
                )}
              </>
            );
          })()}

          {!boardCtx.isLocked && (
            <button
              role="menuitem"
              onClick={() => {
                closeContextMenu();
                boardCtx.onRemoveFromBoard();
              }}
              className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-amber-500/20 text-amber-400 hover:text-amber-300 transition-colors`}
            >
              <XCircle className="w-4 h-4 flex-shrink-0" />
              <span className="truncate flex-1">
                {L("このボードから除外", "Remove from Board", "从此情绪板移除")}
              </span>
            </button>
          )}
          <div className="h-px bg-border/40 my-1" />
        </>
      )}

      {/* 共通ファイル・プラグインアクション群 */}
      {actions.map((action) => {
        const IconComponent = action.icon ? ICON_MAP[action.icon] : null;
        const isTrash = action.id === "action.trash_file";

        // 類似画像Web検索（マルチ検索エンジン対応のスプリットボタン／サブメニューまたはアコーディオン展開方式）
        if (action.id === "action.search_similar_web") {
          const { enabledEngines, defaultEngine } = resolveSearchEngines(appSettings);
          const effectiveDetail: ImageDetail | undefined =
            detail ||
            (boardCtx?.sourceUrl && contextMenu.record
              ? ({
                  id: contextMenu.record.id,
                  takenAt: contextMenu.record.takenAt,
                  width: contextMenu.record.width,
                  height: contextMenu.record.height,
                  rev: contextMenu.record.rev,
                  folderId: 0,
                  filePath: "",
                  fileSize: 0,
                  format: "png",
                  takenAtSource: "mtime",
                  originalAvailable: true,
                  sourceUrl: boardCtx.sourceUrl,
                  tags: [],
                } as ImageDetail)
              : undefined);

          const handleSearchWithEngine = async (engine: ImageSearchEngineConfig) => {
            const targetRecord = contextMenu.record;
            closeContextMenu();
            if (!targetRecord) return;
            try {
              await executeSimilarImageSearch(
                targetRecord.id,
                targetRecord.rev,
                effectiveDetail,
                engine,
                locale,
                boardTransform
              );
            } catch (err) {
              console.error(`類似画像検索 [${engine.id}] の実行に失敗しました:`, err);
            }
          };

          // 有効なエンジンが1つだけの場合は通常のメニューボタンとして表示
          if (enabledEngines.length <= 1) {
            return (
              <button
                key={action.id}
                role="menuitem"
                onClick={() => handleSearchWithEngine(defaultEngine)}
                className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 transition-colors hover:bg-accent/20 hover:text-accent text-textPrimary`}
              >
                {IconComponent && <IconComponent className="w-4 h-4 flex-shrink-0" />}
                <span className="truncate flex-1">
                  {L(
                    `類似画像をWeb検索 (${defaultEngine.name})`,
                    `Search Similar on Web (${defaultEngine.name})`,
                    `网页以图搜图 (${defaultEngine.name})`
                  )}
                </span>
              </button>
            );
          }

          const isInlineSubmenu = effectiveSubmenuPlacement === "inline";

          return (
            <div
              key={action.id}
              ref={searchRowRef}
              className="relative"
              onMouseLeave={enableHoverSubmenu ? scheduleCloseSubmenu : undefined}
            >
              <div className="flex items-stretch w-full">
                {/* メイン領域（左側）: 1クリックでデフォルトエンジンを使って即検索 */}
                <button
                  role="menuitem"
                  onClick={() => handleSearchWithEngine(defaultEngine)}
                  className={`flex-1 min-w-0 text-left ${
                    isCompact ? "min-h-[44px] py-2.5 pl-4 pr-2 text-sm" : "pl-3 pr-1.5 py-1.5"
                  } flex items-center gap-2.5 transition-colors hover:bg-accent/20 hover:text-accent text-textPrimary`}
                  title={L(
                    `${defaultEngine.name} で即座に検索`,
                    `Instant search with ${defaultEngine.name}`,
                    `使用 ${defaultEngine.name} 立即搜索`
                  )}
                >
                  {IconComponent && <IconComponent className="w-4 h-4 flex-shrink-0" />}
                  <span className="truncate flex-1">
                    {L(
                      `類似画像をWeb検索 (${defaultEngine.name})`,
                      `Search Similar on Web (${defaultEngine.name})`,
                      `网页以图搜图 (${defaultEngine.name})`
                    )}
                  </span>
                </button>

                {/* 右端の展開ボタン: サブメニューまたはインラインアコーディオンを展開 */}
                <button
                  type="button"
                  aria-label={L(
                    "別の検索エンジンを選択",
                    "Select search engine",
                    "选择搜索引擎"
                  )}
                  aria-expanded={isSearchSubmenuOpen}
                  onMouseEnter={enableHoverSubmenu ? openSearchSubmenuWithCancel : undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    clearSubmenuCloseTimer();
                    setIsGroupSubmenuOpen(false);
                    setSubmenuPosition(null);
                    setIsSearchSubmenuOpen((prev) => !prev);
                  }}
                  className={`${
                    isCompact ? "min-h-[44px] px-3.5" : "px-2 py-1.5"
                  } flex items-center justify-center border-l border-border/30 transition-colors ${
                    isSearchSubmenuOpen
                      ? "bg-accent/25 text-accent"
                      : "hover:bg-accent/20 hover:text-accent text-textSecondary"
                  }`}
                  title={L(
                    "別の検索エンジンを選択して検索...",
                    "Switch search engine...",
                    "切换其他搜索引擎进行搜索..."
                  )}
                >
                  {isInlineSubmenu ? (
                    <ChevronDown
                      className={`w-4 h-4 transition-transform duration-150 ${
                        isSearchSubmenuOpen ? "rotate-180" : ""
                      }`}
                    />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>

              {/* 検索エンジン選択サブメニュー（インライン展開 / 左右フローティング展開） */}
              {isSearchSubmenuOpen && isInlineSubmenu && (
                <div
                  role="menu"
                  className="bg-background/50 border-y border-border/40 py-1 animate-in fade-in duration-100"
                >
                  <div
                    className={`${
                      isCompact ? "px-4 py-1" : "px-4 py-1"
                    } text-[10px] font-semibold uppercase tracking-wider text-textSecondary/80`}
                  >
                    {L("検索エンジンを選択", "Search Engine", "选择搜索引擎")}
                  </div>
                  {enabledEngines.map((engine) => {
                    const isDefault = engine.id === defaultEngine.id;
                    return (
                      <button
                        key={engine.id}
                        role="menuitem"
                        onClick={() => handleSearchWithEngine(engine)}
                        className={`w-full text-left ${subItemBtnPadding} flex items-center justify-between gap-2 hover:bg-accent/20 hover:text-accent transition-colors`}
                      >
                        <span className="truncate font-medium">{engine.name}</span>
                        {isDefault && (
                          <span className="flex items-center gap-0.5 text-[10px] text-accent shrink-0">
                            <Check className="w-3 h-3" />
                            {L("既定", "Default", "默认")}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {isSearchSubmenuOpen &&
                !isCompact &&
                effectiveSubmenuPlacement !== "inline" &&
                typeof document !== "undefined" &&
                createPortal(
                  <div
                    ref={activeSubmenuRef}
                    role="menu"
                    style={portalSubmenuStyle}
                    onMouseEnter={enableHoverSubmenu ? openSearchSubmenuWithCancel : undefined}
                    onMouseLeave={enableHoverSubmenu ? scheduleCloseSubmenu : undefined}
                    className="z-[60] min-w-[195px] bg-surface/95 backdrop-blur-md border border-border shadow-2xl rounded-lg py-1 text-xs text-textPrimary overflow-y-auto animate-in fade-in duration-100"
                  >
                    <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-textSecondary/80 border-b border-border/40 mb-0.5">
                      {L("検索エンジンを選択", "Search Engine", "选择搜索引擎")}
                    </div>
                    {enabledEngines.map((engine) => {
                      const isDefault = engine.id === defaultEngine.id;
                      return (
                        <button
                          key={engine.id}
                          role="menuitem"
                          onClick={() => handleSearchWithEngine(engine)}
                          className="w-full text-left px-3 py-1.5 flex items-center justify-between gap-2 hover:bg-accent/20 hover:text-accent transition-colors"
                        >
                          <span className="truncate font-medium">{engine.name}</span>
                          {isDefault && (
                            <span className="flex items-center gap-0.5 text-[10px] text-accent shrink-0">
                              <Check className="w-3 h-3" />
                              {L("既定", "Default", "默认")}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>,
                  document.body
                )}
            </div>
          );
        }

        const buttonEl = (
          <button
            key={action.id}
            role="menuitem"
            onClick={() => handleActionClick(action)}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 transition-colors ${
              isTrash
                ? "hover:bg-red-500/20 text-red-400 hover:text-red-300"
                : "hover:bg-accent/20 hover:text-accent text-textPrimary"
            }`}
          >
            {IconComponent && <IconComponent className="w-4 h-4 flex-shrink-0" />}
            <span className="truncate flex-1">{action.label(locale)}</span>
          </button>
        );

        // 変更理由: ボード上でクロップ・反転・回転が適用されている画像では「既定のアプリで開く」が加工済み画像を渡すため、
        // 直下に未変換の元ファイル実体を開く項目を追加して使い分けできるようにする。
        if (action.id === "action.open_default" && boardCtx && boardTransform) {
          return (
            <React.Fragment key={action.id}>
              {buttonEl}
              <button
                role="menuitem"
                onClick={handleOpenOriginalFileClick}
                className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 transition-colors hover:bg-accent/20 hover:text-accent text-textPrimary`}
              >
                <FileImage className="w-4 h-4 flex-shrink-0" />
                <span className="truncate flex-1">{t("contextMenu.openOriginalFile")}</span>
              </button>
            </React.Fragment>
          );
        }

        return buttonEl;
      })}

      {!boardCtx && contextMenu.record && (
        <>
          <div className="h-px bg-border/40 my-1" />
          <button
            role="menuitem"
            onClick={() => {
              const targetId = contextMenu.record?.id;
              closeContextMenu();
              if (targetId !== undefined) {
                toggleSelectImageId(targetId);
              }
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            {isRecordSelected ? (
              <XCircle className="w-4 h-4 flex-shrink-0 text-accent" />
            ) : (
              <CheckSquare className="w-4 h-4 flex-shrink-0 text-accent" />
            )}
            <span className="truncate">
              {isRecordSelected
                ? t("contextMenu.deselectImage")
                : t("contextMenu.selectImage")}
            </span>
          </button>

          <button
            role="menuitem"
            onClick={() => {
              const rec = contextMenu.record;
              closeContextMenu();
              if (!rec) return;
              const fileName =
                detail?.filePath?.split(/[\\/]/).pop() ||
                rec.fileName ||
                `Image #${rec.id}`;
              const dayLabel = currentVisibleInfo?.dayLabel || currentFolderName;
              const title = `${fileName} (${dayLabel})`;
              addBookmark({
                title,
                folderId: selectedFolderId,
                folderName: currentFolderName,
                sort: timelineSort,
                scrollTop: currentVisibleInfo?.scrollTop ?? 0,
                rowIndex: currentVisibleInfo?.rowIndex ?? 0,
                imageIndex: currentVisibleInfo?.imageIndex ?? null,
                imageId: rec.id,
                filePath: detail?.filePath ?? rec.filePath ?? null,
                dayLabel,
              });
              showCopyToast(t("contextMenu.bookmarkAddedToast", { title }), 2500);
            }}
            className={`w-full text-left ${itemBtnPadding} flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors`}
          >
            <BookmarkIcon className="w-4 h-4 flex-shrink-0 text-accent" />
            <span className="truncate">{t("contextMenu.bookmarkImage")}</span>
          </button>
        </>
      )}

      <div className="h-px bg-border/40 my-1" />

      <button
        role="menuitem"
        onClick={() => {
          closeContextMenu();
          openContextMenuSettings();
        }}
        className={`w-full text-left ${
          isCompact ? "min-h-[44px] py-2.5 px-4 text-sm" : "px-3 py-1.5 text-xs"
        } flex items-center gap-2.5 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary transition-colors`}
      >
        <Settings className="w-3.5 h-3.5 flex-shrink-0" />
        <span className="truncate">
          {L(
            "プラグイン・メニュー設定...",
            "Plugins & Menu Settings...",
            "插件与菜单设置..."
          )}
        </span>
      </button>
    </>
  );

  return renderMenuContainer(itemTitle, itemBody, "min-w-[210px]");
};
