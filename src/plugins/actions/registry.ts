import type { ContextMenuActionPlugin } from "./types";
import type { ImageRecord } from "../../types/generated/ImageRecord";
import type { ImageDetail } from "../../types/generated/ImageDetail";
import {
  DEFAULT_IMAGE_SEARCH_ENGINES,
  type AppSettings,
  type CustomContextMenuItem,
  type ImageSearchEngineConfig,
} from "../../types/settings";
import type { PluginActionDefinition } from "../../types/generated/PluginActionDefinition";
import { backendApi, type SimilarSearchUploadResult } from "../../lib/ipc";
import { getOriginalImageUrl, getThumbnailUrl, isMobileEnvironment } from "../../lib/thumbUrl";
import { selectLocalizedText } from "../../locales";
import { useAppStore } from "../../store";
import { confirmDialog } from "../../utils/dialog";
import { normalizeExternalAppPath } from "../../utils/path";
import {
  ROTATION_EPSILON,
  hasEffectiveImageTransform,
  isCropActive,
  isRotationActive,
  normalizeCropRect,
  normalizeRotationDegrees,
  type ImageTransformParams,
  type NormalizedCropRect,
} from "../../utils/boardCrop";

/**
 * 指定されたプラグインIDまたはアクションIDが有効化パターンリストに合致するか判定する
 *
 * 変更理由: 特定プラグイン名への依存や複雑な正規表現によるヒューリスティック判定を廃止し、
 * 完全一致、ワイルドカード（"*", "prefix*"）、および明示的無効化（"!id"）のみでクリーンに判定するため。
 *
 * @param id 判定対象のプラグインIDまたはアクションID
 * @param enabledPlugins 有効化プラグインパターン配列
 * @returns 有効であれば true
 */
export function isPluginIdEnabled(id: string, enabledPlugins: string[]): boolean {
  if (enabledPlugins.includes(`!${id}`)) {
    return false;
  }

  return enabledPlugins.some((pattern) => {
    if (pattern.startsWith("!")) return false;
    if (pattern === "*" || pattern === id) return true;
    if (pattern.endsWith("*")) {
      const prefix = pattern.slice(0, -1);
      return id.startsWith(prefix);
    }
    return false;
  });
}

/**
 * 画面下部に一時的なトースト通知を表示する共通ヘルパー
 *
 * 変更理由: パスコピー・画像本体コピー・類似検索ガイド通知および
 * 外部アプリ連携等の実行エラー通知で一貫した視覚フィードバックを提供するため。
 *
 * @param message 表示メッセージ
 * @param durationMs 表示ミリ秒（省略時は 2000ms）
 * @param variant 表示種別（"info" | "error"、省略時は "info"）
 */
export function showCopyToast(
  message: string,
  durationMs = 2000,
  variant: "info" | "error" = "info"
): void {
  if (typeof navigator !== "undefined" && navigator.vibrate) {
    try {
      navigator.vibrate(30);
    } catch {}
  }
  if (typeof document !== "undefined") {
    const existing = document.getElementById("imv-copy-toast");
    if (existing) existing.remove();
    const toast = document.createElement("div");
    toast.id = "imv-copy-toast";
    const styleClass =
      variant === "error"
        ? "bg-surface/95 text-red-200 border border-red-500/70 max-w-[90vw] break-all"
        : "bg-surface/95 text-textPrimary border border-accent/60";
    toast.className =
      `fixed bottom-6 left-1/2 -translate-x-1/2 z-[9999] ${styleClass} px-4 py-2 rounded-lg shadow-2xl text-xs font-medium flex items-center gap-2 pointer-events-none transition-all duration-300 animate-in fade-in`;
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      setTimeout(() => toast.remove(), 300);
    }, durationMs);
  }
}

/**
 * ブラウザ標準の Canvas + navigator.clipboard.write を用いて画像をクリップボードにコピーするフォールバック処理
 *
 * 変更理由: バックエンドコピーが失敗した環境でもクリップボードへ画像をコピー可能にするため。
 * 画像読み込みと PNG エンコードの非同期処理中に User Activation（ユーザー操作権限）が消失するのを防ぐため、
 * ClipboardItem へ Promise<Blob> を直接渡す方式を優先し、未対応環境・テストモック向けには同期 Blob へフォールバックする。
 * また、ムードボード上のクロップ・反転・回転状態が指定された場合は可視領域の切り抜き・反転・回転後AABBサイズ描画を適用してエンコードする。
 *
 * @param recordId 画像ID
 * @param recordRev リビジョン
 * @param transform 任意のクロップ・反転・回転パラメータ
 * @return コピーに成功した場合は true、失敗または非対応環境の場合は false
 */
