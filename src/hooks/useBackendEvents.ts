import { useCallback, useEffect, useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import { backendApi } from "../lib/ipc";
import { emitThumbReadyBatch } from "../lib/thumbReadyBus";
import { isTauriEnvironment } from "../lib/thumbUrl";
import { useAppStore } from "../store";
import { isTimelineFilterActive, serializeTimelineFilter } from "../types/filter";
import type { CatalogChangedPayload } from "../types/generated/CatalogChangedPayload";
import type { ScanProgress } from "../types/generated/ScanProgress";
import type { ThumbProgress } from "../types/generated/ThumbProgress";

/**
 * バックエンドからのイベント通知を購読しストアを更新するフック
 *
 * 変更理由: 仕様書§9のイベント('scan-progress', 'thumb-progress', 'catalog-changed', 'thumb-ready')を反映。
 * Tauri環境外（Electron/ブラウザ）でも安全に初期サマリを取得し、エラーにならないよう保護する。
 * また、フィルタ条件（filterState）およびタグ一覧（fetchTags）の同期、非同期リスナーの
 * キャンセルガードによるリーク防止も行う。
 *
 * @return なし
 */
export function useBackendEvents() {
  const setScanProgress = useAppStore((state) => state.setScanProgress);
  const setThumbProgress = useAppStore((state) => state.setThumbProgress);
  const setCatalogSummary = useAppStore((state) => state.setCatalogSummary);
  const setFolders = useAppStore((state) => state.setFolders);
  const selectedFolderId = useAppStore((state) => state.selectedFolderId);
  const timelineSort = useAppStore((state) => state.timelineSort);
  const filterState = useAppStore((state) => state.filterState);
  const fetchBookmarks = useAppStore((state) => state.fetchBookmarks);
  const fetchTags = useAppStore((state) => state.fetchTags);

  const filterKey = useMemo(() => serializeTimelineFilter(filterState), [filterState]);

  // 初回起動時のしおり・タグ同期
  useEffect(() => {
    fetchBookmarks();
    fetchTags();
  }, [fetchBookmarks, fetchTags]);

  // カタログサマリ & サムネイル進捗再取得処理
  const refreshSummary = useCallback(async () => {
    try {
      const latestState = useAppStore.getState();
      const requestScopeKey = `${latestState.selectedFolderId ?? "all"}:${latestState.timelineSort}:${serializeTimelineFilter(latestState.filterState)}`;
      const activeFilter = isTimelineFilterActive(latestState.filterState)
        ? latestState.filterState
        : undefined;
      const summary = await backendApi.getTimelineSummary(
        latestState.selectedFolderId ?? undefined,
        latestState.timelineSort,
        activeFilter
      );
      // 待機中にフォルダ・ソート・フィルタ条件が切り替わった場合は古いサマリで上書きしない
      const afterState = useAppStore.getState();
      const currentScopeKey = `${afterState.selectedFolderId ?? "all"}:${afterState.timelineSort}:${serializeTimelineFilter(afterState.filterState)}`;
      if (currentScopeKey !== requestScopeKey) {
        return;
      }

      setCatalogSummary(summary.total, summary.buckets, summary.version, requestScopeKey);
      const folders = await backendApi.getWatchFolders();
      setFolders(folders);
      fetchTags();

      // サムネイル進捗の取得
      const thumbInfo = await backendApi.getThumbProgress();
      setThumbProgress({ done: thumbInfo.done, failed: thumbInfo.failed, total: thumbInfo.total });
    } catch (err) {
      console.error("サマリ取得に失敗しました:", err);
    }
  }, [setCatalogSummary, setFolders, fetchTags, setThumbProgress]);

  useEffect(() => {
    refreshSummary();
  }, [selectedFolderId, timelineSort, filterKey, refreshSummary]);

  useEffect(() => {
    if (!isTauriEnvironment()) {
      // 非Tauri環境（Electron / Webブラウザ）では定期ポーリングでサマリを更新
      const interval = setInterval(refreshSummary, 3000);
      return () => clearInterval(interval);
    }

    // 非同期 listen 完了前にアンマウント・再実行された場合のリスナーリークを防ぐキャンセルフラグ
    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    const registerListener = async <T,>(
      eventName: string,
      handler: (payload: T) => void
    ) => {
      const unlisten = await listen<T>(eventName, (event) => {
        if (!cancelled) {
          handler(event.payload);
        }
      });
      if (cancelled) {
        unlisten();
      } else {
        unlisteners.push(unlisten);
      }
    };

    const setupListeners = async () => {
      try {
        await registerListener<ScanProgress>("scan-progress", (payload) => {
          setScanProgress(payload);
          if (payload.phase === "done") {
            refreshSummary();
          }
        });

        await registerListener<ThumbProgress>("thumb-progress", (payload) => {
          setThumbProgress(payload);
          // 全件完了時にフォルダの生成数表示も同期
          if (payload.total > 0 && payload.done + payload.failed >= payload.total) {
            backendApi.getWatchFolders().then(setFolders).catch(() => {});
          }
        });

        await registerListener<CatalogChangedPayload>("catalog-changed", () => {
          refreshSummary();
        });

        // バックエンドの40msバッチ通知を受け、該当サムネイルを表示中のセルだけ即座に再読込させる
        await registerListener<number[]>("thumb-ready", (payload) => {
          emitThumbReadyBatch(payload);
        });
      } catch (e) {
        console.warn("イベントリスナー登録スキップ:", e);
      }
    };

    setupListeners();

    return () => {
      cancelled = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [refreshSummary, setScanProgress, setThumbProgress, setFolders]);
}
