import type { BoardGroup, BoardItem, BoardNote } from "../types/board";
import { getRotatedEffectiveBounds } from "./boardCrop";

/**
 * グループ枠の左右余白（ピクセル）
 */
export const GROUP_PADDING_X = 16;

/**
 * グループ枠の下側余白（ピクセル）
 */
export const GROUP_PADDING_BOTTOM = 16;

/**
 * グループ枠上部に描画するヘッダーバーの高さ（ピクセル）
 */
export const GROUP_HEADER_HEIGHT = 32;

/**
 * ヘッダーバー下端から所属アイテム上端までの余白（ピクセル）
 */
export const GROUP_PADDING_TOP = 12;

/**
 * 低彩度グループカラーパレットの識別キー型
 */
export type GroupColorKey =
  | "slate"
  | "warmGray"
  | "sage"
  | "steelBlue"
  | "mauve"
  | "sand";

/**
 * グループ枠の描画スタイル定義
 */
export interface GroupColorStyle {
  /** カラー識別キー */
  key: GroupColorKey;
  /** 半透明の背景塗りつぶし色 */
  fill: string;
  /** グループ枠線色 */
  border: string;
  /** ヘッダーバー背景色 */
  headerBg: string;
  /** ヘッダータイトル文字色 */
  headerText: string;
  /** カラー選択ボタン用の代表スウォッチ色 */
  swatch: string;
}

/**
 * グループに配置された画像の色彩・印象を損なわない低彩度カラーパレット（全6色）
 *
 * 変更理由: 鮮やかすぎる原色系背景はイラスト・写真資料の明度・彩度知覚を歪めるため、
 * 無彩色〜低彩度・低不透明度の控えめなカラーセットに統一する。
 */
export const GROUP_COLOR_PALETTE: Record<GroupColorKey, GroupColorStyle> = {
  slate: {
    key: "slate",
    fill: "rgba(148, 163, 184, 0.10)",
    border: "rgba(148, 163, 184, 0.36)",
    headerBg: "rgba(148, 163, 184, 0.18)",
    headerText: "#cbd5e1",
    swatch: "#94a3b8",
  },
  warmGray: {
    key: "warmGray",
    fill: "rgba(168, 162, 158, 0.10)",
    border: "rgba(168, 162, 158, 0.36)",
    headerBg: "rgba(168, 162, 158, 0.18)",
    headerText: "#d6d3d1",
    swatch: "#a8a29e",
  },
  sage: {
    key: "sage",
    fill: "rgba(134, 168, 149, 0.10)",
    border: "rgba(134, 168, 149, 0.36)",
    headerBg: "rgba(134, 168, 149, 0.18)",
    headerText: "#b8d0c2",
    swatch: "#86a895",
  },
  steelBlue: {
    key: "steelBlue",
    fill: "rgba(125, 154, 184, 0.10)",
    border: "rgba(125, 154, 184, 0.36)",
    headerBg: "rgba(125, 154, 184, 0.18)",
    headerText: "#b8cce0",
    swatch: "#7d9ab8",
  },
  mauve: {
    key: "mauve",
    fill: "rgba(161, 145, 173, 0.10)",
    border: "rgba(161, 145, 173, 0.36)",
    headerBg: "rgba(161, 145, 173, 0.18)",
    headerText: "#cfc3d9",
    swatch: "#a191ad",
  },
  sand: {
    key: "sand",
    fill: "rgba(184, 168, 140, 0.10)",
    border: "rgba(184, 168, 140, 0.36)",
    headerBg: "rgba(184, 168, 140, 0.18)",
    headerText: "#dad0be",
    swatch: "#b8a88c",
  },
};

/**
 * UIのカラー切替ボタン等で順番に列挙するためのカラーパレット配列
 */
export const GROUP_COLOR_LIST: readonly GroupColorStyle[] = [
  GROUP_COLOR_PALETTE.slate,
  GROUP_COLOR_PALETTE.warmGray,
  GROUP_COLOR_PALETTE.sage,
  GROUP_COLOR_PALETTE.steelBlue,
  GROUP_COLOR_PALETTE.mauve,
  GROUP_COLOR_PALETTE.sand,
];

/**
 * グループ枠のワールド座標バウンディングボックス計算結果
 */
