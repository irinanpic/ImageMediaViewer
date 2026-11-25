/**
 * ムードボードのクリッピング・反転変換型を共通ユーティリティから再エクスポート
 *
 * 変更理由: ボード幾何計算・IPC・アクション間で同一の変換型契約を共有するため。
 */
export type { NormalizedCropRect, ImageTransformParams } from "../utils/boardCrop";

/**
 * ムードボード（グループ）情報
 */
export interface Board {
  id: number;
  name: string;
  backgroundColor: string;
  panX: number;
  panY: number;
  zoom: number;
  itemCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * ムードボード上の配置アイテム情報（非破壊変形・クリッピング）
 */
export interface BoardItem {
  id: number;
  boardId: number;
  imageId: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  rotation: number;
  zIndex: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  opacity: number;
  isLocked: boolean;
  flipH: boolean;
  flipV: boolean;
  rev: number;
  sourceUrl?: string | null;
  /** 所属グループID（未所属時は null または undefined） */
  groupId?: number | null;
}

/**
 * ムードボード上のアイテムグループ情報
 *
 * 変更理由: 複数画像を論理的なグループ枠としてまとめ、一括移動・色分け・重なり順管理・
 * 自動並べ替え時のグループ単位パッキングを実現するため。
 */
export interface BoardGroup {
  /** グループ一意ID */
  id: number;
  /** 所属ボードID */
  boardId: number;
  /** グループ名 */
  name: string;
  /** カラーパレット識別子またはHEXカラー */
  color: string;
  /** 重なり順（Zインデックス） */
  zIndex: number;
  /** グループ位置・編集ロック状態 */
  isLocked: boolean;
  /** 作成日時（Unixタイムスタンプ） */
  createdAt: number;
  /** 更新日時（Unixタイムスタンプ） */
  updatedAt: number;
}

/**
 * ムードボードグループ新規作成ペイロード
 *
 * 変更理由: 選択した複数または単一のアイテムから新規グループを作成する際のAPI契約定義。
 */
export interface CreateBoardGroupPayload {
  /** 対象ボードID（コマンド引数と併用時は省略可） */
  boardId?: number;
  /** 初期グループ名 */
  name?: string;
  /** 初期カラー識別子 */
  color?: string;
  /** 初期所属アイテムID配列 */
  itemIds: number[];
}

/**
 * ムードボードグループ更新ペイロード
 *
 * 変更理由: グループ名・色・Zインデックス・ロック状態の部分更新および一括保存に対応するため。
 */
export interface UpdateBoardGroupPayload {
  /** 更新対象グループID（一括更新配列要素として利用時に指定） */
  id?: number;
  /** 新しいグループ名 */
  name?: string;
  /** 新しいカラー識別子 */
  color?: string;
  /** 新しい重なり順 */
  zIndex?: number;
  /** ロック状態 */
  isLocked?: boolean;
}

/**
 * ボード新規作成ペイロード
 */
export interface CreateBoardPayload {
  name: string;
  backgroundColor?: string;
}

/**
 * ボード設定・カメラ更新ペイロード
 */
export interface UpdateBoardPayload {
  name?: string;
  backgroundColor?: string;
  panX?: number;
  panY?: number;
  zoom?: number;
}

/**
 * ボードアイテム変形・クリッピング更新ペイロード
 */
export interface UpdateBoardItemPayload {
  id?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  scale?: number;
  rotation?: number;
  zIndex?: number;
  cropX?: number;
  cropY?: number;
  cropW?: number;
  cropH?: number;
  opacity?: number;
  isLocked?: boolean;
  flipH?: boolean;
  flipV?: boolean;
  /** 所属グループID（グループ解除時は null を明示指定） */
  groupId?: number | null;
}

/**
 * ムードボード上のテキストメモ（付箋）情報
 */
export interface BoardNote {
  id: number;
  boardId: number;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  rotation: number;
  zIndex: number;
  color: string;
  fontSize: number;
  isLocked: boolean;
  createdAt: number;
  updatedAt: number;
}

/**
 * メモ新規作成ペイロード
 */
export interface CreateBoardNotePayload {
  boardId: number;
  text?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  color?: string;
  fontSize?: number;
}

/**
 * メモ更新ペイロード
 */
export interface UpdateBoardNotePayload {
  id?: number;
  text?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  scale?: number;
  rotation?: number;
  zIndex?: number;
  color?: string;
  fontSize?: number;
  isLocked?: boolean;
}

/**
 * ムードボードのレイアウト一括更新ペイロード
 *
 * 変更理由: グループ移動・自動並べ替え・複数要素のZ順序変更時に、アイテム・メモ・グループの変更を
 * 単一トランザクションでまとめて永続化し、IPC通信回数と部分更新不整合を抑止するため。
 */
export interface BatchUpdateBoardLayoutPayload {
  /** 更新対象アイテム配列 */
  items: UpdateBoardItemPayload[];
  /** 更新対象メモ配列 */
  notes: UpdateBoardNotePayload[];
  /** 更新対象グループ配列 */
  groups: UpdateBoardGroupPayload[];
}

