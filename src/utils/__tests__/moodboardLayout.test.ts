import { describe, expect, it } from "vitest";
import type { BoardGroup, BoardItem, BoardNote } from "../../types/board";
import { getEffectiveItemRect, getRotatedEffectiveBounds, MIN_EFFECTIVE_WIDTH_PX } from "../boardCrop";
import { computeGroupBounds, GROUP_HEADER_HEIGHT, GROUP_PADDING_BOTTOM, GROUP_PADDING_TOP, GROUP_PADDING_X } from "../moodboardGroup";
import {
  AUTO_LAYOUT_GAP,
  calculateMedianWidth,
  computeMoodboardAutoLayout,
  computeUniformWidthScale,
  GROUP_INNER_GAP,
} from "../moodboardLayout";

/**
 * テスト用ダミー BoardItem 生成ヘルパー
 */
function createItem(overrides: Partial<BoardItem> = {}): BoardItem {
  return {
    id: 1,
    boardId: 1,
    imageId: 100,
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    scale: 1,
    rotation: 0,
    zIndex: 1,
    cropX: 0,
    cropY: 0,
    cropW: 1,
    cropH: 1,
    opacity: 1,
    isLocked: false,
    flipH: false,
    flipV: false,
    rev: 1,
    groupId: null,
    ...overrides,
  };
}

/**
 * テスト用ダミー BoardNote 生成ヘルパー
 */
