import type { BoardItem } from "../types/board";

/**
 * クリッピングが実質的に適用されているかを判定するための許容誤差
 */
export const CROP_EPSILON = 0.001;

/**
 * 回転角度が実質的に無回転（0°/360°）かを判定するための許容誤差（度）
 *
 * 変更理由: ドラッグ回転操作や浮動小数点演算による 0°/360° 付近の微小誤差で
 * 不要なオンザフライ画像再エンコードが走るのを防ぐため。
 */
export const ROTATION_EPSILON = 0.01;

/**
 * ドラッグによるクリッピング確定を許可する最小正規化サイズ比率
 */
export const MIN_CROP_RATIO = 0.03;

/**
 * リサイズ操作時に保証するクリッピング後実効幅の最小ピクセル数
 */
export const MIN_EFFECTIVE_WIDTH_PX = 40;

/**
 * 正規化された非破壊クリッピング矩形（0.0〜1.0）
 *
 * 変更理由: キャンバス描画、PNGエクスポート、オンザフライ切り抜きコピー／類似検索間で
 * 同一の正規化クリッピング座標型を共有するため。
 */
export interface NormalizedCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * オンザフライ画像変換（切り抜き＋反転＋回転）パラメータ
 *
 * 変更理由: キャンバス上の回転状態もクリップボードコピー・類似検索・外部アプリ連携へ引き継ぐため。
 */
export interface ImageTransformParams {
  /** 正規化されたクリッピング矩形（0.0〜1.0） */
  crop?: NormalizedCropRect | null;
  /** 水平反転フラグ */
  flipH?: boolean;
  /** 垂直反転フラグ */
  flipV?: boolean;
  /** 時計回り回転角度（度数法） */
  rotation?: number;
}

/**
 * クリッピング適用後のタイト枠実効矩形および元画像全体表示サイズ情報
 */
export interface EffectiveItemRect {
  fullWidth: number;
  fullHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  crop: NormalizedCropRect;
}

/**
 * 数値を指定範囲 [min, max] にクランプする内部ヘルパー
 *
 * @param value 対象数値
 * @param min 下限値
 * @param max 上限値
 * @return クランプ後の数値
 */
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * 値が有限数であればそのまま返し、非有限数の場合はフォールバック値を返す内部ヘルパー
 *
 * @param value 判定対象の数値
 * @param fallback 非有限値時の代替値
 * @return 有限数
 */
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 値が正の有限数であればそのまま返し、それ以外はフォールバック値を返す内部ヘルパー
 *
 * @param value 判定対象の数値
 * @param fallback 0以下または非有限値時の代替値
 * @return 正の有限数
 */
function finitePositiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 2次元座標を中心点まわりに指定角度（度）だけ回転させる内部ヘルパー
 *
 * @param px 対象点のX座標
 * @param py 対象点のY座標
 * @param cx 回転中心のX座標
 * @param cy 回転中心のY座標
 * @param degree 回転角度（度数法）
 * @return 回転後の座標 `{ x, y }`
 */