export interface GroupBounds {
  /** 対象グループID */
  groupId: number;
  /** 枠左上のX座標 */
  x: number;
  /** 枠左上のY座標 */
  y: number;
  /** 枠全体の幅 */
  width: number;
  /** 枠全体の高さ */
  height: number;
  /** 最小X座標（xと同値） */
  minX: number;
  /** 最小Y座標（yと同値） */
  minY: number;
  /** 最大X座標 */
  maxX: number;
  /** 最大Y座標 */
  maxY: number;
  /** 内部メンバー領域の最小X座標 */
  contentMinX: number;
  /** 内部メンバー領域の最小Y座標 */
  contentMinY: number;
  /** 内部メンバー領域の最大X座標 */
  contentMaxX: number;
  /** 内部メンバー領域の最大Y座標 */
  contentMaxY: number;
}

/**
 * グループの重なり順移動方向
 */
export type GroupZShiftDirection = "front" | "back";

/**
 * カラーキー文字列から低彩度グループカラー定義を取得する
 *
 * 変更理由: DB保存値の大文字小文字揺れや未知・空値に対しても安全に
 * デフォルトパレット（slate）へフォールバックさせるため。
 *
 * @param colorKey グループに設定されたカラー識別文字列
 * @return 対応する {@link GroupColorStyle}（未定義キーの場合は `slate`）
 */
export function getGroupColorStyle(colorKey?: string | null): GroupColorStyle {
  if (!colorKey) return GROUP_COLOR_PALETTE.slate;
  const trimmed = colorKey.trim();
  if (trimmed in GROUP_COLOR_PALETTE) {
    return GROUP_COLOR_PALETTE[trimmed as GroupColorKey];
  }
  const lower = trimmed.toLowerCase();
  const matched = GROUP_COLOR_LIST.find((c) => c.key.toLowerCase() === lower);
  return matched ?? GROUP_COLOR_PALETTE.slate;
}

/**
 * グループ所属メンバー群の回転・クロップ適用後AABBの和集合と余白からグループ外枠矩形を算出する
 *
 * 変更理由: メンバー画像の移動・拡大縮小・回転・クロップに合わせてグループ枠の境界を
 * 自動追従させ、キャンバス描画・自動整列・PNGエクスポート間で同一の枠寸法を共有するため。
 *
 * @param group 対象グループ情報（ID参照）
 * @param members グループに所属するアイテム一覧
 * @return グループ枠のバウンディングボックス。所属メンバーが0件の場合は `null`
 */
export function computeGroupBounds(
  group: Pick<BoardGroup, "id">,
  members: BoardItem[]
): GroupBounds | null {
  if (!members || members.length === 0) {
    return null;
  }

  let contentMinX = Number.POSITIVE_INFINITY;
  let contentMinY = Number.POSITIVE_INFINITY;
  let contentMaxX = Number.NEGATIVE_INFINITY;
  let contentMaxY = Number.NEGATIVE_INFINITY;

  for (const member of members) {
    const b = getRotatedEffectiveBounds(member);
    if (b.minX < contentMinX) contentMinX = b.minX;
    if (b.minY < contentMinY) contentMinY = b.minY;
    if (b.maxX > contentMaxX) contentMaxX = b.maxX;
    if (b.maxY > contentMaxY) contentMaxY = b.maxY;
  }

  if (
    !Number.isFinite(contentMinX) ||
    !Number.isFinite(contentMinY) ||
    !Number.isFinite(contentMaxX) ||
    !Number.isFinite(contentMaxY)
  ) {
    return null;
  }

  const minX = contentMinX - GROUP_PADDING_X;
  const minY = contentMinY - GROUP_HEADER_HEIGHT - GROUP_PADDING_TOP;
  const maxX = contentMaxX + GROUP_PADDING_X;
  const maxY = contentMaxY + GROUP_PADDING_BOTTOM;

  return {
    groupId: group.id,
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
    minX,
    minY,
    maxX,
    maxY,
    contentMinX,
    contentMinY,
    contentMaxX,
    contentMaxY,
  };
}

/**
 * グループ枠を描画する際に使用する実効 Z インデックスを算出する
 *
 * 変更理由: グループ枠が誤って所属メンバー画像の手前に描画されて画像を覆い隠す事態を防ぎ、
 * 常にグループ内のすべてのメンバーより背面、かつ他の前面/背面順序を尊重して描画するため。
 *
 * @param group 対象グループ情報
 * @param members グループに所属するアイテム一覧
 * @return 描画に使用する Z インデックス整数
 */
