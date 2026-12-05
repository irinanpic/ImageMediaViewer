import { create } from "zustand";
import type { DayBucket } from "../types/generated/DayBucket";
import type { ScanProgress } from "../types/generated/ScanProgress";
import type { ThumbProgress } from "../types/generated/ThumbProgress";
import type { TimelineSort } from "../types/generated/TimelineSort";
import type { WatchedFolder } from "../types/generated/WatchedFolder";
import type { Board, NormalizedCropRect } from "../types/board";
import type { Bookmark } from "../types/bookmark";
import type { ImageRecord } from "../types/generated/ImageRecord";
import type { AppSettings } from "../types/settings";
import {
  DEFAULT_TIMELINE_FILTER,
  type FolderTreeNode,
  type TagWithCount,
  type TimelineFilter,
} from "../types/filter";
import { backendApi } from "../lib/ipc";
import { isSupportedLocale, type Locale } from "../locales";
import { isMobileEnvironment } from "../lib/thumbUrl";
import { ContextMenuRegistry } from "../plugins/actions/registry";

export interface ViewerTransformState {
  rotation: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  zoom: number;
  panX: number;
  panY: number;
}

const DEFAULT_TRANSFORM: ViewerTransformState = {
  rotation: 0,
  flipH: false,
  flipV: false,
  zoom: 1,
  panX: 0,
  panY: 0,
};

/**
 * ムードボード上の配置アイテムに対するコンテキストメニュー連携コンテキスト
 *
 * 変更理由: 右クリックメニューからボード固有の配置操作（クリッピング編集・リセット含む）および
 * 現在のクロップ・反転状態に応じたコピー・類似画像検索を実行可能にするため。
 */
export interface BoardItemContextMenuProps {
  /** ボードアイテムID */
  boardItemId: number;
  /** 位置・編集ロック状態 */
  isLocked: boolean;
  /** 適用中の正規化クロップ矩形（未設定・全体時は null または undefined） */
  crop?: NormalizedCropRect | null;
  /** 水平反転状態 */
  flipH?: boolean;
  /** 垂直反転状態 */
  flipV?: boolean;
  /** 回転角度（度数法） */
  rotation?: number;
  /** 単一画像ビューア起動コールバック */
  onViewImage?: () => void;
  /** 最前面へ移動コールバック */
  onBringToFront: () => void;
  /** 最背面へ移動コールバック */
  onSendToBack: () => void;
  /** 左右反転トグルコールバック */
  onToggleFlipH: () => void;
  /** 上下反転トグルコールバック */
  onToggleFlipV: () => void;
  /** 位置ロック切替コールバック */
  onToggleLock: () => void;
  /** ボードから除外コールバック */
  onRemoveFromBoard: () => void;
  /** クリッピング編集開始コールバック */
  onStartCrop?: () => void;
  /** クリッピングリセットコールバック */
  onResetCrop?: () => void;
  /** 画像の元WebページURL（取得済みの場合） */
  sourceUrl?: string | null;
  /** 現在の所属グループID（未所属時は null または undefined） */
  groupId?: number | null;
  /** ボード上で利用可能な既存グループ一覧 */
  availableGroups?: Array<{ id: number; name: string; color: string }>;
  /** 既存グループへアイテムを追加するコールバック */
  onAddToGroup?: (groupId: number) => void;
  /** このアイテムから新規グループを作成するコールバック */
  onCreateGroupFromItem?: () => void;
  /** グループから外すコールバック */
  onRemoveFromGroup?: () => void;
}

interface AppStoreState {
  // 多言語（i18n）スライス
  locale: Locale;
  setLocale: (locale: Locale) => void;

  // カタログスライス
  totalImages: number;
  buckets: DayBucket[];
  catalogVersion: number;
  /** 現在の buckets/totalImages が対応している条件識別キー（非同期サマリ同期判定用） */
  catalogScopeKey: string | null;
  selectedFolderId: number | null;
  folders: WatchedFolder[];
  timelineSort: TimelineSort;
  filterState: TimelineFilter;
  setCatalogSummary: (
    total: number,
    buckets: DayBucket[],
    version: number,
    scopeKey?: string
  ) => void;
  setSelectedFolderId: (folderId: number | null) => void;
  setFolders: (folders: WatchedFolder[]) => void;
  reorderFolders: (startIndex: number, endIndex: number) => void;
  setTimelineSort: (sort: TimelineSort) => void;
  setFilterState: (filter: TimelineFilter) => void;
  updateFilterState: (patch: Partial<TimelineFilter>) => void;
  clearFilterState: () => void;