async function copyImageViaBrowserCanvasFallback(
  recordId: number,
  recordRev: number,
  transform?: ImageTransformParams
): Promise<boolean> {
  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== "function" ||
    typeof ClipboardItem === "undefined"
  ) {
    return false;
  }

  const effectiveCrop =
    transform?.crop && isCropActive(transform.crop) ? transform.crop : undefined;
  const flipH = Boolean(transform?.flipH);
  const flipV = Boolean(transform?.flipV);
  const rotationDeg = isRotationActive(transform?.rotation)
    ? normalizeRotationDegrees(transform?.rotation)
    : 0;

  const loadImg = (url: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = (err) => reject(err);
      img.src = url;
    });

  const createPngBlobPromise = async (): Promise<Blob> => {
    let img: HTMLImageElement;
    try {
      img = await loadImg(getOriginalImageUrl(recordId, recordRev));
    } catch {
      img = await loadImg(getThumbnailUrl(recordId, recordRev));
    }

    const natW = img.naturalWidth || img.width || 512;
    const natH = img.naturalHeight || img.height || 512;
    const canvas = document.createElement("canvas");
    const norm = effectiveCrop
      ? normalizeCropRect({
          cropX: effectiveCrop.x,
          cropY: effectiveCrop.y,
          cropW: effectiveCrop.w,
          cropH: effectiveCrop.h,
        })
      : undefined;
    const sx = norm
      ? Math.min(Math.max(0, Math.round(norm.x * natW)), Math.max(0, natW - 1))
      : 0;
    const sy = norm
      ? Math.min(Math.max(0, Math.round(norm.y * natH)), Math.max(0, natH - 1))
      : 0;
    const sw = norm
      ? Math.min(Math.max(1, Math.round(norm.w * natW)), Math.max(1, natW - sx))
      : natW;
    const sh = norm
      ? Math.min(Math.max(1, Math.round(norm.h * natH)), Math.max(1, natH - sy))
      : natH;

    if (rotationDeg === 0) {
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Canvas 2D context is unavailable");
      }

      if (!norm && !flipH && !flipV) {
        ctx.drawImage(img, 0, 0);
      } else {
        if (flipH || flipV) {
          ctx.save();
          ctx.translate(flipH ? canvas.width : 0, flipV ? canvas.height : 0);
          ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        if (flipH || flipV) {
          ctx.restore();
        }
      }
    } else {
      const rad = (rotationDeg * Math.PI) / 180;
      let outW: number;
      let outH: number;
      if (
        Math.abs(rotationDeg - 90) < ROTATION_EPSILON ||
        Math.abs(rotationDeg - 270) < ROTATION_EPSILON
      ) {
        outW = sh;
        outH = sw;
      } else if (Math.abs(rotationDeg - 180) < ROTATION_EPSILON) {
        outW = sw;
        outH = sh;
      } else {
        const cos = Math.abs(Math.cos(rad));
        const sin = Math.abs(Math.sin(rad));
        outW = Math.max(1, Math.ceil(sw * cos + sh * sin));
        outH = Math.max(1, Math.ceil(sw * sin + sh * cos));
      }

      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Canvas 2D context is unavailable");
      }

      ctx.save();
      ctx.translate(outW / 2, outH / 2);
      ctx.rotate(rad);
      if (flipH || flipV) {
        ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      }
      ctx.drawImage(img, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();
    }

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), "image/png")
    );
    if (!blob) {
      throw new Error("Failed to encode canvas image as PNG Blob");
    }
    return blob;
  };

  const blobPromise = createPngBlobPromise();
  // Promise 未対応フォールバック分岐や同期エラー時に未処理 Rejection となるのを抑止する
  blobPromise.catch(() => {});

  try {
    // 非同期完了待ちによる User Activation 消失を防ぐため、ClipboardItem へ Promise<Blob> を直接渡す
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
    return true;
  } catch {
    // ClipboardItem が Promise<Blob> 未対応の環境やテストモック向け同期 Blob フォールバック
    try {
      const blob = await blobPromise;
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * アプリ設定から有効な検索エンジン一覧とデフォルト検索エンジンを解決するヘルパー
 *
 * @param appSettings アプリケーション設定
 * @returns enabledEngines と defaultEngine
 */
export function resolveSearchEngines(appSettings?: AppSettings | null): {
  allEngines: ImageSearchEngineConfig[];
  enabledEngines: ImageSearchEngineConfig[];
  defaultEngine: ImageSearchEngineConfig;
} {
  const allEngines =
    appSettings?.image_search_engines && appSettings.image_search_engines.length > 0
      ? appSettings.image_search_engines
      : DEFAULT_IMAGE_SEARCH_ENGINES;

  const enabledEngines = allEngines.filter((e) => e.enabled);
  const preferredId = appSettings?.default_search_engine_id || "google_lens";

  const defaultEngine =
    enabledEngines.find((e) => e.id === preferredId) ||
    allEngines.find((e) => e.id === preferredId) ||
    enabledEngines[0] ||
    DEFAULT_IMAGE_SEARCH_ENGINES[0];

  return { allEngines, enabledEngines, defaultEngine };
}

/**
 * 検索エンジンから直接フェッチ可能な画像直リンクの拡張子リスト（小文字・ドット付き）
 *
 * 変更理由: 記事ページURL（Pixiv作品ページ・Xポスト等）を直接画像URLと誤認せず、
 * 拡張子ベースで純粋な公開画像直リンクを識別するデータ定義をロジックから分離するため。
 */
const DIRECT_IMAGE_EXTENSIONS: readonly string[] = [
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
  ".avif",
  ".jfif",
];

/**
 * 外部検索エンジンが直接取得できないホスト名一覧（ローカルアドレスおよび Hotlink 制限ドメイン）
 *
 * 変更理由: 外部クローラが到達できないローカルホストや Referer 必須で拒否されるドメインを除外し、
 * ローカル実体画像の自動アップロードルートへ安全に流すため。
 */
const NON_FETCHABLE_IMAGE_HOSTS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "pximg.net",
];

/**
 * クエリパラメータ等で画像形式を識別する既知の画像CDNパターン定義
 */
interface KnownImageCdnPattern {
  /** 対象ホスト名（サブドメインを含むサフィックス一致） */
  hostSuffix: string;
  /** 対象パスの先頭プレフィックス */
  pathPrefix: string;
  /** 画像フォーマットを指定するクエリパラメータ名 */
  formatQueryKey: string;
  /** 画像として扱うフォーマット値一覧（小文字・ドットなし） */
  allowedFormats: readonly string[];
}

/**
 * 拡張子を持たないパスでも画像直リンクとして扱える既知CDNパターンテーブル
 */
const KNOWN_IMAGE_CDN_PATTERNS: readonly KnownImageCdnPattern[] = [
  {
    hostSuffix: "pbs.twimg.com",
    pathPrefix: "/media/",
    formatQueryKey: "format",
    allowedFormats: ["jpg", "jpeg", "png", "webp", "gif"],
  },
];

/**
 * 指定されたURLが検索エンジンから直接取得可能な画像直リンクであるか判定する
 *
 * 変更理由: WebページURL（Pixiv作品ページ、Xポスト、Pinterestピン等）や Hotlink 制限ドメイン
 * （i.pximg.net 等）・ローカルアドレスを `urlTemplate` へ渡すと検索エンジン側で画像取得に失敗するため、
 * 公開画像直リンクのみを `urlTemplate` ルートへ通し、それ以外はローカル実体画像の自動アップロードルートへ誘導するため。
 *
 * @param rawUrl 判定対象のソースURL文字列
 * @return 検索エンジンが直接取得可能な画像URLとみなせる場合は true、それ以外は false
 */
export function isLikelyDirectImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  // IPv6 ホストは URL.hostname で "[::1]" 形式になるため角括弧を外して正規化する
  const normalizedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalizedHost) {
    return false;
  }

  const isNonFetchableHost = NON_FETCHABLE_IMAGE_HOSTS.some(
    (blocked) => normalizedHost === blocked || normalizedHost.endsWith(`.${blocked}`)
  );
  if (isNonFetchableHost) {
    return false;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (DIRECT_IMAGE_EXTENSIONS.some((ext) => lowerPath.endsWith(ext))) {
    return true;
  }

  return KNOWN_IMAGE_CDN_PATTERNS.some((pattern) => {
    const matchesHost =
      normalizedHost === pattern.hostSuffix ||
      normalizedHost.endsWith(`.${pattern.hostSuffix}`);
    if (!matchesHost || !lowerPath.startsWith(pattern.pathPrefix.toLowerCase())) {
      return false;
    }
    const formatValue = parsed.searchParams.get(pattern.formatQueryKey)?.toLowerCase();
    return Boolean(formatValue && pattern.allowedFormats.includes(formatValue));
  });
}

