/**
 * ビューポート四辺のセーフエリア余白 (px)
 *
 * 変更理由: モバイル端末のノッチ・ナビゲーションバー領域（CSS変数 `--sat` / `--sar` / `--sab` / `--sal`）を
 * フローティングメニューの配置クランプ計算に反映し、システムバーへの重なりを防止するため。
 */
export interface ViewportSafeArea {
  /** 上端のセーフエリア余白 (px) */
  top: number;
  /** 右端のセーフエリア余白 (px) */
  right: number;
  /** 下端のセーフエリア余白 (px) */
  bottom: number;
  /** 左端のセーフエリア余白 (px) */
  left: number;
}

/**
 * フローティングメニュー配置計算への入力パラメータ
 *
 * 変更理由: 画面サイズ・セーフエリア・メニュー実寸・サブメニュー幅を一元的に渡し、
 * コンテキストメニューやムードボードメニューの画面外はみ出しを統一ロジックで抑止するため。
 */
export interface FloatingMenuPositionInput {
  /** 表示起点となるX座標 (px) */
  anchorX: number;
  /** 表示起点となるY座標 (px) */
  anchorY: number;
  /** メニュー本体の計測幅 (px) */
  menuWidth: number;
  /** メニュー本体の計測高さ (px) */
  menuHeight: number;
  /** ビューポート全体の幅 (px) */
  viewportWidth: number;
  /** ビューポート全体の高さ (px) */
  viewportHeight: number;
  /** 四辺のセーフエリア余白（省略時は各辺 0） */
  safeArea?: Partial<ViewportSafeArea>;
  /** 画面端からの最小余白 (px、既定 12) */
  padding?: number;
  /** サブメニューの想定幅 (px、既定 200) */
  submenuWidth?: number;
  /** コンパクト（モバイル）表示モードかどうか */
  isCompact?: boolean;
}

/**
 * フローティングメニュー配置計算の出力結果
 *
 * 変更理由: 座標クランプ結果に加えて最大許可寸法・スクロール要否・サブメニュー展開方向を返し、
 * 小型画面でもすべてのメニュー項目へ確実にアクセス可能にするため。
 */
export interface FloatingMenuPositionResult {
  /** クランプ後の左端X座標 (px) */
  x: number;
  /** クランプ後の上端Y座標 (px) */
  y: number;
  /** メニューに許容される最大幅 (px) */
  maxWidth: number;
  /** メニューに許容される最大高さ (px) */
  maxHeight: number;
  /** メニュー高さが最大許容高さを超えて内部スクロールが必要かどうか */
  needsScroll: boolean;
  /** サブメニューの展開方向（右展開 / 左展開 / インライン展開） */
  submenuPlacement: "right" | "left" | "inline";
}

/**
 * サブメニュー展開方向を判定する対象となる親メニュー行の矩形領域 (px)
 *
 * 変更理由: Portal で `document.body` 直下へ描画される横展開サブメニューが、
 * 親行の `getBoundingClientRect()` を基準に左右・上下の配置と自動反転を算出できるようにするため。
 */
export interface SubmenuAnchorRect {
  /** 親行の左端X座標 (px) */
  left: number;
  /** 親行の右端X座標 (px) */
  right: number;
  /** 親行の上端Y座標 (px) */
  top: number;
  /** 親行の下端Y座標 (px) */
  bottom: number;
}

/**
 * 横展開サブメニュー配置計算への入力パラメータ
 *
 * 変更理由: 親メニューの現在位置に依存せず、ビューポート余白と実測サブメニュー寸法から
 * サブメニュー自身の画面内クランプ・自動左右反転・スクロール要否を算出するため。
 */
export interface SubmenuPositionInput {
  /** 起点となる親メニュー行のビューポート相対矩形 */
  anchorRect: SubmenuAnchorRect;
  /** サブメニュー本体の計測幅 (px) */
  submenuWidth: number;
  /** サブメニュー本体の計測高さ (px) */
  submenuHeight: number;
  /** 優先する横展開方向 */
  preferredPlacement: "right" | "left";
  /** ビューポート全体の幅 (px) */
  viewportWidth: number;
  /** ビューポート全体の高さ (px) */
  viewportHeight: number;
  /** 四辺のセーフエリア余白（省略時は各辺 0） */
  safeArea?: Partial<ViewportSafeArea>;
  /** 画面端からの最小余白 (px、既定 12) */
  padding?: number;
  /** 親行とサブメニュー間の隙間余白 (px、既定 4) */
  gap?: number;
}

