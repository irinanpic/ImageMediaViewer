import { describe, expect, it } from "vitest";
import type { BoardItem, BoardNote } from "../../types/board";
import {
  calculateMoodboardExportLayout,
  rotatePointAroundCenter,
  wrapCanvasTextLines,
} from "../moodboardExporter";

/**
 * テスト用のBoardItemダミー生成ヘルパー
 */
function createDummyItem(overrides: Partial<BoardItem> = {}): BoardItem {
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
    ...overrides,
  };
}

/**
 * テスト用のBoardNoteダミー生成ヘルパー
 */
function createDummyNote(overrides: Partial<BoardNote> = {}): BoardNote {
  return {
    id: 10,
    boardId: 1,
    text: "テストメモ",
    x: 0,
    y: 0,
    width: 160,
    height: 120,
    scale: 1,
    rotation: 0,
    zIndex: 2,
    color: "#fef08a",
    fontSize: 12,
    isLocked: false,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("moodboardExporter", () => {
  it("itemsとnotesがともに0件の場合はエラーを送出すること", () => {
    expect(() =>
      calculateMoodboardExportLayout({
        items: [],
        notes: [],
      })
    ).toThrow();
  });

  it("回転なし・クロップなしの単一アイテムでバウンディングボックスと2倍スケールが正しく算出されること", () => {
    const item = createDummyItem({
      x: 100,
      y: 50,
      width: 300,
      height: 200,
      scale: 1,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [],
      padding: 48,
      maxDimension: 4096,
    });

    expect(layout.minX).toBeCloseTo(100);
    expect(layout.minY).toBeCloseTo(50);
    expect(layout.maxX).toBeCloseTo(400);
    expect(layout.maxY).toBeCloseTo(250);
    expect(layout.worldW).toBeCloseTo(300 + 96);
    expect(layout.worldH).toBeCloseTo(200 + 96);
    expect(layout.outScale).toBeCloseTo(2.0);
    expect(layout.canvasW).toBe(792);
    expect(layout.canvasH).toBe(592);
  });

  it("非破壊クリッピング適用時にクリップ後の有効矩形からAABBが算出されること", () => {
    const item = createDummyItem({
      x: 0,
      y: 0,
      width: 400,
      height: 200,
      scale: 1,
      cropX: 0.25,
      cropY: 0.1,
      cropW: 0.5,
      cropH: 0.5,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [],
      padding: 0,
    });

    // left = 0 + 0.25*400 = 100, right = 0 + 0.75*400 = 300
    // top = 0 + 0.1*200 = 20, bottom = 0 + 0.6*200 = 120
    expect(layout.minX).toBeCloseTo(100);
    expect(layout.maxX).toBeCloseTo(300);
    expect(layout.minY).toBeCloseTo(20);
    expect(layout.maxY).toBeCloseTo(120);
    expect(layout.worldW).toBeCloseTo(200);
    expect(layout.worldH).toBeCloseTo(100);
  });

  it("90度回転したアイテムとメモのAABBが正しく計算されること", () => {
    // 中心 (100, 50)、幅200・高さ100の矩形を90度回転すると幅100・高さ200になる
    const item = createDummyItem({
      x: 0,
      y: 0,
      width: 200,
      height: 100,
      scale: 1,
      rotation: 90,
    });
    const note = createDummyNote({
      x: 300,
      y: 100,
      width: 100,
      height: 100,
      scale: 1,
      rotation: 0,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [note],
      padding: 10,
    });

    // item回転後: xは 50..150, yは -50..150
    // note: xは 300..400, yは 100..200
    expect(layout.minX).toBeCloseTo(50);
    expect(layout.maxX).toBeCloseTo(400);
    expect(layout.minY).toBeCloseTo(-50);
    expect(layout.maxY).toBeCloseTo(200);
    expect(layout.worldW).toBeCloseTo(350 + 20);
    expect(layout.worldH).toBeCloseTo(250 + 20);
  });

  it("巨大なボードでは長辺が maxDimension (デフォルト4096) 以下にクランプされること", () => {
    const item = createDummyItem({
      x: 0,
      y: 0,
      width: 3000,
      height: 1500,
      scale: 1,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [],
      padding: 0,
      maxDimension: 4096,
    });

    // worldW = 3000, baseScale=2 だと 6000 > 4096 のため outScale = 4096 / 3000
    expect(layout.outScale).toBeCloseTo(4096 / 3000);
    expect(layout.canvasW).toBe(4096);
    expect(layout.canvasH).toBe(2048);
  });

  it("rotatePointAroundCenter が任意の角度で正確に座標を回転させること", () => {
    const p = rotatePointAroundCenter(10, 0, 0, 0, 180);
    expect(p.x).toBeCloseTo(-10);
    expect(p.y).toBeCloseTo(0);
  });

  it("wrapCanvasTextLines が改行および最大幅に応じて行を折り返すこと", () => {
    // 1文字あたり10px幅とみなすモックコンテキスト
    const mockCtx = {
      measureText: (str: string) => ({ width: Array.from(str).length * 10 }),
    } as unknown as CanvasRenderingContext2D;

    const lines = wrapCanvasTextLines(mockCtx, "あいうえお\nかき", 30);
    expect(lines).toEqual(["あいう", "えお", "かき"]);
  });
});