/**
 * 変換パラメータから実際に適用が必要な有効なクロップ・反転・回転情報のみを正規化抽出する
 *
 * 変更理由: クリップボードコピー、類似画像Web検索、外部アプリ連携で共通の有効変換判定ロジックを重複なく扱うため。
 * 回転が 0°（ROTATION_EPSILON 以内）の場合は rotation プロパティ自体を省略し、既存テスト・ペイロードと後方互換を保つ。
 *
 * @param transform 入力変換パラメータ（クロップ・水平反転・垂直反転・回転）
 * @return 有効な変換が存在する場合は正規化済みパラメータ、無変換の場合は undefined
 */
function resolveEffectiveTransform(
  transform?: ImageTransformParams | null
): ImageTransformParams | undefined {
  if (!hasEffectiveImageTransform(transform)) {
    return undefined;
  }
  const effectiveCrop =
    transform?.crop && isCropActive(transform.crop) ? transform.crop : undefined;
  const result: ImageTransformParams = {
    crop: effectiveCrop,
    flipH: Boolean(transform?.flipH),
    flipV: Boolean(transform?.flipV),
  };
  if (isRotationActive(transform?.rotation)) {
    result.rotation = normalizeRotationDegrees(transform?.rotation);
  }
  return result;
}

/**
 * 外部アプリ・プラグイン起動用の有効変換パラメータオブジェクトを生成する内部ヘルパー
 *
 * 変更理由: `action.open_default`、`createCustomActionPlugin`、`createDynamicPluginAction` 間で
 * 「有効な変換（crop / flipH / flipV / rotation）のみを抽出し、無変換時は余分なキーを含めない」処理を共有するため。
 *
 * @param transform 入力変換パラメータ
 * @return 有効な変換パラメータのみを含むオブジェクト（無変換時は undefined）
 */
