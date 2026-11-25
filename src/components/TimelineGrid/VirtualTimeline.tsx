import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { usePagedImages } from "../../hooks/usePagedImages";
import { useScrollVelocity } from "../../hooks/useScrollVelocity";
import { useTimelineLayout } from "../../hooks/useTimelineLayout";
import { useViewportPrioritizer } from "../../hooks/useViewportPrioritizer";
import { useAppStore } from "../../store";
import { DateHeader } from "./DateHeader";
import { GridCell } from "./GridCell";
import {
  CheckSquare,
  FilterX,
  Image,
  LayoutGrid,
  Tag,
  X,
} from "lucide-react";
import { TimelineScrubber } from "./TimelineScrubber";
import { backendApi } from "../../lib/ipc";
import { isMobileEnvironment } from "../../lib/thumbUrl";
import { useResponsiveLayout } from "../../hooks/useResponsiveLayout";
import { copyImageWithToast } from "../../plugins/actions/registry";
import { isTimelineFilterActive, serializeTimelineFilter } from "../../types/filter";
import { useTranslation } from "../../locales";

/**
 * タイムライングリッドの仮想スクロール表示コンポーネント
 *
 * 変更理由: 仕様書§8.1およびユーザー要求（Ctrl+ホイール拡大縮小、矢印キーによる選択移動、Enterでのオープン、
 * マウスドラッグ矩形選択およびCtrl+クリックによる複数選択、上部ムードボード一括登録アクションバー）の実装。
 */