/**
 * 横展開サブメニュー配置計算の出力結果
 *
 * 変更理由: Portal 側サブメニューへ適用する `fixed` 座標・最大寸法・スクロール要否・
 * 最終決定された展開方向を一貫した構造で返すため。
 */
export interface SubmenuPositionResult {
  /** クランプ後の左端X座標 (px) */
  x: number;
  /** クランプ後の上端Y座標 (px) */
  y: number;
  /** サブメニューに許容される最大幅 (px) */
  maxWidth: number;
  /** サブメニューに許容される最大高さ (px) */
  maxHeight: number;
  /** サブメニュー高さが最大許容高さを超えて内部スクロールが必要かどうか */
  needsScroll: boolean;
  /** 最終的に決定された横展開方向 */
  placement: "right" | "left";
}

/** 既定の画面端余白 (px) */
const DEFAULT_EDGE_PADDING = 12;

/** 既定のサブメニュー幅 (px) */
const DEFAULT_SUBMENU_WIDTH = 200;

/** 親メニューとサブメニュー間の隙間余白 (px) */
const SUBMENU_GAP = 8;

/** 横展開サブメニューと親行間の既定隙間余白 (px) */
const DEFAULT_SUBMENU_POSITION_GAP = 4;

/** メニューに保証する最小最大幅 (px) */
const MIN_MAX_WIDTH = 160;

/** メニューに保証する最小最大高さ (px) */
const MIN_MAX_HEIGHT = 120;

/**
 * 有限かつ非負の数値へ正規化する内部ヘルパー
 *
 * @param value 判定対象の数値
 * @param fallback 非有限または負数の場合の代替値
 * @return 正規化後の非負数値
 */
function toNonNegativeFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/**
 * 有限数値へ正規化する内部ヘルパー
 *
 * @param value 判定対象の数値
 * @param fallback 非有限の場合の代替値
 * @return 有限数値
 */
function toFinite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * CSSカスタムプロパティからピクセル数値を安全に読み取る内部ヘルパー
 *
 * @param style 計算済みCSSスタイル宣言
 * @param propName CSS変数名（例: `--sat`）
 * @return パースされた非負数値（取得不可時は 0）
 */
