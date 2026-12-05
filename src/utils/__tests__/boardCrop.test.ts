import { describe, expect, it } from "vitest";
import type { BoardItem } from "../../types/board";
import {
  CROP_EPSILON,
  MIN_EFFECTIVE_WIDTH_PX,
  ROTATION_EPSILON,
  computeCropUpdateWithPositionCompensation,
  computeResizedItemTransform,
  getEffectiveItemRect,
  getRotatedEffectiveBounds,
  getVisualCropRect,
  hasEffectiveImageTransform,
  isCropActive,
  isRotationActive,
  normalizeCropRect,
  normalizeRotationDegrees,
  screenPointToVisualNormalized,
  visualCropToSourceCrop,
} from "../boardCrop";

/**
 * テスト用の BoardItem ダミー生成ヘルパー
 */
function createItem(overrides: Partial<BoardItem> = {}): BoardItem {
  return {
    id: 1,
    boardId: 1,
    imageId: 100,
    x: 100,
    y: 50,
    width: 400,
    height: 300,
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
 * 2次元点を指定中心のまわりに回転させるテスト用補助関数
 */
function rotatePoint(
  px: number,
  py: number,
  cx: number,
  cy: number,
  deg: number
): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

/**
 * 可視全体画像上の正規化座標 (visU, visV) が現在キャンバス上のどのワールド座標に描画されているかを求める補助関数
 *
 * 変更理由: 再クリッピング確定／リセット前後で画面上のピクセル位置が不変であることを厳密検証するため。
 */
function visualNormalizedPointToWorld(
  item: BoardItem,
  visU: number,
  visV: number
): { x: number; y: number } {
  const eff = getEffectiveItemRect(item);
  const visCrop = getVisualCropRect(eff.crop, item.flipH, item.flipV);
  const cropModeLeft = eff.x - visCrop.x * eff.fullWidth;
  const cropModeTop = eff.y - visCrop.y * eff.fullHeight;
  const unrotatedX = cropModeLeft + visU * eff.fullWidth;
  const unrotatedY = cropModeTop + visV * eff.fullHeight;
  return rotatePoint(unrotatedX, unrotatedY, eff.centerX, eff.centerY, item.rotation);
}

describe("boardCrop", () => {
  describe("normalizeCropRect", () => {
    it("未クロップ値および有効なクロップ値をそのまま保持すること", () => {
      expect(normalizeCropRect({ cropX: 0, cropY: 0, cropW: 1, cropH: 1 })).toEqual({
        x: 0,
        y: 0,
        w: 1,
        h: 1,
      });
      expect(normalizeCropRect({ cropX: 0.2, cropY: 0.1, cropW: 0.5, cropH: 0.6 })).toEqual({
        x: 0.2,
        y: 0.1,
        w: 0.5,
        h: 0.6,
      });
    });

    it("NaN・非有限値・負数・範囲超過値を安全にフォールバック＆クランプすること", () => {
      expect(
        normalizeCropRect({
          cropX: Number.NaN,
          cropY: -0.5,
          cropW: Number.POSITIVE_INFINITY,
          cropH: -1,
        })
      ).toEqual({
        x: 0,
        y: 0,
        w: 1,
        h: 1,
      });

      const clampedMax = normalizeCropRect({
        cropX: 1.5,
        cropY: 0.8,
        cropW: 0.5,
        cropH: 0.5,
      });
      expect(clampedMax.x).toBeCloseTo(1 - CROP_EPSILON);
      expect(clampedMax.w).toBeCloseTo(CROP_EPSILON);
      expect(clampedMax.y).toBeCloseTo(0.8);
      expect(clampedMax.h).toBeCloseTo(0.2);

      const zeroSize = normalizeCropRect({
        cropX: 0.3,
        cropY: 0.4,
        cropW: 0,
        cropH: 0,
      });
      expect(zeroSize.x).toBeCloseTo(0.3);
      expect(zeroSize.y).toBeCloseTo(0.4);
      expect(zeroSize.w).toBeCloseTo(0.7);
      expect(zeroSize.h).toBeCloseTo(0.6);
    });
  });

  describe("isCropActive / hasEffectiveImageTransform", () => {
    it("未クロップ・微小誤差・null/undefined に対して false を返し、有効クロップに true を返すこと", () => {
      expect(isCropActive(null)).toBe(false);
      expect(isCropActive(undefined)).toBe(false);
      expect(isCropActive({ x: 0, y: 0, w: 1, h: 1 })).toBe(false);
      expect(isCropActive({ x: 0.0005, y: 0.0005, w: 0.9995, h: 0.9995 })).toBe(false);
      expect(isCropActive({ x: 0.002, y: 0, w: 0.998, h: 1 })).toBe(true);
      expect(isCropActive({ x: 0, y: 0.002, w: 1, h: 0.998 })).toBe(true);
      expect(isCropActive({ x: 0, y: 0, w: 0.998, h: 1 })).toBe(true);
      expect(isCropActive({ x: 0, y: 0, w: 1, h: 0.998 })).toBe(true);
    });

    it("hasEffectiveImageTransform がクロップ・水平反転・垂直反転・回転のいずれかで true を返すこと", () => {
      expect(hasEffectiveImageTransform(null)).toBe(false);
      expect(hasEffectiveImageTransform({ crop: { x: 0, y: 0, w: 1, h: 1 }, flipH: false, flipV: false, rotation: 0 })).toBe(false);
      expect(hasEffectiveImageTransform({ crop: { x: 0.1, y: 0, w: 0.9, h: 1 } })).toBe(true);
      expect(hasEffectiveImageTransform({ flipH: true })).toBe(true);
      expect(hasEffectiveImageTransform({ flipV: true })).toBe(true);
      expect(hasEffectiveImageTransform({ crop: { x: 0, y: 0, w: 1, h: 1 }, flipH: true })).toBe(true);
      expect(hasEffectiveImageTransform({ rotation: 45 })).toBe(true);
      expect(hasEffectiveImageTransform({ rotation: -90 })).toBe(true);
      expect(hasEffectiveImageTransform({ rotation: 360 })).toBe(false);
      expect(hasEffectiveImageTransform({ rotation: 0.005 })).toBe(false);
      expect(hasEffectiveImageTransform({ rotation: 359.995 })).toBe(false);
    });
  });

  describe("normalizeRotationDegrees / isRotationActive", () => {
    it("null/undefined/非有限値を 0 にフォールバックすること", () => {
      expect(ROTATION_EPSILON).toBe(0.01);
      expect(normalizeRotationDegrees(null)).toBe(0);
      expect(normalizeRotationDegrees(undefined)).toBe(0);
      expect(normalizeRotationDegrees(Number.NaN)).toBe(0);
      expect(normalizeRotationDegrees(Number.POSITIVE_INFINITY)).toBe(0);
      expect(normalizeRotationDegrees(Number.NEGATIVE_INFINITY)).toBe(0);
    });

    it("任意の角度を [0, 360) へ正規化し、0°/360° の ±ROTATION_EPSILON 以内を 0 とすること", () => {
      expect(normalizeRotationDegrees(0)).toBe(0);
      expect(normalizeRotationDegrees(-0)).toBe(0);
      expect(normalizeRotationDegrees(360)).toBe(0);
      expect(normalizeRotationDegrees(-360)).toBe(0);
      expect(normalizeRotationDegrees(720)).toBe(0);
      expect(normalizeRotationDegrees(0.009)).toBe(0);
      expect(normalizeRotationDegrees(-0.009)).toBe(0);
      expect(normalizeRotationDegrees(359.991)).toBe(0);
      expect(normalizeRotationDegrees(-90)).toBe(270);
      expect(normalizeRotationDegrees(450)).toBe(90);
      expect(normalizeRotationDegrees(45.5)).toBeCloseTo(45.5);
      expect(normalizeRotationDegrees(0.02)).toBeCloseTo(0.02);
    });

    it("isRotationActive が実効的な回転の有無を正しく判定すること", () => {
      expect(isRotationActive(null)).toBe(false);
      expect(isRotationActive(undefined)).toBe(false);
      expect(isRotationActive(0)).toBe(false);
      expect(isRotationActive(360)).toBe(false);
      expect(isRotationActive(0.005)).toBe(false);
      expect(isRotationActive(359.995)).toBe(false);
      expect(isRotationActive(Number.NaN)).toBe(false);
      expect(isRotationActive(0.05)).toBe(true);
      expect(isRotationActive(90)).toBe(true);
      expect(isRotationActive(-45)).toBe(true);
    });
  });

  describe("getEffectiveItemRect", () => {
    it("未クロップおよびクロップ済みアイテムの実効矩形・中心・フルサイズを正しく算出すること", () => {
      const fullItem = createItem({ x: 10, y: 20, width: 200, height: 100, scale: 2 });
      const effFull = getEffectiveItemRect(fullItem);
      expect(effFull.fullWidth).toBe(400);
      expect(effFull.fullHeight).toBe(200);
      expect(effFull.x).toBe(10);
      expect(effFull.y).toBe(20);
      expect(effFull.width).toBe(400);
      expect(effFull.height).toBe(200);
      expect(effFull.centerX).toBe(210);
      expect(effFull.centerY).toBe(120);

      const croppedItem = createItem({
        x: 10,
        y: 20,
        width: 200,
        height: 100,
        scale: 2,
        cropX: 0.25,
        cropY: 0.5,
        cropW: 0.5,
        cropH: 0.25,
      });
      const effCropped = getEffectiveItemRect(croppedItem);
      expect(effCropped.fullWidth).toBe(400);
      expect(effCropped.fullHeight).toBe(200);
      expect(effCropped.x).toBe(110); // 10 + 0.25 * 400
      expect(effCropped.y).toBe(120); // 20 + 0.5 * 200
      expect(effCropped.width).toBe(200); // 0.5 * 400
      expect(effCropped.height).toBe(50); // 0.25 * 200
      expect(effCropped.centerX).toBe(210);
      expect(effCropped.centerY).toBe(145);
    });
  });

  describe("getVisualCropRect / visualCropToSourceCrop", () => {
    it("flipH / flipV の全4通りの組み合わせで見た目座標と元座標の対称変換が一致すること", () => {
      const src = { x: 0.2, y: 0.1, w: 0.3, h: 0.4 };

      expect(getVisualCropRect(src, false, false)).toEqual(src);

      const fh = getVisualCropRect(src, true, false);
      expect(fh.x).toBeCloseTo(0.5);
      expect(fh.y).toBeCloseTo(0.1);
      expect(fh.w).toBeCloseTo(0.3);
      expect(fh.h).toBeCloseTo(0.4);

      const fv = getVisualCropRect(src, false, true);
      expect(fv.x).toBeCloseTo(0.2);
      expect(fv.y).toBeCloseTo(0.5);
      expect(fv.w).toBeCloseTo(0.3);
      expect(fv.h).toBeCloseTo(0.4);

      const fhv = getVisualCropRect(src, true, true);
      expect(fhv.x).toBeCloseTo(0.5);
      expect(fhv.y).toBeCloseTo(0.5);

      for (const flipH of [false, true]) {
        for (const flipV of [false, true]) {
          const vis = getVisualCropRect(src, flipH, flipV);
          const restored = visualCropToSourceCrop(vis, flipH, flipV);
          expect(restored.x).toBeCloseTo(src.x);
          expect(restored.y).toBeCloseTo(src.y);
          expect(restored.w).toBeCloseTo(src.w);
          expect(restored.h).toBeCloseTo(src.h);
        }
      }
    });
  });

  describe("getRotatedEffectiveBounds", () => {
    it("rotation=0/30/90/180 においてクロップ後矩形をクロップ中心まわりに回転させたAABBを求めること", () => {
      // eff: x=100, y=50, width=200, height=100, center=(200, 100)
      const base = createItem({
        x: 0,
        y: 0,
        width: 400,
        height: 200,
        scale: 1,
        cropX: 0.25,
        cropY: 0.25,
        cropW: 0.5,
        cropH: 0.5,
      });

      const b0 = getRotatedEffectiveBounds({ ...base, rotation: 0 });
      expect(b0.minX).toBeCloseTo(100);
      expect(b0.minY).toBeCloseTo(50);
      expect(b0.maxX).toBeCloseTo(300);
      expect(b0.maxY).toBeCloseTo(150);

      // 90度回転: center=(200, 100) 中心に幅100・高さ200になる
      const b90 = getRotatedEffectiveBounds({ ...base, rotation: 90 });
      expect(b90.minX).toBeCloseTo(150);
      expect(b90.maxX).toBeCloseTo(250);
      expect(b90.minY).toBeCloseTo(0);
      expect(b90.maxY).toBeCloseTo(200);

      // 180度回転: 元のAABBと同一
      const b180 = getRotatedEffectiveBounds({ ...base, rotation: 180 });
      expect(b180.minX).toBeCloseTo(100);
      expect(b180.maxX).toBeCloseTo(300);
      expect(b180.minY).toBeCloseTo(50);
      expect(b180.maxY).toBeCloseTo(150);

      // 30度回転: 半幅100, 半高50
      const rad = (30 * Math.PI) / 180;
      const expectedHalfW = 100 * Math.cos(rad) + 50 * Math.sin(rad);
      const expectedHalfH = 100 * Math.sin(rad) + 50 * Math.cos(rad);
      const b30 = getRotatedEffectiveBounds({ ...base, rotation: 30 });
      expect(b30.minX).toBeCloseTo(200 - expectedHalfW);
      expect(b30.maxX).toBeCloseTo(200 + expectedHalfW);
      expect(b30.minY).toBeCloseTo(100 - expectedHalfH);
      expect(b30.maxY).toBeCloseTo(100 + expectedHalfH);
    });
  });

  describe("computeCropUpdateWithPositionCompensation", () => {
    it("任意の回転・反転状態で再クリッピング確定およびリセットしても画面上の画像ピクセル位置が不変であること", () => {
      const rotations = [0, 30, 90, 180];
      const flips: Array<[boolean, boolean]> = [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ];

      for (const rotation of rotations) {
        for (const [flipH, flipV] of flips) {
          const item = createItem({
            x: 120,
            y: 80,
            width: 300,
            height: 200,
            scale: 1.5,
            rotation,
            flipH,
            flipV,
            cropX: 0.2,
            cropY: 0.15,
            cropW: 0.5,
            cropH: 0.6,
          });

          // 1. 新しい範囲へ再クリッピング確定
          const nextVis = { x: 0.1, y: 0.2, w: 0.6, h: 0.5 };
          const updatePatch = computeCropUpdateWithPositionCompensation(item, nextVis);
          const updatedItem: BoardItem = { ...item, ...updatePatch };

          // 画面上の同じ元画像ピクセル点（例: 可視全体画像上の (0.35, 0.45) と (0.8, 0.7)）が同じワールド座標に留まることを検証
          for (const sample of [
            { u: 0.35, v: 0.45 },
            { u: 0.8, v: 0.7 },
          ]) {
            const beforePt = visualNormalizedPointToWorld(item, sample.u, sample.v);
            const afterPt = visualNormalizedPointToWorld(updatedItem, sample.u, sample.v);
            expect(afterPt.x).toBeCloseTo(beforePt.x, 6);
            expect(afterPt.y).toBeCloseTo(beforePt.y, 6);
          }

          // 2. クリッピングリセット ({ x: 0, y: 0, w: 1, h: 1 })
          const resetPatch = computeCropUpdateWithPositionCompensation(updatedItem, {
            x: 0,
            y: 0,
            w: 1,
            h: 1,
          });
          const resetItem: BoardItem = { ...updatedItem, ...resetPatch };
          expect(resetItem.cropX).toBeCloseTo(0);
          expect(resetItem.cropY).toBeCloseTo(0);
          expect(resetItem.cropW).toBeCloseTo(1);
          expect(resetItem.cropH).toBeCloseTo(1);

          const beforeResetPt = visualNormalizedPointToWorld(updatedItem, 0.4, 0.4);
          const afterResetPt = visualNormalizedPointToWorld(resetItem, 0.4, 0.4);
          expect(afterResetPt.x).toBeCloseTo(beforeResetPt.x, 6);
          expect(afterResetPt.y).toBeCloseTo(beforeResetPt.y, 6);
        }
      }
    });
  });

  describe("computeResizedItemTransform", () => {
    it("回転・クロップ済みアイテムを拡縮してもクロップ枠左上角のワールド座標が固定されること", () => {
      const rotations = [0, 30, 90, 180];

      for (const rotation of rotations) {
        const startItem = createItem({
          x: 50,
          y: 70,
          width: 400,
          height: 200,
          scale: 1,
          rotation,
          cropX: 0.25,
          cropY: 0.2,
          cropW: 0.5,
          cropH: 0.6,
        });

        const startEff = getEffectiveItemRect(startItem);
        const startTopLeftWorld = rotatePoint(
          startEff.x,
          startEff.y,
          startEff.centerX,
          startEff.centerY,
          rotation
        );

        const nextTransform = computeResizedItemTransform(startItem, 80, 40);
        const resizedItem: BoardItem = { ...startItem, ...nextTransform };
        const nextEff = getEffectiveItemRect(resizedItem);
        const nextTopLeftWorld = rotatePoint(
          nextEff.x,
          nextEff.y,
          nextEff.centerX,
          nextEff.centerY,
          rotation
        );

        expect(nextTopLeftWorld.x).toBeCloseTo(startTopLeftWorld.x, 6);
        expect(nextTopLeftWorld.y).toBeCloseTo(startTopLeftWorld.y, 6);
        expect(nextEff.width).toBeGreaterThanOrEqual(MIN_EFFECTIVE_WIDTH_PX);
      }
    });

    it("縮小時に実効幅が MIN_EFFECTIVE_WIDTH_PX 未満にならないようクランプされること", () => {
      const startItem = createItem({
        width: 200,
        height: 100,
        scale: 1,
        cropX: 0.2,
        cropY: 0,
        cropW: 0.5,
        cropH: 1,
      });

      const nextTransform = computeResizedItemTransform(startItem, -500, 0);
      const resizedEff = getEffectiveItemRect({ ...startItem, ...nextTransform });
      expect(resizedEff.width).toBeCloseTo(MIN_EFFECTIVE_WIDTH_PX);
    });
  });

  describe("screenPointToVisualNormalized", () => {
    it("ズーム・パン・回転・反転状態でのスクリーン座標を可視画像上の正規化座標へ正確に逆変換すること", () => {
      const containerLeft = 100;
      const containerTop = 40;
      const pan = { x: 250, y: -60 };
      const zoom = 1.5;

      const rotations = [0, 30, 90, 180];
      const flips: Array<[boolean, boolean]> = [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ];

      for (const rotation of rotations) {
        for (const [flipH, flipV] of flips) {
          const item = createItem({
            x: 200,
            y: 120,
            width: 320,
            height: 240,
            scale: 1.25,
            rotation,
            flipH,
            flipV,
            cropX: 0.1,
            cropY: 0.2,
            cropW: 0.6,
            cropH: 0.5,
          });

          const targetU = 0.72;
          const targetV = 0.34;
          const worldPt = visualNormalizedPointToWorld(item, targetU, targetV);
          const clientX = containerLeft + pan.x + worldPt.x * zoom;
          const clientY = containerTop + pan.y + worldPt.y * zoom;

          const converted = screenPointToVisualNormalized({
            clientX,
            clientY,
            containerLeft,
            containerTop,
            pan,
            zoom,
            item,
          });

          expect(converted.x).toBeCloseTo(targetU, 6);
          expect(converted.y).toBeCloseTo(targetV, 6);
        }
      }
    });

    it("画像範囲外のスクリーン座標は [0, 1] に安全クランプされること", () => {
      const item = createItem({ x: 0, y: 0, width: 200, height: 100, scale: 1 });
      const pt = screenPointToVisualNormalized({
        clientX: 10000,
        clientY: -5000,
        containerLeft: 0,
        containerTop: 0,
        pan: { x: 0, y: 0 },
        zoom: 1,
        item,
      });
      expect(pt).toEqual({ x: 1, y: 0 });
    });
  });
});