export const VirtualTimeline: React.FC = () => {
  const { t } = useTranslation();
  const { isCompact } = useResponsiveLayout();
  const containerRef = useRef<HTMLDivElement>(null);
  const { rows, columns } = useTimelineLayout(containerRef);
  const isScrollingFast = useScrollVelocity(containerRef);
  const { getImageByIndex, getAllLoadedIds, requestIndices, versionTick } = usePagedImages();
  const cellSize = useAppStore((state) => state.cellSize);
  const setCellSize = useAppStore((state) => state.setCellSize);
  const totalImages = useAppStore((state) => state.totalImages);
  const selectedCellIndex = useAppStore((state) => state.selectedCellIndex);
  const setSelectedCellIndex = useAppStore((state) => state.setSelectedCellIndex);
  const selectedImageIds = useAppStore((state) => state.selectedImageIds);
  const setSelectedImageIds = useAppStore((state) => state.setSelectedImageIds);
  const clearSelectedImageIds = useAppStore((state) => state.clearSelectedImageIds);
  const openAddToBoardModal = useAppStore((state) => state.openAddToBoardModal);
  const openTagEditModal = useAppStore((state) => state.openTagEditModal);
  const filterState = useAppStore((state) => state.filterState);
  const clearFilterState = useAppStore((state) => state.clearFilterState);
  const setSavedTimelineScrollTop = useAppStore((state) => state.setSavedTimelineScrollTop);
  const openViewer = useAppStore((state) => state.openViewer);
  const isViewerOpen = useAppStore((state) => state.isViewerOpen);
  const timelineRefreshTick = useAppStore((state) => state.timelineRefreshTick);
  const refreshTimeline = useAppStore((state) => state.refreshTimeline);
  const selectedFolderId = useAppStore((state) => state.selectedFolderId);
  const timelineSort = useAppStore((state) => state.timelineSort);
  const openContextMenu = useAppStore((state) => state.openContextMenu);
  const targetScroll = useAppStore((state) => state.targetScroll);
  const clearTargetScroll = useAppStore((state) => state.clearTargetScroll);
  const catalogScopeKey = useAppStore((state) => state.catalogScopeKey);
  const setCurrentVisibleInfo = useAppStore((state) => state.setCurrentVisibleInfo);
  const resolvedBookmarkCacheRef = useRef<{
    key: string;
    target: { imageId: number; imageIndex: number; dayLabel: string } | null;
  } | null>(null);

  // ドラッグ矩形選択（ラバーバンド選択）用のステートとRef
  const [selectionBox, setSelectionBox] = useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  const isSelectingRef = useRef(false);
  const dragStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const initialSelectedIdsRef = useRef<number[]>([]);

  // 仮想スクロールの最大ピクセル高さ（ブラウザのレイアウト限界突破を防止）
  const MAX_VIRTUAL_HEIGHT = 8_000_000;

  // 全高の算出（行高さの合計、useMemoで再計算を抑制）
  const estimatedTotalHeight = useMemo(() => rows.reduce((sum, r) => sum + r.height, 0), [rows]);
  const isScaled = estimatedTotalHeight > MAX_VIRTUAL_HEIGHT;

  // 実スクロール量と仮想スクロール量の変換比率
  const getScrollRatio = useCallback(
    (el: HTMLElement) => {
      const viewportHeight = el.clientHeight || 800;
      const maxReal = Math.max(1, MAX_VIRTUAL_HEIGHT - viewportHeight);
      const maxVirt = Math.max(1, estimatedTotalHeight - viewportHeight);
      return maxVirt / maxReal;
    },
    [estimatedTotalHeight]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => containerRef.current,
    estimateSize: (index) => rows[index]?.height ?? cellSize,
    overscan: 4,
    observeElementOffset: (_instance, cb) => {
      const el = containerRef.current;
      if (!el) return;
      const handler = () => {
        if (!isScaled) {
          cb(el.scrollTop, false);
          return;
        }
        const ratio = getScrollRatio(el);
        cb(el.scrollTop * ratio, false);
      };
      el.addEventListener("scroll", handler, { passive: true });
      return () => {
        el.removeEventListener("scroll", handler);
      };
    },
    scrollToFn: (offset, options) => {
      const el = containerRef.current;
      if (!el) return;
      if (!isScaled) {
        el.scrollTo({ top: offset, behavior: options?.behavior ?? "auto" });
        return;
      }
      const ratio = getScrollRatio(el);
      el.scrollTo({ top: offset / ratio, behavior: options?.behavior ?? "auto" });
    },
  });

  const virtualItems = virtualizer.getVirtualItems();

  // 表示範囲および周辺の画像IDをバックエンドの世代管理キューへ優先通知
  useViewportPrioritizer({
    virtualItems,
    rows,
    getImageByIndex,
    overscanRows: 4,
    dataVersion: versionTick,
    refreshTick: timelineRefreshTick,
  });

  // 可視範囲＋overscan内の画像インデックスを算出してページ取得リクエスト
  useEffect(() => {
    if (virtualItems.length === 0) return;

    const indicesToFetch: number[] = [];
    for (const item of virtualItems) {
      const row = rows[item.index];
      if (row && row.kind === "cells") {
        for (let i = 0; i < row.count; i++) {
          indicesToFetch.push(row.startIndex + i);
        }
      }
    }

    if (indicesToFetch.length > 0) {
      requestIndices(indicesToFetch);
    }
  }, [virtualItems, rows, requestIndices]);

  // Ctrl / Cmd + マウスホイールによるサムネイルサイズの無段階変更（ブラウザ全体のズームを抑止）
  useEffect(() => {
    const handleWheel = (e: WheelEvent) => {
      // ビューアが開いているとき、またはタイムライン以外のビュー表示中は処理しない
      const state = useAppStore.getState();
      if (state.isViewerOpen || state.currentView !== "timeline") return;

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.deltaY < 0 ? 16 : -16;
        const current = state.cellSize;
        const next = Math.max(80, Math.min(320, current + delta));
        setCellSize(next);
      }
    };

    window.addEventListener("wheel", handleWheel, { passive: false });
    return () => window.removeEventListener("wheel", handleWheel);
  }, [setCellSize]);

  // 指定インデックスのセルが表示されるようスクロール追従
  const scrollToCell = useCallback(
    (targetIndex: number) => {
      const rowIndex = rows.findIndex(
        (r) => r.kind === "cells" && targetIndex >= r.startIndex && targetIndex < r.startIndex + r.count
      );
      if (rowIndex !== -1) {
        virtualizer.scrollToIndex(rowIndex, { align: "auto" });
      }
    },
    [rows, virtualizer]
  );

  // しおりジャンプ等による指定スクロール位置への移動
  // 変更理由: 画像追加等でタイムライン上の並び位置が変化した場合でも、記憶した画像ID/ファイルパスから
  // 現在のインデックスを動的解決してその画像位置へ正確にジャンプできるようにする。
  useEffect(() => {
    if (!targetScroll || !containerRef.current || rows.length === 0) return;

    // しおりジャンプでフォルダ・ソート・サブフォルダが変更された場合、対応するサマリが到着するまで待機
    const currentScopeKey = `${selectedFolderId ?? "all"}:${timelineSort}:${serializeTimelineFilter(filterState)}`;
    if (catalogScopeKey !== null && catalogScopeKey !== currentScopeKey) {
      return;
    }

    let cancelled = false;

    const scrollByIndex = (imgIdx: number): boolean => {
      const foundRowIdx = rows.findIndex((r) => {
        if (r.kind === "cells") {
          return imgIdx >= r.startIndex && imgIdx < r.startIndex + r.count;
        }
        return false;
      });
      if (foundRowIdx >= 0) {
        virtualizer.scrollToIndex(foundRowIdx, { align: "start" });
        return true;
      }
      return false;
    };

    const runFallbackScroll = () => {
      if (cancelled || !containerRef.current) return;

      // 1. 保存された画像通し番号 (imageIndex) から現在のレイアウト上の行を特定
      if (typeof targetScroll.imageIndex === "number" && scrollByIndex(targetScroll.imageIndex)) {
        return;
      }

      // 2. 日付ヘッダーによるフォールバック探索
      if (targetScroll.dayLabel && targetScroll.dayLabel !== "タイムライン") {
        const headerRowIdx = rows.findIndex(
          (r) => r.kind === "header" && (r as { day: string }).day === targetScroll.dayLabel
        );
        if (headerRowIdx >= 0) {
          virtualizer.scrollToIndex(headerRowIdx, { align: "start" });
          return;
        }
      }

      // 3. 行番号によるフォールバック
      if (typeof targetScroll.rowIndex === "number" && targetScroll.rowIndex >= 0) {
        virtualizer.scrollToIndex(targetScroll.rowIndex, { align: "start" });
        return;
      }

      // 4. ピクセル位置による最終フォールバック
      if (typeof targetScroll.scrollTop === "number") {
        containerRef.current.scrollTo({ top: targetScroll.scrollTop, behavior: "smooth" });
      }
    };

    const executeJump = async () => {
      if (targetScroll.imageId || targetScroll.filePath) {
        const cacheKey = `${targetScroll.timestamp}:${selectedFolderId ?? "all"}:${timelineSort}:${JSON.stringify(filterState)}`;
        let resolved: { imageId: number; imageIndex: number; dayLabel: string } | null = null;
        if (resolvedBookmarkCacheRef.current?.key === cacheKey) {
          resolved = resolvedBookmarkCacheRef.current.target;
        } else {
          try {
            resolved = await backendApi.resolveBookmarkTarget({
              imageId: targetScroll.imageId ?? null,
              filePath: targetScroll.filePath ?? null,
              folderId: selectedFolderId,
              sort: timelineSort,
              filter: filterState,
            });
            resolvedBookmarkCacheRef.current = { key: cacheKey, target: resolved };
          } catch {
            resolved = null;
          }
        }

        if (cancelled) return;
        if (resolved && scrollByIndex(resolved.imageIndex)) {
          setSelectedCellIndex(resolved.imageIndex);
          setSelectedImageIds([resolved.imageId]);
          clearTargetScroll();
          return;
        }
      }

      runFallbackScroll();
      if (!cancelled) {
        clearTargetScroll();
      }
    };

    void executeJump();

    return () => {
      cancelled = true;
    };
  }, [
    targetScroll,
    catalogScopeKey,
    virtualizer,
    rows,
    selectedFolderId,
    timelineSort,
    filterState,
    setSelectedCellIndex,
    setSelectedImageIds,
    clearTargetScroll,
  ]);

  // 現在の可視位置のメタ情報およびスクロール位置を 150ms デバウンスでストアへ同期（アンマウント時は即フラッシュ）
  // 変更理由: スクロール毎の同期書き込みによる再レンダリング連鎖を排除しつつ、ビュー遷移時の位置復元を保証する
  const visibleSyncTimerRef = useRef<number | null>(null);
  const pendingVisibleSyncRef = useRef<{
    info: {
      scrollTop: number;
      rowIndex: number;
      imageIndex: number | null;
      imageId: number | null;
      filePath: string | null;
      dayLabel: string;
    };
    scrollTop: number;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (visibleSyncTimerRef.current !== null) {
        window.clearTimeout(visibleSyncTimerRef.current);
        visibleSyncTimerRef.current = null;
      }
      if (pendingVisibleSyncRef.current) {
        const pending = pendingVisibleSyncRef.current;
        pendingVisibleSyncRef.current = null;
        useAppStore.getState().setCurrentVisibleInfo(pending.info);
        useAppStore.getState().setSavedTimelineScrollTop(pending.scrollTop);
      }
    };
  }, []);

  useEffect(() => {
    if (virtualItems.length === 0 || !containerRef.current) return;
    const scrollTop = containerRef.current.scrollTop;

    // ビューポート上端 (scrollTop) に交差している最初の可視行を特定
    const firstVisibleItem =
      virtualItems.find((it) => it.start + it.size > scrollTop) || virtualItems[0];
    if (!firstVisibleItem) return;

    const row = rows[firstVisibleItem.index];
    if (!row) return;

    const dayLabel = row.day;
    let imageIndex: number | null = null;
    let imageId: number | null = null;
    let filePath: string | null = null;
    if (row.kind === "cells") {
      imageIndex = row.startIndex;
      const firstImg = getImageByIndex(row.startIndex);
      if (firstImg) {
        imageId = firstImg.id;
        filePath = firstImg.filePath ?? null;
      }
    }

    pendingVisibleSyncRef.current = {
      info: {
        scrollTop,
        rowIndex: firstVisibleItem.index,
        imageIndex,
        imageId,
        filePath,
        dayLabel: dayLabel || "タイムライン",
      },
      scrollTop,
    };

    if (visibleSyncTimerRef.current !== null) {
      window.clearTimeout(visibleSyncTimerRef.current);
    }
    visibleSyncTimerRef.current = window.setTimeout(() => {
      visibleSyncTimerRef.current = null;
      const pending = pendingVisibleSyncRef.current;
      if (!pending) return;
      pendingVisibleSyncRef.current = null;
      setCurrentVisibleInfo(pending.info);
      setSavedTimelineScrollTop(pending.scrollTop);
    }, 150);
  }, [virtualItems, rows, getImageByIndex, versionTick, setCurrentVisibleInfo, setSavedTimelineScrollTop]);

  // 再マウント時のスクロール位置復元（savedTimelineScrollTop 購読による再レンダリング連鎖を防ぐため getState() で取得）
  const restoredScrollRef = useRef(false);
  useEffect(() => {
    if (restoredScrollRef.current || !containerRef.current || rows.length === 0) return;
    restoredScrollRef.current = true;
    const savedTop = useAppStore.getState().savedTimelineScrollTop;
    if (savedTop > 0) {
      containerRef.current.scrollTop = savedTop;
    }
  }, [rows.length]);

  // マウスドラッグ矩形選択（ラバーバンド選択）
  const handleTimelineMouseDown = useCallback(
    (e: React.MouseEvent) => {
      // モバイル環境やタッチ操作ではタイムラインの上下スクロールを最優先とし、誤った矩形選択を抑止
      if (isMobileEnvironment() || (e as any).nativeEvent?.pointerType === "touch") return;
      if (e.button !== 0 || isViewerOpen) return;
      const target = e.target as HTMLElement;
      // スクラブバーやボタンなどのクリックはドラッグ矩形選択から除外
      if (
        target.closest("[data-scrubber='true']") ||
        target.closest("button") ||
        target.closest("select") ||
        target.closest("input")
      ) {
        return;
      }

      dragStartPosRef.current = { x: e.clientX, y: e.clientY };
      isSelectingRef.current = false;
      initialSelectedIdsRef.current = e.ctrlKey || e.metaKey ? [...selectedImageIds] : [];
    },
    [isViewerOpen, selectedImageIds]
  );

  const handleTimelineMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!dragStartPosRef.current || isViewerOpen) return;

      const dx = e.clientX - dragStartPosRef.current.x;
      const dy = e.clientY - dragStartPosRef.current.y;
      const dist = Math.hypot(dx, dy);

      // 6px以上移動した時点でドラッグ矩形選択モードへ突入
      if (!isSelectingRef.current && dist > 6) {
        isSelectingRef.current = true;
      }

      if (isSelectingRef.current) {
        const startX = dragStartPosRef.current.x;
        const startY = dragStartPosRef.current.y;
        const currentX = e.clientX;
        const currentY = e.clientY;

        setSelectionBox({ startX, startY, currentX, currentY });

        const boxLeft = Math.min(startX, currentX);
        const boxRight = Math.max(startX, currentX);
        const boxTop = Math.min(startY, currentY);
        const boxBottom = Math.max(startY, currentY);

        if (containerRef.current) {
          const cells = containerRef.current.querySelectorAll<HTMLElement>("[data-grid-cell='true']");
          const intersectedIds: number[] = [];

          cells.forEach((cell) => {
            const rect = cell.getBoundingClientRect();
            // AABB矩形交差判定
            const intersects = !(
              rect.right < boxLeft ||
              rect.left > boxRight ||
              rect.bottom < boxTop ||
              rect.top > boxBottom
            );

            if (intersects) {
              const imageIdStr = cell.dataset.imageId;
              if (imageIdStr) {
                const id = Number(imageIdStr);
                if (!isNaN(id)) {
                  intersectedIds.push(id);
                }
              }
            }
          });

          const combined = Array.from(
            new Set([...initialSelectedIdsRef.current, ...intersectedIds])
          );
          setSelectedImageIds(combined);
        }
      }
    },
    [isViewerOpen, setSelectedImageIds]
  );

  const handleTimelineMouseUp = useCallback(() => {
    isSelectingRef.current = false;
    dragStartPosRef.current = null;
    setSelectionBox(null);
  }, []);

  // 空きスペース右クリックからの「読み込み済みすべて選択」カスタムイベント受信
  useEffect(() => {
    const handleSelectAllEvent = () => {
      const allLoadedIds = getAllLoadedIds();
      if (allLoadedIds.length > 0) {
        setSelectedImageIds(allLoadedIds);
      }
    };
    window.addEventListener("imv:timeline-select-all", handleSelectAllEvent);
    return () => window.removeEventListener("imv:timeline-select-all", handleSelectAllEvent);
  }, [getAllLoadedIds, setSelectedImageIds]);

  /**
   * タイムライン空きスペースの右クリック時にアプリ専用コンテキストメニューを表示する
   */
  const handleTimelineContextMenu = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest("[data-image-id]") ||
        target?.closest("[data-scrubber='true']") ||
        target?.closest("button") ||
        target?.closest("input") ||
        target?.closest("select")
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      openContextMenu({ x: e.clientX, y: e.clientY, record: null });
    },
    [openContextMenu]
  );

  // グローバルなマウスアップ安全ガード
  useEffect(() => {
    const handleGlobalMouseUp = () => {
      if (dragStartPosRef.current || isSelectingRef.current) {
        handleTimelineMouseUp();
      }
    };

    window.addEventListener("mouseup", handleGlobalMouseUp);
    return () => window.removeEventListener("mouseup", handleGlobalMouseUp);
  }, [handleTimelineMouseUp]);

  // 矢印キー（↑↓←→）によるセル選択とEnter/Spaceによるビューア起動、Escでの選択解除
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (isViewerOpen || totalImages === 0) return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes((e.target as HTMLElement).tagName)) return;

      // Escキーで複数選択を解除
      if (e.key === "Escape") {
        if (selectedImageIds.length > 0) {
          e.preventDefault();
          clearSelectedImageIds();
          return;
        }
      }

      // Ctrl + A ですべて選択（現在ロード済みページ内の全画像IDをLRU順序を崩さず一括取得）
      if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        const allLoadedIds = getAllLoadedIds();
        if (allLoadedIds.length > 0) {
          setSelectedImageIds(allLoadedIds);
        }
        return;
      }

      // Ctrl + C で選択中またはフォーカス中の画像本体をクリップボードへコピー
      if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
        const targetId =
          selectedImageIds.length > 0
            ? selectedImageIds[0]
            : selectedCellIndex !== null
            ? getImageByIndex(selectedCellIndex)?.id
            : undefined;
        if (targetId !== undefined) {
          e.preventDefault();
          copyImageWithToast({ imageId: targetId });
          return;
        }
      }

      let nextIndex = selectedCellIndex;

      switch (e.key) {
        case "ArrowRight":
          e.preventDefault();
          nextIndex = selectedCellIndex === null ? 0 : Math.min(totalImages - 1, selectedCellIndex + 1);
          break;
        case "ArrowLeft":
          e.preventDefault();
          nextIndex = selectedCellIndex === null ? 0 : Math.max(0, selectedCellIndex - 1);
          break;
        case "ArrowDown":
          e.preventDefault();
          nextIndex = selectedCellIndex === null ? 0 : Math.min(totalImages - 1, selectedCellIndex + columns);
          break;
        case "ArrowUp":
          e.preventDefault();
          nextIndex = selectedCellIndex === null ? 0 : Math.max(0, selectedCellIndex - columns);
          break;
        case "Home":
          e.preventDefault();
          nextIndex = 0;
          break;
        case "End":
          e.preventDefault();
          nextIndex = totalImages - 1;
          break;
        case "r":
        case "R":
        case "F5":
          e.preventDefault();
          refreshTimeline();
          return;
        case "Enter":
        case " ":
          e.preventDefault();
          if (selectedCellIndex !== null) {
            const rec = getImageByIndex(selectedCellIndex);
            if (rec) {
              openViewer(rec.id, selectedCellIndex);
            }
          }
          return;
        default:
          return;
      }

      if (nextIndex !== null && nextIndex !== selectedCellIndex) {
        setSelectedCellIndex(nextIndex);
        scrollToCell(nextIndex);
      }
    },
    [
      isViewerOpen,
      totalImages,
      selectedCellIndex,
      selectedImageIds,
      columns,
      getImageByIndex,
      getAllLoadedIds,
      openViewer,
      setSelectedCellIndex,
      setSelectedImageIds,
      clearSelectedImageIds,
      scrollToCell,
      refreshTimeline,
    ]
  );

  if (totalImages === 0) {
    const hasFilter = isTimelineFilterActive(filterState);

    return (
      <div
        onContextMenu={handleTimelineContextMenu}
        className="flex-1 flex flex-col items-center justify-center text-textSecondary select-none p-8"
      >
        <div className="w-16 h-16 rounded-full bg-surface flex items-center justify-center mb-4">
          {hasFilter ? (
            <FilterX className="w-8 h-8 text-accent/80" />
          ) : (
            <Image className="w-8 h-8 text-textSecondary/60" />
          )}
        </div>
        {hasFilter ? (
          <>
            <p className="text-base font-medium text-textPrimary">
              {t("timeline.noMatchingImagesTitle")}
            </p>
            <p className="text-sm mt-1 text-center max-w-sm">
              {t("timeline.noMatchingImagesDesc")}
            </p>
            <button
              type="button"
              onClick={clearFilterState}
              className="mt-4 flex items-center gap-1.5 bg-accent hover:bg-accent/90 text-white px-4 py-1.5 rounded-lg text-xs font-medium transition shadow-sm cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>{t("timeline.clearFilterBtn")}</span>
            </button>
          </>
        ) : (
          <>
            <p className="text-base font-medium text-textPrimary">画像が見つかりません</p>
            <p className="text-sm mt-1 text-center max-w-sm">
              サイドバーの「フォルダを追加」から、画像が存在するフォルダを登録してください。
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex-1 relative h-full overflow-hidden flex flex-col">
      {/* 画面上部の複数選択アクションバー（選択中のみ表示） */}
      {selectedImageIds.length > 0 && (
        <div
          className={`absolute top-3 left-1/2 -translate-x-1/2 z-40 w-max max-w-[calc(100vw-1rem)] flex items-center bg-surface/95 backdrop-blur-md rounded-xl border border-accent/60 shadow-2xl animate-in fade-in slide-in-from-top-3 ${
            isCompact ? "flex-wrap justify-center gap-1.5 px-2.5 py-1.5" : "gap-2.5 px-4 py-2"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <CheckSquare className="w-4 h-4 text-accent shrink-0" />
            <span className="font-semibold text-xs text-textPrimary whitespace-nowrap">
              {selectedImageIds.length} 枚選択中
            </span>
          </div>

          {!isCompact && <div className="h-4 w-px bg-border/50" />}

          {/* タグ一括追加・編集ボタン */}
          <button
            onClick={() => openTagEditModal(selectedImageIds)}
            className={`flex items-center gap-1.5 bg-surfaceLight hover:bg-accent/20 text-textPrimary hover:text-accent border border-border rounded-lg text-xs font-medium transition cursor-pointer active:scale-95 whitespace-nowrap ${
              isCompact ? "px-2 py-1" : "px-3 py-1.5"
            }`}
            title={t("timeline.batchEditTagsTooltip")}
          >
            <Tag className="w-3.5 h-3.5 text-accent" />
            {t("timeline.batchEditTagsBtn")}
          </button>

          {/* ムードボード登録ボタン */}
          <button
            onClick={() => openAddToBoardModal(selectedImageIds)}
            className={`flex items-center gap-1.5 bg-accent hover:bg-accent/90 text-white rounded-lg text-xs font-medium shadow-md shadow-accent/25 transition cursor-pointer active:scale-95 whitespace-nowrap ${
              isCompact ? "px-2.5 py-1" : "px-3.5 py-1.5"
            }`}
            title="選択したすべての画像をムードボードに一括登録"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            ムードボードに登録
          </button>

          {!isCompact && <div className="h-4 w-px bg-border/50" />}

          {/* 選択解除ボタン */}
          <button
            onClick={clearSelectedImageIds}
            className={`flex items-center gap-1 text-xs text-textSecondary hover:text-textPrimary rounded hover:bg-surfaceLight/50 transition cursor-pointer whitespace-nowrap ${
              isCompact ? "px-1.5 py-1" : "px-2 py-1"
            }`}
            title="選択を解除 (Esc)"
          >
            <X className="w-3.5 h-3.5" />
            選択解除
          </button>
        </div>
      )}

      {/* ドラッグ矩形選択（ラバーバンド）ボックス描画 */}
      {selectionBox && (
        <div
          style={{
            position: "fixed",
            left: Math.min(selectionBox.startX, selectionBox.currentX),
            top: Math.min(selectionBox.startY, selectionBox.currentY),
            width: Math.abs(selectionBox.currentX - selectionBox.startX),
            height: Math.abs(selectionBox.currentY - selectionBox.startY),
            pointerEvents: "none",
            zIndex: 9999,
          }}
          className="border-2 border-accent bg-accent/20 rounded shadow-md pointer-events-none"
        />
      )}


      <div
        ref={containerRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onMouseDown={handleTimelineMouseDown}
        onMouseMove={handleTimelineMouseMove}
        onMouseUp={handleTimelineMouseUp}
        onContextMenu={handleTimelineContextMenu}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden relative bg-background select-none outline-none focus:ring-1 focus:ring-accent/40"
      >
        <div
          style={{
            height: `${isScaled ? MAX_VIRTUAL_HEIGHT : virtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative",
          }}
        >
          {virtualItems.map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (!row) return null;

            const el = containerRef.current;
            const currentScrollTop = el?.scrollTop ?? 0;
            const ratio = isScaled && el ? getScrollRatio(el) : 1.0;
            const virtScrollTop = currentScrollTop * ratio;
            const translateY = isScaled
              ? currentScrollTop + (virtualRow.start - virtScrollTop)
              : virtualRow.start;

            return (
              <div
                key={virtualRow.key}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: `${virtualRow.size}px`,
                  transform: `translateY(${translateY}px)`,
                }}
              >
                {row.kind === "header" ? (
                  <DateHeader day={row.day} count={row.count} />
                ) : (
                  <div className="flex flex-wrap gap-1 px-4 pr-7">
                    {Array.from({ length: row.count }).map((_, cellIdx) => {
                      const globalIdx = row.startIndex + cellIdx;
                      const record = getImageByIndex(globalIdx);

                      return (
                        <GridCell
                          key={globalIdx}
                          record={record}
                          globalIndex={globalIdx}
                          isScrollingFast={isScrollingFast}
                          size={cellSize}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 画面右側の高速スクラブバー */}
      <TimelineScrubber
        containerRef={containerRef}
        rows={rows}
        totalImages={totalImages}
      />
    </div>
  );
};