function parseCssPxVar(style: CSSStyleDeclaration, propName: string): number {
  const raw = style.getPropertyValue(propName);
  if (!raw) return 0;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * セーフエリアと画面端余白を除いた利用可能ビューポート領域を算出する内部ヘルパー
 *
 * 変更理由: メニュー本体 (`computeFloatingMenuPosition`) と横展開サブメニュー (`computeSubmenuPosition`) で
 * 利用可能領域・最小最大幅/高さの算出ロジックが重複しないように共通化するため。
 *
 * @param viewportWidth ビューポート幅 (px)
 * @param viewportHeight ビューポート高さ (px)
 * @param safeArea 四辺のセーフエリア余白
 * @param padding 画面端からの最小余白 (px)
 * @return 利用可能境界および最大許可寸法
 */
function resolveAvailableViewportBounds(
  viewportWidth: number,
  viewportHeight: number,
  safeArea: Partial<ViewportSafeArea> | undefined,
  padding: number
): {
  availLeft: number;
  availTop: number;
  availRight: number;
  availBottom: number;
  maxWidth: number;
  maxHeight: number;
} {
  const safeTop = toNonNegativeFinite(safeArea?.top, 0);
  const safeRight = toNonNegativeFinite(safeArea?.right, 0);
  const safeBottom = toNonNegativeFinite(safeArea?.bottom, 0);
  const safeLeft = toNonNegativeFinite(safeArea?.left, 0);

  const safeViewportW = toNonNegativeFinite(viewportWidth, 0);
  const safeViewportH = toNonNegativeFinite(viewportHeight, 0);

  const availLeft = safeLeft + padding;
  const availTop = safeTop + padding;
  const availRight = safeViewportW - safeRight - padding;
  const availBottom = safeViewportH - safeBottom - padding;

  const maxWidth = Math.max(MIN_MAX_WIDTH, availRight - availLeft);
  const maxHeight = Math.max(MIN_MAX_HEIGHT, availBottom - availTop);

  return {
    availLeft,
    availTop,
    availRight,
    availBottom,
    maxWidth,
    maxHeight,
  };
}

/**
 * ビューポート寸法とセーフエリアを考慮してフローティングメニューの表示位置と制約を算出する
 *
 * 変更理由: 小型画面・横向きスマホ・ノッチ端末・長大メニューにおいて、
 * メニューやサブメニューが画面外にはみ出して操作不能になる問題を防ぐため。
 *
 * @param input メニュー寸法・アンカー座標・ビューポート情報 {@link FloatingMenuPositionInput}
 * @return クランプ済み座標・最大サイズ・スクロール要否・サブメニュー展開方向 {@link FloatingMenuPositionResult}
 */
export function computeFloatingMenuPosition(
  input: FloatingMenuPositionInput
): FloatingMenuPositionResult {
  const padding = toNonNegativeFinite(input.padding, DEFAULT_EDGE_PADDING);
  const submenuWidth = toNonNegativeFinite(input.submenuWidth, DEFAULT_SUBMENU_WIDTH);
  const isCompact = Boolean(input.isCompact);

  const menuWidth = toNonNegativeFinite(input.menuWidth, 0);
  const menuHeight = toNonNegativeFinite(input.menuHeight, 0);
  const anchorX = toFinite(input.anchorX, 0);
  const anchorY = toFinite(input.anchorY, 0);

  const { availLeft, availTop, availRight, availBottom, maxWidth, maxHeight } =
    resolveAvailableViewportBounds(
      input.viewportWidth,
      input.viewportHeight,
      input.safeArea,
      padding
    );

  const effW = Math.min(menuWidth, maxWidth);
  const effH = Math.min(menuHeight, maxHeight);

  const maxAllowedX = Math.max(availLeft, availRight - effW);
  const maxAllowedY = Math.max(availTop, availBottom - effH);

  const x = Math.max(availLeft, Math.min(maxAllowedX, anchorX));
  const y = Math.max(availTop, Math.min(maxAllowedY, anchorY));
  const needsScroll = menuHeight > maxHeight;

  // サブメニューの展開方向を決定（コンパクト時または左右どちらも空間不足ならインライン展開）
  const requiredSubmenuSpace = submenuWidth + SUBMENU_GAP;
  const rightAvailableSpace = availRight - (x + effW);
  const leftAvailableSpace = x - availLeft;

  let submenuPlacement: "right" | "left" | "inline";
  if (isCompact) {
    submenuPlacement = "inline";
  } else if (rightAvailableSpace >= requiredSubmenuSpace) {
    submenuPlacement = "right";
  } else if (leftAvailableSpace >= requiredSubmenuSpace) {
    submenuPlacement = "left";
  } else {
    submenuPlacement = "inline";
  }

  return {
    x,
    y,
    maxWidth,
    maxHeight,
    needsScroll,
    submenuPlacement,
  };
}

/**
 * 親行矩形と実測サブメニュー寸法から横展開サブメニューの固定表示位置・自動反転・スクロール要否を算出する
 *
 * 変更理由: Portal で `document.body` 直下へ展開するサブメニューが、親メニューの位置・寸法に影響を与えず
 * ビューポートとセーフエリアの範囲内に正確に配置・反転・クランプされるようにするため。
 *
 * @param input 親行矩形・サブメニュー実寸・優先方向・ビューポート情報 {@link SubmenuPositionInput}
 * @return クランプ済み座標・最大サイズ・スクロール要否・確定展開方向 {@link SubmenuPositionResult}
 */
export function computeSubmenuPosition(
  input: SubmenuPositionInput
): SubmenuPositionResult {
  const padding = toNonNegativeFinite(input.padding, DEFAULT_EDGE_PADDING);
  const gap = toNonNegativeFinite(input.gap, DEFAULT_SUBMENU_POSITION_GAP);
  const submenuWidth = toNonNegativeFinite(input.submenuWidth, 0);
  const submenuHeight = toNonNegativeFinite(input.submenuHeight, 0);

  const anchorLeft = toFinite(input.anchorRect.left, 0);
  const anchorRight = toFinite(input.anchorRect.right, 0);
  const anchorTop = toFinite(input.anchorRect.top, 0);

  const { availLeft, availTop, availRight, availBottom, maxWidth, maxHeight } =
    resolveAvailableViewportBounds(
      input.viewportWidth,
      input.viewportHeight,
      input.safeArea,
      padding
    );

  const effW = Math.min(submenuWidth, maxWidth);
  const effH = Math.min(submenuHeight, maxHeight);

  const requiredSpace = effW + gap;
  const rightSpace = availRight - anchorRight;
  const leftSpace = anchorLeft - availLeft;
  const rightFits = rightSpace >= requiredSpace;
  const leftFits = leftSpace >= requiredSpace;

  // 優先方向へ収まらなければ反対側へ自動反転し、両方不足時は利用可能幅が広い側を選択
  let placement: "right" | "left";
  if (input.preferredPlacement === "left") {
    if (leftFits) {
      placement = "left";
    } else if (rightFits) {
      placement = "right";
    } else {
      placement = leftSpace >= rightSpace ? "left" : "right";
    }
  } else {
    if (rightFits) {
      placement = "right";
    } else if (leftFits) {
      placement = "left";
    } else {
      placement = rightSpace >= leftSpace ? "right" : "left";
    }
  }

  const rawX = placement === "right" ? anchorRight + gap : anchorLeft - gap - effW;
  const maxAllowedX = Math.max(availLeft, availRight - effW);
  const x = Math.max(availLeft, Math.min(maxAllowedX, rawX));

  const maxAllowedY = Math.max(availTop, availBottom - effH);
  const y = Math.max(availTop, Math.min(maxAllowedY, anchorTop));
  const needsScroll = submenuHeight > maxHeight;

  return {
    x,
    y,
    maxWidth,
    maxHeight,
    needsScroll,
    placement,
  };
}

/**
 * 現在のビューポート寸法およびCSSセーフエリア変数を安全に取得する
 *
 * 変更理由: モバイル環境でソフトキーボード表示やブラウザUI伸縮時に変化する `visualViewport` と
 * `:root` に定義された `--sat` / `--sar` / `--sab` / `--sal` を優先参照し、
 * SSR や Node テスト環境でも例外を投げずに安全なメトリクスを返すため。
 *
 * @return ビューポート幅・高さおよび四辺のセーフエリア余白
 */
export function readViewportMetrics(): {
  viewportWidth: number;
  viewportHeight: number;
  safeArea: ViewportSafeArea;
} {
  if (typeof window === "undefined") {
    return {
      viewportWidth: 1024,
      viewportHeight: 768,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    };
  }

  const vv = window.visualViewport;
  const viewportWidth =
    vv && Number.isFinite(vv.width) && vv.width > 0
      ? vv.width
      : Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1024;
  const viewportHeight =
    vv && Number.isFinite(vv.height) && vv.height > 0
      ? vv.height
      : Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 768;

  let safeArea: ViewportSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  if (
    typeof document !== "undefined" &&
    document.documentElement &&
    typeof getComputedStyle === "function"
  ) {
    try {
      const style = getComputedStyle(document.documentElement);
      safeArea = {
        top: parseCssPxVar(style, "--sat"),
        right: parseCssPxVar(style, "--sar"),
        bottom: parseCssPxVar(style, "--sab"),
        left: parseCssPxVar(style, "--sal"),
      };
    } catch {
      safeArea = { top: 0, right: 0, bottom: 0, left: 0 };
    }
  }

  return {
    viewportWidth,
    viewportHeight,
    safeArea,
  };
}