function buildEffectiveActionTransformPayload(
  transform?: ImageTransformParams | null
): Partial<ImageTransformParams> | undefined {
  const effective = resolveEffectiveTransform(transform);
  if (!effective) {
    return undefined;
  }
  const payload: Partial<ImageTransformParams> = {};
  if (effective.crop) {
    payload.crop = effective.crop;
  }
  if (effective.flipH) {
    payload.flipH = true;
  }
  if (effective.flipV) {
    payload.flipV = true;
  }
  if (effective.rotation !== undefined) {
    payload.rotation = effective.rotation;
  }
  return payload;
}

/**
 * 指定された検索エンジンで類似画像Web検索を実行するヘルパー関数
 *
 * 変更理由: 全プラットフォームでネイティブのシステムクリップボードコピーを優先実行した上で、
 * Web由来画像（sourceUrlあり）のうち検索エンジンから直接取得可能な公開画像URLのみを urlTemplate で検索し、
 * 記事ページURL（Pixiv/X等）・Hotlink制限ドメイン・ローカル画像はバックエンド経由の
 * 一時HTML自動送信フォーム／直接アップロード（または Android ネイティブ共有インテント）を試行、
 * 未対応エンジン・通信失敗時のみ pasteUrl ＋貼り付け案内へフォールバックする統合ルーティングを実現するため。
 * また、ムードボード上でクロップ・反転が適用された画像については urlTemplate による元URL検索をバイパスし、
 * オンザフライで可視領域のみを切り抜き・反転してクリップボード保持およびアップロード検索を行うため。
 *
 * @param recordId 対象画像ID
 * @param recordRev 対象画像リビジョン
 * @param detail 画像詳細情報（未取得時は内部で自動取得）
 * @param engine 使用する検索エンジン設定
 * @param locale 表示言語 ("ja" | "en" | "zh")
 * @param transform 任意のクロップ・反転パラメータ
 * @return 検索連携および必要な通知完了を示す Promise
 */
export async function executeSimilarImageSearch(
  recordId: number,
  recordRev: number,
  detail: ImageDetail | undefined,
  engine: ImageSearchEngineConfig,
  locale: string,
  transform?: ImageTransformParams
): Promise<void> {
  const effectiveTransform = resolveEffectiveTransform(transform);
  const hasVisualTransform = Boolean(effectiveTransform);

  // 1. 全プラットフォームで対象画像本体のOSクリップボードコピーを最優先実行し、失敗時のみ Canvas フォールバック
  try {
    if (effectiveTransform) {
      await backendApi.copyImageToClipboard({
        id: recordId,
        crop: effectiveTransform.crop,
        flipH: effectiveTransform.flipH,
        flipV: effectiveTransform.flipV,
        ...(effectiveTransform.rotation !== undefined
          ? { rotation: effectiveTransform.rotation }
          : {}),
      });
    } else {
      await backendApi.copyImageToClipboard(recordId);
    }
  } catch (err: unknown) {
    console.warn(
      "[SimilarSearch] copyImageToClipboard failed, trying browser canvas fallback:",
      err
    );
    await copyImageViaBrowserCanvasFallback(recordId, recordRev, effectiveTransform);
  }

  // 2. detail が未取得なら取得
  let resolvedDetail = detail;
  if (!resolvedDetail) {
    try {
      resolvedDetail = await backendApi.getImageDetail(recordId);
    } catch {
      // 詳細取得失敗時はローカル画像ルートへフォールバック
    }
  }

  // 3. 無変換かつ sourceUrl が直接取得可能な公開画像URLであり、engine.urlTemplate が存在する場合はURL指定検索を開く
  //    （クロップ・反転・回転適用時は元画像URLでは可視領域と一致しないため urlTemplate 検索をバイパス）
  const rawSourceUrl = resolvedDetail?.sourceUrl?.trim();
  const urlTemplate = engine.urlTemplate?.trim();

  if (!hasVisualTransform && rawSourceUrl && isLikelyDirectImageUrl(rawSourceUrl) && urlTemplate) {
    const targetUrl = urlTemplate.replace("{url}", encodeURIComponent(rawSourceUrl));
    await backendApi.openSourceUrl(targetUrl);
    return;
  }

  // 4. ローカル画像（または記事ページURL・URL検索非対応エンジン・クロップ/反転/回転済み画像）の場合はバックエンド経由の自動検索を試行
  let uploadRes: SimilarSearchUploadResult | null = null;
  try {
    const uploadPayload = effectiveTransform
      ? {
          id: recordId,
          engineId: engine.id,
          pasteUrl: engine.pasteUrl,
          engineName: engine.name,
          locale,
          crop: effectiveTransform.crop,
          flipH: effectiveTransform.flipH,
          flipV: effectiveTransform.flipV,
          ...(effectiveTransform.rotation !== undefined
            ? { rotation: effectiveTransform.rotation }
            : {}),
        }
      : {
          id: recordId,
          engineId: engine.id,
          pasteUrl: engine.pasteUrl,
          engineName: engine.name,
          locale,
        };
    uploadRes = await backendApi.uploadImageForSimilarSearch(uploadPayload);
  } catch (err: unknown) {
    // 通信失敗等の診断情報をコンソールへ出力した上で pasteUrl フォールバックへ進める
    console.error("[SimilarSearch] uploadImageForSimilarSearch failed:", {
      engineId: engine.id,
      error: err,
    });
  }

  const notifySearchOpened = () => {
    showCopyToast(
      selectLocalizedText(locale, {
        en: `🔍 Opened similar image search on ${engine.name}`,
        ja: `🔍 ${engine.name} で類似画像検索を開きました`,
        zh: `🔍 已在 ${engine.name} 中打开相似图片搜索`,
      }),
      3500
    );
  };

  if (uploadRes?.openedViaForm === true) {
    // バックエンドが一時HTML自動送信フォームにより既定ブラウザを起動済みのため openSourceUrl は呼ばない
    notifySearchOpened();
    return;
  }

  if (uploadRes?.resultUrl) {
    await backendApi.openSourceUrl(uploadRes.resultUrl);
    notifySearchOpened();
    return;
  }

  if (uploadRes?.sharedNatively === true) {
    // Android ネイティブ共有インテントが既に起動済みのためブラウザ追加起動は行わない
    return;
  }

  // 5. 上記で開けなかった場合（未対応カスタムエンジンや通信失敗時のフォールバック）は pasteUrl を開き案内トースト表示
  console.warn("[SimilarSearch] Falling back to pasteUrl:", {
    engineId: engine.id,
    method: uploadRes?.method,
    diagnostic: uploadRes?.diagnostic,
  });
  const pasteUrl = engine.pasteUrl?.trim() || "https://www.google.com/?olud";
  await backendApi.openSourceUrl(pasteUrl);

  const toastMessage = selectLocalizedText(locale, {
    en: `🔍 Copied image and opened ${engine.name}. Press Ctrl+V in your browser to search.`,
    ja: `🔍 画像をコピーして ${engine.name} を開きました。ブラウザ画面で Ctrl+V を押して検索してください`,
    zh: `🔍 已复制图片并打开 ${engine.name}，请在浏览器中按 Ctrl+V 进行搜索。`,
  });
  showCopyToast(toastMessage, 4500);
}

