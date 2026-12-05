import { getOriginalImageUrl, getThumbnailUrl } from "../lib/thumbUrl";
import type { Board, BoardGroup, BoardItem, BoardNote } from "../types/board";
import { getEffectiveItemRect, getRotatedEffectiveBounds } from "./boardCrop";
import {
  computeGroupBounds,
  computeGroupRenderZIndex,
  getGroupColorStyle,
  GROUP_HEADER_HEIGHT,
  type GroupBounds,
} from "./moodboardGroup";

/**
 * ムードボードを1枚のPNG画像としてエクスポートするためのオプションインターフェース
 *
 * 変更理由: 仕様書§3.2に基づき、ムードボード上のすべての画像（クリッピング・回転・反転・不透明度）と
 * 付箋メモ（背景色・回転・複数行テキスト）、およびグループ枠を1枚の高解像度PNGへレンダリングする設定を受け取るため。
 */
export interface ExportMoodboardOptions {
  /** 対象ムードボード情報 */
  board: Board;
  /** ボード上に配置されている画像アイテム一覧 */
  items: BoardItem[];
  /** ボード上に配置されている付箋メモ一覧 */
  notes: BoardNote[];
  /** ボード上に配置されているグループ一覧（省略可、後方互換維持） */
  groups?: BoardGroup[];
  /** 出力解像度の長辺上限ピクセル（デフォルト: 4096） */
  maxDimension?: number;
  /** 周囲の余白ピクセル（ワールド座標系、デフォルト: 48） */
  padding?: number;
  /** 背景を透過にするか（デフォルト: false = ボード背景色で塗りつぶし） */
  transparentBg?: boolean;
}

/**
 * バウンディングボックス（AABB）および出力スケール計算結果
 */
export interface MoodboardExportLayout {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  padding: number;
  worldW: number;
  worldH: number;
  outScale: number;
  canvasW: number;
  canvasH: number;
}

/**
 * 付箋メモの背景色に対応するテキスト色・枠線色の定義テーブル
 */
const NOTE_STYLE_MAP: Record<string, { text: string; border: string }> = {
  "#fef08a": { text: "#1c1917", border: "#fde047" },
  "#bae6fd": { text: "#0c4a6e", border: "#7dd3fc" },
  "#bbf7d0": { text: "#064e3b", border: "#86efac" },
  "#fbcfe8": { text: "#831843", border: "#f472b6" },
  "#e9d5ff": { text: "#581c87", border: "#c084fc" },
  "#27272a": { text: "#f4f4f5", border: "#3f3f46" },
};

/**
 * 2次元座標を中心点まわりに指定角度（度）だけ回転させるヘルパー関数
 *
 * @param px 対象点のX座標
 * @param py 対象点のY座標
 * @param cx 回転中心のX座標
 * @param cy 回転中心のY座標
 * @param degree 回転角度（度数法）
 * @return 回転後のワールド座標 `{ x, y }`
 */
