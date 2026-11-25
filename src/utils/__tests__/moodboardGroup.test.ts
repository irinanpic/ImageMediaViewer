import { describe, expect, it } from "vitest";
import type { BoardGroup, BoardItem, BoardNote } from "../../types/board";
import {
  GROUP_COLOR_LIST,
  GROUP_COLOR_PALETTE,
  GROUP_HEADER_HEIGHT,
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
  computeGroupBounds,
  computeGroupMoveUpdates,
  computeGroupRenderZIndex,
  computeGroupZShiftUpdates,
  getGroupColorStyle,
} from "../moodboardGroup";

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
 * テスト用ダミー BoardGroup 生成ヘルパー
 */
function createGroup(overrides: Partial<BoardGroup> = {}): BoardGroup {
  return {
    id: 10,
    boardId: 1,
    name: "グループ1",
    color: "slate",
    zIndex: 0,
    isLocked: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/**
 * テスト用ダミー BoardNote 生成ヘルパー
 */
function createNote(overrides: Partial<BoardNote> = {}): BoardNote {
  return {
    id: 50,
    boardId: 1,
    text: "メモ",
    x: 0,
    y: 0,
    width: 200,
    height: 150,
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

describe("moodboardGroup", () => {
  it("GROUP_COLOR_PALETTE が指定の6色すべてを持ち低彩度・半透明で定義されていること", () => {
    expect(Object.keys(GROUP_COLOR_PALETTE)).toEqual([
      "slate",
      "warmGray",
      "sage",
      "steelBlue",
      "mauve",
      "sand",
    ]);
    expect(GROUP_COLOR_LIST).toHaveLength(6);
    for (const style of GROUP_COLOR_LIST) {
      expect(style.fill).toMatch(/^rgba\(/);
      expect(style.border).toMatch(/^rgba\(/);
      expect(style.headerText).toMatch(/^#/);
    }
  });

  it("getGroupColorStyle が既知キー・大小文字揺れを解決し、未知キー時は slate へフォールバックすること", () => {
    expect(getGroupColorStyle("sage")).toEqual(GROUP_COLOR_PALETTE.sage);
    expect(getGroupColorStyle("STEELBLUE")).toEqual(GROUP_COLOR_PALETTE.steelBlue);
    expect(getGroupColorStyle("unknown-color")).toEqual(GROUP_COLOR_PALETTE.slate);
    expect(getGroupColorStyle(null)).toEqual(GROUP_COLOR_PALETTE.slate);
    expect(getGroupColorStyle(undefined)).toEqual(GROUP_COLOR_PALETTE.slate);
  });

  it("computeGroupBounds がメンバー0件なら null を返し、複数メンバー時は回転・クロップを考慮した和集合＋パディングを返すこと", () => {
    const group = createGroup({ id: 10 });
    expect(computeGroupBounds(group, [])).toBeNull();

    // item1: x=100, y=100, 200x100 -> [100..300, 100..200]
    const item1 = createItem({ id: 1, x: 100, y: 100, width: 200, height: 100 });
    // item2: x=300, y=150, 200x100 を90度回転 -> 中心(400, 200), 幅100・高さ200 -> [350..450, 100..300]
    const item2 = createItem({ id: 2, x: 300, y: 150, width: 200, height: 100, rotation: 90 });

    const bounds = computeGroupBounds(group, [item1, item2]);
    expect(bounds).not.toBeNull();
    // コンテンツ和集合: minX=100, minY=100, maxX=450, maxY=300
    expect(bounds!.contentMinX).toBeCloseTo(100);
    expect(bounds!.contentMinY).toBeCloseTo(100);
    expect(bounds!.contentMaxX).toBeCloseTo(450);
    expect(bounds!.contentMaxY).toBeCloseTo(300);

    expect(bounds!.x).toBeCloseTo(100 - GROUP_PADDING_X);
    expect(bounds!.y).toBeCloseTo(100 - GROUP_HEADER_HEIGHT - GROUP_PADDING_TOP);
    expect(bounds!.maxX).toBeCloseTo(450 + GROUP_PADDING_X);
    expect(bounds!.maxY).toBeCloseTo(300 + GROUP_PADDING_BOTTOM);
    expect(bounds!.width).toBeCloseTo(350 + GROUP_PADDING_X * 2);
    expect(bounds!.height).toBeCloseTo(
      200 + GROUP_HEADER_HEIGHT + GROUP_PADDING_TOP + GROUP_PADDING_BOTTOM
    );
  });

  it("computeGroupRenderZIndex が常に所属メンバー最小 zIndex より背面になるよう計算すること", () => {
    const group = createGroup({ zIndex: 10 });
    expect(computeGroupRenderZIndex(group, [])).toBe(10);

    const members = [createItem({ id: 1, zIndex: 5 }), createItem({ id: 2, zIndex: 8 })];
    // group.zIndex=10 であってもメンバー最小5より小さい4に抑えられる
    expect(computeGroupRenderZIndex(group, members)).toBe(4);

    // すでに group.zIndex が十分小さい場合はそのまま尊重される
    const backGroup = createGroup({ zIndex: 1 });
    expect(computeGroupRenderZIndex(backGroup, members)).toBe(1);
  });

  it("computeGroupMoveUpdates が全メンバーへ均一な平行移動を適用すること", () => {
    const m1 = createItem({ id: 1, x: 50, y: 80 });
    const m2 = createItem({ id: 2, x: 250, y: -20 });

    const updates = computeGroupMoveUpdates([m1, m2], 35, -15);
    expect(updates).toEqual([
      { id: 1, x: 85, y: 65 },
      { id: 2, x: 285, y: -35 },
    ]);
  });

  it("computeGroupZShiftUpdates が最前面・最背面移動時にグループ枠とメンバー順序を保ちつつ他要素を超えて配置すること", () => {
    const group = createGroup({ id: 10, zIndex: 2 });
    const m1 = createItem({ id: 1, zIndex: 4, groupId: 10 });
    const m2 = createItem({ id: 2, zIndex: 3, groupId: 10 });
    const otherItem = createItem({ id: 3, zIndex: 12, groupId: null });
    const note = createNote({ id: 50, zIndex: 15 });
    const otherGroup = createGroup({ id: 20, zIndex: 8 });

    const allItems = [m1, m2, otherItem];
    const allNotes = [note];
    const allGroups = [group, otherGroup];

    // 最前面へ: 他要素の最大は 15 なので、グループ=16、m2(元z=3)=17、m1(元z=4)=18
    const front = computeGroupZShiftUpdates(
      group,
      [m1, m2],
      allItems,
      allNotes,
      allGroups,
      "front"
    );
    expect(front.groupUpdate).toEqual({ id: 10, zIndex: 16 });
    expect(front.itemUpdates).toEqual([
      { id: 2, zIndex: 17 },
      { id: 1, zIndex: 18 },
    ]);

    // 最背面へ: 他要素の最小は otherGroup の 8 なので、メンバー2枚分さらに下へ (5, 6, 7)
    const back = computeGroupZShiftUpdates(
      group,
      [m1, m2],
      allItems,
      allNotes,
      allGroups,
      "back"
    );
    expect(back.groupUpdate).toEqual({ id: 10, zIndex: 5 });
    expect(back.itemUpdates).toEqual([
      { id: 2, zIndex: 6 },
      { id: 1, zIndex: 7 },
    ]);
  });
});