/**
 * 指定された画像ID（またはファイルパス）の画像本体をシステムクリップボードへコピーしトースト通知する共通関数
 *
 * 変更理由: Android の ClipboardManager + FileProvider 対応および Canvas フォールバックにより、
 * モバイル環境を含めた全プラットフォームで画像本体コピーと視覚フィードバックを提供するため。
 * また、ムードボード上のクロップ・反転指定がある場合はオンザフライで変換した可視領域をコピーするため。
 *
 * @param params imageId、filePath、キャッシュバスター用 rev、および任意のクロップ・反転パラメータ
 * @return コピーおよびトースト通知処理の完了を示す Promise
 */
export async function copyImageWithToast(params: {
  imageId?: number;
  filePath?: string;
  rev?: number;
  crop?: NormalizedCropRect | null;
  flipH?: boolean;
  flipV?: boolean;
  rotation?: number;
}): Promise<void> {
  const locale = useAppStore.getState().locale ?? "ja";
  const effectiveTransform = resolveEffectiveTransform(params);
  const notifySuccess = () =>
    showCopyToast(
      selectLocalizedText(locale, {
        en: "🖼️ Copied image to clipboard",
        ja: "🖼️ 画像をクリップボードにコピーしました",
        zh: "🖼️ 已将图片复制到剪贴板",
      })
    );

  try {
    if (effectiveTransform) {
      await backendApi.copyImageToClipboard({
        imageId: params.imageId,
        filePath: params.filePath,
        crop: effectiveTransform.crop,
        flipH: effectiveTransform.flipH,
        flipV: effectiveTransform.flipV,
        ...(effectiveTransform.rotation !== undefined
          ? { rotation: effectiveTransform.rotation }
          : {}),
      });
    } else {
      await backendApi.copyImageToClipboard(params);
    }
    notifySuccess();
  } catch (err: unknown) {
    // バックエンドコピーが失敗した場合でも、画像IDがあればブラウザ Canvas 経由のコピーへフォールバックする
    if (typeof params.imageId === "number") {
      const fallbackOk = await copyImageViaBrowserCanvasFallback(
        params.imageId,
        params.rev ?? 0,
        effectiveTransform
      );
      if (fallbackOk) {
        notifySuccess();
        return;
      }
    }

    const rawMsg =
      err && typeof err === "object" && "message" in err
        ? (err as { message?: unknown }).message
        : undefined;
    const message = rawMsg ? String(rawMsg) : String(err);
    console.error("画像クリップボードコピー失敗:", err);
    showCopyToast(
      selectLocalizedText(locale, {
        en: `⚠️ Failed to copy image: ${message}`,
        ja: `⚠️ 画像のコピーに失敗しました: ${message}`,
        zh: `⚠️ 复制图片失败：${message}`,
      })
    );
  }
}

