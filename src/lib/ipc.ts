import { invoke } from "@tauri-apps/api/core";
import type { AppError } from "../types/generated/AppError";
import type { ImageDetail } from "../types/generated/ImageDetail";
import type { ImageRecord } from "../types/generated/ImageRecord";
import type { GetImagesPayload } from "../types/generated/GetImagesPayload";
import type { TimelineSort } from "../types/generated/TimelineSort";
import type { TimelineSummary } from "../types/generated/TimelineSummary";
import type { WatchedFolder } from "../types/generated/WatchedFolder";
import type { WindowState } from "../types/generated/WindowState";
import type { PlatformInfo } from "../types/generated/PlatformInfo";
import type { FailedImageRecord } from "../types/generated/FailedImageRecord";
import type { LogEntry } from "../types/generated/LogEntry";
import type {
  BatchUpdateBoardLayoutPayload,
  Board,
  BoardGroup,
  BoardItem,
  BoardNote,
  CreateBoardGroupPayload,
  CreateBoardNotePayload,
  CreateBoardPayload,
  NormalizedCropRect,
  UpdateBoardGroupPayload,
  UpdateBoardItemPayload,
  UpdateBoardNotePayload,
  UpdateBoardPayload,
} from "../types/board";
import type { Bookmark, ResolvedBookmarkTarget } from "../types/bookmark";
import type { PluginActionDefinition } from "../types/generated/PluginActionDefinition";
import type { InstalledPluginInfo } from "../types/generated/InstalledPluginInfo";
import type {
  FolderTreeNode,
  ImageTagAssignment,
  SubfolderEntry,
  TagRecord,
  TagWithCount,
  TimelineFilter,
} from "../types/filter";

export interface DroppedFileCandidate {
  name: string;
  size: number;
  lastModified?: number;
}

export interface ResolveDroppedFilesResult {
  items: BoardItem[];
  unresolvedIndices?: number[];
  unresolved_indices?: number[];
}

/**
 * 類似画像検索アップロード処理の結果型
 *
 * 変更理由: バックエンド経由の直接画像アップロードで取得した検索結果URL、
 * 一時HTML自動送信フォームによるブラウザ起動状態、Android ネイティブ共有インテントの起動有無、
 * および実行方式・診断情報をフロントエンドへ返すため。
 */
export interface SimilarSearchUploadResult {
  /** 直接開くことが可能な検索結果ページのURL（未対応エンジンや失敗時は null） */
  resultUrl: string | null;
  /** Android ネイティブ共有インテントが起動済みであるかどうか */
  sharedNatively: boolean;
  /** 一時HTML自動送信フォームによりバックエンドから既定ブラウザを起動済みかどうか */
  openedViaForm?: boolean;
  /** 実行された検索方式の識別子（"browser_form" | "direct_upload" | "android_share" | "fallback"） */
  method?: "browser_form" | "direct_upload" | "android_share" | "fallback" | string;
  /** フォールバック時または失敗時の診断情報 */
  diagnostic?: string | null;
}

/**
 * Tauri ネイティブ IPC を呼び出す型安全ラッパー関数
 *
 * 変更理由: TCP/IPポートを使用しないポートレス一体型アーキテクチャ。
 * Tauri Native IPC（メモリ内メッセージパイプ）により、ポート競合を回避して
 * 高速かつ型安全にRustバックエンドと通信する。
 *
 * @param command コマンド名
 * @param args 引数オブジェクト
 * @returns 戻り値のPromise
 */
async function callIpc<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && "message" in err) {
      throw err as AppError;
    }
    throw {
      code: "Internal",
      message: String(err),
    } as AppError;
  }
}

/**
 * IPC ペイロードへ有効指定された画像変換パラメータのみを付与する内部ヘルパー
 *
 * 変更理由: 変換パラメータ（crop/flipH/flipV/rotation）が未指定（undefined）の場合に
 * 余分なキーを IPC ペイロードへ混入させず、既存コマンド呼び出しやテストとの後方互換を厳密に保つため。
 *
 * @param payload ベースとなる IPC ペイロードオブジェクト
 * @param transform 任意のクロップ・反転・回転パラメータ
 * @return 変換パラメータを必要に応じて付与したペイロードオブジェクト
 */