export function computeGroupRenderZIndex(
  group: Pick<BoardGroup, "zIndex">,
  members: Array<Pick<BoardItem, "zIndex">>
): number {
  const baseZ = Number.isFinite(group.zIndex) ? group.zIndex : 0;
  if (!members || members.length === 0) {
    return baseZ;
  }
  const minMemberZ = members.reduce(
    (min, m) => Math.min(min, Number.isFinite(m.zIndex) ? m.zIndex : 0),
    Number.POSITIVE_INFINITY
  );
  return Math.min(baseZ, minMemberZ - 1);
}

/**
 * グループ枠ドラッグ移動時に全メンバーへ適用する新しい座標更新配列を算出する
 *
 * 変更理由: メンバー個々の位置・回転・クロップ関係を完全に保ったまま、
 * 全メンバーへ均一な平行移動 `(dx, dy)` を適用するため。
 *
 * @param members ドラッグ開始時点のグループ所属メンバー一覧
 * @param dx ワールド座標系でのX方向移動量
 * @param dy ワールド座標系でのY方向移動量
 * @return 各メンバーの `{ id, x, y }` 更新配列
 */
export function computeGroupMoveUpdates(
  members: BoardItem[],
  dx: number,
  dy: number
): Array<{ id: number; x: number; y: number }> {
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;
  return members.map((member) => ({
    id: member.id,
    x: member.x + safeDx,
    y: member.y + safeDy,
  }));
}

/**
 * グループ全体（枠＋所属メンバー群）を最前面または最背面へ移動した際のZインデックス更新群を算出する
 *
 * 変更理由: グループとメンバーの相対的な上下関係（メンバー間の上下順および枠がメンバー背面であること）を
 * 崩さずに、他のアイテム・メモ・グループとの重なり順を一括更新するため。
 *
 * @param group 移動対象のグループ
 * @param members 対象グループの所属メンバー一覧
 * @param allItems ボード上の全アイテム一覧
 * @param allNotes ボード上の全メモ一覧
 * @param allGroups ボード上の全グループ一覧
 * @param direction 移動方向 (`"front"` = 最前面へ, `"back"` = 最背面へ)
 * @return グループ更新データとメンバーアイテム更新配列
 */
export function computeGroupZShiftUpdates(
  group: BoardGroup,
  members: BoardItem[],
  allItems: BoardItem[],
  allNotes: BoardNote[],
  allGroups: BoardGroup[],
  direction: GroupZShiftDirection
): {
  groupUpdate: { id: number; zIndex: number };
  itemUpdates: Array<{ id: number; zIndex: number }>;
} {
  const memberIdSet = new Set(members.map((m) => m.id));
  const otherZIndices: number[] = [
    ...allItems.filter((it) => !memberIdSet.has(it.id)).map((it) => it.zIndex),
    ...allNotes.map((n) => n.zIndex),
    ...allGroups.filter((g) => g.id !== group.id).map((g) => g.zIndex),
  ].filter((z) => Number.isFinite(z));

  const sortedMembers = [...members].sort((a, b) => {
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    return a.id - b.id;
  });

  if (direction === "front") {
    const baseMaxZ = otherZIndices.length > 0 ? Math.max(...otherZIndices) : 0;
    const groupZ = baseMaxZ + 1;
    const itemUpdates = sortedMembers.map((member, index) => ({
      id: member.id,
      zIndex: groupZ + 1 + index,
    }));
    return {
      groupUpdate: { id: group.id, zIndex: groupZ },
      itemUpdates,
    };
  }

  // 最背面へ移動: 他要素の最小値よりさらに下にグループ枠と全メンバーを配置する
  if (otherZIndices.length === 0) {
    const groupZ = 0;
    const itemUpdates = sortedMembers.map((member, index) => ({
      id: member.id,
      zIndex: groupZ + 1 + index,
    }));
    return {
      groupUpdate: { id: group.id, zIndex: groupZ },
      itemUpdates,
    };
  }

  const baseMinZ = Math.min(...otherZIndices);
  const groupZ = baseMinZ - sortedMembers.length - 1;
  const itemUpdates = sortedMembers.map((member, index) => ({
    id: member.id,
    zIndex: groupZ + 1 + index,
  }));

  return {
    groupUpdate: { id: group.id, zIndex: groupZ },
    itemUpdates,
  };
}