/**
 * 組み込み標準アクションプラグイン群
 *
 * 変更理由: 仕様書§2.2(F-12)および右クリックメニュー標準機能の実装。
 * 外部プラグイン固有のアクション（CLIP STUDIO PAINT等）は本体にハードコードせず、
 * すべて plugin.json からの動的登録（createDynamicPluginAction）に一元化する。
 */
export const builtInActionPlugins: ContextMenuActionPlugin[] = [
  {
    id: "action.open_default",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Open with Default App",
        ja: "既定のアプリで開く",
        zh: "使用默认应用打开",
      }),
    icon: "ExternalLink",
    order: 10,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.open_default", enabledPlugins),
    execute: async (context) => {
      const transformPayload = buildEffectiveActionTransformPayload(context.transform);
      if (transformPayload) {
        await backendApi.openFileWithDefaultApp({
          id: context.record.id,
          ...transformPayload,
        });
        return;
      }
      await backendApi.openFileWithDefaultApp({ id: context.record.id });
    },
  },
  {
    id: "action.show_in_folder",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Reveal in File Manager",
        ja: "フォルダで表示",
        zh: "在文件管理器中显示",
      }),
    icon: "FolderOpen",
    order: 30,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.show_in_folder", enabledPlugins),
    execute: async (context) => {
      await backendApi.showInFolder({ id: context.record.id });
    },
  },
  {
    id: "action.copy_image",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Copy Image",
        ja: "画像をコピー",
        zh: "复制图片",
      }),
    icon: "Image",
    order: 35,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.copy_image", enabledPlugins),
    execute: async (context) => {
      await copyImageWithToast({
        imageId: context.record.id,
        filePath: context.detail?.filePath,
        rev: context.record.rev,
        crop: context.transform?.crop,
        flipH: context.transform?.flipH,
        flipV: context.transform?.flipV,
        rotation: context.transform?.rotation,
      });
    },
  },
  {
    id: "action.copy_path",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Copy File Path",
        ja: "ファイルパスをコピー",
        zh: "复制文件路径",
      }),
    icon: "Copy",
    order: 40,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.copy_path", enabledPlugins),
    execute: async (context) => {
      let path = context.detail?.filePath;
      if (!path) {
        const detail = await backendApi.getImageDetail(context.record.id);
        path = detail.filePath;
      }
      if (path && navigator.clipboard) {
        await navigator.clipboard.writeText(path);
        const fileName = path.split(/[\\/]/).pop() || path;
        const locale = useAppStore.getState().locale ?? "ja";
        showCopyToast(
          selectLocalizedText(locale, {
            en: `📋 Copied path: ${fileName}`,
            ja: `📋 パスをコピーしました: ${fileName}`,
            zh: `📋 已复制路径：${fileName}`,
          })
        );
      }
    },
  },
  {
    id: "action.edit_tags",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Edit Tags...",
        ja: "タグを編集...",
        zh: "编辑标签...",
      }),
    icon: "Tag",
    order: 45,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.edit_tags", enabledPlugins),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const selected = storeState.selectedImageIds;
      const targetIds =
        selected.length > 1 && selected.includes(context.record.id)
          ? selected
          : [context.record.id];
      if (context.openTagEditModal) {
        context.openTagEditModal(targetIds);
      } else {
        storeState.openTagEditModal(targetIds);
      }
    },
  },
  {
    id: "action.open_source_url",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Open Original Web Page",
        ja: "元のWebページを開く",
        zh: "打开来源网页",
      }),
    icon: "ExternalLink",
    order: 25,
    isAvailable: (_record, _enabledPlugins, detail) => Boolean(detail?.sourceUrl),
    execute: async (context) => {
      let url = context.detail?.sourceUrl;
      if (!url) {
        const detail = await backendApi.getImageDetail(context.record.id);
        url = detail.sourceUrl ?? undefined;
      }
      if (url) {
        await backendApi.openSourceUrl(url);
      }
    },
  },
  {
    id: "action.search_similar_web",
    label: (locale) => {
      const appSettings = useAppStore.getState().appSettings;
      const { defaultEngine } = resolveSearchEngines(appSettings);
      return selectLocalizedText(locale, {
        en: `Search Similar on Web (${defaultEngine.name})`,
        ja: `類似画像をWeb検索 (${defaultEngine.name})`,
        zh: `网页以图搜图 (${defaultEngine.name})`,
      });
    },
    icon: "Search",
    order: 28,
    isAvailable: (_record, enabledPlugins) =>
      isPluginIdEnabled("action.search_similar_web", enabledPlugins),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const locale = storeState.locale ?? "ja";
      const { defaultEngine } = resolveSearchEngines(storeState.appSettings);
      await executeSimilarImageSearch(
        context.record.id,
        context.record.rev,
        context.detail,
        defaultEngine,
        locale,
        context.transform
      );
    },
  },
  {
    id: "action.add_to_board",
    label: (locale) =>
      selectLocalizedText(locale, {
        en: "Add to Moodboard...",
        ja: "ボードに追加...",
        zh: "添加到情绪板...",
      }),
    icon: "LayoutGrid",
    order: 50,
    isAvailable: () => true,
    execute: async (context) => {
      if (context.openAddToBoardModal) {
        context.openAddToBoardModal([context.record.id]);
      }
    },
  },
  {
    id: "action.trash_file",
    label: (locale) => {
      if (isMobileEnvironment()) {
        return selectLocalizedText(locale, {
          en: "Delete from Device",
          ja: "端末から削除",
          zh: "从设备删除",
        });
      }
      return selectLocalizedText(locale, {
        en: "Move to Trash",
        ja: "ゴミ箱へ移動",
        zh: "移至回收站",
      });
    },
    icon: "Trash2",
    order: 90,
    isAvailable: (_record, enabledPlugins, detail) =>
      isPluginIdEnabled("action.trash_file", enabledPlugins) &&
      !detail?.filePath?.includes("!/"),
    execute: async (context) => {
      const storeState = useAppStore.getState();
      const locale = storeState.locale ?? "ja";
      const isMobile = isMobileEnvironment();
      const fileName =
        context.detail?.filePath?.split(/[\\/]/).pop() ||
        `#${context.record.id}`;

      const confirmMessage = isMobile
        ? selectLocalizedText(locale, {
            en: `Permanently delete "${fileName}" from your device?\n(This action cannot be undone.)`,
            ja: `「${fileName}」を端末から完全に削除しますか？\n（この操作は元に戻せません）`,
            zh: `确定要从设备永久删除“${fileName}”吗？\n（此操作无法撤销）`,
          })
        : selectLocalizedText(locale, {
            en: `Move "${fileName}" to the Trash?`,
            ja: `「${fileName}」をゴミ箱へ移動しますか？`,
            zh: `确定要将“${fileName}”移至回收站吗？`,
          });

      // 変更理由: Tauri v2 の window.confirm 不具合を回避するため共通の confirmDialog を使用
      if (!(await confirmDialog(confirmMessage))) {
        return;
      }

      await backendApi.trashFile(context.record.id);

      // 削除完了後にビューアで表示中であれば閉じ、複数選択に含まれていれば除外する
      const latestState = useAppStore.getState();
      if (latestState.activeImageId === context.record.id) {
        latestState.closeViewer();
      }
      if (latestState.selectedImageIds.includes(context.record.id)) {
        latestState.setSelectedImageIds(
          latestState.selectedImageIds.filter((id) => id !== context.record.id)
        );
      }

      if (context.refreshTimeline) {
        context.refreshTimeline();
      }
    },
  },
];