function attachOptionalTransformParams<T extends Record<string, unknown>>(
  payload: T,
  transform?: {
    crop?: NormalizedCropRect | null;
    flipH?: boolean;
    flipV?: boolean;
    rotation?: number;
  }
): T {
  if (!transform) return payload;
  const target = payload as Record<string, unknown>;
  if (transform.crop !== undefined) {
    target.crop = transform.crop;
  }
  if (transform.flipH !== undefined) {
    target.flipH = transform.flipH;
  }
  if (transform.flipV !== undefined) {
    target.flipV = transform.flipV;
  }
  if (transform.rotation !== undefined) {
    target.rotation = transform.rotation;
  }
  return payload;
}

/**
 * バックエンドIPC / HTTP 呼び出しAPI群
 */
export const backendApi = {
  /**
   * 監視フォルダを追加
   * @param path 対象フォルダの絶対パス
   */
  addWatchFolder: (path: string): Promise<WatchedFolder> =>
    callIpc<WatchedFolder>("add_watch_folder", { path }),

  /**
   * 監視フォルダを解除
   * @param id フォルダID
   */
  removeWatchFolder: (id: number): Promise<void> =>
    callIpc<void>("remove_watch_folder", { id }),

  /**
   * 登録済み監視フォルダ一覧を取得
   */
  getWatchFolders: (): Promise<WatchedFolder[]> =>
    callIpc<WatchedFolder[]>("get_watch_folders"),

  /**
   * フォルダを再走査
   * @param folderId 対象フォルダID（省略時は全フォルダ）
   */
  rescan: (folderId?: number): Promise<void> =>
    callIpc<void>("rescan", { folderId }),

  /**
   * タイムライン全体サマリを取得
   * @param folderId フォルダ絞り込み（オプション）
   * @param sort 表示ソート順（オプション）
   * @param filter 複合検索・フィルタ条件（オプション）
   */
  getTimelineSummary: (
    folderId?: number,
    sort?: TimelineSort,
    filter?: TimelineFilter
  ): Promise<TimelineSummary> =>
    callIpc<TimelineSummary>("get_timeline_summary", { folderId, sort, filter }),


  /**
   * タイムライン用の画像一覧をページング取得
   * @param payload 取得オフセット・上限数・フォルダID
   */
  getTimelineImages: (payload: GetImagesPayload): Promise<ImageRecord[]> =>
    callIpc<ImageRecord[]>("get_timeline_images", { payload }),

  /**
   * 単一画像詳細情報を取得
   * @param id 画像ID
   */
  getImageDetail: (id: number): Promise<ImageDetail> =>
    callIpc<ImageDetail>("get_image_detail", { id }),

  /**
   * 画面外近傍サムネイルの事前生成を要求
   * @param ids 画像ID配列
   */
  prefetchThumbnails: (ids: number[]): Promise<void> =>
    callIpc<void>("prefetch_thumbnails", { ids }),

  /**
   * 表示範囲（画面内および周辺）の画像ID群をバックエンドの世代管理キューに通知
   *
   * 変更理由: Tauri v2 の引数 camelCase 規約（Rust 側 `visible_ids` / `nearby_ids` -> JS 側 `visibleIds` / `nearbyIds`）
   * と一致させ、パラメータ受け渡し不整合を解消するため。
   *
   * @param visibleIds 画面内セルID配列
   * @param nearbyIds 周辺セルID配列
   * @return 世代番号および登録件数の情報
   */
  setViewport: (
    visibleIds: number[],
    nearbyIds: number[]
  ): Promise<{ generation: number; visibleCount: number; nearbyCount: number }> =>
    callIpc<{ generation: number; visibleCount: number; nearbyCount: number }>("set_viewport", {
      visibleIds,
      nearbyIds,
    }),

  /**
   * サムネイル生成キューおよび待機スレッドを無条件に一掃クリア
   */
  clearQueue: (): Promise<{ generation: number; status: string }> =>
    callIpc<{ generation: number; status: string }>("clear_queue"),

  /**
   * 未生成または過去に失敗したサムネイルの再作成・一括スキャンを開始
   */
  rescanMissingThumbnails: (): Promise<{ success: boolean; resetCount: number }> =>
    callIpc<{ success: boolean; resetCount: number }>("rescan_missing_thumbnails"),

  /**
   * サムネイル生成完了・失敗・全体件数を取得
   *
   * 変更理由: バックエンドの `ThumbProgress` 型（`{ done, failed, total }`）と戻り値契約を統一するため。
   *
   * @return 完了件数・失敗件数・全体件数
   */
  getThumbProgress: (): Promise<{ done: number; failed: number; total: number }> =>
    callIpc<{ done: number; failed: number; total: number }>("get_thumb_progress"),

  /**
   * OSのファイルマネージャ（エクスプローラ）でファイルを表示
   * @param id 画像ID
   */
  revealInFileManager: (id: number): Promise<void> =>
    callIpc<void>("reveal_in_file_manager", { id }),

  /**
   * 保存されたウィンドウサイズ・位置・最大化状態を取得
   */
  getWindowState: (): Promise<WindowState> =>
    callIpc<WindowState>("get_window_state"),

  /**
   * 現在のウィンドウサイズ・位置・最大化状態を保存
   * @param state ウィンドウ状態
   */
  saveWindowState: (state: WindowState): Promise<void> =>
    callIpc<void>("save_window_state", { state }),

  /**
   * 全ムードボード一覧を取得
   */
  getBoards: (): Promise<Board[]> =>
    callIpc<Board[]>("get_boards"),

  /**
   * 新規ムードボードを作成
   * @param payload 作成ペイロード
   */
  createBoard: (payload: CreateBoardPayload): Promise<Board> =>
    callIpc<Board>("create_board", { payload }),

  /**
   * ボード設定・カメラ位置を更新
   * @param id ボードID
   * @param payload 更新ペイロード
   */
  updateBoard: (id: number, payload: UpdateBoardPayload): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("update_board", { id, payload }),

  /**
   * ボードを削除
   * @param id ボードID
   */
  deleteBoard: (id: number): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("delete_board", { id }),

  /**
   * 指定ボードの配置アイテム一覧を取得
   * @param boardId ボードID
   */
  getBoardItems: (boardId: number): Promise<BoardItem[]> =>
    callIpc<BoardItem[]>("get_board_items", { boardId }),

  /**
   * ボードに画像アイテムを一括追加
   * @param boardId ボードID
   * @param imageIds 画像ID配列
   */
  addBoardItems: (boardId: number, imageIds: number[]): Promise<BoardItem[]> =>
    callIpc<BoardItem[]>("add_board_items", { boardId, imageIds }),

  /**
   * ムードボード上に直接ドロップされた外部画像ファイル群を登録・配置
   * @param boardId ボードID
   * @param paths ドロップされたファイルパス配列
   * @param x 配置先キャンバスX座標（オプション）
   * @param y 配置先キャンバスY座標（オプション）
   */
  addDroppedFilesToBoard: (
    boardId: number,
    paths: string[],
    x?: number,
    y?: number
  ): Promise<BoardItem[]> =>
    callIpc<BoardItem[]>("add_dropped_files_to_board", { boardId, paths, x, y }),

  /**
   * クリップボード上の画像をムードボード上に直接貼り付け・配置
   * 変更理由: Base64（imageData）による高速・省メモリ転送に対応し、従来のバイナリ配列（imageBytes）も互換維持。
   * @param boardId ボードID
   * @param payload または imageBytes
   * @param extension 画像拡張子（省略時は "png"）
   * @param x 配置先キャンバスX座標（オプション）
   * @param y 配置先キャンバスY座標（オプション）
   */
  addClipboardImageToBoard: (
    boardId: number,
    payload:
      | {
          imageBytes?: number[];
          imageData?: string;
          extension?: string;
          x?: number;
          y?: number;
        }
      | number[],
    extension?: string,
    x?: number,
    y?: number
  ): Promise<BoardItem[]> => {
    if (Array.isArray(payload)) {
      return callIpc<BoardItem[]>("add_clipboard_image_to_board", {
        boardId,
        imageBytes: payload,
        extension,
        x,
        y,
      });
    }
    return callIpc<BoardItem[]>("add_clipboard_image_to_board", {
      boardId,
      imageBytes: payload.imageBytes,
      imageData: payload.imageData,
      extension: payload.extension ?? extension,
      x: payload.x ?? x,
      y: payload.y ?? y,
    });
  },

  /**
   * Webブラウザからドロップされた画像バイナリ、Base64データ、またはURLを登録しムードボード上に配置
   * 変更理由: imageUrl（画像直リンク）とsourceUrl（元記事URL）の分離、およびBase64（imageData）転送に対応。
   * @param boardId ボードID
   * @param options 画像データ・URL・配置座標
   */
  addWebImageToBoard: (
    boardId: number,
    options: {
      imageBytes?: number[];
      imageData?: string;
      imageUrl?: string;
      sourceUrl?: string;
      extension?: string;
      x?: number;
      y?: number;
    }
  ): Promise<BoardItem[]> =>
    callIpc<BoardItem[]>("add_web_image_to_board", {
      boardId,
      imageBytes: options.imageBytes,
      imageData: options.imageData,
      imageUrl: options.imageUrl,
      sourceUrl: options.sourceUrl,
      extension: options.extension,
      x: options.x,
      y: options.y,
    }),

  /**
   * エクスプローラ等からドロップされたファイル群の実体や既存カタログ登録を逆引きし、ムードボードに配置する
   *
   * 変更理由: dragDropEnabled: false により DOM File からフルパスが得られない場合でも、
   * ファイル名・サイズ・更新日時から既存画像やローカルパス（.clip含む）を特定して無駄な複製を防ぐため。
   *
   * @param boardId ボードID
   * @param candidates ドロップされたファイル候補配列
   * @param x 配置開始X座標（オプション）
   * @param y 配置開始Y座標（オプション）
   */
  resolveDroppedFilesToBoard: (
    boardId: number,
    candidates: DroppedFileCandidate[],
    x?: number,
    y?: number
  ): Promise<ResolveDroppedFilesResult> =>
    callIpc<ResolveDroppedFilesResult>("resolve_dropped_files_to_board", {
      boardId,
      candidates,
      x,
      y,
    }),

  /**
   * 画像の元URLをOSの既定ブラウザで開く
   * @param url 開く対象のWeb URL (http/https)
   */
  openSourceUrl: (url: string): Promise<void> =>
    callIpc<void>("open_source_url", { url }),

  /**
   * 類似画像検索用に画像ファイルを最適化して対象検索エンジンへアップロード（またはAndroid共有インテント起動）する
   *
   * 変更理由: ローカル画像でも手動での画像貼り付けなしに検索結果ページを直接開き、
   * 未対応エンジンや通信失敗時は Android ネイティブ共有またはブラウザ貼り付けへ安全にフォールバックさせるため。
   * また、一時HTML自動送信フォーム生成時のエンジン表示名・ロケール指定、および
   * ムードボード上の非破壊クリッピング・反転・回転状態に応じたオンザフライ切り抜き検索に対応するため。
   *
   * @param params 対象画像ID、検索エンジンID、フォールバック用貼り付けURL、表示名、ロケール、および任意のクロップ・反転・回転変換
   * @return 検索結果URL・自動送信フォーム起動状態・ネイティブ共有実行状態・診断情報を含む結果オブジェクト
   * @throws {AppError} バックエンドでの画像読込や変換時にエラーが発生した場合
   */
  uploadImageForSimilarSearch: (params: {
    id: number;
    engineId: string;
    pasteUrl?: string;
    engineName?: string;
    locale?: string;
    crop?: NormalizedCropRect | null;
    flipH?: boolean;
    flipV?: boolean;
    rotation?: number;
  }): Promise<SimilarSearchUploadResult> => {
    const payload: Record<string, unknown> = {
      id: params.id,
      engineId: params.engineId,
    };
    if ("pasteUrl" in params) payload.pasteUrl = params.pasteUrl;
    if ("engineName" in params) payload.engineName = params.engineName;
    if ("locale" in params) payload.locale = params.locale;
    return callIpc<SimilarSearchUploadResult>(
      "upload_image_for_similar_search",
      attachOptionalTransformParams(payload, params)
    );
  },

  /**
   * ドロップされたフォルダ名・直下エントリ一覧・プローブ相対パスからPC内のローカルパスを特定し監視フォルダとして追加
   *
   * 変更理由: 同名フォルダの厳密識別およびエクスプローラーで開いているフォルダとの照合精度を
   * 高めるため、フォルダ内実ファイルの相対パス（probeRelativePath）を受け渡す。
   *
   * @param folderName フォルダ名
   * @param childNames 直下の子エントリ名一覧
   * @param probeRelativePath フォルダ内で見つかった実ファイルの相対パス（オプション）
   * @returns 追加された監視フォルダ情報
   */
  resolveAndAddDroppedFolder: (
    folderName: string,
    childNames: string[],
    probeRelativePath?: string
  ): Promise<WatchedFolder> =>
    callIpc<WatchedFolder>("resolve_and_add_dropped_folder", {
      folderName,
      childNames,
      probeRelativePath: probeRelativePath ?? null,
    }),

  /**
   * ボードアイテムの変形・位置・クリッピングを更新
   * @param id アイテムID
   * @param payload 更新ペイロード
   */
  updateBoardItem: (id: number, payload: UpdateBoardItemPayload): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("update_board_item", { id, payload }),

  /**
   * ボードアイテムを削除
   * @param id アイテムID
   */
  deleteBoardItem: (id: number): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("delete_board_item", { id }),

  /**
   * 指定ボードのメモ（付箋）一覧を取得
   * @param boardId ボードID
   */
  getBoardNotes: (boardId: number): Promise<BoardNote[]> =>
    callIpc<BoardNote[]>("get_board_notes", { boardId }),

  /**
   * ボードに新規メモを作成
   * @param payload メモ作成ペイロード
   */
  createBoardNote: (payload: CreateBoardNotePayload): Promise<BoardNote> =>
    callIpc<BoardNote>("create_board_note", { boardId: payload.boardId, payload }),

  /**
   * ボードメモの更新（テキスト、位置、サイズ、カラー、ロック等）
   * @param id メモID
   * @param payload 更新ペイロード
   */
  updateBoardNote: (id: number, payload: UpdateBoardNotePayload): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("update_board_note", { id, payload }),

  /**
   * ボードメモを削除
   * @param id メモID
   */
  deleteBoardNote: (id: number): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("delete_board_note", { id }),

  /**
   * 指定ボードに紐づくグループ一覧を取得
   *
   * 変更理由: ムードボードのグループ枠・色・Z順・ロック状態をバックエンドから復元するため。
   *
   * @param boardId ボードID
   * @return グループ情報配列
   */
  getBoardGroups: (boardId: number): Promise<BoardGroup[]> =>
    callIpc<BoardGroup[]>("get_board_groups", { boardId }),

  /**
   * ボード上に新しいグループを作成し、指定アイテムを所属させる
   *
   * 変更理由: 複数選択または単一アイテムからのグループ作成を原子的に永続化するため。
   *
   * @param boardId ボードID
   * @param payload グループ名・カラー・初期アイテムID一覧
   * @return 作成されたグループ情報
   */
  createBoardGroup: (boardId: number, payload: CreateBoardGroupPayload): Promise<BoardGroup> =>
    callIpc<BoardGroup>("create_board_group", { boardId, payload }),

  /**
   * グループの名前・カラー・Zインデックス・ロック状態を更新
   *
   * 変更理由: グループアクションバーからの属性変更をバックエンドへ永続化するため。
   *
   * @param id グループID
   * @param payload 更新ペイロード
   * @return 更新成否オブジェクト
   */
  updateBoardGroup: (id: number, payload: UpdateBoardGroupPayload): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("update_board_group", { id, payload }),

  /**
   * グループを削除（所属アイテムの groupId は null へ解除）
   *
   * 変更理由: グループ解除操作を永続化するため。
   *
   * @param id グループID
   * @return 削除成否オブジェクト
   */
  deleteBoardGroup: (id: number): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("delete_board_group", { id }),

  /**
   * 複数ボードアイテムの所属グループを一括変更（または解除）
   *
   * 変更理由: コンテキストメニューや操作バーから複数画像の所属グループをまとめて切り替え、
   * 空になった既存グループの整理もバックエンドに委ねるため。
   *
   * @param itemIds 対象ボードアイテムID配列
   * @param groupId 移動先グループID（グループから外す場合は null）
   * @return 更新成否オブジェクト
   */
  setBoardItemsGroup: (itemIds: number[], groupId: number | null): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("set_board_items_group", { itemIds, groupId }),

  /**
   * アイテム・メモ・グループの座標やZインデックス等のレイアウトを一括更新
   *
   * 変更理由: 自動並べ替えやグループ単位ドラッグ移動の結果を単一トランザクションで保存し、
   * 大量の個別IPC呼び出しと中間状態の不整合を回避するため。
   *
   * @param payload 更新対象アイテム・メモ・グループ配列
   * @return 更新成否オブジェクト
   */
  batchUpdateBoardLayout: (payload: BatchUpdateBoardLayoutPayload): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("batch_update_board_layout", { payload }),

  /**
   * タイムラインのしおり（ブックマーク）一覧を取得
   */
  getBookmarks: (): Promise<Bookmark[]> =>
    callIpc<Bookmark[]>("get_bookmarks"),

  /**
   * タイムラインのしおりを新規登録・永続化
   * @param payload しおりデータ
   */
  createBookmark: (payload: Omit<Bookmark, "createdAt"> & { createdAt?: number }): Promise<Bookmark> =>
    callIpc<Bookmark>("create_bookmark", { payload }),

  /**
   * タイムラインのしおりを削除
   * @param id しおりID
   */
  deleteBookmark: (id: string): Promise<{ success: boolean }> =>
    callIpc<{ success: boolean }>("delete_bookmark", { id }),

  /**
   * しおりに記録された画像ID/ファイルパスから現在のタイムライン位置を解決する
   * @param params 画像ID・ファイルパスおよび現在のタイムライン表示条件
   * @return 解決されたタイムライン位置情報（該当画像が現在の条件に存在しない場合はnull）
   */
  resolveBookmarkTarget: (params: {
    imageId?: number | null;
    filePath?: string | null;
    folderId?: number | null;
    sort?: TimelineSort | null;
    filter?: TimelineFilter | null;
  }): Promise<ResolvedBookmarkTarget | null> =>
    callIpc<ResolvedBookmarkTarget | null>("resolve_bookmark_target", params),

  /**
   * サーバー生存確認（ハートビート）
   */
  checkHeartbeat: (): Promise<{ alive: boolean }> =>
    callIpc<{ alive: boolean }>("heartbeat"),

  /**
   * サーバーの稼働確認（高速軽量Ping）
   * @param _timeoutMs タイムアウトミリ秒（互換性のためのオプショナル引数）
   * @returns 稼働しているかどうか
   */
  pingServer: async (_timeoutMs?: number): Promise<boolean> => {
    try {
      const res = await invoke<{ alive: boolean }>("heartbeat");
      return Boolean(res.alive);
    } catch {
      return false;
    }
  },

  /**
   * サムネイル生成に失敗した画像の一覧を取得
   * @param limit 取得件数上限（デフォルト100）
   */
  getFailedThumbnails: (limit = 100): Promise<FailedImageRecord[]> =>
    callIpc<FailedImageRecord[]>("get_failed_thumbnails", { limit }),

  /**
   * 直近のログ一覧を取得
   * @param limit 取得件数上限（デフォルト200）
   */
  getLogs: (limit = 200): Promise<LogEntry[]> =>
    callIpc<LogEntry[]>("get_logs", { limit }),

  /**
   * ログ保存先ディレクトリをOSのファイルマネージャで開く
   */
  openLogFolder: (): Promise<{ success: boolean; path: string }> =>
    callIpc<{ success: boolean; path: string }>("open_log_folder"),

  /**
   * バックエンドの現在の言語設定を取得
   */
  getLocale: (): Promise<string> =>
    callIpc<string>("get_locale"),

  /**
   * バックエンドの言語設定を更新し、タスクトレイメニューも同期更新
   * @param locale 言語コード ("ja" | "en")
   */
  setLocale: (locale: string): Promise<string> =>
    callIpc<string>("set_locale", { locale }),

  /**
   * プラットフォーム情報および端末の推奨画像フォルダ候補を取得
   */
  getPlatformInfo: (): Promise<PlatformInfo> =>
    callIpc<PlatformInfo>("get_platform_info"),

  /**
   * ストレージアクセス権限の要求および確認を行う（Android環境用）
   */
  requestStoragePermissions: (): Promise<boolean> =>
    callIpc<boolean>("request_storage_permissions"),

  /**
   * Android 11+ における「すべてのファイルへのアクセス」権限状態を確認する
   */
  checkAllFilesAccess: (): Promise<boolean> =>
    callIpc<boolean>("check_all_files_access"),

  /**
   * Android 11+ における「すべてのファイルへのアクセス」権限設定画面を開く
   */
  requestAllFilesAccess: (): Promise<boolean> =>
    callIpc<boolean>("request_all_files_access"),

  /**
   * ファイルをOS既定の関連付けアプリケーションで開く
   *
   * 変更理由: ムードボード上での非破壊クリッピング・反転・回転適用時の一時PNG生成起動に対応しつつ、
   * 無指定時は余分なキーを含めない既存ペイロード形式を維持するため。
   *
   * @param params id または path、および任意の画像変換パラメータ
   */
  openFileWithDefaultApp: (params: {
    id?: number;
    path?: string;
    crop?: NormalizedCropRect | null;
    flipH?: boolean;
    flipV?: boolean;
    rotation?: number;
  }): Promise<void> => {
    const payload: Record<string, unknown> = {};
    if (params.id !== undefined) payload.id = params.id;
    if (params.path !== undefined) payload.path = params.path;
    return callIpc<void>(
      "open_file_with_default_app",
      attachOptionalTransformParams(payload, params)
    );
  },

  /**
   * ファイルをOSのファイルマネージャー（エクスプローラー等）で表示
   * @param params id または path
   */
  showInFolder: (params: { id?: number; path?: string }): Promise<void> =>
    callIpc<void>("show_in_folder", params),

  /**
   * ユーザー登録された外部アプリケーションでファイルを開く
   *
   * 変更理由: ムードボード上の変換パラメータをバックエンドへ転送可能にしつつ、
   * 未指定時のペイロード構造を後方互換に保つため。
   *
   * @param params 実行ファイルパス、引数、ファイルパスまたはID、および任意の画像変換パラメータ
   */
  openFileWithApp: (params: {
    appPath: string;
    args?: string[];
    id?: number;
    filePath?: string;
    crop?: NormalizedCropRect | null;
    flipH?: boolean;
    flipV?: boolean;
    rotation?: number;
  }): Promise<void> =>
    callIpc<void>(
      "open_file_with_app",
      attachOptionalTransformParams(
        {
          appPath: params.appPath,
          args: params.args,
          id: params.id,
          filePath: params.filePath,
        },
        params
      )
    ),

  /**
   * ファイルをゴミ箱（リサイクルビン）へ移動し、カタログおよびキャッシュから削除
   * @param imageId 画像ID
   */
  trashFile: (imageId: number): Promise<void> =>
    callIpc<void>("trash_file", { imageId }),

  /**
   * アプリケーション全般の設定を取得
   */
  getAppSettings: (): Promise<import("../types/settings").AppSettings> =>
    callIpc<import("../types/settings").AppSettings>("get_app_settings"),

  /**
   * アプリケーション全般の設定を保存
   * @param settings 保存する設定オブジェクト
   */
  saveAppSettings: (settings: import("../types/settings").AppSettings): Promise<void> =>
    callIpc<void>("save_app_settings", { settings }),

  /**
   * プラグインが提供するコンテキストメニューアクション一覧を取得
   */
  getPluginActions: (): Promise<PluginActionDefinition[]> =>
    callIpc<PluginActionDefinition[]>("get_plugin_actions"),

  /**
   * プラグインアクションを実行
   *
   * 変更理由: ムードボード上のクロップ・反転・回転適用画像を一時PNG変換して外部プラグインへ渡せるようにするため。
   *
   * @param params アクションID、画像ID、またはファイルパス、および任意の画像変換パラメータ
   */
  executePluginAction: (params: {
    actionId: string;
    id?: number;
    path?: string;
    crop?: NormalizedCropRect | null;
    flipH?: boolean;
    flipV?: boolean;
    rotation?: number;
  }): Promise<void> => {
    const payload: Record<string, unknown> = {
      actionId: params.actionId,
    };
    if (params.id !== undefined) payload.id = params.id;
    if (params.path !== undefined) payload.path = params.path;
    return callIpc<void>(
      "execute_plugin_action",
      attachOptionalTransformParams(payload, params)
    );
  },

  /**
   * 導入済みプラグイン一覧を取得
   */
  getInstalledPlugins: (): Promise<InstalledPluginInfo[]> =>
    callIpc<InstalledPluginInfo[]>("get_installed_plugins"),

  /**
   * ユーザーデータ領域のプラグインフォルダをOSのファイルマネージャで開く
   */
  openPluginsFolder: (): Promise<string> =>
    callIpc<string>("open_plugins_folder"),

  /**
   * 指定されたパス（ZIPアーカイブ、フォルダ、またはplugin.json）からプラグインをインストールして即時有効化
   * @param sourcePath インポート元パス
   */
  installPlugin: (sourcePath: string): Promise<InstalledPluginInfo[]> =>
    callIpc<InstalledPluginInfo[]>("install_plugin", { sourcePath }),

  /**
   * 指定した画像本体（RGBAピクセルデータ）をOSのシステムクリップボードへコピー
   *
   * 変更理由: ムードボード上の非破壊クリッピング・反転・回転状態に応じたオンザフライ切り抜きコピーに対応しつつ、
   * 未指定時は余分なキーを含めない既存ペイロード形式を維持するため。
   *
   * @param params 画像ID（数値）または { id, imageId, filePath, crop, flipH, flipV, rotation }
   */
  copyImageToClipboard: (
    params:
      | number
      | {
          id?: number;
          imageId?: number;
          filePath?: string;
          crop?: NormalizedCropRect | null;
          flipH?: boolean;
          flipV?: boolean;
          rotation?: number;
        }
  ): Promise<void> => {
    if (typeof params === "number") {
      return callIpc<void>("copy_image_to_clipboard", { id: params, imageId: params });
    }
    const payload: Record<string, unknown> = {
      id: params.id ?? params.imageId,
      imageId: params.imageId ?? params.id,
      filePath: params.filePath,
    };
    return callIpc<void>(
      "copy_image_to_clipboard",
      attachOptionalTransformParams(payload, params)
    );
  },

  /**
   * フロントエンドで合成したPNGバイト列をOSのシステムクリップボードへコピー
   * @param pngBytes PNG画像のバイト配列
   */
  copyPngBytesToClipboard: (pngBytes: Uint8Array | number[]): Promise<void> =>
    callIpc<void>("copy_png_bytes_to_clipboard", {
      pngBytes: Array.from(pngBytes),
    }),

  /**
   * ムードボードを統合した1枚のPNG画像をファイルとして保存
   * @param params pngBytes, targetPath, defaultFileName
   */
  saveBoardExportPng: (params: {
    pngBytes: Uint8Array | number[];
    targetPath?: string | null;
    defaultFileName: string;
  }): Promise<string> =>
    callIpc<string>("save_board_export_png", {
      pngBytes: Array.from(params.pngBytes),
      targetPath: params.targetPath ?? null,
      defaultFileName: params.defaultFileName,
    }),

  /**
   * ムードボードを統合した1枚のPNG画像を一時ファイルへ書き出し、指定した外部アプリで直接開く
   * @param params pngBytes, boardName, appTarget, customArgs
   */
  openBoardExportInApp: (params: {
    pngBytes: Uint8Array | number[];
    boardName: string;
    appTarget: string;
    customArgs?: string[];
  }): Promise<string> =>
    callIpc<string>("open_board_export_in_app", {
      pngBytes: Array.from(params.pngBytes),
      boardName: params.boardName,
      appTarget: params.appTarget,
      customArgs: params.customArgs,
    }),

  /**
   * 指定した監視フォルダ配下のサブフォルダ階層ツリーと各画像枚数を取得
   * @param folderId 監視フォルダID
   */
  getSubfolderTree: (folderId: number): Promise<SubfolderEntry[]> =>
    callIpc<SubfolderEntry[]>("get_subfolder_tree", { folderId }),

  /**
   * 監視フォルダ配下の実ディレクトリおよびアーカイブ仮想フォルダの階層ツリーを取得
   * @param folderId 監視フォルダID
   */
  getFolderHierarchy: (folderId: number): Promise<FolderTreeNode[]> =>
    callIpc<FolderTreeNode[]>("get_folder_hierarchy", { folderId }),

  /**
   * アーカイブ（またはアーカイブ内サブフォルダ）をオンデマンドで走査・インデックス登録する
   * @param folderId 監視フォルダID
   * @param archivePath 監視フォルダからの相対アーカイブパス（または `archive.zip!/sub`）
   */
  openArchiveFolder: (folderId: number, archivePath: string): Promise<number> =>
    callIpc<number>("open_archive_folder", { folderId, archivePath }),

  /**
   * 登録済み全タグ一覧（付与画像数付き）を取得
   */
  getTags: (): Promise<TagWithCount[]> =>
    callIpc<TagWithCount[]>("get_tags"),

  /**
   * 新規タグを作成（同名タグが存在する場合は既存タグを返却）
   * @param name タグ名
   * @param color タグカラー（HEXコード）
   */
  createTag: (name: string, color?: string): Promise<TagRecord> =>
    callIpc<TagRecord>("create_tag", { name, color }),

  /**
   * タグの名前・カラー・表示順を更新
   * @param params id, name, color, sortOrder
   */
  updateTag: (params: {
    id: number;
    name?: string;
    color?: string;
    sortOrder?: number;
  }): Promise<TagRecord> =>
    callIpc<TagRecord>("update_tag", {
      id: params.id,
      name: params.name,
      color: params.color,
      sortOrder: params.sortOrder,
    }),

  /**
   * タグを削除
   * @param id タグID
   */
  deleteTag: (id: number): Promise<void> =>
    callIpc<void>("delete_tag", { id }),

  /**
   * 複数画像に対する各タグの付与状態（all / some / none）を取得
   * @param imageIds 対象画像ID配列
   */
  getTagsForImages: (imageIds: number[]): Promise<ImageTagAssignment[]> =>
    callIpc<ImageTagAssignment[]>("get_tags_for_images", { imageIds }),

  /**
   * 複数画像に対してタグの一括追加・一括解除を実行
   * @param params imageIds, addTagIds, removeTagIds
   */
  updateImagesTags: (params: {
    imageIds: number[];
    addTagIds: number[];
    removeTagIds: number[];
  }): Promise<void> =>
    callIpc<void>("update_images_tags", {
      imageIds: params.imageIds,
      addTagIds: params.addTagIds,
      removeTagIds: params.removeTagIds,
    }),
};