  // フォルダ階層・アーカイブツリー管理スライス
  folderHierarchies: Record<number, FolderTreeNode[]>;
  setFolderHierarchy: (folderId: number, tree: FolderTreeNode[]) => void;
  showArchiveStacksInTimeline: boolean;
  setShowArchiveStacksInTimeline: (show: boolean) => void;

  // タグ管理スライス
  tags: TagWithCount[];
  setTags: (tags: TagWithCount[]) => void;
  fetchTags: () => Promise<void>;
  isTagEditModalOpen: boolean;
  tagEditTargetImageIds: number[];
  openTagEditModal: (imageIds: number[]) => void;
  closeTagEditModal: () => void;

  // ムードボードスライス
  currentView: "timeline" | "board";
  setCurrentView: (view: "timeline" | "board") => void;
  boards: Board[];
  activeBoardId: number | null;
  setBoards: (boards: Board[]) => void;
  reorderBoards: (startIndex: number, endIndex: number) => void;
  setActiveBoardId: (id: number | null) => void;
  isAddToBoardModalOpen: boolean;
  addToBoardTargetImageIds: number[];
  openAddToBoardModal: (imageIds: number[]) => void;
  closeAddToBoardModal: () => void;

  // ビューアスライス
  activeImageId: number | null;
  activeImageIndex: number | null;
  isViewerOpen: boolean;
  transform: ViewerTransformState;
  openViewer: (id: number, index?: number | null) => void;
  closeViewer: () => void;
  setViewerIndex: (id: number, index: number) => void;
  rotateClockwise: () => void;
  rotateCounterClockwise: () => void;
  toggleFlipH: () => void;
  toggleFlipV: () => void;
  setZoom: (zoom: number) => void;
  setPan: (x: number, y: number) => void;
  setZoomAndPan: (zoom: number, panX: number, panY: number) => void;
  resetTransform: () => void;

  // スキャン・サムネイル進捗スライス
  scanProgress: ScanProgress | null;
  thumbProgress: ThumbProgress | null;
  setScanProgress: (progress: ScanProgress | null) => void;
  setThumbProgress: (progress: ThumbProgress | null) => void;

  // UIスライス
  cellSize: number;
  setCellSize: (size: number) => void;
  selectedCellIndex: number | null;
  setSelectedCellIndex: (index: number | null) => void;
  selectedImageIds: number[];
  /** 選択状態判定を O(1) で行うための同期済みセット */
  selectedImageIdSet: ReadonlySet<number>;
  setSelectedImageIds: (ids: number[]) => void;
  toggleSelectImageId: (id: number) => void;
  clearSelectedImageIds: () => void;
  isSidebarOpen: boolean;
  toggleSidebar: () => void;
  setSidebarOpen: (isOpen: boolean) => void;
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  timelineRefreshTick: number;
  refreshTimeline: () => void;
  savedTimelineScrollTop: number;
  setSavedTimelineScrollTop: (top: number) => void;
  isLogModalOpen: boolean;
  openLogModal: () => void;
  closeLogModal: () => void;

  // 通信状態スライス
  connectionStatus: "connected" | "connecting" | "disconnected";
  lastConnectedAt: number | null;
  setConnectionStatus: (status: "connected" | "connecting" | "disconnected") => void;
  markConnected: () => void;
  markDisconnected: () => void;

  // しおり（ブックマーク）スライス
  bookmarks: Bookmark[];
  setBookmarks: (bookmarks: Bookmark[]) => void;
  fetchBookmarks: () => Promise<void>;
  addBookmark: (bookmark: Omit<Bookmark, "id" | "createdAt">) => void;
  removeBookmark: (id: string) => void;
  targetScroll: {
    scrollTop: number;
    rowIndex?: number;
    imageIndex?: number | null;
    imageId?: number | null;
    filePath?: string | null;
    dayLabel?: string;
    timestamp: number;
  } | null;
  jumpToBookmark: (bookmark: Bookmark) => void;
  /** 完了したしおりジャンプ要求をクリアする */
  clearTargetScroll: () => void;
  currentVisibleInfo: {
    scrollTop: number;
    rowIndex: number;
    imageIndex: number | null;
    imageId?: number | null;
    filePath?: string | null;
    dayLabel: string;
  } | null;
  setCurrentVisibleInfo: (info: {
    scrollTop: number;
    rowIndex: number;
    imageIndex: number | null;
    imageId?: number | null;
    filePath?: string | null;
    dayLabel: string;
  }) => void;