/**
 * ユーザー定義のカスタムメニュー設定項目から動的プラグインを生成する
 *
 * @param item カスタムメニュー設定項目
 * @param index インデックス
 * @return ContextMenuActionPlugin
 */
export function createCustomActionPlugin(
  item: CustomContextMenuItem,
  index: number
): ContextMenuActionPlugin {
  return {
    id: `custom.${item.id}`,
    label: () => item.name,
    icon: "Play",
    order: 100 + index,
    isAvailable: (_record, _enabledPlugins, detail) => {
      if (!item.enabled) return false;
      if (!item.targetExtensions || item.targetExtensions.length === 0) return true;
      if (!detail) return true; // detail取得前は表示許可

      const ext =
        detail.filePath.split(".").pop()?.toLowerCase() ||
        detail.format?.toLowerCase() ||
        "";
      return item.targetExtensions
        .map((e) => e.toLowerCase().trim().replace(/^\./, ""))
        .includes(ext);
    },
    execute: async (context) => {
      let filePath = context.detail?.filePath;
      if (!filePath) {
        const detail = await backendApi.getImageDetail(context.record.id);
        filePath = detail.filePath;
      }
      const args = item.args ? [item.args] : undefined;
      const transformPayload = buildEffectiveActionTransformPayload(context.transform);
      if (transformPayload) {
        await backendApi.openFileWithApp({
          appPath: normalizeExternalAppPath(item.appPath),
          id: context.record.id,
          filePath,
          args,
          ...transformPayload,
        });
        return;
      }
      await backendApi.openFileWithApp({
        appPath: normalizeExternalAppPath(item.appPath),
        filePath,
        args,
      });
    },
  };
}

/**
 * プラグインマニフェストのアクション定義から動的コンテキストメニュープラグインを生成する
 *
 * 変更理由: plugin.json に記載されたアクションを動的にコンテキストメニューに登録可能にするため。
 * バックエンドが PluginActionDefinition に付与する親 pluginId を参照することで、
 * 複雑な文字列正規化を行うことなく正確に有効/無効判定を行う。
 *
 * @param def プラグインアクション定義
 * @return ContextMenuActionPlugin
 */
