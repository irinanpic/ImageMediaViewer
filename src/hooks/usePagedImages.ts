import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { backendApi } from "../lib/ipc";
import { useAppStore } from "../store";
import type { ImageRecord } from "../types/generated/ImageRecord";
import { isTimelineFilterActive, serializeTimelineFilter } from "../types/filter";

const PAGE_SIZE = 200;
const MAX_CACHED_PAGES = 50;

/**
 * 既存のページレコードと新しく取得したページレコードを差分マージする
 *
 * 変更理由: ユーザー要求「再読込時、既に読み込まれている画像については基本的にそのまま利用しつつ
 * 未読込み画像があれば読み込む、また更新有無を確認し、もし更新があれば差し替え…」に準拠。
 * 変更のないレコードについては既存のオブジェクト参照（oldRec）をそのまま流用し、
 * Reactの再レンダリングやサムネイル画像の再デコード・チラつきを防止する。
 *
 * @param oldRecords 既存のキャッシュ済みレコード配列（未キャッシュ時は undefined）
 * @param newRecords 新たにバックエンドから取得した最新レコード配列
 * @return マージ後の配列と変更有無フラグ `{ merged, changed }`
 */
export function mergePageRecords(
  oldRecords: ImageRecord[] | undefined,
  newRecords: ImageRecord[]
): { merged: ImageRecord[]; changed: boolean } {
  if (!oldRecords) {
    return { merged: newRecords, changed: true };
  }

  let changed = oldRecords.length !== newRecords.length;
  const merged: ImageRecord[] = [];
  const maxLen = Math.max(oldRecords.length, newRecords.length);

  for (let i = 0; i < maxLen; i++) {
    const oldRec = oldRecords[i];
    const newRec = newRecords[i];

    if (oldRec && newRec) {
      // id, rev, width, height, takenAt が全て同一なら同一とみなし、既存の参照を維持
      if (
        oldRec.id === newRec.id &&
        oldRec.rev === newRec.rev &&
        oldRec.takenAt === newRec.takenAt &&
        oldRec.width === newRec.width &&
        oldRec.height === newRec.height
      ) {
        merged.push(oldRec);
      } else {
        // 更新あり（revや寸法、撮影日時などが変更された）
        merged.push(newRec);
        changed = true;
      }
    } else if (newRec) {
      // 新規画像追加
      merged.push(newRec);
      changed = true;
    } else {
      // 画像削除
      changed = true;
    }
  }

  return { merged, changed };
}

/**
 * アプリケーション全体で共有されるタイムライン画像ページキャッシュマネージャー
 *
 * 変更理由: VirtualTimeline, TimelineToolbar, ImageViewerModal がそれぞれ個別のキャッシュを持つと、
 * タイムラインで読み込まれた画像をツールバーやモーダルが取得できず空振りする問題を防ぐため。
 * シングルトンとしてページキャッシュを統合し、スコープトークンによる非同期レース防止・
 * 副作用なし参照(`peek`)・可視ページのみ再検証を提供する。
 */
export class SharedPageCacheManager {
  private cache = new Map<number, ImageRecord[]>();
  private fetchingPages = new Set<number>();
  private listeners = new Set<() => void>();
  private activePages = new Set<number>();
  private currentFolderId: number | null = null;
  private currentSort: string | null = null;
  private currentFilterKey: string = "";
  private isInitialized = false;
  private scopeToken = 0;
  private lastRevalidationKey = "";

  /**
   * フォルダ、ソート順、またはフィルタ条件が切り替わった場合にキャッシュを無効化する
   *
   * 変更理由: ビューア開閉やムードボード遷移ではフィルタ条件が変わらないため
   * キャッシュを破棄せずそのまま維持し、実際に検索語やフィルタ条件が変化したときのみクリアする。
   * また、スコープトークンを更新して進行中の旧フォルダ取得リクエストの混入を防ぐ。
   *
   * @param folderId 選択中の監視フォルダID（すべて表示時は null）
   * @param sort タイムライン表示ソート順
   * @param filterKey シリアライズされたフィルタ文字列
   * @return なし
   */
  public syncScope(folderId: number | null, sort: string, filterKey: string = "") {
    if (
      !this.isInitialized ||
      this.currentFolderId !== folderId ||
      this.currentSort !== sort ||
      this.currentFilterKey !== filterKey
    ) {
      this.currentFolderId = folderId;
      this.currentSort = sort;
      this.currentFilterKey = filterKey;
      this.isInitialized = true;
      this.scopeToken += 1;
      this.lastRevalidationKey = "";
      this.activePages.clear();
      this.cache.clear();
      this.fetchingPages.clear();
      this.notify();
    }
  }