function rotatePoint(
  px: number,
  py: number,
  cx: number,
  cy: number,
  degree: number
): { x: number; y: number } {
  const rad = (degree * Math.PI) / 180;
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
 * 元画像座標系と表示反転座標系の間でクロップ矩形を対称変換する内部ヘルパー
 *
 * 変更理由: 「切り抜かれた可視領域をその場で反転する」設計において、
 * 反転対合変換の重複実装（DRY違反）を避けるため。
 *
 * @param crop 変換元の正規化クリッピング矩形
 * @param flipH 水平反転フラグ
 * @param flipV 垂直反転フラグ
 * @return 反転座標変換後の正規化クリッピング矩形
 */
function mirrorCropRect(
  crop: NormalizedCropRect,
  flipH: boolean,
  flipV: boolean
): NormalizedCropRect {
  const norm = normalizeCropRect({
    cropX: crop.x,
    cropY: crop.y,
    cropW: crop.w,
    cropH: crop.h,
  });
  return {
    x: flipH ? clamp(1 - norm.x - norm.w, 0, 1 - norm.w) : norm.x,
    y: flipV ? clamp(1 - norm.y - norm.h, 0, 1 - norm.h) : norm.y,
    w: norm.w,
    h: norm.h,
  };
}

/**
 * BoardItem のクリッピング値を安全な正規化範囲へクランプする
 *
 * 変更理由: NaN・負数・範囲超過値が保存・入力された場合でも、
 * ゼロ除算や不正な矩形崩壊を防止して常に安全な [0, 1] 矩形を得るため。
 *
 * @param item `cropX`, `cropY`, `cropW`, `cropH` を持つアイテム情報
 * @return 安全クランプされた正規化クリッピング矩形
 */
export function normalizeCropRect(
  item: Pick<BoardItem, "cropX" | "cropY" | "cropW" | "cropH">
): NormalizedCropRect {
  const x = clamp(finiteOr(item.cropX, 0), 0, 1 - CROP_EPSILON);
  const y = clamp(finiteOr(item.cropY, 0), 0, 1 - CROP_EPSILON);
  const w = clamp(finitePositiveOr(item.cropW, 1), CROP_EPSILON, 1 - x);
  const h = clamp(finitePositiveOr(item.cropH, 1), CROP_EPSILON, 1 - y);
  return { x, y, w, h };
}

/**
 * クリッピング矩形が実質的に画像全体（無変更）より狭く切り抜かれているか判定する
 *
 * 変更理由: 浮動小数誤差範囲の微差で不要なオンザフライ画像再エンコードや
 * クリップリセットUI表示が発動するのを防ぐため。
 *
 * @param crop 判定対象のクリッピング矩形
 * @return 実効的な切り抜きが行われていれば true
 */
export function isCropActive(crop?: NormalizedCropRect | null): boolean {
  if (!crop) return false;
  const norm = normalizeCropRect({
    cropX: crop.x,
    cropY: crop.y,
    cropW: crop.w,
    cropH: crop.h,
  });
  return (
    norm.x > CROP_EPSILON ||
    norm.y > CROP_EPSILON ||
    norm.w < 1 - CROP_EPSILON ||
    norm.h < 1 - CROP_EPSILON
  );
}

/**
 * 回転角度（度数法）を [0, 360) の範囲へ正規化し、0°/360° 近傍の微小値を 0 に丸める
 *
 * 変更理由: 負角・360°超え・非有限値・浮動小数誤差を統一的に正規化し、
 * フロントエンドと Rust バックエンド間で「実効的な回転の有無」を一致させるため。
 *
 * @param rotation 入力回転角度（度、null/undefined 可）
 * @return 正規化された回転角度（0 以上 360 未満、無回転時は 0）
 */
export function normalizeRotationDegrees(rotation?: number | null): number {
  if (rotation === null || rotation === undefined || !Number.isFinite(rotation)) {
    return 0;
  }
  let normalized = rotation % 360;
  if (normalized < 0) {
    normalized += 360;
  }
  if (normalized < ROTATION_EPSILON || Math.abs(360 - normalized) < ROTATION_EPSILON) {
    return 0;
  }
  return normalized;
}

/**
 * 回転角度が実質的に無回転（0°）と異なる実効回転かどうかを判定する
 *
 * 変更理由: 微小な回転誤差で不要な画像再エンコードや外部 URL 検索バイパスが起きないよう判定を一元化するため。
 *
 * @param rotation 判定対象の回転角度（度、null/undefined 可）
 * @return 実効的な回転が適用されていれば true
 */
export function isRotationActive(rotation?: number | null): boolean {
  return normalizeRotationDegrees(rotation) !== 0;
}

/**
 * 画像に対して視覚的変換（実効的なクロップ、左右反転、上下反転、回転のいずれか）が適用されているか判定する
 *
 * 変更理由: 変換が存在する場合に外部公開URL直リンクをバイパスし、
 * 見かけ通りの切り抜き＋反転＋回転画像でコピーや類似画像検索・外部アプリ連携を実行するため。
 *
 * @param transform 変換パラメータ
 * @return 視覚的変換が1つでも有効であれば true
 */
export function hasEffectiveImageTransform(
  transform?: ImageTransformParams | null
): boolean {
  return Boolean(
    (transform?.crop && isCropActive(transform.crop)) ||
      transform?.flipH ||
      transform?.flipV ||
      isRotationActive(transform?.rotation)
  );
}

/**
 * アイテムのクリッピング後タイト外枠座標・サイズ・中心および元画像全体サイズを算出する
 *
 * 変更理由: 旧来の clip-path: inset() による透明余白問題を解消し、
 * 選択枠・回転中心・リサイズハンドル・自動整列を実際の可視領域へぴったり合わせるため。
 *
 * @param item 座標・サイズ・スケール・クロップ情報を持つアイテム
 * @return クリッピング後実効矩形と元画像フルサイズ情報
 */
export function getEffectiveItemRect(
  item: Pick<
    BoardItem,
    "x" | "y" | "width" | "height" | "scale" | "cropX" | "cropY" | "cropW" | "cropH"
  >
): EffectiveItemRect {
  const crop = normalizeCropRect(item);
  const safeWidth = Number.isFinite(item.width) && item.width > 0 ? item.width : 0;
  const safeHeight = Number.isFinite(item.height) && item.height > 0 ? item.height : 0;
  const safeScale = Number.isFinite(item.scale) && item.scale >= 0 ? item.scale : 1;

  const fullWidth = safeWidth * safeScale;
  const fullHeight = safeHeight * safeScale;

  const baseX = finiteOr(item.x, 0);
  const baseY = finiteOr(item.y, 0);

  const x = baseX + crop.x * fullWidth;
  const y = baseY + crop.y * fullHeight;
  const width = crop.w * fullWidth;
  const height = crop.h * fullHeight;

  return {
    fullWidth,
    fullHeight,
    x,
    y,
    width,
    height,
    centerX: x + width / 2,
    centerY: y + height / 2,
    crop,
  };
}

/**
 * 未反転元画像基準のクロップ矩形を、現在の反転表示（flipH/flipV）における画面上の見た目の矩形へ変換する
 *
 * 変更理由: 切り抜き後に反転したアイテムを再クリッピング展開した際、
 * 画面上の見た目そのままの方向・位置で既存クロップ枠と全体画像を表示するため。
 *
 * @param crop 未反転元画像基準のクロップ矩形
 * @param flipH 水平反転フラグ
 * @param flipV 垂直反転フラグ
 * @return 画面見た目座標系での正規化クロップ矩形
 */
export function getVisualCropRect(
  crop: NormalizedCropRect,
  flipH: boolean,
  flipV: boolean
): NormalizedCropRect {
  return mirrorCropRect(crop, flipH, flipV);
}

/**
 * 再クリッピングUI上でユーザーが指定した見た目上のクロップ矩形を、未反転元画像基準の矩形へ逆変換する
 *
 * 変更理由: DBへ保存する `cropX/Y/W/H` は常に未反転元画像座標系で統一し、
 * バックエンドの「切り抜き→反転」パイプラインおよび既存データとの一貫性を保つため。
 *
 * @param visualCrop 見た目座標系で指定された正規化クロップ矩形
 * @param flipH 水平反転フラグ
 * @param flipV 垂直反転フラグ
 * @return 未反転元画像基準の正規化クロップ矩形
 */
export function visualCropToSourceCrop(
  visualCrop: NormalizedCropRect,
  flipH: boolean,
  flipV: boolean
): NormalizedCropRect {
  return mirrorCropRect(visualCrop, flipH, flipV);
}

/**
 * アイテムのクリッピング後実効矩形をクロップ中心まわりに回転させた外接バウンディングボックス（AABB）を求める
 *
 * 変更理由: Fit All や PNG エクスポート時の余白・レイアウト計算が、
 * キャンバス上の実際の回転・クロップ見た目と完全に一致するようにするため。
 *
 * @param item 座標・サイズ・スケール・回転・クロップ情報を持つアイテム
 * @return 回転後の最小・最大ワールド座標 `{ minX, minY, maxX, maxY }`
 */
export function getRotatedEffectiveBounds(
  item: Pick<
    BoardItem,
    | "x"
    | "y"
    | "width"
    | "height"
    | "scale"
    | "rotation"
    | "cropX"
    | "cropY"
    | "cropW"
    | "cropH"
  >
): { minX: number; minY: number; maxX: number; maxY: number } {
  const eff = getEffectiveItemRect(item);
  const rotation = finiteOr(item.rotation, 0);

  const corners = [
    { x: eff.x, y: eff.y },
    { x: eff.x + eff.width, y: eff.y },
    { x: eff.x + eff.width, y: eff.y + eff.height },
    { x: eff.x, y: eff.y + eff.height },
  ];

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const corner of corners) {
    const rotated = rotatePoint(corner.x, corner.y, eff.centerX, eff.centerY, rotation);
    if (rotated.x < minX) minX = rotated.x;
    if (rotated.y < minY) minY = rotated.y;
    if (rotated.x > maxX) maxX = rotated.x;
    if (rotated.y > maxY) maxY = rotated.y;
  }

  return { minX, minY, maxX, maxY };
}