export function rotatePointAroundCenter(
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
 * グループ単位エクスポート要素抽出関数の入力オプション
 *
 * 変更理由: グループ右クリックメニューやツールバーから特定グループのみを単一PNGとして出力／外部アプリ送信する際、
 * グループ枠の有無やグループ枠内に中心が入る重なりメモの同梱可否を一貫したルールで制御するため。
 */
export interface CollectGroupExportElementsOptions {
  /** 抽出対象のグループ */
  group: BoardGroup;
  /** ボード上の全画像アイテム一覧 */
  items: BoardItem[];
  /** ボード上の全付箋メモ一覧 */
  notes: BoardNote[];
  /** 出力結果にグループ枠自体を含めるか（デフォルト: true） */
  includeGroupFrame?: boolean;
  /** グループ枠内に中心点が含まれる重なりメモを含めるか（デフォルト: true） */
  includeOverlappingNotes?: boolean;
}

/**
 * グループ単位エクスポート要素抽出結果
 */
export interface CollectedGroupExportElements {
  /** 対象グループに所属する画像アイテム配列 */
  items: BoardItem[];
  /** グループ枠に重なる付箋メモ配列（includeOverlappingNotes=false の場合は空配列） */
  notes: BoardNote[];
  /** 対象グループ配列（includeGroupFrame=true かつメンバー存在時は [group]、それ以外は空配列） */
  groups: BoardGroup[];
  /** オプション設定に関わらず検出されたグループ枠内重なりメモの総数 */
  overlappingNoteCount: number;
}

/**
 * 指定グループに所属するアイテム、グループ枠、およびグループ枠内に中心点が入る重なりメモを抽出する
 *
 * 変更理由: グループ枠内に配置した付箋メモをグループ書き出し時にも取りこぼさず同梱し、
 * さらに UI 上で「重なりメモを含める ({count})」の件数表示と切り替えを正確に同期させるため。
 *
 * @param options 抽出対象グループ・全アイテム・全メモ・同梱オプション
 * @return 抽出されたアイテム・メモ・グループ配列および重なりメモ件数
 */
export function collectGroupExportElements(
  options: CollectGroupExportElementsOptions
): CollectedGroupExportElements {
  const {
    group,
    items,
    notes,
    includeGroupFrame = true,
    includeOverlappingNotes = true,
  } = options;

  const members = items.filter((item) => item.groupId === group.id);
  const bounds = computeGroupBounds(group, members);

  if (!bounds) {
    return {
      items: members,
      notes: [],
      groups: [],
      overlappingNoteCount: 0,
    };
  }

  const minX = bounds.x;
  const maxX = bounds.x + bounds.width;
  const minY = bounds.y;
  const maxY = bounds.y + bounds.height;

  const overlappingNotes = notes.filter((note) => {
    const safeWidth = Number.isFinite(note.width) ? note.width : 0;
    const safeHeight = Number.isFinite(note.height) ? note.height : 0;
    const safeScale = Number.isFinite(note.scale) ? note.scale : 1;
    const centerX = note.x + (safeWidth * safeScale) / 2;
    const centerY = note.y + (safeHeight * safeScale) / 2;
    return centerX >= minX && centerX <= maxX && centerY >= minY && centerY <= maxY;
  });

  return {
    items: members,
    notes: includeOverlappingNotes ? overlappingNotes : [],
    groups: includeGroupFrame ? [group] : [],
    overlappingNoteCount: overlappingNotes.length,
  };
}

/**
 * ボード名と任意の出力スコープ名（グループ名や選択範囲名など）から表示・ファイル名向けのスコープラベルを生成する
 *
 * 変更理由: ボード全体・グループ単位・選択範囲単位の書き出し時において、
 * トースト通知および一時ファイル名・デフォルト保存名の命名規則を一貫させるため。
 *
 * @param boardName ムードボード名
 * @param scopeName グループ名または選択範囲ラベル（省略・空文字可）
 * @return 整形済みのスコープラベル文字列
 */
export function buildExportScopeLabel(boardName: string, scopeName?: string | null): string {
  const trimmedBoard = boardName.trim();
  const trimmedScope = scopeName?.trim() ?? "";

  if (trimmedBoard && trimmedScope) {
    return `${trimmedBoard} - ${trimmedScope}`;
  }
  if (trimmedBoard) {
    return trimmedBoard;
  }
  if (trimmedScope) {
    return trimmedScope;
  }
  return "moodboard";
}

/**
 * ムードボード上の全アイテム・メモ・グループ枠から全体バウンディングボックス（AABB）と出力スケールを算出する
 *
 * 変更理由: 仕様書§3.2.2に基づき、クリッピング領域・回転・グループ枠のパディングおよびヘッダーを考慮した
 * 正確な外接矩形と、長辺上限（デフォルト4096px）にクランプした出力スケールを計算・単体テスト可能にするため。
 *
 * @param options エクスポート設定オプション
 * @return 算出されたバウンディングボックスとキャンバス出力サイズ情報
 * @throws アイテムとメモがともに0件の場合にエラーを送出
 */
export function calculateMoodboardExportLayout(
  options: Pick<ExportMoodboardOptions, "items" | "notes" | "groups" | "maxDimension" | "padding">
): MoodboardExportLayout {
  const { items, notes, groups = [] } = options;
  if (items.length === 0 && notes.length === 0) {
    throw new Error("エクスポート対象のアイテムまたはメモが存在しません。");
  }

  const padding = options.padding ?? 48;
  const maxDimension = options.maxDimension ?? 4096;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  // 1. 各 BoardItem のクリッピング後有効矩形をクロップ中心まわりに回転させたAABBで更新
  // 変更理由: キャンバスUIと同じくクロップ領域中心を回転軸とすることで出力余白・見切れを完全に一致させるため
  for (const item of items) {
    const bounds = getRotatedEffectiveBounds(item);
    if (bounds.minX < minX) minX = bounds.minX;
    if (bounds.minY < minY) minY = bounds.minY;
    if (bounds.maxX > maxX) maxX = bounds.maxX;
    if (bounds.maxY > maxY) maxY = bounds.maxY;
  }

  // 2. 各 BoardNote の4頂点を回転させてAABBを更新
  for (const note of notes) {
    const w = note.width * note.scale;
    const h = note.height * note.scale;
    const cx = note.x + w / 2;
    const cy = note.y + h / 2;

    const corners = [
      { x: note.x, y: note.y },
      { x: note.x + w, y: note.y },
      { x: note.x + w, y: note.y + h },
      { x: note.x, y: note.y + h },
    ];

    for (const c of corners) {
      const rotated = rotatePointAroundCenter(c.x, c.y, cx, cy, note.rotation || 0);
      if (rotated.x < minX) minX = rotated.x;
      if (rotated.y < minY) minY = rotated.y;
      if (rotated.x > maxX) maxX = rotated.x;
      if (rotated.y > maxY) maxY = rotated.y;
    }
  }

  // 3. 各グループ枠の外接矩形（余白・ヘッダー込み）でAABBを拡張
  // 変更理由: グループ枠は所属画像より外側に張り出しているため、見切れなく1枚画像へ収めるため
  for (const group of groups) {
    const members = items.filter((it) => it.groupId === group.id);
    const bounds = computeGroupBounds(group, members);
    if (bounds) {
      if (bounds.minX < minX) minX = bounds.minX;
      if (bounds.minY < minY) minY = bounds.minY;
      if (bounds.maxX > maxX) maxX = bounds.maxX;
      if (bounds.maxY > maxY) maxY = bounds.maxY;
    }
  }

  const worldW = Math.max(1, maxX - minX + padding * 2);
  const worldH = Math.max(1, maxY - minY + padding * 2);

  const baseScale = 2.0;
  const maxWorldSide = Math.max(worldW, worldH);
  const outScale =
    Math.max(worldW * baseScale, worldH * baseScale) > maxDimension
      ? maxDimension / maxWorldSide
      : baseScale;

  const canvasW = Math.max(1, Math.round(worldW * outScale));
  const canvasH = Math.max(1, Math.round(worldH * outScale));

  return {
    minX,
    minY,
    maxX,
    maxY,
    padding,
    worldW,
    worldH,
    outScale,
    canvasW,
    canvasH,
  };
}

/**
 * URLからHTMLImageElementを非同期ロードする内部ヘルパー
 *
 * @param url 画像URL
 * @return ロード完了したHTMLImageElement
 */
function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = url;
  });
}