  /**
   * 現在のスコープ世代トークンを取得する
   *
   * @return スコープ世代トークン数値
   */
  public getScopeToken(): number {
    return this.scopeToken;
  }

  /**
   * 指定されたトークンが現在のスコープと一致しているか確認する
   *
   * @param token 検証対象のスコープ世代トークン
   * @return 現在のスコープと一致していれば true
   */
  public isScopeActive(token: number): boolean {
    return this.scopeToken === token;
  }

  /**
   * キャッシュ更新リスナーを購読する
   *
   * @param listener 更新通知時に呼び出されるコールバック
   * @return 購読を解除するクリーンアップ関数
   */
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 購読リスナーへ更新を通知する
   *
   * @return なし
   */
  public notify() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * 副作用なしでページを取得する（LRU順序を変更しない）
   *
   * 変更理由: 描画ループ内の `getImageByIndex` で毎回 Map の delete/set が走り
   * LRU が破壊・負荷増大するのを防ぐため。
   *
   * @param pageIndex ページインデックス
   * @return キャッシュ済みレコード配列（未キャッシュ時は undefined）
   */
  public peek(pageIndex: number): ImageRecord[] | undefined {
    return this.cache.get(pageIndex);
  }

  /**
   * ページを取得する（LRU順序を最新へ更新）
   *
   * @param pageIndex ページインデックス
   * @return キャッシュ済みレコード配列（未キャッシュ時は undefined）
   */
  public get(pageIndex: number): ImageRecord[] | undefined {
    const records = this.cache.get(pageIndex);
    if (records) {
      // アクセスされたページを末尾へ移動
      this.cache.delete(pageIndex);
      this.cache.set(pageIndex, records);
    }
    return records;
  }

  /**
   * 指定ページがキャッシュに存在するか判定する
   *
   * @param pageIndex ページインデックス
   * @return 存在すれば true
   */
  public has(pageIndex: number): boolean {
    return this.cache.has(pageIndex);
  }

  /**
   * 指定ページが現在取得中かどうか判定する
   *
   * @param pageIndex ページインデックス
   * @return 取得中であれば true
   */
  public isFetching(pageIndex: number): boolean {
    return this.fetchingPages.has(pageIndex);
  }

  /**
   * 指定ページの取得中フラグを更新する
   *
   * @param pageIndex ページインデックス
   * @param fetching 取得中フラグ
   * @return なし
   */
  public setFetching(pageIndex: number, fetching: boolean) {
    if (fetching) {
      this.fetchingPages.add(pageIndex);
    } else {
      this.fetchingPages.delete(pageIndex);
    }
  }

