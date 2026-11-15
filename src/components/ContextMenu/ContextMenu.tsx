import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpDown,
  Bookmark as BookmarkIcon,
  Check,
  CheckSquare,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Copy,
  Eye,
  ExternalLink,
  FilterX,
  FlipHorizontal,
  FlipVertical,
  FolderOpen,
  Image as ImageIcon,
  LayoutGrid,
  Lock,
  Palette,
  Play,
  RefreshCw,
  Search,
  Settings,
  Tag,
  Trash2,
  Unlock,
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

/**
 * 右クリック（長押し）時にカーソル位置へ出現するフローティングコンテキストメニュー
 *
 * 変更理由: 仕様書およびプラグインアーキテクチャに準拠し、
 * タイムライン・ビューア・ムードボードのすべてで共通のプラグインアクションおよび
 * カスタム外部連携アプリを動的レンダリングするとともに、
 * ムードボード上のアイテム右クリック時にはボード固有の配置操作もシームレスに提供するため。
 */
export const ContextMenu: React.FC = () => {
  const { t, locale } = useTranslation();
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
  const clearSelectedImageIds = useAppStore((state) => state.clearSelectedImageIds);

  const menuRef = useRef<HTMLDivElement>(null);
  const [detail, setDetail] = useState<ImageDetail | undefined>(undefined);
  const [position, setPosition] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isSearchSubmenuOpen, setIsSearchSubmenuOpen] = useState<boolean>(false);

  // 画像詳細情報を非同期取得（拡張子判定や実ファイルパス解決用）
  useEffect(() => {
    setIsSearchSubmenuOpen(false);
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

  // 画面端はみ出しクランプ計算
  useEffect(() => {
    if (!contextMenu.isOpen) return;

    const updatePosition = () => {
      const el = menuRef.current;
      const menuWidth = el ? el.offsetWidth : 220;
      const menuHeight = el ? el.offsetHeight : 320;
      const padding = 12;

      let clampedX = contextMenu.x;
      let clampedY = contextMenu.y;

      if (clampedX + menuWidth > window.innerWidth - padding) {
        clampedX = Math.max(padding, window.innerWidth - menuWidth - padding);
      }
      if (clampedY + menuHeight > window.innerHeight - padding) {
        clampedY = Math.max(padding, window.innerHeight - menuHeight - padding);
      }

      setPosition({ x: clampedX, y: clampedY });
    };

    // 初期配置 & 寸法確定後の再調整
    updatePosition();
    const timer = setTimeout(updatePosition, 0);
    return () => clearTimeout(timer);
  }, [contextMenu.isOpen, contextMenu.x, contextMenu.y, contextMenu.record, detail]);

  // 外部クリック、ウィンドウリサイズ、スクロール、Escapeキーで自動クローズ
  useEffect(() => {
    if (!contextMenu.isOpen) return;

    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeContextMenu();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeContextMenu();
      }
    };

    const handleScroll = () => {
      closeContextMenu();
    };

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("touchstart", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);

    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("touchstart", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
    };
  }, [contextMenu.isOpen, closeContextMenu]);

  if (!contextMenu.isOpen) {
    return null;
  }

  const currentFolderName = selectedFolderId
    ? folders.find((f) => f.id === selectedFolderId)?.path?.split(/[\\/]/).pop() ||
      t("bookmark.allImages")
    : t("bookmark.allImages");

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

    return (
      <div
        ref={menuRef}
        role="menu"
        style={{
          left: `${position.x}px`,
          top: `${position.y}px`,
        }}
        className="fixed z-50 min-w-[230px] max-w-[300px] bg-surface border border-border shadow-2xl rounded-lg py-1.5 text-textPrimary text-sm animate-in fade-in zoom-in-95 duration-100 select-none"
      >
        <div className="px-3 py-1 text-xs text-textSecondary font-medium truncate border-b border-border/40 mb-1">
          {t("contextMenu.timelineHeader")}
        </div>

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
          className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary disabled:opacity-40 transition-colors"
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
          className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
          className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
        >
          <RefreshCw className="w-4 h-4 flex-shrink-0" />
          <span className="truncate">{t("contextMenu.refreshTimeline")}</span>
        </button>

        <div className="h-px bg-border/40 my-1" />

        <div className="px-3 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-textSecondary/80 flex items-center gap-1.5">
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
            className={`w-full text-left px-3 py-1 flex items-center justify-between gap-2 text-xs hover:bg-accent/20 hover:text-accent transition-colors ${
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
              className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-amber-500/20 text-amber-400 transition-colors"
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
          className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary transition-colors text-xs"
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
      </div>
    );
  }

  const boardCtx = contextMenu.boardItemContext;

  const actions = ContextMenuRegistry.getAvailableActions(
    contextMenu.record,
    appSettings,
    detail
  ).filter((action) => !(boardCtx && action.id === "action.open_source_url"));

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
    };

    try {
      await action.execute(actionContext);
    } catch (err) {
      console.error(`アクション [${action.id}] の実行に失敗しました:`, err);
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      style={{
        left: `${position.x}px`,
        top: `${position.y}px`,
      }}
      className="fixed z-50 min-w-[210px] max-w-[290px] bg-surface/95 backdrop-blur-md border border-border shadow-2xl rounded-lg py-1.5 text-textPrimary text-sm animate-in fade-in zoom-in-95 duration-100 select-none"
    >
      <div className="px-3 py-1 text-xs text-textSecondary font-medium truncate border-b border-border/40 mb-1">
        {detail?.filePath
          ? detail.filePath.split(/[\\/]/).pop()
          : `Image #${contextMenu.record.id}`}
      </div>

      {/* ムードボード上のアイテム右クリック時専用操作セクション */}
      {boardCtx && (
        <>
          <div className="px-3 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-textSecondary/70">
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
              className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-accent transition-colors font-medium"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors font-medium"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
          >
            <FlipVertical className="w-4 h-4 flex-shrink-0" />
            <span className="truncate flex-1">
              {L("上下反転", "Flip Vertical", "垂直翻转")}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={() => {
              closeContextMenu();
              boardCtx.onToggleLock();
            }}
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
          {!boardCtx.isLocked && (
            <button
              role="menuitem"
              onClick={() => {
                closeContextMenu();
                boardCtx.onRemoveFromBoard();
              }}
              className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-amber-500/20 text-amber-400 hover:text-amber-300 transition-colors"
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

        // 類似画像Web検索（マルチ検索エンジン対応のスプリットボタン／サブメニュー展開方式）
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
                locale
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
                className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 transition-colors hover:bg-accent/20 hover:text-accent text-textPrimary"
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

          const openSubmenuOnLeft = position.x + 480 > window.innerWidth;

          return (
            <div
              key={action.id}
              className="relative"
              onMouseLeave={() => setIsSearchSubmenuOpen(false)}
            >
              <div className="flex items-stretch w-full">
                {/* メイン領域（左側）: 1クリックでデフォルトエンジンを使って即検索 */}
                <button
                  role="menuitem"
                  onClick={() => handleSearchWithEngine(defaultEngine)}
                  className="flex-1 min-w-0 text-left pl-3 pr-1.5 py-1.5 flex items-center gap-2.5 transition-colors hover:bg-accent/20 hover:text-accent text-textPrimary"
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

                {/* 右端の ▸ ボタン: マウスホバーまたはクリックで検索エンジン切り替えサブメニューを展開 */}
                <button
                  type="button"
                  aria-label={L(
                    "別の検索エンジンを選択",
                    "Select search engine",
                    "选择搜索引擎"
                  )}
                  aria-expanded={isSearchSubmenuOpen}
                  onMouseEnter={() => setIsSearchSubmenuOpen(true)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsSearchSubmenuOpen((prev) => !prev);
                  }}
                  className={`px-2 py-1.5 flex items-center justify-center border-l border-border/30 transition-colors ${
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
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* 検索エンジン選択サブメニュー */}
              {isSearchSubmenuOpen && (
                <div
                  role="menu"
                  className={`absolute top-0 z-50 min-w-[195px] bg-surface/95 backdrop-blur-md border border-border shadow-2xl rounded-lg py-1 text-xs text-textPrimary animate-in fade-in duration-100 ${
                    openSubmenuOnLeft ? "right-full mr-1" : "left-full ml-1"
                  }`}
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
                </div>
              )}
            </div>
          );
        }

        return (
          <button
            key={action.id}
            role="menuitem"
            onClick={() => handleActionClick(action)}
            className={`w-full text-left px-3 py-1.5 flex items-center gap-2.5 transition-colors ${
              isTrash
                ? "hover:bg-red-500/20 text-red-400 hover:text-red-300"
                : "hover:bg-accent/20 hover:text-accent text-textPrimary"
            }`}
          >
            {IconComponent && <IconComponent className="w-4 h-4 flex-shrink-0" />}
            <span className="truncate flex-1">{action.label(locale)}</span>
          </button>
        );
      })}

      {!boardCtx && contextMenu.record && (
        <>
          <div className="h-px bg-border/40 my-1" />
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
            className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-accent/20 hover:text-accent text-textPrimary transition-colors"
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
        className="w-full text-left px-3 py-1.5 flex items-center gap-2.5 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary transition-colors text-xs"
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
    </div>
  );
};