/**
 * 画像IDとリビジョンから原寸画像をロードし、失敗時はサムネイルへフォールバックする
 *
 * @param imageId 画像レコードID
 * @param rev キャッシュバスター用リビジョン
 * @return ロード完了したHTMLImageElement
 */
async function loadBoardItemImage(imageId: number, rev: number): Promise<HTMLImageElement> {
  const originalUrl = getOriginalImageUrl(imageId, rev);
  try {
    return await loadImageElement(originalUrl);
  } catch {
    const thumbUrl = getThumbnailUrl(imageId, rev);
    return await loadImageElement(thumbUrl);
  }
}

/**
 * Canvas 2Dコンテキスト上に角丸矩形パスを作成する内部ヘルパー
 *
 * @param ctx CanvasRenderingContext2D
 * @param x 左上X座標
 * @param y 左上Y座標
 * @param w 幅
 * @param h 高さ
 * @param r 角丸半径
 */
function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * テキストを指定された最大幅（maxWidth）に収まるよう改行および文字単位で折り返し分割する
 *
 * @param ctx CanvasRenderingContext2D
 * @param text 元テキスト
 * @param maxWidth 1行の最大幅（ピクセル）
 * @return 折り返し後の行配列
 */
export function wrapCanvasTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  if (!text) return [];
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      lines.push("");
      continue;
    }
    let currentLine = "";
    for (const ch of Array.from(para)) {
      const testLine = currentLine + ch;
      const metrics = ctx.measureText(testLine);
      if (metrics.width > maxWidth && currentLine.length > 0) {
        lines.push(currentLine);
        currentLine = ch;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine.length > 0) {
      lines.push(currentLine);
    }
  }

  return lines;
}