/**
 * 新しい見た目クロップ枠を確定／リセットする際、回転・反転状態でも画面上の画像位置が不変となるよう `x, y` を補正算出する
 *
 * 変更理由: 通常表示ではクロップ中心まわりに回転しているため、単純に `cropX..H` だけを更新すると
 * 回転中心が移動して画面上の画像の描画位置がジャンプしてしまう問題を解消するため。
 *
 * @param item 更新前のアイテム情報
 * @param nextVisualCrop 画面上の見た目座標系で確定された新しい正規化クロップ矩形
 * @return 位置補正済みの `{ x, y, cropX, cropY, cropW, cropH }`
 */
export function computeCropUpdateWithPositionCompensation(
  item: Pick<
    BoardItem,
    | "x"
    | "y"
    | "width"
    | "height"
    | "scale"
    | "rotation"
    | "flipH"
    | "flipV"
    | "cropX"
    | "cropY"
    | "cropW"
    | "cropH"
  >,
  nextVisualCrop: NormalizedCropRect
): { x: number; y: number; cropX: number; cropY: number; cropW: number; cropH: number } {
  const oldEff = getEffectiveItemRect(item);
  const oldVis = getVisualCropRect(oldEff.crop, item.flipH, item.flipV);

  const safeNextVis = normalizeCropRect({
    cropX: nextVisualCrop.x,
    cropY: nextVisualCrop.y,
    cropW: nextVisualCrop.w,
    cropH: nextVisualCrop.h,
  });
  const newCrop = visualCropToSourceCrop(safeNextVis, item.flipH, item.flipV);

  const deltaX =
    (safeNextVis.x + safeNextVis.w / 2 - (oldVis.x + oldVis.w / 2)) * oldEff.fullWidth;
  const deltaY =
    (safeNextVis.y + safeNextVis.h / 2 - (oldVis.y + oldVis.h / 2)) * oldEff.fullHeight;

  const rad = (finiteOr(item.rotation, 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rotDx = deltaX * cos - deltaY * sin;
  const rotDy = deltaX * sin + deltaY * cos;

  const newEffCenterX = oldEff.centerX + rotDx;
  const newEffCenterY = oldEff.centerY + rotDy;

  const newX = newEffCenterX - (newCrop.x + newCrop.w / 2) * oldEff.fullWidth;
  const newY = newEffCenterY - (newCrop.y + newCrop.h / 2) * oldEff.fullHeight;

  return {
    x: newX,
    y: newY,
    cropX: newCrop.x,
    cropY: newCrop.y,
    cropW: newCrop.w,
    cropH: newCrop.h,
  };
}

/**
 * 右下リサイズハンドルのドラッグ量から、クロップ左上角をアンカー固定したまま拡縮後の `x, y, scale` を算出する
 *
 * 変更理由: 回転・クロップされたアイテムを拡縮した際、回転中心（クロップ中心）の移動や
 * クロップオフセットの伸縮によって左上の角が動いてしまう不自然な挙動を防ぐため。
 *
 * @param startItem ドラッグ開始時のアイテムスナップショット
 * @param worldDx ポインターのワールド座標X移動量
 * @param worldDy ポインターのワールド座標Y移動量
 * @return 更新後の位置およびスケール `{ x, y, scale }`
 */
export function computeResizedItemTransform(
  startItem: Pick<
    BoardItem,
    | "x"
    | "y"
    | "width"
    | "height"
    | "scale"
    | "rotation"
    | "cropX"
    | "cropY"
    | "cropW"
    | "cropH"
  >,
  worldDx: number,
  worldDy: number
): { x: number; y: number; scale: number } {
  const startEff = getEffectiveItemRect(startItem);
  const rad = (finiteOr(startItem.rotation, 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const safeWorldDx = finiteOr(worldDx, 0);
  const safeWorldDy = finiteOr(worldDy, 0);
  const localDx = safeWorldDx * cos + safeWorldDy * sin;
  const nextEffW = Math.max(MIN_EFFECTIVE_WIDTH_PX, startEff.width + localDx);

  const safeWidth = Number.isFinite(startItem.width) && startItem.width > 0 ? startItem.width : 0;
  const safeHeight =
    Number.isFinite(startItem.height) && startItem.height > 0 ? startItem.height : 0;
  const safeStartScale =
    Number.isFinite(startItem.scale) && startItem.scale >= 0 ? startItem.scale : 1;

  const denom = safeWidth * startEff.crop.w;
  const nextScale = denom > 0 ? nextEffW / denom : safeStartScale;
  const nextEffH = safeHeight * nextScale * startEff.crop.h;

  // 開始時のクロップ左上角のワールド座標を不変アンカーとして固定
  const tlX = startEff.centerX + (-startEff.width / 2) * cos - (-startEff.height / 2) * sin;
  const tlY = startEff.centerY + (-startEff.width / 2) * sin + (-startEff.height / 2) * cos;

  const nextCenterX = tlX + (nextEffW / 2) * cos - (nextEffH / 2) * sin;
  const nextCenterY = tlY + (nextEffW / 2) * sin + (nextEffH / 2) * cos;

  const nextX = nextCenterX - (startEff.crop.x + startEff.crop.w / 2) * safeWidth * nextScale;
  const nextY = nextCenterY - (startEff.crop.y + startEff.crop.h / 2) * safeHeight * nextScale;

  return {
    x: nextX,
    y: nextY,
    scale: nextScale,
  };
}

/**
 * スクリーンポインター座標を、回転・反転された再クリッピングモード画像上の正規化座標（[0, 1]）へ変換する
 *
 * 変更理由: DOMの getBoundingClientRect() は回転後のAABB（軸平行外接矩形）を返すため、
 * 回転した画像上で直接ドラッグしても矩形が歪んでしまう問題を数学的な逆回転変換で解消するため。
 *
 * @param params 変換に必要なポインター位置・コンテナ位置・カメラ状態・対象アイテム情報
 * @return 可視展開画像上の正規化座標 `{ x, y }`（各軸 [0, 1] クランプ済み）
 */
export function screenPointToVisualNormalized(params: {
  clientX: number;
  clientY: number;
  containerLeft: number;
  containerTop: number;
  pan: { x: number; y: number };
  zoom: number;
  item: Pick<
    BoardItem,
    | "x"
    | "y"
    | "width"
    | "height"
    | "scale"
    | "rotation"
    | "flipH"
    | "flipV"
    | "cropX"
    | "cropY"
    | "cropW"
    | "cropH"
  >;
}): { x: number; y: number } {
  const { clientX, clientY, containerLeft, containerTop, pan, zoom, item } = params;
  const safeZoom = finitePositiveOr(zoom, 1);

  const worldX = (clientX - containerLeft - pan.x) / safeZoom;
  const worldY = (clientY - containerTop - pan.y) / safeZoom;

  const eff = getEffectiveItemRect(item);
  const rotation = finiteOr(item.rotation, 0);
  const { x: ux, y: uy } = rotatePoint(worldX, worldY, eff.centerX, eff.centerY, -rotation);

  const vis = getVisualCropRect(eff.crop, item.flipH, item.flipV);
  const cropModeLeft = eff.x - vis.x * eff.fullWidth;
  const cropModeTop = eff.y - vis.y * eff.fullHeight;

  const relX = eff.fullWidth > 0 ? clamp((ux - cropModeLeft) / eff.fullWidth, 0, 1) : 0;
  const relY = eff.fullHeight > 0 ? clamp((uy - cropModeTop) / eff.fullHeight, 0, 1) : 0;

  return { x: relX, y: relY };
}