  // コンテキストメニュースライス
  contextMenu: {
    isOpen: boolean;
    x: number;
    y: number;
    record: ImageRecord | null;
    boardItemContext?: BoardItemContextMenuProps | null;
  };
  openContextMenu: (params: {
    x: number;
    y: number;
    record: ImageRecord | null;
    boardItemContext?: BoardItemContextMenuProps | null;
  }) => void;
  closeContextMenu: () => void;

  // コンテキストメニュー設定モーダルスライス
  isContextMenuSettingsOpen: boolean;
  openContextMenuSettings: () => void;
  closeContextMenuSettings: () => void;

  // アプリケーション設定スライス（プラグイン・カスタムメニュー）
  appSettings: AppSettings | null;
  loadAppSettings: () => Promise<void>;
  updateAppSettings: (settings: AppSettings) => Promise<void>;
}

const BOOKMARKS_MIGRATED_KEY = "imv_bookmarks_migrated";
const pendingDeletedBookmarkIds = new Set<string>();
let bookmarkMutationSeq = 0;

/**
 * しおり用の一意な識別子を生成するヘルパー
 *
 * 変更理由: 非セキュアコンテキストや一部WebViewで `crypto.randomUUID()` が未定義の場合でも
 * 例外を出さず安全に一意IDを発行できるようにするため。
 *
 * @return 生成された一意ID文字列
 */