export function createDynamicPluginAction(
  def: PluginActionDefinition
): ContextMenuActionPlugin {
  const englishName = def.nameEn ?? (def as unknown as { name_en?: string | null }).name_en;
  return {
    id: def.id,
    label: (locale) => (locale !== "ja" && englishName ? englishName : def.name),
    icon: def.icon ?? "Play",
    order: def.order ?? 25,
    isAvailable: (_record, enabledPlugins, detail) => {
      // 1. 明示的にアクションまたは親プラグインが無効化("!id")されている場合は false
      if (enabledPlugins.includes(`!${def.id}`)) return false;
      if (def.pluginId && enabledPlugins.includes(`!${def.pluginId}`)) return false;

      // 2. アクションID、親プラグインID、またはフォーマットプラグイン一括指定("format.*")で有効か判定
      const isActionEnabled = isPluginIdEnabled(def.id, enabledPlugins);
      const isParentPluginEnabled = def.pluginId
        ? isPluginIdEnabled(def.pluginId, enabledPlugins)
        : isPluginIdEnabled("format.*", enabledPlugins);

      if (!isActionEnabled && !isParentPluginEnabled) return false;

      // 3. 対象拡張子の判定
      if (!def.extensions || def.extensions.length === 0) return true;
      if (!detail) return false;

      const ext =
        detail.filePath.split(".").pop()?.toLowerCase() ||
        detail.format?.toLowerCase() ||
        "";
      return def.extensions
        .map((e) => e.toLowerCase().trim().replace(/^\./, ""))
        .includes(ext);
    },
    execute: async (context) => {
      let filePath = context.detail?.filePath;
      if (!filePath) {
        const detail = await backendApi.getImageDetail(context.record.id);
        filePath = detail.filePath;
      }
      const transformPayload = buildEffectiveActionTransformPayload(context.transform);
      if (transformPayload) {
        await backendApi.executePluginAction({
          actionId: def.id,
          id: context.record.id,
          path: filePath,
          ...transformPayload,
        });
        return;
      }
      await backendApi.executePluginAction({
        actionId: def.id,
        id: context.record.id,
        path: filePath,
      });
    },
  };
}

/**
 * コンテキストメニューアクションプラグインレジストリ
 *
 * 変更理由: 設定ファイル（app_settings.json）で有効化されたプラグインおよび
 * 登録されたカスタム項目のみを動的に抽出し、安全に実行可能にするため。
 */
export class ContextMenuRegistry {
  private static plugins: ContextMenuActionPlugin[] = [...builtInActionPlugins];
  private static dynamicPluginActions: ContextMenuActionPlugin[] = [];

  /**
   * プラグインマニフェストから読み込んだアクション定義群を動的登録する
   *
   * @param defs プラグインアクション定義配列
   */
  public static loadPluginActions(defs: PluginActionDefinition[]): void {
    this.dynamicPluginActions = defs.map(createDynamicPluginAction);
  }

  /**
   * 追加のアクションプラグインを手動登録する
   *
   * @param plugin 追加プラグイン
   */
  public static register(plugin: ContextMenuActionPlugin): void {
    if (!this.plugins.some((p) => p.id === plugin.id)) {
      this.plugins.push(plugin);
    }
  }

  /**
   * 現在のコンテキストおよび設定に基づいて、表示可能なアクション一覧を取得する
   *
   * @param record 対象画像レコード
   * @param appSettings アプリケーション設定（有効プラグイン一覧・カスタム項目含む）
   * @param detail 対象画像の詳細情報（オプション）
   * @return ソート済みの利用可能アクションリスト
   */
  public static getAvailableActions(
    record: ImageRecord,
    appSettings: AppSettings | null,
    detail?: ImageDetail
  ): ContextMenuActionPlugin[] {
    const enabledPlugins = appSettings?.enabled_plugins ?? [
      "*",
      "format.*",
      "archive.*",
      "action.open_default",
      "action.show_in_folder",
      "action.copy_path",
      "action.search_similar_web",
      "action.trash_file",
    ];

    // 1. 標準組み込みプラグインから利用可能なものを抽出
    const available = this.plugins.filter((p) =>
      p.isAvailable(record, enabledPlugins, detail)
    );

    // 2. マニフェストから動的に読み込まれたアクションプラグインを追加
    for (const action of this.dynamicPluginActions) {
      if (
        !available.some((a) => a.id === action.id) &&
        action.isAvailable(record, enabledPlugins, detail)
      ) {
        available.push(action);
      }
    }

    // 3. カスタムメニュー項目を動的プラグイン化して追加
    if (appSettings?.custom_context_menu_items) {
      appSettings.custom_context_menu_items.forEach((item, idx) => {
        const customPlugin = createCustomActionPlugin(item, idx);
        if (customPlugin.isAvailable(record, enabledPlugins, detail)) {
          available.push(customPlugin);
        }
      });
    }

    // 4. order 順に昇順ソート
    return available.sort((a, b) => a.order - b.order);
  }
}
