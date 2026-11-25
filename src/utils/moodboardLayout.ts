import type { BoardGroup, BoardItem, BoardNote } from "../types/board";
import {
  getEffectiveItemRect,
  getRotatedEffectiveBounds,
  MIN_EFFECTIVE_WIDTH_PX,
} from "./boardCrop";
import {
  computeGroupBounds,
  computeGroupRenderZIndex,
  GROUP_HEADER_HEIGHT,
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
} from "./moodboardGroup";

/**
 * ボード全体の自動並べ替え時の要素間余白（ピクセル）
 */
export const AUTO_LAYOUT_GAP = 28;

/**
 * 横幅揃え並べ替え時のグループ内部メンバー間余白（ピクセル）
 */
export const GROUP_INNER_GAP = 16;

/**
 * 自動並べ替えモード
 * - `preserveSize`: 既存の拡大率・グループ内相対位置を維持したまま重なりを解消
 * - `uniformWidth`: 移動可能な全画像の横幅を中央値へ揃えて（縦横比維持・回転0°）整列
 */
export type MoodboardLayoutMode = "preserveSize" | "uniformWidth";

/**
 * 並べ替え後のアイテム更新データ
 */
export interface LayoutItemUpdate {
  /** 対象アイテムID */
  id: number;
  /** 新しいワールドX座標 */
  x: number;
  /** 新しいワールドY座標 */
  y: number;
  /** 新しいスケール（`uniformWidth` モード時に設定） */
  scale?: number;
  /** 新しい回転角度（`preserveSize` のグループメンバーは維持するため省略） */
  rotation?: number;
}

/**
 * 並べ替え後のメモ更新データ
 */
export interface LayoutNoteUpdate {
  /** 対象メモID */
  id: number;
  /** 新しいワールドX座標 */
  x: number;
  /** 新しいワールドY座標 */
  y: number;
  /** 新しい回転角度（0°） */
  rotation: number;
}

/**
 * ボード全体バウンディングボックス
 */
export interface LayoutOverallBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

/**
 * 自動並べ替えの入力パラメータ
 */
export interface ComputeMoodboardAutoLayoutParams {
  /** ボード上の全アイテム一覧 */
  items: BoardItem[];
  /** ボード上の全メモ一覧 */
  notes: BoardNote[];
  /** ボード上の全グループ一覧 */
  groups: BoardGroup[];
  /** 適用する並べ替えモード */
  mode: MoodboardLayoutMode;
}

/**
 * 自動並べ替えの計算結果
 */
export interface ComputeMoodboardAutoLayoutResult {
  /** 更新が必要なアイテム一覧 */
  itemUpdates: LayoutItemUpdate[];
  /** 更新が必要なメモ一覧 */
  noteUpdates: LayoutNoteUpdate[];
  /** 配置後の全要素を囲む外接矩形（空ボードの場合は `null`） */
  overallBounds: LayoutOverallBounds | null;
}

/**
 * 有効幅の配列から中央値（偶数個の場合は中央2値の平均）を算出し、最小有効幅以上にクランプする
 *
 * 変更理由: 極端に大きい／小さい画像が1枚混在しても全体の基準幅が引っ張られにくい
 * ロバストな「横幅を揃えて並べる」基準値 $W_{\text{med}}$ を求めるため。
 *
 * @param widths 各画像の実効横幅配列
 * @return 中央値（{@link MIN_EFFECTIVE_WIDTH_PX} 以上）
 */
export function calculateMedianWidth(widths: number[]): number {
  const valid = widths
    .filter((w) => Number.isFinite(w) && w > 0)
    .sort((a, b) => a - b);

  if (valid.length === 0) {
    return MIN_EFFECTIVE_WIDTH_PX;
  }

  const mid = Math.floor(valid.length / 2);
  const median =
    valid.length % 2 === 1
      ? valid[mid]
      : (valid[mid - 1] + valid[mid]) / 2;

  return Math.max(MIN_EFFECTIVE_WIDTH_PX, median);
}