function createNote(overrides: Partial<BoardNote> = {}): BoardNote {
  return {
    id: 10,
    boardId: 1,
    text: "メモ",
    x: 0,
    y: 0,
    width: 240,
    height: 160,
    scale: 1,
    rotation: 0,
    zIndex: 5,
    color: "#fef08a",
    fontSize: 14,
    isLocked: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/**
 * テスト用ダミー BoardGroup 生成ヘルパー
 */
function createGroup(overrides: Partial<BoardGroup> = {}): BoardGroup {
  return {
    id: 100,
    boardId: 1,
    name: "グループA",
    color: "slate",
    zIndex: 0,
    isLocked: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/**
 * 2つの軸平行矩形が重なっているか判定するテストヘルパー（境界接触は重なりとみなさない）
 */
function boxesOverlap(
  a: { minX: number; minY: number; maxX: number; maxY: number },
  b: { minX: number; minY: number; maxX: number; maxY: number }
): boolean {
  return a.minX < b.maxX - 0.01 && a.maxX > b.minX + 0.01 && a.minY < b.maxY - 0.01 && a.maxY > b.minY + 0.01;
}

describe("moodboardLayout", () => {
  it("calculateMedianWidth が奇数・偶数・空配列・最小幅クランプを正しく処理すること", () => {
    expect(calculateMedianWidth([])).toBe(MIN_EFFECTIVE_WIDTH_PX);
    expect(calculateMedianWidth([NaN, -10, 0])).toBe(MIN_EFFECTIVE_WIDTH_PX);
    expect(calculateMedianWidth([10, 20, 30])).toBe(MIN_EFFECTIVE_WIDTH_PX);
    expect(calculateMedianWidth([500, 100, 300])).toBe(300);
    expect(calculateMedianWidth([100, 200, 400, 1000])).toBe(300);
  });

  it("computeUniformWidthScale がクロップ適用後の実効横幅を targetWidth に揃えつつ等方スケールを維持すること", () => {
    // width=400, cropW=0.5, scale=2 -> 実効幅400。targetWidth=300 なら scale=1.5 になる
    const item = createItem({
      width: 400,
      height: 200,
      scale: 2,
      cropX: 0.25,
      cropW: 0.5,
      cropH: 0.5,
    });
    const nextScale = computeUniformWidthScale(item, 300);
    expect(nextScale).toBeCloseTo(1.5);

    const updatedEff = getEffectiveItemRect({ ...item, scale: nextScale });
    expect(updatedEff.width).toBeCloseTo(300);
    // 元のクロップ矩形アスペクト比 (200 : 100 = 2 : 1) が維持されていること
    expect(updatedEff.width / updatedEff.height).toBeCloseTo(2);
  });

  it("preserveSize モードがグループの相対配置・スケール・回転を維持したまま枠ごと移動し、単独画像・メモと重ならないこと", () => {
    const group = createGroup({ id: 100, zIndex: 0 });
    const gItem1 = createItem({
      id: 1,
      groupId: 100,
      x: 500,
      y: 400,
      width: 200,
      height: 150,
      scale: 1.5,
      rotation: 30,
      zIndex: 1,
    });
    const gItem2 = createItem({
      id: 2,
      groupId: 100,
      x: 820,
      y: 450,
      width: 180,
      height: 120,
      scale: 0.8,
      rotation: -15,
      zIndex: 2,
    });
    const soloItem = createItem({
      id: 3,
      groupId: null,
      x: 520,
      y: 420,
      width: 240,
      height: 160,
      scale: 1.2,
      rotation: 45,
      zIndex: 3,
    });
    const note = createNote({
      id: 20,
      x: 530,
      y: 430,
      width: 200,
      height: 120,
      rotation: 10,
      zIndex: 4,
    });

    const result = computeMoodboardAutoLayout({
      items: [gItem1, gItem2, soloItem],
      notes: [note],
      groups: [group],
      mode: "preserveSize",
    });

    const u1 = result.itemUpdates.find((u) => u.id === 1)!;
    const u2 = result.itemUpdates.find((u) => u.id === 2)!;
    const u3 = result.itemUpdates.find((u) => u.id === 3)!;
    const un = result.noteUpdates.find((u) => u.id === 20)!;

    // グループ内メンバーは全メンバー同じ (dx, dy) で移動し、スケール・回転も維持
    const dx1 = u1.x - gItem1.x;
    const dy1 = u1.y - gItem1.y;
    const dx2 = u2.x - gItem2.x;
    const dy2 = u2.y - gItem2.y;
    expect(dx1).toBeCloseTo(dx2);
    expect(dy1).toBeCloseTo(dy2);
    expect(u1.scale).toBeUndefined();
    expect(u1.rotation).toBeUndefined();

    // 単独画像とメモは回転が 0° へリセットされる
    expect(u3.rotation).toBe(0);
    expect(un.rotation).toBe(0);

    // 配置後に「グループ枠」「単独画像」「メモ」が重ならないこと
    const updatedG1 = { ...gItem1, ...u1 };
    const updatedG2 = { ...gItem2, ...u2 };
    const updatedSolo = { ...soloItem, ...u3 };
    const updatedNote = { ...note, ...un };

    const groupBox = computeGroupBounds(group, [updatedG1, updatedG2])!;
    const soloBox = getRotatedEffectiveBounds(updatedSolo);
    const noteBox = {
      minX: updatedNote.x,
      minY: updatedNote.y,
      maxX: updatedNote.x + updatedNote.width,
      maxY: updatedNote.y + updatedNote.height,
    };

    expect(boxesOverlap(groupBox, soloBox)).toBe(false);
    expect(boxesOverlap(groupBox, noteBox)).toBe(false);
    expect(boxesOverlap(soloBox, noteBox)).toBe(false);
  });

  it("uniformWidth モードが全画像の横幅を中央値に揃えつつグループ枠全体を縮小せず内部パッキングすること", () => {
    const group = createGroup({ id: 200, zIndex: 0 });
    // 移動可能画像の実効幅: 100, 300, 300, 500, 900 -> 中央値 = 300
    const g1 = createItem({ id: 1, groupId: 200, width: 100, height: 200, scale: 1, zIndex: 1, rotation: 25 });
    const g2 = createItem({ id: 2, groupId: 200, width: 300, height: 150, scale: 1, zIndex: 2, rotation: -10 });
    const g3 = createItem({ id: 3, groupId: 200, width: 300, height: 300, scale: 1, zIndex: 3 });
    const g4 = createItem({ id: 4, groupId: 200, width: 500, height: 250, scale: 1, zIndex: 4 });
    const solo = createItem({
      id: 5,
      groupId: null,
      width: 900,
      height: 450,
      scale: 1,
      cropX: 0,
      cropY: 0,
      cropW: 1,
      cropH: 1,
      zIndex: 5,
      rotation: 90,
    });

    const result = computeMoodboardAutoLayout({
      items: [g1, g2, g3, g4, solo],
      notes: [],
      groups: [group],
      mode: "uniformWidth",
    });

    const updatedItems = [g1, g2, g3, g4, solo].map((it) => {
      const u = result.itemUpdates.find((x) => x.id === it.id)!;
      return { ...it, ...u };
    });

    // 全5枚とも実効横幅が中央値 300 に揃い、回転が 0 になること
    for (const it of updatedItems) {
      const eff = getEffectiveItemRect(it);
      expect(eff.width).toBeCloseTo(300);
      expect(it.rotation).toBe(0);
    }

    // 縦横比が厳密維持されていること (g1は元1:2なので高さ600、soloは元2:1なので高さ150)
    expect(getEffectiveItemRect(updatedItems[0]).height).toBeCloseTo(600);
    expect(getEffectiveItemRect(updatedItems[4]).height).toBeCloseTo(150);

    // グループ内4枚 (cols = min(4, ceil(sqrt(4))) = 2列) で内部が重ならず、グループ枠幅は 300 ではなく 2列分以上あること
    const groupMembers = updatedItems.slice(0, 4);
    for (let i = 0; i < groupMembers.length; i++) {
      for (let j = i + 1; j < groupMembers.length; j++) {
        expect(
          boxesOverlap(
            getRotatedEffectiveBounds(groupMembers[i]),
            getRotatedEffectiveBounds(groupMembers[j])
          )
        ).toBe(false);
      }
    }

    const groupBounds = computeGroupBounds(group, groupMembers)!;
    const expectedGroupW = 300 * 2 + GROUP_INNER_GAP + GROUP_PADDING_X * 2;
    expect(groupBounds.width).toBeCloseTo(expectedGroupW);
    expect(groupBounds.height).toBeGreaterThan(
      GROUP_HEADER_HEIGHT + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM
    );

    // グループ枠と単独画像がボード上で重ならないこと
    expect(boxesOverlap(groupBounds, getRotatedEffectiveBounds(updatedItems[4]))).toBe(false);
  });

  it("ロック済みアイテム・メモ・ロック済みアイテムを含むグループは座標やスケールが変更されず保護されること", () => {
    const lockedGroup = createGroup({ id: 10, isLocked: false });
    // ロック済みアイテムを1つ含むためグループ全体が保護される
    const gm1 = createItem({ id: 1, groupId: 10, x: 0, y: 0, width: 180, height: 120, isLocked: true });
    const gm2 = createItem({ id: 2, groupId: 10, x: 20, y: 20, width: 180, height: 120, isLocked: false });
    const lockedSolo = createItem({ id: 3, x: 500, y: 500, width: 200, height: 100, isLocked: true });
    const lockedNote = createNote({ id: 4, x: 800, y: 800, isLocked: true });
    const freeSolo = createItem({ id: 5, x: 10, y: 10, width: 160, height: 100, isLocked: false });

    const result = computeMoodboardAutoLayout({
      items: [gm1, gm2, lockedSolo, freeSolo],
      notes: [lockedNote],
      groups: [lockedGroup],
      mode: "uniformWidth",
    });

    // 移動対象は freeSolo (id: 5) のみ
    expect(result.itemUpdates.map((u) => u.id)).toEqual([5]);
    expect(result.noteUpdates).toEqual([]);

    // freeSolo がロック済みグループと重ならない位置へ配置されていること
    const updatedFree = { ...freeSolo, ...result.itemUpdates[0] };
    const lockedGroupBounds = computeGroupBounds(lockedGroup, [gm1, gm2])!;
    expect(boxesOverlap(getRotatedEffectiveBounds(updatedFree), lockedGroupBounds)).toBe(false);
    expect(result.overallBounds).not.toBeNull();
    expect(result.overallBounds!.maxX).toBeGreaterThanOrEqual(800 + lockedNote.width - AUTO_LAYOUT_GAP * 0);
  });
});