/**
 * ムードボード上のすべての画像アイテム・付箋メモ・グループ枠を `zIndex` 昇順でオフスクリーンCanvasへ統合描画し、
 * PNGバイナリ（`Uint8Array`）として出力する
 *
 * 変更理由: 仕様書§3.2に基づき、クリッピング・回転・反転・不透明度・付箋メモ・低彩度グループ枠の
 * 見た目を維持したまま1枚の資料シート画像としてクリップボードコピー・ファイル保存・ドローソフト連携を行うため。
 *
 * @param options エクスポート設定オプション
 * @return PNG画像のバイト列（`Uint8Array`）
 */
export async function renderMoodboardToPngBytes(
  options: ExportMoodboardOptions
): Promise<Uint8Array> {
  const layout = calculateMoodboardExportLayout(options);
  const { board, items, notes, groups = [], transparentBg = false } = options;

  const canvas = document.createElement("canvas");
  canvas.width = layout.canvasW;
  canvas.height = layout.canvasH;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D コンテキストの初期化に失敗しました。");
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  // 1. 背景塗りつぶし（透過OFF時）
  if (!transparentBg) {
    ctx.fillStyle = board.backgroundColor || "#1a1a20";
    ctx.fillRect(0, 0, layout.canvasW, layout.canvasH);
  }

  // 2. ワールド座標系へのスケール・平行移動変換
  ctx.save();
  ctx.scale(layout.outScale, layout.outScale);
  ctx.translate(-layout.minX + layout.padding, -layout.minY + layout.padding);

  // 3. グループ枠・画像アイテム・メモを zIndex 昇順で統合ソート（同Z時は group -> item -> note）
  type RenderEntry =
    | { kind: "group"; zIndex: number; id: number; data: BoardGroup; bounds: GroupBounds }
    | { kind: "item"; zIndex: number; id: number; data: BoardItem }
    | { kind: "note"; zIndex: number; id: number; data: BoardNote };

  const groupEntries: RenderEntry[] = [];
  for (const group of groups) {
    const members = items.filter((it) => it.groupId === group.id);
    const bounds = computeGroupBounds(group, members);
    if (!bounds) continue;
    groupEntries.push({
      kind: "group",
      zIndex: computeGroupRenderZIndex(group, members),
      id: group.id,
      data: group,
      bounds,
    });
  }

  const kindOrder: Record<RenderEntry["kind"], number> = {
    group: 0,
    item: 1,
    note: 2,
  };

  const entries: RenderEntry[] = [
    ...groupEntries,
    ...items.map((item) => ({ kind: "item" as const, zIndex: item.zIndex, id: item.id, data: item })),
    ...notes.map((note) => ({ kind: "note" as const, zIndex: note.zIndex, id: note.id, data: note })),
  ].sort((a, b) => {
    if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex;
    if (a.kind !== b.kind) return kindOrder[a.kind] - kindOrder[b.kind];
    return a.id - b.id;
  });

  // 4. 各要素を順番に描画
  for (const entry of entries) {
    if (entry.kind === "group") {
      const group = entry.data;
      const bounds = entry.bounds;
      const colorStyle = getGroupColorStyle(group.color);

      ctx.save();
      ctx.globalAlpha = 1;

      // 低彩度・半透明の角丸背景と枠線を描画
      traceRoundedRect(ctx, bounds.x, bounds.y, bounds.width, bounds.height, 12);
      ctx.fillStyle = colorStyle.fill;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = colorStyle.border;
      ctx.stroke();

      // ヘッダー帯とタイトルを角丸枠内にクリップして描画
      ctx.clip();
      ctx.fillStyle = colorStyle.headerBg;
      ctx.fillRect(bounds.x, bounds.y, bounds.width, GROUP_HEADER_HEIGHT);

      ctx.beginPath();
      ctx.moveTo(bounds.x, bounds.y + GROUP_HEADER_HEIGHT);
      ctx.lineTo(bounds.x + bounds.width, bounds.y + GROUP_HEADER_HEIGHT);
      ctx.lineWidth = 1;
      ctx.strokeStyle = colorStyle.border;
      ctx.stroke();

      const title = group.name?.trim() || "Group";
      ctx.fillStyle = colorStyle.headerText;
      ctx.textBaseline = "middle";
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText(
        title,
        bounds.x + 12,
        bounds.y + GROUP_HEADER_HEIGHT / 2,
        Math.max(16, bounds.width - 24)
      );

      ctx.restore();
    } else if (entry.kind === "item") {
      const item = entry.data;
      const eff = getEffectiveItemRect(item);
      if (eff.fullWidth <= 0 || eff.fullHeight <= 0 || eff.width <= 0 || eff.height <= 0) {
        continue;
      }

      let img: HTMLImageElement;
      try {
        img = await loadBoardItemImage(item.imageId, item.rev);
      } catch {
        // 画像がロード不能な場合は枠のみスキップして全体出力を止めない
        continue;
      }

      // 変更理由: クロップ領域中心（eff.centerX, eff.centerY）を回転軸とし、
      // 切り抜き後に可視領域そのものをその場で反転するキャンバスUIの見た目と完全一致させるため
      ctx.save();
      ctx.translate(eff.centerX, eff.centerY);
      ctx.rotate(((item.rotation || 0) * Math.PI) / 180);

      const halfW = eff.width / 2;
      const halfH = eff.height / 2;

      // 非破壊クリッピング領域の適用（クロップ中心基準のタイト枠）
      ctx.beginPath();
      ctx.rect(-halfW, -halfH, eff.width, eff.height);
      ctx.clip();

      // 反転（可視領域をその場で反転）と不透明度の適用
      ctx.scale(item.flipH ? -1 : 1, item.flipV ? -1 : 1);
      ctx.globalAlpha = Number.isFinite(item.opacity) ? item.opacity : 1;

      // object-cover 相当の中央トリミング描画（フル画像サイズ基準）
      const natW = img.naturalWidth || img.width || eff.fullWidth;
      const natH = img.naturalHeight || img.height || eff.fullHeight;
      const imgAspect = natW / Math.max(1, natH);
      const boxAspect = eff.fullWidth / Math.max(1, eff.fullHeight);

      let sx = 0;
      let sy = 0;
      let sw = natW;
      let sh = natH;

      if (imgAspect > boxAspect) {
        sw = natH * boxAspect;
        sx = (natW - sw) / 2;
      } else if (imgAspect < boxAspect) {
        sh = natW / boxAspect;
        sy = (natH - sh) / 2;
      }

      ctx.drawImage(
        img,
        sx,
        sy,
        sw,
        sh,
        -halfW - eff.crop.x * eff.fullWidth,
        -halfH - eff.crop.y * eff.fullHeight,
        eff.fullWidth,
        eff.fullHeight
      );
      ctx.restore();
    } else {
      const note = entry.data;
      const displayW = note.width * note.scale;
      const displayH = note.height * note.scale;
      if (displayW <= 0 || displayH <= 0) continue;

      const bgColor = note.color || "#fef08a";
      const styleInfo = NOTE_STYLE_MAP[bgColor.toLowerCase()] || {
        text: "#1c1917",
        border: "rgba(0, 0, 0, 0.12)",
      };

      ctx.save();
      ctx.translate(note.x + displayW / 2, note.y + displayH / 2);
      ctx.rotate(((note.rotation || 0) * Math.PI) / 180);

      const halfW = displayW / 2;
      const halfH = displayH / 2;

      // 付箋の角丸背景と薄い枠線
      traceRoundedRect(ctx, -halfW, -halfH, displayW, displayH, 12);
      ctx.fillStyle = bgColor;
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = styleInfo.border;
      ctx.stroke();

      // 内部領域のクリップ（長文が枠外へはみ出さないようにする）
      ctx.clip();

      // 本文の折り返し描画（表題ヘッダーは廃止し、メモ領域全体を本文表示に活用）
      const padX = 12;
      ctx.fillStyle = styleInfo.text;
      ctx.textBaseline = "top";
      ctx.globalAlpha = 1;
      const fontSize = Math.max(10, (note.fontSize || 14) * note.scale);
      ctx.font = `400 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      const maxTextWidth = Math.max(16, displayW - 24);
      const lines = wrapCanvasTextLines(ctx, note.text || "", maxTextWidth);
      const lineHeight = fontSize * 1.45;
      let cursorY = -halfH + 12;

      for (const line of lines) {
        if (cursorY + fontSize > halfH - 8) break;
        ctx.fillText(line, -halfW + padX, cursorY);
        cursorY += lineHeight;
      }

      ctx.restore();
    }
  }

  ctx.restore();

  // 5. PNG Blob の生成と Uint8Array への変換
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) {
        resolve(b);
      } else {
        reject(new Error("PNG画像のエンコードに失敗しました。"));
      }
    }, "image/png");
  });

  const arrayBuffer = await blob.arrayBuffer();
  return new Uint8Array(arrayBuffer);
}