/**
 * 指定されたターゲット実効幅へ、クロップ後画像の縦横比を厳密に維持したまま揃えるスケール値を算出する
 *
 * 変更理由: `BoardItem` は単一の等方 `scale` のみで拡大縮小されるため、
 * `item.width * scale * cropW = targetWidth` を満たす `scale` を計算することでアスペクト比を完全に保持する。
 *
 * @param item 対象ボードアイテム
 * @param targetWidth 目標とするクロップ適用後の実効幅（ピクセル）
 * @return 算出された新しい `scale` 値
 */
export function computeUniformWidthScale(
  item: BoardItem,
  targetWidth: number
): number {
  const eff = getEffectiveItemRect(item);
  const safeWidth =
    Number.isFinite(item.width) && item.width > 0 ? item.width : 0;
  const safeTargetWidth = Math.max(
    MIN_EFFECTIVE_WIDTH_PX,
    Number.isFinite(targetWidth) ? targetWidth : MIN_EFFECTIVE_WIDTH_PX
  );
  const denom = safeWidth * eff.crop.w;

  if (denom > 0) {
    return safeTargetWidth / denom;
  }
  return Number.isFinite(item.scale) && item.scale > 0 ? item.scale : 1;
}

/**
 * 付箋メモの回転を考慮したワールド座標AABBを算出する内部ヘルパー
 *
 * @param note 対象メモ
 * @return `{ minX, minY, maxX, maxY }`
 */
function getNoteRotatedBounds(
  note: BoardNote
): { minX: number; minY: number; maxX: number; maxY: number } {
  const w = Math.max(1, (Number.isFinite(note.width) ? note.width : 0) * (Number.isFinite(note.scale) ? note.scale : 1));
  const h = Math.max(1, (Number.isFinite(note.height) ? note.height : 0) * (Number.isFinite(note.scale) ? note.scale : 1));
  const rot = Number.isFinite(note.rotation) ? note.rotation : 0;

  if (Math.abs(rot % 360) < 0.001) {
    return { minX: note.x, minY: note.y, maxX: note.x + w, maxY: note.y + h };
  }

  const rad = (rot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = note.x + w / 2;
  const cy = note.y + h / 2;

  const corners = [
    { x: note.x, y: note.y },
    { x: note.x + w, y: note.y },
    { x: note.x + w, y: note.y + h },
    { x: note.x, y: note.y + h },
  ];

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const c of corners) {
    const dx = c.x - cx;
    const dy = c.y - cy;
    const rx = cx + dx * cos - dy * sin;
    const ry = cy + dx * sin + dy * cos;
    if (rx < minX) minX = rx;
    if (ry < minY) minY = ry;
    if (rx > maxX) maxX = rx;
    if (ry > maxY) maxY = ry;
  }

  return { minX, minY, maxX, maxY };
}

/**
 * 行ベースフローパッキング用の汎用配置ブロック定義
 */
type PackingBlock =
  | {
      kind: "singleItem";
      sortOrder: number;
      zIndex: number;
      id: number;
      width: number;
      height: number;
      item: BoardItem;
      nextScale?: number;
      cropX: number;
      cropY: number;
      fullW: number;
      fullH: number;
    }
  | {
      kind: "note";
      sortOrder: number;
      zIndex: number;
      id: number;
      width: number;
      height: number;
      note: BoardNote;
    }
  | {
      kind: "preserveGroup";
      sortOrder: number;
      zIndex: number;
      id: number;
      width: number;
      height: number;
      originX: number;
      originY: number;
      members: BoardItem[];
    }
  | {
      kind: "uniformGroup";
      sortOrder: number;
      zIndex: number;
      id: number;
      width: number;
      height: number;
      placements: Array<{
        item: BoardItem;
        relX: number;
        relY: number;
        nextScale: number;
        cropX: number;
        cropY: number;
        fullW: number;
        fullH: number;
      }>;
    };

/**
 * ボード上のアイテム・メモ・グループを指定モードに従って自動並べ替えした座標・スケールを算出する
 *
 * 変更理由:
 * 1. `preserveSize` では既存の画像サイズ比やグループ内部の自由レイアウトを壊さずに整列させるため。
 * 2. `uniformWidth` では全画像の実効横幅を中央値 $W_{\text{med}}$ に揃えて一覧性を高めつつ、
 *    グループ枠は縮小せずメンバー単位で内部パッキングしてからボード全体を再配置するため。
 * 3. ロック済みアイテム・メモ・グループ（およびロック済みアイテムを含むグループ）を確実に保護するため。
 *
 * @param params 現在のアイテム・メモ・グループ一覧および並べ替えモード
 * @return 各更新データ配列と全体外接矩形
 */