function generateBookmarkId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `bm-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export const useAppStore = create<AppStoreState>((set) => ({
  // 多言語（i18n）初期状態
  locale: (() => {
    try {
      const saved = localStorage.getItem("imv_locale");
      return isSupportedLocale(saved) ? saved : "ja";
    } catch {
      return "ja";
    }
  })(),
  setLocale: (locale) => {
    try {
      localStorage.setItem("imv_locale", locale);
    } catch {
      // localStorage 保存失敗時は無視
    }
    set({ locale });
    backendApi.setLocale(locale).catch(() => {
      // バックエンド通信不可時やブラウザ環境での例外は安全に無視
    });
  },

  // カタログ初期状態
  totalImages: 0,
  buckets: [],
  catalogVersion: 1,
  catalogScopeKey: null,
  selectedFolderId: null,
  folders: [],
  timelineSort: "folder",
  filterState: { ...DEFAULT_TIMELINE_FILTER },
  setCatalogSummary: (total, buckets, version, scopeKey) =>
    set((state) => ({
      totalImages: total,
      buckets,
      catalogVersion: version,
      catalogScopeKey: scopeKey !== undefined ? scopeKey : state.catalogScopeKey,
    })),
  setSelectedFolderId: (selectedFolderId) =>
    set((state) => ({
      selectedFolderId,
      filterState:
        state.selectedFolderId === selectedFolderId
          ? state.filterState
          : { ...state.filterState, subFolderPath: null },
    })),
  setFilterState: (filterState) => set({ filterState }),
  updateFilterState: (patch) =>
    set((state) => ({
      filterState: { ...state.filterState, ...patch },
    })),
  clearFilterState: () =>
    set({
      filterState: { ...DEFAULT_TIMELINE_FILTER },
    }),

  // フォルダ階層・アーカイブツリー初期状態
  folderHierarchies: {},
  setFolderHierarchy: (folderId, tree) =>
    set((state) => ({
      folderHierarchies: { ...state.folderHierarchies, [folderId]: tree },
    })),
  showArchiveStacksInTimeline: (() => {
    try {
      const saved = localStorage.getItem("imv_show_archive_stacks");
      return saved !== null ? saved === "true" : true;
    } catch {
      return true;
    }
  })(),
  setShowArchiveStacksInTimeline: (show) => {
    try {
      localStorage.setItem("imv_show_archive_stacks", String(show));
    } catch {}
    set((state) => {
      if (state.appSettings) {
        const updated = {
          ...state.appSettings,
          show_archive_stacks_in_timeline: show,
        };
        backendApi.saveAppSettings(updated).catch(() => {});
        return { showArchiveStacksInTimeline: show, appSettings: updated };
      }
      return { showArchiveStacksInTimeline: show };
    });
  },

  // タグ管理初期状態
  tags: [],
  setTags: (tags) => set({ tags }),
  fetchTags: async () => {
    try {
      const tags = await backendApi.getTags();
      set({ tags });
    } catch (err) {
      console.warn("タグ一覧の取得に失敗しました:", err);
    }
  },
  isTagEditModalOpen: false,
  tagEditTargetImageIds: [],
  openTagEditModal: (imageIds) =>
    set({ isTagEditModalOpen: true, tagEditTargetImageIds: imageIds }),
  closeTagEditModal: () =>
    set({ isTagEditModalOpen: false, tagEditTargetImageIds: [] }),
  setFolders: (folders) => {
    const nextFolders = [...folders];
    try {
      const savedOrder = JSON.parse(localStorage.getItem("imv_folder_order") || "[]") as number[];
      if (Array.isArray(savedOrder) && savedOrder.length > 0) {
        const orderMap = new Map(savedOrder.map((id, idx) => [id, idx]));
        nextFolders.sort((a, b) => {
          const idxA = orderMap.has(a.id) ? orderMap.get(a.id)! : 9999;
          const idxB = orderMap.has(b.id) ? orderMap.get(b.id)! : 9999;
          return idxA - idxB;
        });
      }
    } catch {
      // localStorageパース失敗時はそのまま
    }
    set({ folders: nextFolders });
  },
  reorderFolders: (startIndex, endIndex) =>
    set((state) => {
      const nextFolders = [...state.folders];
      const [moved] = nextFolders.splice(startIndex, 1);
      if (!moved) return state;
      nextFolders.splice(endIndex, 0, moved);
      try {
        localStorage.setItem("imv_folder_order", JSON.stringify(nextFolders.map((f) => f.id)));
      } catch {
        // localStorage保存失敗時は無視
      }
      return { folders: nextFolders };
    }),
  setTimelineSort: (timelineSort) => set({ timelineSort }),

  // ムードボード初期状態
  currentView: "timeline",
  setCurrentView: (currentView) => set({ currentView }),
  boards: [],
  activeBoardId: null,
  setBoards: (boards) => {
    const nextBoards = [...boards];
    try {
      const savedOrder = JSON.parse(localStorage.getItem("imv_board_order") || "[]") as number[];
      if (Array.isArray(savedOrder) && savedOrder.length > 0) {
        const orderMap = new Map(savedOrder.map((id, idx) => [id, idx]));
        nextBoards.sort((a, b) => {
          const idxA = orderMap.has(a.id) ? orderMap.get(a.id)! : 9999;
          const idxB = orderMap.has(b.id) ? orderMap.get(b.id)! : 9999;
          return idxA - idxB;
        });
      }
    } catch {
      // localStorageパース失敗時はそのまま
    }
    set({ boards: nextBoards });
  },
  reorderBoards: (startIndex, endIndex) =>
    set((state) => {
      const nextBoards = [...state.boards];
      const [moved] = nextBoards.splice(startIndex, 1);
      if (!moved) return state;
      nextBoards.splice(endIndex, 0, moved);
      try {
        localStorage.setItem("imv_board_order", JSON.stringify(nextBoards.map((b) => b.id)));
      } catch {
        // localStorage保存失敗時は無視
      }
      return { boards: nextBoards };
    }),
  setActiveBoardId: (activeBoardId) => set({ activeBoardId }),
  isAddToBoardModalOpen: false,
  addToBoardTargetImageIds: [],
  openAddToBoardModal: (imageIds) =>
    set({ isAddToBoardModalOpen: true, addToBoardTargetImageIds: imageIds }),
  closeAddToBoardModal: () =>
    set({ isAddToBoardModalOpen: false, addToBoardTargetImageIds: [] }),

  // ビューア初期状態
  activeImageId: null,
  activeImageIndex: null,
  isViewerOpen: false,
  transform: DEFAULT_TRANSFORM,
  openViewer: (id, index = null) =>
    set({
      activeImageId: id,
      activeImageIndex: index ?? null,
      isViewerOpen: true,
      transform: DEFAULT_TRANSFORM,
    }),
  closeViewer: () =>
    set({
      isViewerOpen: false,
      activeImageId: null,
      activeImageIndex: null,
      transform: DEFAULT_TRANSFORM,
    }),
  setViewerIndex: (id, index) =>
    set({
      activeImageId: id,
      activeImageIndex: index,
      transform: DEFAULT_TRANSFORM,
    }),
  rotateClockwise: () =>
    set((state) => ({
      transform: {
        ...state.transform,
        rotation: ((state.transform.rotation + 90) % 360) as 0 | 90 | 180 | 270,
      },
    })),
  rotateCounterClockwise: () =>
    set((state) => ({
      transform: {
        ...state.transform,
        rotation: ((state.transform.rotation + 270) % 360) as 0 | 90 | 180 | 270,
      },
    })),
  toggleFlipH: () =>
    set((state) => ({
      transform: { ...state.transform, flipH: !state.transform.flipH },
    })),
  toggleFlipV: () =>
    set((state) => ({
      transform: { ...state.transform, flipV: !state.transform.flipV },
    })),
  setZoom: (zoom) =>
    set((state) => ({
      transform: { ...state.transform, zoom: Math.max(0.1, Math.min(zoom, 10)) },
    })),
  setPan: (panX, panY) =>
    set((state) => ({
      transform: { ...state.transform, panX, panY },
    })),
  setZoomAndPan: (zoom, panX, panY) =>
    set((state) => ({
      transform: {
        ...state.transform,
        zoom: Math.max(0.1, Math.min(zoom, 10)),
        panX,
        panY,
      },
    })),
  resetTransform: () => set({ transform: DEFAULT_TRANSFORM }),

  // 進捗初期状態
  scanProgress: null,
  thumbProgress: null,
  setScanProgress: (scanProgress) => set({ scanProgress }),
  setThumbProgress: (thumbProgress) => set({ thumbProgress }),

  // UI初期状態（モバイル端末では画面幅に合わせて初期セルサイズを96pxとし、適正な列数を確保）
  cellSize: isMobileEnvironment() ? 96 : 160,
  setCellSize: (cellSize) => set({ cellSize }),
  selectedCellIndex: null,
  setSelectedCellIndex: (selectedCellIndex) => set({ selectedCellIndex }),
  selectedImageIds: [],
  selectedImageIdSet: new Set<number>(),
  setSelectedImageIds: (selectedImageIds) =>
    set({ selectedImageIds, selectedImageIdSet: new Set(selectedImageIds) }),
  toggleSelectImageId: (id) =>
    set((state) => {
      const exists = state.selectedImageIdSet.has(id);
      const next = exists
        ? state.selectedImageIds.filter((item) => item !== id)
        : [...state.selectedImageIds, id];
      return { selectedImageIds: next, selectedImageIdSet: new Set(next) };
    }),
  clearSelectedImageIds: () =>
    set({ selectedImageIds: [], selectedImageIdSet: new Set<number>() }),
  isSidebarOpen: !isMobileEnvironment(),
  toggleSidebar: () => set((state) => ({ isSidebarOpen: !state.isSidebarOpen })),
  setSidebarOpen: (isSidebarOpen) => set({ isSidebarOpen }),
  sidebarWidth: (() => {
    if (typeof window !== "undefined") {
      try {
        const saved = localStorage.getItem("imv_sidebar_width");
        if (saved) {
          const parsed = parseInt(saved, 10);
          if (!isNaN(parsed) && parsed >= 200 && parsed <= 800) {
            return parsed;
          }
        }
      } catch {}
    }
    return 256;
  })(),
  setSidebarWidth: (sidebarWidth) => {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("imv_sidebar_width", String(sidebarWidth));
      } catch {}
    }
    set({ sidebarWidth });
  },
  timelineRefreshTick: 0,
  refreshTimeline: () =>
    set((state) => ({ timelineRefreshTick: state.timelineRefreshTick + 1 })),
  savedTimelineScrollTop: 0,
  setSavedTimelineScrollTop: (savedTimelineScrollTop) => set({ savedTimelineScrollTop }),
  isLogModalOpen: false,
  openLogModal: () => set({ isLogModalOpen: true }),
  closeLogModal: () => set({ isLogModalOpen: false }),

  // 通信状態初期値
  connectionStatus: "connected",
  lastConnectedAt: Date.now(),
  setConnectionStatus: (connectionStatus) => set({ connectionStatus }),
  markConnected: () => set({ connectionStatus: "connected", lastConnectedAt: Date.now() }),
  markDisconnected: () => set({ connectionStatus: "disconnected" }),

  // しおり初期状態（ローカルキャッシュから初期表示を高速復元）
  bookmarks: (() => {
    try {
      const saved = localStorage.getItem("imv_bookmarks");
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  })(),
  setBookmarks: (bookmarks) => {
    bookmarkMutationSeq += 1;
    try {
      localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
      localStorage.setItem("imv_bookmarks", JSON.stringify(bookmarks));
    } catch {
      // 保存失敗時は何もしない
    }
    set({ bookmarks });
  },
  fetchBookmarks: async () => {
    const startSeq = bookmarkMutationSeq;
    try {
      const remoteBookmarks = await backendApi.getBookmarks();
      if (!remoteBookmarks || !Array.isArray(remoteBookmarks)) return;

      // 削除進行中および取得待機中に削除されたIDを除外して復活を防止
      const filteredRemote = remoteBookmarks.filter(
        (b) => !pendingDeletedBookmarkIds.has(b.id)
      );

      // 非同期取得中にローカルで追加・削除が発生した場合は上書きを中止
      if (bookmarkMutationSeq !== startSeq) {
        return;
      }

      if (filteredRemote.length > 0) {
        // DBにしおりが存在する場合、それを正として反映し移行済みマークを付与
        try {
          localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
          localStorage.setItem("imv_bookmarks", JSON.stringify(filteredRemote));
        } catch {}
        set({ bookmarks: filteredRemote });
        return;
      }

      // DBが空の場合: 既に初回移行済みなら「全件削除済み」とみなしローカルキャッシュを空へ同期
      let isMigrated = false;
      try {
        isMigrated = localStorage.getItem(BOOKMARKS_MIGRATED_KEY) === "1";
      } catch {}

      if (isMigrated) {
        try {
          localStorage.setItem("imv_bookmarks", "[]");
        } catch {}
        set({ bookmarks: [] });
        return;
      }

      // 初回移行時のみ localStorage の既存しおりをDBへマイグレーション
      let localSaved: Bookmark[] = [];
      try {
        const saved = localStorage.getItem("imv_bookmarks");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            localSaved = parsed.filter((b) => !pendingDeletedBookmarkIds.has(b.id));
          }
        }
      } catch {}

      if (localSaved.length > 0) {
        for (const b of localSaved) {
          if (bookmarkMutationSeq !== startSeq) return;
          await backendApi.createBookmark({
            id: b.id,
            title: b.title,
            folderId: b.folderId,
            folderName: b.folderName,
            sort: b.sort,
            scrollTop: b.scrollTop,
            rowIndex: b.rowIndex,
            imageIndex: b.imageIndex,
            imageId: b.imageId ?? null,
            filePath: b.filePath ?? null,
            dayLabel: b.dayLabel,
            createdAt: b.createdAt,
          });
        }
        try {
          localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
        } catch {}
        if (bookmarkMutationSeq === startSeq) {
          set({ bookmarks: localSaved });
        }
      } else {
        try {
          localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
          localStorage.setItem("imv_bookmarks", "[]");
        } catch {}
        set({ bookmarks: [] });
      }
    } catch (err) {
      console.warn("しおりのDB取得に失敗しました（ローカルキャッシュを使用）:", err);
    }
  },
  addBookmark: (bookmarkData) => {
    bookmarkMutationSeq += 1;
    const newBookmark: Bookmark = {
      ...bookmarkData,
      id: generateBookmarkId(),
      createdAt: Date.now(),
    };
    set((state) => {
      const nextBookmarks = [newBookmark, ...state.bookmarks];
      try {
        localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
        localStorage.setItem("imv_bookmarks", JSON.stringify(nextBookmarks));
      } catch {}
      return { bookmarks: nextBookmarks };
    });

    // バックエンドSQLiteへ非同期永続化
    backendApi.createBookmark({
      id: newBookmark.id,
      title: newBookmark.title,
      folderId: newBookmark.folderId,
      folderName: newBookmark.folderName,
      sort: newBookmark.sort,
      scrollTop: newBookmark.scrollTop,
      rowIndex: newBookmark.rowIndex,
      imageIndex: newBookmark.imageIndex,
      imageId: newBookmark.imageId ?? null,
      filePath: newBookmark.filePath ?? null,
      dayLabel: newBookmark.dayLabel,
      createdAt: newBookmark.createdAt,
    }).catch((err) => {
      console.error("しおりのDB保存に失敗しました:", err);
    });
  },
  removeBookmark: (id) => {
    bookmarkMutationSeq += 1;
    pendingDeletedBookmarkIds.add(id);
    set((state) => {
      const nextBookmarks = state.bookmarks.filter((b) => b.id !== id);
      try {
        localStorage.setItem(BOOKMARKS_MIGRATED_KEY, "1");
        localStorage.setItem("imv_bookmarks", JSON.stringify(nextBookmarks));
      } catch {}
      return { bookmarks: nextBookmarks };
    });

    // バックエンドSQLiteから非同期削除（完了後にペンディング集合を解放）
    backendApi
      .deleteBookmark(id)
      .catch((err) => {
        console.error("しおりのDB削除に失敗しました:", err);
      })
      .finally(() => {
        pendingDeletedBookmarkIds.delete(id);
      });
  },
  targetScroll: null,
  jumpToBookmark: (bookmark) =>
    set((state) => {
      const updates: Partial<AppStoreState> = {
        targetScroll: {
          scrollTop: bookmark.scrollTop,
          rowIndex: bookmark.rowIndex,
          imageIndex: bookmark.imageIndex,
          imageId: bookmark.imageId ?? null,
          filePath: bookmark.filePath ?? null,
          dayLabel: bookmark.dayLabel,
          timestamp: Date.now(),
        },
      };
      if (bookmark.folderId !== state.selectedFolderId) {
        updates.selectedFolderId = bookmark.folderId;
      }
      if (bookmark.sort !== state.timelineSort) {
        updates.timelineSort = bookmark.sort;
      }
      if (state.filterState.subFolderPath !== null) {
        updates.filterState = { ...state.filterState, subFolderPath: null };
      }
      if (state.currentView !== "timeline") {
        updates.currentView = "timeline";
      }
      return updates;
    }),
  clearTargetScroll: () => set({ targetScroll: null }),
  currentVisibleInfo: null,
  setCurrentVisibleInfo: (info) => set({ currentVisibleInfo: info }),

  // コンテキストメニュー状態
  contextMenu: {
    isOpen: false,
    x: 0,
    y: 0,
    record: null,
    boardItemContext: null,
  },
  openContextMenu: ({ x, y, record, boardItemContext }) =>
    set({
      contextMenu: {
        isOpen: true,
        x,
        y,
        record,
        boardItemContext: boardItemContext ?? null,
      },
    }),
  closeContextMenu: () =>
    set((state) => ({
      contextMenu: {
        ...state.contextMenu,
        isOpen: false,
        boardItemContext: null,
      },
    })),

  // コンテキストメニュー設定モーダル
  isContextMenuSettingsOpen: false,
  openContextMenuSettings: () => set({ isContextMenuSettingsOpen: true }),
  closeContextMenuSettings: () => set({ isContextMenuSettingsOpen: false }),

  // アプリケーション設定
  appSettings: null,
  loadAppSettings: async () => {
    try {
      const settings = await backendApi.getAppSettings();
      try {
        const pluginActions = await backendApi.getPluginActions();
        ContextMenuRegistry.loadPluginActions(pluginActions);
      } catch {
        // プラグインアクション取得エラー時は無視
      }
      set({
        appSettings: settings,
        showArchiveStacksInTimeline:
          settings.show_archive_stacks_in_timeline ?? true,
      });
    } catch (err) {
      console.error("アプリケーション設定の読み込みに失敗しました:", err);
    }
  },
  updateAppSettings: async (settings) => {
    try {
      await backendApi.saveAppSettings(settings);
      try {
        const pluginActions = await backendApi.getPluginActions();
        ContextMenuRegistry.loadPluginActions(pluginActions);
      } catch {
        // プラグインアクション取得エラー時は無視
      }
      set({
        appSettings: settings,
        showArchiveStacksInTimeline:
          settings.show_archive_stacks_in_timeline ?? true,
      });
    } catch (err) {
      console.error("アプリケーション設定の保存に失敗しました:", err);
      throw err;
    }
  },
}));

