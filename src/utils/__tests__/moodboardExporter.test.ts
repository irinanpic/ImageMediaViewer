import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board, BoardGroup, BoardItem, BoardNote } from "../../types/board";
import {
  GROUP_COLOR_PALETTE,
  GROUP_HEADER_HEIGHT,
  GROUP_PADDING_BOTTOM,
  GROUP_PADDING_TOP,
  GROUP_PADDING_X,
} from "../moodboardGroup";
import {
  buildExportScopeLabel,
  calculateMoodboardExportLayout,
  collectGroupExportElements,
  renderMoodboardToPngBytes,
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

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("wrapCanvasTextLines が改行および最大幅に応じて行を折り返すこと", () => {
    // 1文字あたり10px幅とみなすモックコンテキスト
    const mockCtx = {
      measureText: (str: string) => ({ width: Array.from(str).length * 10 }),
    } as unknown as CanvasRenderingContext2D;

    const lines = wrapCanvasTextLines(mockCtx, "あいうえお\nかき", 30);
    expect(lines).toEqual(["あいう", "えお", "かき"]);
  });

  it("クロップ済み 90° 回転アイテムの AABB がクロップ領域中心を回転軸として正しく算出されること", () => {
    // full: 400x200, crop: x=0.5, y=0.2, w=0.5, h=0.4 -> eff: x=200, y=40, w=200, h=80, center=(300, 80)
    // クロップ中心 (300, 80) まわりに90度回転すると幅80・高さ200となる (x: 260..340, y: -20..180)
    const item = createDummyItem({
      x: 0,
      y: 0,
      width: 400,
      height: 200,
      scale: 1,
      cropX: 0.5,
      cropY: 0.2,
      cropW: 0.5,
      cropH: 0.4,
      rotation: 90,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [],
      padding: 0,
    });

    expect(layout.minX).toBeCloseTo(260);
    expect(layout.maxX).toBeCloseTo(340);
    expect(layout.minY).toBeCloseTo(-20);
    expect(layout.maxY).toBeCloseTo(180);
    expect(layout.worldW).toBeCloseTo(80);
    expect(layout.worldH).toBeCloseTo(200);
  });

  it("renderMoodboardToPngBytes がクロップ中心基準の回転・クリップ・可視領域その場反転・オフセット描画を行うこと", async () => {
    const calls: Array<{ op: string; args: unknown[] }> = [];

    const mockCtx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      fillStyle: "",
      globalAlpha: 1,
      save: () => calls.push({ op: "save", args: [] }),
      restore: () => calls.push({ op: "restore", args: [] }),
      fillRect: (...args: unknown[]) => calls.push({ op: "fillRect", args }),
      scale: (...args: unknown[]) => calls.push({ op: "scale", args }),
      translate: (...args: unknown[]) => calls.push({ op: "translate", args }),
      rotate: (...args: unknown[]) => calls.push({ op: "rotate", args }),
      beginPath: () => calls.push({ op: "beginPath", args: [] }),
      rect: (...args: unknown[]) => calls.push({ op: "rect", args }),
      clip: () => calls.push({ op: "clip", args: [] }),
      drawImage: (...args: unknown[]) => calls.push({ op: "drawImage", args }),
    } as unknown as CanvasRenderingContext2D;

    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => mockCtx,
      toBlob: (cb: (b: Blob | null) => void) => {
        cb(new Blob([new Uint8Array([137, 80, 78, 71])]));
      },
    };

    vi.stubGlobal("document", {
      createElement: () => mockCanvas,
    });

    class MockImage {
      crossOrigin = "";
      naturalWidth = 400;
      naturalHeight = 200;
      width = 400;
      height = 200;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", MockImage);

    const board: Board = {
      id: 1,
      name: "Test",
      backgroundColor: "#111111",
      panX: 0,
      panY: 0,
      zoom: 1,
      itemCount: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    // eff: x=200, y=50, width=160, height=100, center=(280, 100), full=400x200
    const item = createDummyItem({
      x: 0,
      y: 0,
      width: 400,
      height: 200,
      scale: 1,
      cropX: 0.5,
      cropY: 0.25,
      cropW: 0.4,
      cropH: 0.5,
      rotation: 90,
      flipH: true,
      flipV: false,
      opacity: 0.8,
    });

    const bytes = await renderMoodboardToPngBytes({
      board,
      items: [item],
      notes: [],
      padding: 0,
      transparentBg: true,
    });

    expect(Array.from(bytes)).toEqual([137, 80, 78, 71]);

    // 2回目の translate（1回目はワールド座標変換）がクロップ中心 (280, 100) であること
    const translateCalls = calls.filter((c) => c.op === "translate");
    expect(translateCalls[1].args).toEqual([280, 100]);

    // クリップ枠がクロップ中心基準 [-halfW, -halfH, eff.width, eff.height] であること
    const rectCall = calls.find((c) => c.op === "rect");
    expect(rectCall?.args).toEqual([-80, -50, 160, 100]);

    // clip の後に反転 scale(-1, 1) が適用されること（可視領域のその場反転）
    const clipIdx = calls.findIndex((c) => c.op === "clip");
    const flipScaleIdx = calls.findIndex(
      (c, idx) => idx > clipIdx && c.op === "scale" && c.args[0] === -1 && c.args[1] === 1
    );
    expect(clipIdx).toBeGreaterThan(-1);
    expect(flipScaleIdx).toBeGreaterThan(clipIdx);

    // drawImage の描画先が [-halfW - cropX*fullW, -halfH - cropY*fullH, fullW, fullH] であること
    // dx = -80 - 0.5*400 = -280, dy = -50 - 0.25*200 = -100, dw = 400, dh = 200
    const drawCall = calls.find((c) => c.op === "drawImage");
    expect(drawCall?.args.slice(5)).toEqual([-280, -100, 400, 200]);
  });

  it("calculateMoodboardExportLayout がグループ枠のパディングとヘッダー高さを含めて AABB を算出すること", () => {
    const group: BoardGroup = {
      id: 7,
      boardId: 1,
      name: "ポーズ資料",
      color: "sage",
      zIndex: 0,
      isLocked: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const item = createDummyItem({
      id: 1,
      x: 100,
      y: 100,
      width: 200,
      height: 100,
      groupId: 7,
    });

    const layout = calculateMoodboardExportLayout({
      items: [item],
      notes: [],
      groups: [group],
      padding: 0,
    });

    expect(layout.minX).toBeCloseTo(100 - GROUP_PADDING_X);
    expect(layout.minY).toBeCloseTo(100 - GROUP_HEADER_HEIGHT - GROUP_PADDING_TOP);
    expect(layout.maxX).toBeCloseTo(300 + GROUP_PADDING_X);
    expect(layout.maxY).toBeCloseTo(200 + GROUP_PADDING_BOTTOM);
  });

  it("renderMoodboardToPngBytes がグループ枠・低彩度カラー・タイトルを所属メンバー背面に描画すること", async () => {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const fillStyles: string[] = [];
    let currentFillStyle = "";

    const mockCtx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      set fillStyle(val: string) {
        currentFillStyle = val;
        fillStyles.push(val);
      },
      get fillStyle() {
        return currentFillStyle;
      },
      strokeStyle: "",
      lineWidth: 1,
      textBaseline: "alphabetic",
      font: "",
      globalAlpha: 1,
      save: () => calls.push({ op: "save", args: [] }),
      restore: () => calls.push({ op: "restore", args: [] }),
      fillRect: (...args: unknown[]) => calls.push({ op: "fillRect", args }),
      scale: (...args: unknown[]) => calls.push({ op: "scale", args }),
      translate: (...args: unknown[]) => calls.push({ op: "translate", args }),
      rotate: (...args: unknown[]) => calls.push({ op: "rotate", args }),
      beginPath: () => calls.push({ op: "beginPath", args: [] }),
      moveTo: (...args: unknown[]) => calls.push({ op: "moveTo", args }),
      lineTo: (...args: unknown[]) => calls.push({ op: "lineTo", args }),
      quadraticCurveTo: (...args: unknown[]) => calls.push({ op: "quadraticCurveTo", args }),
      closePath: () => calls.push({ op: "closePath", args: [] }),
      fill: () => calls.push({ op: "fill", args: [] }),
      stroke: () => calls.push({ op: "stroke", args: [] }),
      fillText: (...args: unknown[]) => calls.push({ op: "fillText", args }),
      rect: (...args: unknown[]) => calls.push({ op: "rect", args }),
      clip: () => calls.push({ op: "clip", args: [] }),
      drawImage: (...args: unknown[]) => calls.push({ op: "drawImage", args }),
    } as unknown as CanvasRenderingContext2D;

    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => mockCtx,
      toBlob: (cb: (b: Blob | null) => void) => {
        cb(new Blob([new Uint8Array([1, 2, 3, 4])]));
      },
    };

    vi.stubGlobal("document", { createElement: () => mockCanvas });

    class MockImage {
      crossOrigin = "";
      naturalWidth = 200;
      naturalHeight = 100;
      width = 200;
      height = 100;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", MockImage);

    const board: Board = {
      id: 1,
      name: "Test",
      backgroundColor: "#111111",
      panX: 0,
      panY: 0,
      zoom: 1,
      itemCount: 1,
      createdAt: 1,
      updatedAt: 1,
    };

    const group: BoardGroup = {
      id: 9,
      boardId: 1,
      name: "背景資料",
      color: "steelBlue",
      zIndex: 10, // zIndexがアイテムより大きくても背面計算されること
      isLocked: false,
      createdAt: 1,
      updatedAt: 1,
    };

    const item = createDummyItem({
      id: 1,
      x: 50,
      y: 50,
      width: 200,
      height: 100,
      zIndex: 2,
      groupId: 9,
    });

    await renderMoodboardToPngBytes({
      board,
      items: [item],
      notes: [],
      groups: [group],
      padding: 0,
      transparentBg: true,
    });

    // グループタイトル描画が画像の drawImage より先に行われていること（背面描画）
    const fillTextIdx = calls.findIndex((c) => c.op === "fillText" && c.args[0] === "背景資料");
    const drawImageIdx = calls.findIndex((c) => c.op === "drawImage");
    expect(fillTextIdx).toBeGreaterThan(-1);
    expect(drawImageIdx).toBeGreaterThan(fillTextIdx);

    // 低彩度カラーパレット（steelBlue）が使用されていること
    expect(fillStyles).toContain(GROUP_COLOR_PALETTE.steelBlue.fill);
    expect(fillStyles).toContain(GROUP_COLOR_PALETTE.steelBlue.headerBg);
    expect(fillStyles).toContain(GROUP_COLOR_PALETTE.steelBlue.headerText);
  });

  describe("collectGroupExportElements", () => {
    it("対象グループの所属アイテムと、グループ枠内に中心が入る重なりメモのみを抽出すること", () => {
      const group: BoardGroup = {
        id: 5,
        boardId: 1,
        name: "キャラ資料",
        color: "sage",
        zIndex: 0,
        isLocked: false,
        createdAt: 1,
        updatedAt: 1,
      };
      // メンバーアイテム: [100, 100]..[300, 200]
      // グループ枠: x = 100 - GROUP_PADDING_X (84) .. 300 + GROUP_PADDING_X (316)
      //             y = 100 - GROUP_HEADER_HEIGHT - GROUP_PADDING_TOP (56) .. 200 + GROUP_PADDING_BOTTOM (216)
      const memberItem = createDummyItem({
        id: 1,
        x: 100,
        y: 100,
        width: 200,
        height: 100,
        groupId: 5,
      });
      const otherItem = createDummyItem({
        id: 2,
        x: 500,
        y: 100,
        width: 100,
        height: 100,
        groupId: 99,
      });

      // 中心 = (100 + 80*1.5/2, 120 + 60*1.5/2) = (160, 165) -> 枠内
      const insideNote = createDummyNote({
        id: 10,
        x: 100,
        y: 120,
        width: 80,
        height: 60,
        scale: 1.5,
      });
      // 中心 = (316, 216) -> 枠境界上 (枠内扱い)
      const boundaryNote = createDummyNote({
        id: 11,
        x: 316 - 50,
        y: 216 - 40,
        width: 100,
        height: 80,
        scale: 1,
      });
      // 中心 = (450, 150) -> 枠外
      const outsideNote = createDummyNote({
        id: 12,
        x: 400,
        y: 100,
        width: 100,
        height: 100,
        scale: 1,
      });

      const resAll = collectGroupExportElements({
        group,
        items: [memberItem, otherItem],
        notes: [insideNote, boundaryNote, outsideNote],
      });
      expect(resAll.items.map((i) => i.id)).toEqual([1]);
      expect(resAll.notes.map((n) => n.id)).toEqual([10, 11]);
      expect(resAll.groups.map((g) => g.id)).toEqual([5]);
      expect(resAll.overlappingNoteCount).toBe(2);

      // includeGroupFrame=false / includeOverlappingNotes=false 時でも overlappingNoteCount は維持されること
      const resFiltered = collectGroupExportElements({
        group,
        items: [memberItem, otherItem],
        notes: [insideNote, boundaryNote, outsideNote],
        includeGroupFrame: false,
        includeOverlappingNotes: false,
      });
      expect(resFiltered.items.map((i) => i.id)).toEqual([1]);
      expect(resFiltered.notes).toEqual([]);
      expect(resFiltered.groups).toEqual([]);
      expect(resFiltered.overlappingNoteCount).toBe(2);
    });

    it("グループに所属アイテムが0件の場合は空の結果と overlappingNoteCount=0 を返すこと", () => {
      const emptyGroup: BoardGroup = {
        id: 77,
        boardId: 1,
        name: "空グループ",
        color: "slate",
        zIndex: 0,
        isLocked: false,
        createdAt: 1,
        updatedAt: 1,
      };

      const res = collectGroupExportElements({
        group: emptyGroup,
        items: [createDummyItem({ id: 1, groupId: 1 })],
        notes: [createDummyNote({ id: 10 })],
      });
      expect(res).toEqual({
        items: [],
        notes: [],
        groups: [],
        overlappingNoteCount: 0,
      });
    });
  });

  describe("buildExportScopeLabel", () => {
    it("ボード名と任意のスコープ名から一貫したラベル文字列を生成すること", () => {
      expect(buildExportScopeLabel("背景ボード")).toBe("背景ボード");
      expect(buildExportScopeLabel("背景ボード", null)).toBe("背景ボード");
      expect(buildExportScopeLabel("背景ボード", "   ")).toBe("背景ボード");
      expect(buildExportScopeLabel("背景ボード", "ポーズ資料")).toBe("背景ボード - ポーズ資料");
      expect(buildExportScopeLabel("  Main Board  ", "  Selection (3)  ")).toBe(
        "Main Board - Selection (3)"
      );
      expect(buildExportScopeLabel("   ", "Group A")).toBe("Group A");
      expect(buildExportScopeLabel("   ", "")).toBe("moodboard");
    });
  });
});