export function computeMoodboardAutoLayout(
  params: ComputeMoodboardAutoLayoutParams
): ComputeMoodboardAutoLayoutResult {
  const { items, notes, groups, mode } = params;

  if (items.length === 0 && notes.length === 0) {
    return {
      itemUpdates: [],
      noteUpdates: [],
      overallBounds: null,
    };
  }

  const groupMap = new Map<number, BoardGroup>(groups.map((g) => [g.id, g]));
  const membersByGroup = new Map<number, BoardItem[]>();
  const standaloneItems: BoardItem[] = [];

  for (const item of items) {
    if (item.groupId != null && groupMap.has(item.groupId)) {
      const list = membersByGroup.get(item.groupId) ?? [];
      list.push(item);
      membersByGroup.set(item.groupId, list);
    } else {
      standaloneItems.push(item);
    }
  }

  // ロック判定と固定領域（lockedBoxes）の収集
  const lockedBoxes: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];
  const movableGroups: Array<{ group: BoardGroup; members: BoardItem[] }> = [];

  for (const group of groups) {
    const members = membersByGroup.get(group.id) ?? [];
    if (members.length === 0) continue;

    const isGroupLocked = group.isLocked || members.some((m) => m.isLocked);
    if (isGroupLocked) {
      const b = computeGroupBounds(group, members);
      if (b) {
        lockedBoxes.push({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY });
      }
    } else {
      movableGroups.push({ group, members });
    }
  }

  const movableStandaloneItems: BoardItem[] = [];
  for (const item of standaloneItems) {
    if (item.isLocked) {
      lockedBoxes.push(getRotatedEffectiveBounds(item));
    } else {
      movableStandaloneItems.push(item);
    }
  }

  const movableNotes: BoardNote[] = [];
  for (const note of notes) {
    if (note.isLocked) {
      lockedBoxes.push(getNoteRotatedBounds(note));
    } else {
      movableNotes.push(note);
    }
  }

  // 移動可能な全画像の実効横幅中央値を算出（uniformWidth モード用）
  const allMovableItems: BoardItem[] = [
    ...movableStandaloneItems,
    ...movableGroups.flatMap((g) => g.members),
  ];
  const medianWidth =
    mode === "uniformWidth"
      ? calculateMedianWidth(allMovableItems.map((it) => getEffectiveItemRect(it).width))
      : 0;

  const blocks: PackingBlock[] = [];
  let sortSeq = 0;

  // 単独画像のブロック生成
  for (const item of movableStandaloneItems) {
    const eff = getEffectiveItemRect(item);
    if (mode === "uniformWidth") {
      const nextScale = computeUniformWidthScale(item, medianWidth);
      const safeW = Number.isFinite(item.width) && item.width > 0 ? item.width : 0;
      const safeH = Number.isFinite(item.height) && item.height > 0 ? item.height : 0;
      const fullW = safeW * nextScale;
      const fullH = safeH * nextScale;
      const effW = Math.max(1, eff.crop.w * fullW);
      const effH = Math.max(1, eff.crop.h * fullH);
      blocks.push({
        kind: "singleItem",
        sortOrder: sortSeq++,
        zIndex: item.zIndex,
        id: item.id,
        width: effW,
        height: effH,
        item,
        nextScale,
        cropX: eff.crop.x,
        cropY: eff.crop.y,
        fullW,
        fullH,
      });
    } else {
      blocks.push({
        kind: "singleItem",
        sortOrder: sortSeq++,
        zIndex: item.zIndex,
        id: item.id,
        width: Math.max(1, eff.width),
        height: Math.max(1, eff.height),
        item,
        cropX: eff.crop.x,
        cropY: eff.crop.y,
        fullW: eff.fullWidth,
        fullH: eff.fullHeight,
      });
    }
  }

  // グループのブロック生成
  for (const { group, members } of movableGroups) {
    const renderZ = computeGroupRenderZIndex(group, members);
    if (mode === "preserveSize") {
      const bounds = computeGroupBounds(group, members);
      if (!bounds) continue;
      blocks.push({
        kind: "preserveGroup",
        sortOrder: sortSeq++,
        zIndex: renderZ,
        id: group.id,
        width: Math.max(1, bounds.width),
        height: Math.max(1, bounds.height),
        originX: bounds.x,
        originY: bounds.y,
        members,
      });
    } else {
      // uniformWidth: 各メンバーを個別に中央値幅へ揃え、グループ内で重なりなくミニ行パッキング
      const sortedMembers = [...members].sort((a, b) => {
        if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
        return a.id - b.id;
      });
      const cols = Math.min(4, Math.ceil(Math.sqrt(sortedMembers.length)));

      const placements: Array<{
        item: BoardItem;
        relX: number;
        relY: number;
        nextScale: number;
        cropX: number;
        cropY: number;
        fullW: number;
        fullH: number;
      }> = [];

      let innerX = 0;
      let innerY = 0;
      let innerRowMaxH = 0;
      let colCount = 0;
      let contentW = 0;

      for (const member of sortedMembers) {
        const eff = getEffectiveItemRect(member);
        const nextScale = computeUniformWidthScale(member, medianWidth);
        const safeW = Number.isFinite(member.width) && member.width > 0 ? member.width : 0;
        const safeH = Number.isFinite(member.height) && member.height > 0 ? member.height : 0;
        const fullW = safeW * nextScale;
        const fullH = safeH * nextScale;
        const effW = Math.max(1, eff.crop.w * fullW);
        const effH = Math.max(1, eff.crop.h * fullH);

        if (colCount >= cols) {
          contentW = Math.max(contentW, innerX - GROUP_INNER_GAP);
          innerX = 0;
          innerY += innerRowMaxH + GROUP_INNER_GAP;
          innerRowMaxH = 0;
          colCount = 0;
        }

        placements.push({
          item: member,
          relX: innerX,
          relY: innerY,
          nextScale,
          cropX: eff.crop.x,
          cropY: eff.crop.y,
          fullW,
          fullH,
        });

        innerX += effW + GROUP_INNER_GAP;
        innerRowMaxH = Math.max(innerRowMaxH, effH);
        colCount += 1;
      }

      contentW = Math.max(contentW, innerX - GROUP_INNER_GAP);
      const contentH = innerY + innerRowMaxH;

      const blockW = contentW + GROUP_PADDING_X * 2;
      const blockH =
        contentH + GROUP_HEADER_HEIGHT + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM;

      blocks.push({
        kind: "uniformGroup",
        sortOrder: sortSeq++,
        zIndex: renderZ,
        id: group.id,
        width: Math.max(1, blockW),
        height: Math.max(1, blockH),
        placements,
      });
    }
  }

  // メモのブロック生成
  for (const note of movableNotes) {
    const w = Math.max(1, note.width * note.scale);
    const h = Math.max(1, note.height * note.scale);
    blocks.push({
      kind: "note",
      sortOrder: sortSeq++,
      zIndex: note.zIndex,
      id: note.id,
      width: w,
      height: h,
      note,
    });
  }

  // zIndex 昇順でソート（同値時は生成順を保持）
  blocks.sort((a, b) => {
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    return a.sortOrder - b.sortOrder;
  });

  const itemUpdates: LayoutItemUpdate[] = [];
  const noteUpdates: LayoutNoteUpdate[] = [];

  if (blocks.length > 0) {
    const totalCount = blocks.length;
    const targetCols = Math.max(2, Math.min(6, Math.ceil(Math.sqrt(totalCount * 1.3))));
    const avgWidth = blocks.reduce((sum, b) => sum + b.width, 0) / totalCount;
    const maxRowWidth = Math.max(800, targetCols * (avgWidth + AUTO_LAYOUT_GAP));

    let curX = 0;
    let curY = 0;
    let rowMaxHeight = 0;

    for (const block of blocks) {
      // ロック済み要素がある場合は現在行内で重複を避けつつ配置位置を確定
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (curX > 0 && curX + block.width > maxRowWidth) {
          curX = 0;
          curY += Math.max(rowMaxHeight, 1) + AUTO_LAYOUT_GAP;
          rowMaxHeight = 0;
          continue;
        }

        const overlappingLocked = lockedBoxes.find(
          (lb) =>
            curX < lb.maxX + AUTO_LAYOUT_GAP &&
            curX + block.width + AUTO_LAYOUT_GAP > lb.minX &&
            curY < lb.maxY + AUTO_LAYOUT_GAP &&
            curY + block.height + AUTO_LAYOUT_GAP > lb.minY
        );

        if (!overlappingLocked) {
          break;
        }

        const pushedX = overlappingLocked.maxX + AUTO_LAYOUT_GAP;
        if (pushedX + block.width <= maxRowWidth || curX === 0 && pushedX <= maxRowWidth) {
          curX = pushedX;
        } else {
          curX = 0;
          curY = Math.max(
            curY + Math.max(rowMaxHeight, 1) + AUTO_LAYOUT_GAP,
            overlappingLocked.maxY + AUTO_LAYOUT_GAP
          );
          rowMaxHeight = 0;
        }
      }

      const targetX = curX;
      const targetY = curY;

      if (block.kind === "singleItem") {
        const nextX = targetX - block.cropX * block.fullW;
        const nextY = targetY - block.cropY * block.fullH;
        const update: LayoutItemUpdate = {
          id: block.item.id,
          x: nextX,
          y: nextY,
          rotation: 0,
        };
        if (block.nextScale !== undefined) {
          update.scale = block.nextScale;
        }
        itemUpdates.push(update);
      } else if (block.kind === "note") {
        noteUpdates.push({
          id: block.note.id,
          x: targetX,
          y: targetY,
          rotation: 0,
        });
      } else if (block.kind === "preserveGroup") {
        const dx = targetX - block.originX;
        const dy = targetY - block.originY;
        for (const member of block.members) {
          itemUpdates.push({
            id: member.id,
            x: member.x + dx,
            y: member.y + dy,
          });
        }
      } else if (block.kind === "uniformGroup") {
        const contentOriginX = targetX + GROUP_PADDING_X;
        const contentOriginY = targetY + GROUP_HEADER_HEIGHT + GROUP_PADDING_TOP;
        for (const p of block.placements) {
          const effX = contentOriginX + p.relX;
          const effY = contentOriginY + p.relY;
          itemUpdates.push({
            id: p.item.id,
            x: effX - p.cropX * p.fullW,
            y: effY - p.cropY * p.fullH,
            scale: p.nextScale,
            rotation: 0,
          });
        }
      }

      curX += block.width + AUTO_LAYOUT_GAP;
      rowMaxHeight = Math.max(rowMaxHeight, block.height);
    }
  }

  // 更新後の全要素（ロック済み要素およびグループ枠含む）の外接矩形を計算
  const itemUpdateMap = new Map(itemUpdates.map((u) => [u.id, u]));
  const noteUpdateMap = new Map(noteUpdates.map((u) => [u.id, u]));

  const updatedItems = items.map((it) => {
    const u = itemUpdateMap.get(it.id);
    return u ? { ...it, ...u } : it;
  });
  const updatedNotes = notes.map((n) => {
    const u = noteUpdateMap.get(n.id);
    return u ? { ...n, ...u } : n;
  });

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const it of updatedItems) {
    const b = getRotatedEffectiveBounds(it);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }

  for (const n of updatedNotes) {
    const b = getNoteRotatedBounds(n);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }

  for (const g of groups) {
    const members = updatedItems.filter((it) => it.groupId === g.id);
    const gb = computeGroupBounds(g, members);
    if (gb) {
      if (gb.minX < minX) minX = gb.minX;
      if (gb.minY < minY) minY = gb.minY;
      if (gb.maxX > maxX) maxX = gb.maxX;
      if (gb.maxY > maxY) maxY = gb.maxY;
    }
  }

  const overallBounds: LayoutOverallBounds | null =
    Number.isFinite(minX) &&
    Number.isFinite(minY) &&
    Number.isFinite(maxX) &&
    Number.isFinite(maxY)
      ? {
          minX,
          minY,
          maxX,
          maxY,
          width: Math.max(0, maxX - minX),
          height: Math.max(0, maxY - minY),
        }
      : null;

  return {
    itemUpdates,
    noteUpdates,
    overallBounds,
  };
}