  /**
   * ページを保存する（LRU上限管理付き）
   *
   * @param pageIndex ページインデックス
   * @param records 保存する画像レコード配列
   * @return なし
   */
  public set(pageIndex: number, records: ImageRecord[]) {
    this.cache.delete(pageIndex);

    if (this.cache.size >= MAX_CACHED_PAGES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(pageIndex, records);
    this.notify();
  }

  /**
   * 現在キャッシュされているページインデックス一覧を返す
   *
   * @return ページインデックスの配列
   */
  public getCachedPageIndices(): number[] {
    return Array.from(this.cache.keys());
  }

  /**
   * 現在画面に表示中（アクティブ）なページ群を記録する
   *
   * @param pages 可視ページインデックスのイテラブル
   * @return なし
   */
  public setActivePages(pages: Iterable<number>): void {
    this.activePages = new Set(pages);
  }

  /**
   * 現在画面に表示中（アクティブ）なページ一覧を取得する
   *
   * @return 可視ページインデックスの配列
   */
  public getActivePages(): number[] {
    return Array.from(this.activePages);
  }

  /**
   * 同一更新契機での重複再検証を抑止するため、再検証キーの実行権を取得する
   *
   * @param key 再検証トリガー識別キー
   * @return この呼び出しが最初の実行権を獲得した場合 true
   */
  public claimRevalidation(key: string): boolean {
    if (this.lastRevalidationKey === key) {
      return false;
    }
    this.lastRevalidationKey = key;
    return true;
  }

  /**
   * 指定された可視ページ群のみをキャッシュに保持し、非表示ページを破棄する
   *
   * 変更理由: 更新時に最大50ページ全てを一斉フェッチする負荷スパイクを廃止し、
   * 画面外の古いページは破棄して可視ページのみをバックグラウンド再検証するため。
   *
   * @param keepPages 保持・再検証する可視ページインデックスの集合
   * @return 実際にキャッシュに残存し再検証対象となるページインデックス配列
   */
  public retainPagesAndDropOthers(keepPages: ReadonlySet<number>): number[] {
    let droppedAny = false;
    const retained: number[] = [];

    for (const pageIdx of Array.from(this.cache.keys())) {
      if (keepPages.has(pageIdx)) {
        retained.push(pageIdx);
      } else {
        this.cache.delete(pageIdx);
        droppedAny = true;
      }
    }

    if (droppedAny) {
      this.notify();
    }

    return retained;
  }

  /**
   * 現在キャッシュされている全ページの画像IDをページインデックス昇順で取得する
   *
   * 変更理由: Ctrl+A 全選択時に `0..totalImages` ループで `getImageByIndex` を呼ぶと、
   * 10万枚規模で10万回のMap delete/set（LRU更新）が走りUIスレッドがブロックされるのを防ぐため。
   *
   * @return キャッシュ済み全画像のID配列
   */
  public getAllLoadedIds(): number[] {
    const sortedPageIndices = Array.from(this.cache.keys()).sort((a, b) => a - b);
    const ids: number[] = [];
    for (const pageIdx of sortedPageIndices) {
      const records = this.cache.get(pageIdx);
      if (records) {
        for (const rec of records) {
          ids.push(rec.id);
        }
      }
    }
    return ids;
  }

  /**
   * キャッシュと取得中フラグを全クリアする
   *
   * @return なし
   */
  public clear() {
    this.lastRevalidationKey = "";
    this.cache.clear();
    this.fetchingPages.clear();
    this.notify();
  }
}

// モジュールシングルトンキャッシュ
export const sharedCache = new SharedPageCacheManager();

/**
 * 共有キャッシュから指定グローバルインデックスの画像レコードを副作用なしで取得する
 *
 * 変更理由: `TimelineToolbar` 等で `usePagedImages()` を購読してページ取得毎に
 * 再レンダリングされる無駄を排除しつつ、既存のキャッシュ参照手段を共有するため。
 *
 * @param index タイムライン全体の 0-based インデックス
 * @return 画像レコード（未ロードまたは範囲外時は null）
 */
export function getCachedImageByIndex(index: number): ImageRecord | null {
  if (index < 0) return null;
  const pageIndex = Math.floor(index / PAGE_SIZE);
  const offsetInPage = index % PAGE_SIZE;
  const page = sharedCache.peek(pageIndex);
  if (page && offsetInPage < page.length) {
    return page[offsetInPage];
  }
  return null;
}

/**
 * 指定グローバルインデックスの画像レコードを共有キャッシュから取得、またはバックエンドからフェッチして返す
 *
 * 変更理由: ツールバーの「先頭から読む」ボタンなど、フック購読が不要な単発アクションからも
 * スコープ一致チェック付きの安全なページ取得を利用できるようにするため。
 *
 * @param index タイムライン全体の 0-based インデックス
 * @return 取得した画像レコード（取得失敗・範囲外・スコープ切替キャンセル時は null）
 */
export async function fetchAndCacheImageByIndex(index: number): Promise<ImageRecord | null> {
  if (index < 0) return null;
  const cached = getCachedImageByIndex(index);
  if (cached) return cached;

  const state = useAppStore.getState();
  const folderId = state.selectedFolderId ?? null;
  const sort = state.timelineSort;
  const filterKey = serializeTimelineFilter(state.filterState);
  const activeFilter = isTimelineFilterActive(state.filterState) ? state.filterState : null;

  sharedCache.syncScope(folderId, sort, filterKey);
  const startToken = sharedCache.getScopeToken();

  const pageIndex = Math.floor(index / PAGE_SIZE);
  const offsetInPage = index % PAGE_SIZE;

  try {
    const records = await backendApi.getTimelineImages({
      offset: pageIndex * PAGE_SIZE,
      limit: PAGE_SIZE,
      folderId,
      sort,
      filter: activeFilter,
    });
    if (!sharedCache.isScopeActive(startToken)) {
      return null;
    }
    const oldRecords = sharedCache.peek(pageIndex);
    const { merged, changed } = mergePageRecords(oldRecords, records);
    if (changed || !oldRecords) {
      sharedCache.set(pageIndex, merged);
    }
    return merged[offsetInPage] ?? null;
  } catch (err) {
    console.error(`インデックス ${index} の取得に失敗しました:`, err);
    return null;
  }
}

/**
 * タイムライン画像のページング取得およびLRUキャッシュを管理するカスタムフック
 *
 * 変更理由: 仕様書§8.2「ページ単位（200件）で取得、重複リクエスト排除、最大50ページのLRUキャッシュ」
 * およびインクリメンタル差分リロード。高速フォルダ切替時のスコープ一致保護、
 * 可視ページ限定再検証、前後両方向プリフェッチ、アンマウント時タイマー解放を備える。
 *
 * @return 画像参照・プリフェッチ・確実取得ヘルパー群 `{ getImageByIndex, getAllLoadedIds, requestIndices, ensureIndex, versionTick }`
 */
export function usePagedImages() {
  const selectedFolderId = useAppStore((state) => state.selectedFolderId);
  const catalogVersion = useAppStore((state) => state.catalogVersion);
  const timelineSort = useAppStore((state) => state.timelineSort);
  const filterState = useAppStore((state) => state.filterState);
  const timelineRefreshTick = useAppStore((state) => state.timelineRefreshTick);

  const filterKey = useMemo(() => serializeTimelineFilter(filterState), [filterState]);
  const activeFilter = useMemo(
    () => (isTimelineFilterActive(filterState) ? filterState : null),
    [filterState]
  );

  const [versionTick, setVersionTick] = useState(0);

  // マウント状態・世代・タイマー管理用Ref
  const isMountedRef = useRef(true);
  const requestGenRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // アンマウント時にタイマーおよび進行中リクエスト世代を確実に解放
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestGenRef.current += 1;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
    };
  }, []);

  // 共有キャッシュ更新通知の購読
  useEffect(() => {
    return sharedCache.subscribe(() => {
      if (isMountedRef.current) {
        setVersionTick((v) => v + 1);
      }
    });
  }, []);

  // フォルダ、ソート順、またはフィルタ条件の変更を同期
  useEffect(() => {
    sharedCache.syncScope(selectedFolderId ?? null, timelineSort, filterKey);
  }, [selectedFolderId, timelineSort, filterKey]);

  // 単一ページのフェッチ＆差分マージ処理（スコープ一致検証付き）
  const fetchPage = useCallback(
    async (pageIndex: number, isRevalidate: boolean = false, expectedToken?: number) => {
      const startToken = expectedToken ?? sharedCache.getScopeToken();
      if (!sharedCache.isScopeActive(startToken)) return;
      if (sharedCache.isFetching(pageIndex)) return;
      if (!isRevalidate && sharedCache.has(pageIndex)) return;

      sharedCache.setFetching(pageIndex, true);

      try {
        const records = await backendApi.getTimelineImages({
          offset: pageIndex * PAGE_SIZE,
          limit: PAGE_SIZE,
          folderId: selectedFolderId ?? null,
          sort: timelineSort,
          filter: activeFilter,
        });

        // 待機中に別フォルダ・別ソート・別フィルタへ切り替わった場合は結果を破棄
        if (!sharedCache.isScopeActive(startToken)) {
          return;
        }

        const oldRecords = sharedCache.peek(pageIndex);
        const { merged, changed } = mergePageRecords(oldRecords, records);

        // 差分があった場合または新規取得時のみキャッシュ更新と再描画トリガーを発行
        if (changed || !oldRecords) {
          sharedCache.set(pageIndex, merged);
        }
      } catch (err) {
        console.error(`ページ ${pageIndex} の取得に失敗しました:`, err);
      } finally {
        if (sharedCache.isScopeActive(startToken)) {
          sharedCache.setFetching(pageIndex, false);
        }
      }
    },
    [selectedFolderId, timelineSort, activeFilter]
  );

  // 手動再読込(timelineRefreshTick)またはカタログバージョン更新(catalogVersion)時:
  // 非表示ページを破棄し、現在可視のページのみをバックグラウンドで差分再検証する
  useEffect(() => {
    const cachedPageIndices = sharedCache.getCachedPageIndices();
    if (cachedPageIndices.length === 0) return;

    const token = sharedCache.getScopeToken();
    const revalKey = `${token}:${catalogVersion}:${timelineRefreshTick}`;
    if (!sharedCache.claimRevalidation(revalKey)) return;

    const activePages = new Set(sharedCache.getActivePages());
    const pagesToRevalidate = sharedCache.retainPagesAndDropOthers(activePages);

    for (const pageIndex of pagesToRevalidate) {
      fetchPage(pageIndex, true, token);
    }
  }, [catalogVersion, timelineRefreshTick, fetchPage]);

  /**
   * 指定したグローバルインデックスの画像レコードを副作用なしで取得する
   */
  const getImageByIndex = useCallback((index: number): ImageRecord | null => {
    return getCachedImageByIndex(index);
  }, []);

  /**
   * 表示範囲で必要となるインデックス群のページを取得リクエストする（p-1 / p+1 両方向プリフェッチ付き）
   */
  const requestIndices = useCallback(
    (indices: number[]) => {
      if (indices.length === 0) return;

      const requestedPages = new Set<number>();
      for (const idx of indices) {
        if (idx >= 0) {
          requestedPages.add(Math.floor(idx / PAGE_SIZE));
        }
      }
      sharedCache.setActivePages(requestedPages);

      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }

      const startToken = sharedCache.getScopeToken();

      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (!isMountedRef.current || !sharedCache.isScopeActive(startToken)) return;

        const currentGen = ++requestGenRef.current;

        const neededPages = new Set<number>();
        for (const pageIndex of requestedPages) {
          if (!sharedCache.has(pageIndex) && !sharedCache.isFetching(pageIndex)) {
            neededPages.add(pageIndex);
          }
        }

        // 上下どちらのスクロールにも対応するため、可視ページ周辺の p-1 / p+1 を両方向プリフェッチ
        const total = useAppStore.getState().totalImages;
        const maxPage = total > 0 ? Math.floor((total - 1) / PAGE_SIZE) : Number.MAX_SAFE_INTEGER;
        const prefetchPages = new Set<number>();
        const anchorPages = neededPages.size > 0 ? neededPages : requestedPages;

        for (const p of anchorPages) {
          const prev = p - 1;
          if (
            prev >= 0 &&
            !sharedCache.has(prev) &&
            !sharedCache.isFetching(prev) &&
            !neededPages.has(prev)
          ) {
            prefetchPages.add(prev);
          }
          const next = p + 1;
          if (
            next <= maxPage &&
            !sharedCache.has(next) &&
            !sharedCache.isFetching(next) &&
            !neededPages.has(next)
          ) {
            prefetchPages.add(next);
          }
        }

        // 1. 画面内ページを最優先で取得
        for (const pageIndex of neededPages) {
          fetchPage(pageIndex, false, startToken);
        }

        // 2. 前後1ページを軽く遅延させてプリフェッチ
        if (prefetchPages.size > 0) {
          prefetchTimerRef.current = setTimeout(() => {
            prefetchTimerRef.current = null;
            if (
              !isMountedRef.current ||
              currentGen !== requestGenRef.current ||
              !sharedCache.isScopeActive(startToken)
            ) {
              return;
            }
            for (const pageIndex of prefetchPages) {
              fetchPage(pageIndex, false, startToken);
            }
          }, 100);
        }
      }, 25);
    },
    [fetchPage]
  );

  /**
   * 指定したインデックスの画像レコードを確実に取得する（キャッシュ未ロード時は即時API呼び出し）
   */
  const ensureIndex = useCallback(
    async (index: number): Promise<ImageRecord | null> => {
      if (index < 0) return null;
      const cached = getImageByIndex(index);
      if (cached) return cached;

      const startToken = sharedCache.getScopeToken();
      const pageIndex = Math.floor(index / PAGE_SIZE);
      const offsetInPage = index % PAGE_SIZE;

      try {
        const records = await backendApi.getTimelineImages({
          offset: pageIndex * PAGE_SIZE,
          limit: PAGE_SIZE,
          folderId: selectedFolderId ?? null,
          sort: timelineSort,
          filter: activeFilter,
        });
        // スコープが切り替わっていたら結果を破棄
        if (!sharedCache.isScopeActive(startToken)) {
          return null;
        }
        const oldRecords = sharedCache.peek(pageIndex);
        const { merged, changed } = mergePageRecords(oldRecords, records);
        if (changed || !oldRecords) {
          sharedCache.set(pageIndex, merged);
        }
        return merged[offsetInPage] ?? null;
      } catch (err) {
        console.error(`インデックス ${index} の取得に失敗しました:`, err);
        return null;
      }
    },
    [getImageByIndex, selectedFolderId, timelineSort, activeFilter]
  );

  const getAllLoadedIds = useCallback((): number[] => {
    return sharedCache.getAllLoadedIds();
  }, []);

  return { getImageByIndex, getAllLoadedIds, requestIndices, ensureIndex, versionTick };
}
