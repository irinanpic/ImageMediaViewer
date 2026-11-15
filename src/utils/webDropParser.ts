/**
 * Webブラウザからのドラッグ＆ドロップデータ解析ユーティリティ
 *
 * 変更理由: ChromeやFirefox等のWebブラウザからムードボードへの画像D&D、
 * サイドバーへのフォルダD&D、および Windows WebView2 の AdditionalObjects を用いた
 * ローカルファイル／フォルダ絶対パス解決をクロスプラットフォーム（Windows/Chromebook等）で
 * 安全かつ確実に処理するため。
 */
import { listen } from "@tauri-apps/api/event";

export interface WebDropResult {
  /** 画像のBase64 Data URL (data:image/...;base64,...) */
  imageData?: string;
  /** 画像バイナリ（後方互換用） */
  imageBytes?: number[];
  /** 推定される画像拡張子 ('png', 'jpg', 'webp' 等) */
  extension?: string;
  /** 画像自体のダウンロード用URL (http:// または https://) */
  imageUrl?: string;
  /** 画像が掲載されていた元記事・WebページのURL (http:// または https://) */
  sourceUrl?: string;
}

export interface DroppedDirectoryInfo {
  /** ドロップされたフォルダ名 */
  folderName: string;
  /** 直下の子ファイル/サブフォルダ名一覧 */
  childNames: string[];
  /** フォルダ内で最初に見つかった実ファイルの相対パス（直下なら "image.png"、配下なら "sub/image.png" 等） */
  probeRelativePath?: string;
}

export interface DroppedDirectorySnapshot {
  /** webkitGetAsEntry() で同期確保したディレクトリエントリ一覧 */
  dirEntries: FileSystemDirectoryEntry[];
  /** webkitGetAsEntry() 非対応環境向けの同期確保済み File 一覧 */
  rawFiles: File[];
}

export interface ProbeFileMatch {
  /** 取得されたプローブ用 File オブジェクト */
  file: File;
  /** ドロップ起点フォルダからの階層深さ（直下ファイルは 1） */
  parentLevels: number;
  /** ドロップ起点フォルダからの相対パス（直下なら "image.png"、1階層下なら "sub/image.png"） */
  relativePath: string;
}

export interface DroppedFileCandidate {
  /** ファイル名（例: "sample.png", "artwork.clip"） */
  name: string;
  /** ファイルサイズ（バイト） */
  size: number;
  /** 最終更新日時（ミリ秒タイムスタンプ） */
  lastModified?: number;
}

export interface ResolvedLocalDropItem {
  /** 解決されたローカルファイルまたはディレクトリの絶対パス */
  path: string;
  /** 対象がディレクトリであるか否か */
  isDirectory: boolean;
}

/**
 * WebView2 の AdditionalObjects 配列に含まれる各オブジェクトと元ドロップ項目との対応メタ情報
 */
interface DropObjectMeta {
  /** 元のドロップ項目インデックス (0, 1, 2...) */
  itemIndex: number;
  /** ドロップ項目がフォルダかどうか */
  isDirectory: boolean;
  /** AdditionalObjects 配列内でのインデックス */
  objectIndex: number;
  /** ルート項目からの階層深さ（ファイル自身またはフォルダ直接なら 0、直下プローブファイルなら 1、孫なら 2...） */
  parentLevels: number;
}

/**
 * バックエンドから "imv://drop-paths-resolved" イベントで返却される応答ペイロード
 */
interface NativeDropResolveResponse {
  /** 送信時に指定したリクエスト識別子 */
  requestId: string;
  /** 解決されたローカルパス一覧 */
  resolvedItems: Array<{
    itemIndex: number;
    path: string;
    isDirectory: boolean;
  }>;
}

/**
 * WebView2 の postMessageWithAdditionalObjects ブリッジ型定義
 */
interface WebView2Bridge {
  postMessageWithAdditionalObjects?: (
    message: unknown,
    additionalObjects: unknown[]
  ) => void;
}

/**
 * DataTransfer から同期的に退避するドロップ項目のスナップショット
 */
interface SyncDropEntrySnapshot {
  /** ドロップ項目インデックス */
  itemIndex: number;
  /** webkitGetAsEntry() から同期取得した FileSystemEntry */
  entry: FileSystemEntry | null;
  /** getAsFile() または files から同期取得した File オブジェクト */
  file: File | null;
}

/**
 * WebView2 ネイティブドロップパス解決プロトコル定数
 */
const WEBVIEW2_DROP_PROTOCOL = {
  messageKind: "imv_resolve_drop_paths",
  resolvedEventName: "imv://drop-paths-resolved",
  defaultProbeMaxDepth: 4,
  resolveTimeoutMs: 600,
} as const;

/**
 * URL文字列を正規化し、プロトコル相対URLや相対パスをベースURL基準で完全な http(s) URL に解決する
 *
 * @param raw 抽出された生のURL文字列
 * @param baseUrl 相対パス解決用のベースURL（オプション）
 * @returns 正規化された http(s) URL（無効な場合は undefined）
 */
export function resolveHttpUrl(
  raw: string | null | undefined,
  baseUrl?: string
): string | undefined {
  if (!raw) return undefined;
  const decoded = raw.trim().replace(/&amp;/gi, "&");
  if (!decoded) return undefined;

  // 非HTTPスキームを除外
  if (/^(?:data|blob|javascript|mailto|about|file|vbscript):/i.test(decoded)) {
    return undefined;
  }

  if (decoded.startsWith("http://") || decoded.startsWith("https://")) {
    return decoded;
  }

  if (decoded.startsWith("//")) {
    return `https:${decoded}`;
  }

  if (baseUrl && (baseUrl.startsWith("http://") || baseUrl.startsWith("https://"))) {
    try {
      const resolved = new URL(decoded, baseUrl).href;
      if (resolved.startsWith("http://") || resolved.startsWith("https://")) {
        return resolved;
      }
    } catch {
      // 無効な相対URLは無視
    }
  }

  return undefined;
}

/**
 * srcset 属性文字列から最も高解像度（末尾）の画像URLを抽出する
 *
 * @param srcset imgタグのsrcset属性値
 * @param baseUrl 相対パス解決用ベースURL
 * @returns 解決された画像URL
 */
function extractBestUrlFromSrcset(
  srcset: string | null | undefined,
  baseUrl?: string
): string | undefined {
  if (!srcset) return undefined;
  const candidates = srcset
    .split(",")
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean);

  // srcset は通常 低解像度 -> 高解像度 の順に並ぶため末尾から優先的に解決を試みる
  for (let i = candidates.length - 1; i >= 0; i--) {
    const resolved = resolveHttpUrl(candidates[i], baseUrl);
    if (resolved) return resolved;
  }
  return undefined;
}

/**
 * Blob または File オブジェクトを Base64 Data URL 文字列として読み込む
 *
 * 変更理由: 巨大画像（10MB〜）を number[] 配列として JSON 化するとメモリ消費と IPC 転送時間が
 * 著しく増大するため、Base64 文字列（FileReader.readAsDataURL）により転送効率を最大化する。
 *
 * @param blob 読み込み対象の Blob / File
 * @returns Base64 Data URL 文字列
 */
export async function readBlobAsDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          resolve(reader.result);
        } else {
          reject(new Error("Data URLの読み取り結果が文字列ではありません"));
        }
      };
      reader.onerror = () => reject(reader.error || new Error("Blobの読み取りに失敗しました"));
      reader.readAsDataURL(blob);
    });
  }

  // Node.js / テスト環境用フォールバック
  const buffer = await blob.arrayBuffer();
  const base64 =
    typeof Buffer !== "undefined"
      ? Buffer.from(buffer).toString("base64")
      : btoa(String.fromCharCode(...new Uint8Array(buffer)));
  const mime = blob.type || "application/octet-stream";
  return `data:${mime};base64,${base64}`;
}

/**
 * FileList または File 配列からドロップ候補情報を抽出する
 *
 * @param files ドロップされたファイル群
 * @returns バックエンド検索用候補配列
 */
export function extractDroppedFileCandidates(files: FileList | File[]): DroppedFileCandidate[] {
  return Array.from(files).map((f) => ({
    name: f.name,
    size: f.size,
    lastModified: f.lastModified,
  }));
}

/**
 * DataTransfer 内から画像URL（ダウンロード用）と元記事・WebページURL（出典参照用）を分離して抽出する
 *
 * 変更理由: リンク付き画像（<a href="article"><img src="image"/></a>）をドロップした際、
 * 画像URLではなく記事URLをダウンロードしようとして HTML を画像として誤保存する事故や、
 * 相対パス（href="/post/123"）のリンクで text/uri-list がスキップされ記事URLが失われる問題を防止するため。
 *
 * @param dataTransfer ドラッグまたはペーストイベントの DataTransfer オブジェクト
 * @returns imageUrl（画像直リンク）および sourceUrl（出典WebページURL）
 */
export function extractUrlsFromDataTransfer(
  dataTransfer: DataTransfer
): { imageUrl?: string; sourceUrl?: string } {
  let imageUrl: string | undefined;
  let sourceUrl: string | undefined;

  // 1. まず text/uri-list, text/x-moz-url, URL, text/plain からブラウザ解決済みの絶対URL群を収集
  const uriCandidates: string[] = [];

  const uriList = dataTransfer.getData("text/uri-list");
  if (uriList) {
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const resolved = resolveHttpUrl(line);
      if (resolved && !uriCandidates.includes(resolved)) {
        uriCandidates.push(resolved);
      }
    }
  }

  const mozUrl = dataTransfer.getData("text/x-moz-url");
  if (mozUrl) {
    const firstLine = mozUrl.split(/\r?\n/)[0]?.trim();
    const resolved = resolveHttpUrl(firstLine);
    if (resolved && !uriCandidates.includes(resolved)) {
      uriCandidates.push(resolved);
    }
  }

  const directUrl = dataTransfer.getData("URL");
  if (directUrl) {
    const resolved = resolveHttpUrl(directUrl);
    if (resolved && !uriCandidates.includes(resolved)) {
      uriCandidates.push(resolved);
    }
  }

  const plainText = dataTransfer.getData("text/plain");
  if (plainText) {
    const trimmed = plainText.trim();
    const directPlain = resolveHttpUrl(trimmed);
    if (directPlain) {
      if (!uriCandidates.includes(directPlain)) uriCandidates.push(directPlain);
    } else {
      const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>]+/i);
      const matchedUrl = resolveHttpUrl(urlMatch?.[0]);
      if (matchedUrl && !uriCandidates.includes(matchedUrl)) {
        uriCandidates.push(matchedUrl);
      }
    }
  }

  const fallbackBaseUrl = uriCandidates[0];

  // 2. text/html からの解析（DOMParser または正規表現）
  const htmlData = dataTransfer.getData("text/html");
  if (htmlData) {
    let baseUrl = fallbackBaseUrl;

    if (typeof DOMParser !== "undefined") {
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(htmlData, "text/html");

        const baseElem = doc.querySelector("base[href]");
        const baseHref = resolveHttpUrl(baseElem?.getAttribute("href"));
        if (baseHref) {
          baseUrl = baseHref;
        }

        // 親または同一コンテキストの a タグ（記事URL）を先に確認してベースURL候補にも活用
        const imgElem = doc.querySelector("img");
        const anchor = imgElem?.closest("a") || doc.querySelector("a");
        if (anchor) {
          const resolvedHref = resolveHttpUrl(anchor.getAttribute("href"), baseUrl);
          if (resolvedHref) {
            sourceUrl = resolvedHref;
            if (!baseUrl) baseUrl = resolvedHref;
          }
        }

        // img タグの探索
        if (imgElem) {
          const candidates = [
            imgElem.getAttribute("src"),
            imgElem.getAttribute("data-src"),
            imgElem.getAttribute("data-original"),
            imgElem.getAttribute("data-actualsrc"),
          ];
          for (const raw of candidates) {
            const resolved = resolveHttpUrl(raw, baseUrl);
            if (resolved) {
              imageUrl = resolved;
              break;
            }
          }
          if (!imageUrl) {
            imageUrl = extractBestUrlFromSrcset(imgElem.getAttribute("srcset"), baseUrl);
          }
        }
      } catch {
        // 正規表現フォールバックへ
      }
    }

    if (!sourceUrl) {
      const hrefMatch = htmlData.match(/<a\b[^>]*?\bhref=["']([^"']+)["']/i);
      if (hrefMatch) {
        const resolvedHref = resolveHttpUrl(hrefMatch[1], baseUrl);
        if (resolvedHref) {
          sourceUrl = resolvedHref;
          if (!baseUrl) baseUrl = resolvedHref;
        }
      }
    }

    if (!imageUrl) {
      const imgTagMatch = htmlData.match(/<img\b([^>]+)>/i);
      if (imgTagMatch) {
        const attrs = imgTagMatch[1];
        for (const attrName of ["src", "data-src", "data-original", "data-actualsrc"]) {
          const m = attrs.match(new RegExp(`\\b${attrName}=["']([^"']+)["']`, "i"));
          if (m) {
            const resolved = resolveHttpUrl(m[1], baseUrl);
            if (resolved) {
              imageUrl = resolved;
              break;
            }
          }
        }
        if (!imageUrl) {
          const srcsetMatch = attrs.match(/\bsrcset=["']([^"']+)["']/i);
          if (srcsetMatch) {
            imageUrl = extractBestUrlFromSrcset(srcsetMatch[1], baseUrl);
          }
        }
      }
    }
  }

  // 3. 収集した uriCandidates による補完
  if (!sourceUrl && uriCandidates.length > 0) {
    // imageUrl と異なるURL（記事URL等）が uriCandidates にあれば優先的に sourceUrl とする
    const distinctUri = imageUrl
      ? uriCandidates.find((u) => u !== imageUrl)
      : undefined;
    sourceUrl = distinctUri || uriCandidates[0];
  }

  if (!imageUrl && uriCandidates.length > 0) {
    imageUrl = uriCandidates[0];
  }

  // 片方のみ見つかった場合の最終補完
  if (imageUrl && !sourceUrl) {
    sourceUrl = imageUrl;
  }
  if (!imageUrl && sourceUrl) {
    imageUrl = sourceUrl;
  }

  return { imageUrl, sourceUrl };
}

/**
 * DataTransfer からWeb画像または掲載Webページの元URLを抽出する（後方互換用）
 *
 * @param dataTransfer ドラッグイベントの DataTransfer オブジェクト
 * @returns 抽出された http(s) URL（見つからない場合は undefined）
 */
export function extractSourceUrl(dataTransfer: DataTransfer): string | undefined {
  const { sourceUrl, imageUrl } = extractUrlsFromDataTransfer(dataTransfer);
  return sourceUrl || imageUrl;
}

/**
 * DragEvent / ClipboardEvent の DataTransfer から Web 画像データを抽出する
 *
 * 変更理由: Base64 Data URL による高効率転送と、リンク付き画像での imageUrl / sourceUrl 分離に対応。
 * また DataTransfer の内容は最初の await より前にすべて同期取得し、非同期処理後のデータ消失を防止する。
 *
 * @param dataTransfer ドラッグまたはペーストイベントの DataTransfer オブジェクト
 * @returns 抽出された画像データ（Base64またはURL）。Web画像でない場合は null
 */
export async function extractWebDropImageData(
  dataTransfer: DataTransfer | null
): Promise<WebDropResult | null> {
  if (!dataTransfer) return null;

  // ★ 重要: DataTransfer のデータは最初の await の前にすべて同期的に読み取る
  const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dataTransfer);
  const files = Array.from(dataTransfer.files || []);
  const htmlData = dataTransfer.getData("text/html") || "";

  // 1. HTML形式からインライン Data URL (data:image/...) の確認
  let inlineDataUri: string | undefined;
  let inlineExt: string | undefined;
  if (htmlData) {
    const dataUrlMatch = htmlData.match(/src=["'](data:image\/[a-zA-Z0-9+.-]+;base64,[^"']+)["']/i);
    if (dataUrlMatch) {
      inlineDataUri = dataUrlMatch[1];
      const mimeMatch = inlineDataUri.match(/^data:image\/([a-zA-Z0-9+.-]+);/i);
      inlineExt = mimeMatch ? mimeMatch[1].toLowerCase().replace("jpeg", "jpg") : undefined;
    }
  }

  // 2. ファイルエントリに画像ファイルが含まれている場合 (Chrome等でのWeb画像直接ドラッグ時)
  const imgFile = files.find((f) => f.type.startsWith("image/"));
  if (imgFile) {
    // ローカルファイルパス（file.path）が存在する場合はエクスプローラからのローカルドロップなのでWeb画像として扱わない
    const hasLocalPath = Boolean((imgFile as File & { path?: string }).path);
    if (!hasLocalPath) {
      const dataUrl = await readBlobAsDataUrl(imgFile);
      const extMatch = imgFile.name.match(/\.([a-zA-Z0-9]+)$/);
      const extension = extMatch
        ? extMatch[1].toLowerCase()
        : imgFile.type.split("/")[1]?.toLowerCase().replace("jpeg", "jpg");

      return {
        imageData: dataUrl,
        extension,
        imageUrl,
        sourceUrl: sourceUrl || imageUrl,
      };
    }
  }

  // 3. インライン Data URL 画像がある場合
  if (inlineDataUri) {
    return {
      imageData: inlineDataUri,
      extension: inlineExt,
      sourceUrl: sourceUrl || imageUrl,
    };
  }

  // 4. files にファイルがない場合（Firefox等）: imageUrl / sourceUrl からの取得
  if (imageUrl || sourceUrl) {
    const targetUrl = imageUrl || sourceUrl!;
    const urlPath = targetUrl.split("?")[0].split("#")[0];
    const extMatch = urlPath.match(/\.([a-zA-Z0-9]+)$/);
    const extension = extMatch ? extMatch[1].toLowerCase() : undefined;

    return {
      imageUrl: targetUrl,
      sourceUrl: sourceUrl || targetUrl,
      extension,
    };
  }

  return null;
}

/**
 * FileSystemDirectoryEntry 直下のエントリ一覧を最大200件まで読み取る内部ヘルパー
 *
 * 変更理由: childNames 抽出と直下ファイルの probeRelativePath 判定・サブディレクトリ探索起点で
 * 同一の FileSystemDirectoryReader 読み込み結果を再利用し、リーダー競合や二重I/Oを防ぐため。
 *
 * @param dirEntry 対象ディレクトリの FileSystemDirectoryEntry
 * @returns 直下の子エントリ一覧
 */
async function readDirectoryDirectEntries(
  dirEntry: FileSystemDirectoryEntry
): Promise<FileSystemEntry[]> {
  const directEntries: FileSystemEntry[] = [];

  try {
    const reader = dirEntry.createReader();
    await new Promise<void>((resolve) => {
      const readBatch = () => {
        reader.readEntries(
          (entries) => {
            if (!entries || entries.length === 0 || directEntries.length >= 200) {
              resolve();
              return;
            }
            for (const entry of entries) {
              directEntries.push(entry);
            }
            readBatch();
          },
          () => {
            resolve();
          }
        );
      };
      readBatch();
    });
  } catch {
    // 読み取り失敗時でもフォルダ名のみで特定を試みる
  }

  return directEntries;
}

/**
 * DragEvent の DataTransfer からフォルダ関連の Entry と FileList を同期的に確保する
 *
 * 変更理由: HTML5 Drag and Drop 仕様上 DataTransferItem や webkitGetAsEntry() は
 * 最初の await より前の同期フレームで取得する必要がある一方、FileSystemDirectoryReader の
 * 読み取り自体は WebView2 パス解決失敗後のフォールバック時まで遅延させ、リーダー競合を防止するため。
 *
 * @param dataTransfer ドラッグイベントの DataTransfer オブジェクト
 * @returns 同期確保したディレクトリスナップショット
 */
export function captureDroppedDirectorySnapshot(
  dataTransfer: DataTransfer | null
): DroppedDirectorySnapshot {
  if (!dataTransfer) {
    return { dirEntries: [], rawFiles: [] };
  }

  // ★ 重要: await 前に同期的にエントリ一覧と File 一覧を確保する
  const dirEntries: FileSystemDirectoryEntry[] = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i++) {
      const item = dataTransfer.items[i];
      const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry && entry.isDirectory) {
        dirEntries.push(entry as FileSystemDirectoryEntry);
      }
    }
  }

  const rawFiles = Array.from(dataTransfer.files || []);
  return { dirEntries, rawFiles };
}

/**
 * 同期確保済みのディレクトリスナップショットから各フォルダの名前・直下エントリ一覧・プローブ相対パスを抽出する
 *
 * @param snapshot captureDroppedDirectorySnapshot() で同期確保したスナップショット
 * @returns 抽出されたフォルダ情報の配列
 */
export async function extractDroppedDirectoriesInfoFromSnapshot(
  snapshot: DroppedDirectorySnapshot
): Promise<DroppedDirectoryInfo[]> {
  const { dirEntries, rawFiles } = snapshot;

  if (dirEntries.length > 0) {
    const results: DroppedDirectoryInfo[] = [];
    for (const dirEntry of dirEntries) {
      const directEntries = await readDirectoryDirectEntries(dirEntry);
      const childNames = directEntries.map((entry) => entry.name);

      // 同一リーダーの読み込み結果を再利用して直下先頭ファイルまたはサブフォルダ内ファイルを特定する
      let probeRelativePath: string | undefined;
      const firstDirectFile = directEntries.find((entry) => entry.isFile);
      if (firstDirectFile) {
        probeRelativePath = firstDirectFile.name;
      } else {
        const subDirEntries = directEntries.filter(
          (entry) => entry.isDirectory
        ) as FileSystemDirectoryEntry[];
        if (subDirEntries.length > 0) {
          const initialQueue = subDirEntries.map((sub) => ({
            entry: sub,
            depth: 1,
            relativePrefix: sub.name,
          }));
          const nestedProbe = await searchFirstProbeInQueue(
            initialQueue,
            WEBVIEW2_DROP_PROTOCOL.defaultProbeMaxDepth
          );
          if (nestedProbe) {
            probeRelativePath = nestedProbe.relativePath;
          }
        }
      }

      results.push({
        folderName: dirEntry.name,
        childNames,
        ...(probeRelativePath ? { probeRelativePath } : {}),
      });
    }
    return results;
  }

  // webkitGetAsEntry が使えない／ディレクトリを返さない場合の File オブジェクトからの推測フォールバック
  const fallbackDirs: DroppedDirectoryInfo[] = [];
  for (const file of rawFiles) {
    if (file.type === "" && file.size === 0 && !/\.[a-zA-Z0-9]{1,8}$/.test(file.name)) {
      fallbackDirs.push({
        folderName: file.name,
        childNames: [],
      });
    }
  }

  return fallbackDirs;
}

/**
 * DragEvent からドロップされた全フォルダの名前・直下エントリ一覧・プローブ相対パスを非同期抽出する
 *
 * 変更理由: 複数フォルダ同時ドロップや先頭以外のアイテムへのフォルダ混在、
 * および webkitGetAsEntry() が空を返す場合の FileList フォールバックに対応するため。
 * DataTransfer は await 後に破棄されるため、全 Entry と FileList を同期的に確保してから読み取る。
 *
 * @param dataTransfer ドラッグイベントの DataTransfer オブジェクト
 * @returns 抽出されたフォルダ情報の配列
 */
export async function extractDroppedDirectoriesInfo(
  dataTransfer: DataTransfer | null
): Promise<DroppedDirectoryInfo[]> {
  const snapshot = captureDroppedDirectorySnapshot(dataTransfer);
  return extractDroppedDirectoriesInfoFromSnapshot(snapshot);
}

/**
 * DragEvent からドロップされたフォルダの名前および直下のエントリ一覧を非同期抽出する
 *
 * @param dataTransfer ドラッグイベントの DataTransfer オブジェクト
 * @returns フォルダ情報。フォルダでない場合は null
 */
export async function extractDroppedDirectoryInfo(
  dataTransfer: DataTransfer | null
): Promise<DroppedDirectoryInfo | null> {
  const dirs = await extractDroppedDirectoriesInfo(dataTransfer);
  return dirs[0] ?? null;
}

/**
 * FileSystemDirectoryReader から次バッチのエントリ一覧を1回分読み取る内部ヘルパー
 *
 * @param reader 対象ディレクトリの FileSystemDirectoryReader
 * @returns 読み取ったエントリ配列（終端またはエラー時は空配列）
 */
function readNextDirectoryBatch(
  reader: FileSystemDirectoryReader
): Promise<FileSystemEntry[]> {
  return new Promise((resolve) => {
    try {
      reader.readEntries(
        (entries) => resolve(entries ?? []),
        () => resolve([])
      );
    } catch {
      resolve([]);
    }
  });
}

/**
 * FileSystemFileEntry から実体の File オブジェクトを読み取る内部ヘルパー
 *
 * @param fileEntry 対象ファイルの FileSystemFileEntry
 * @returns 取得できた File オブジェクト（失敗時は null）
 */
function readEntryAsFile(fileEntry: FileSystemFileEntry): Promise<File | null> {
  return new Promise((resolve) => {
    try {
      fileEntry.file(
        (file) => resolve(file),
        () => resolve(null)
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * BFS キューを起点に最初に見つかったプローブ用 File・階層深さ・相対パスを探索する共有内部ヘルパー
 *
 * @param initialQueue 探索起点キュー（各要素にルート基準の階層深さと相対パスプレフィックスを保持）
 * @param maxDepth 探索する最大階層数
 * @returns 最初に見つかったプローブファイル情報（見つからない場合は null）
 */
async function searchFirstProbeInQueue(
  initialQueue: Array<{
    entry: FileSystemDirectoryEntry;
    depth: number;
    relativePrefix: string;
  }>,
  maxDepth: number
): Promise<ProbeFileMatch | null> {
  const queue = [...initialQueue];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const nextDepth = current.depth + 1;
    if (nextDepth > maxDepth) {
      continue;
    }

    let reader: FileSystemDirectoryReader;
    try {
      reader = current.entry.createReader();
    } catch {
      continue;
    }

    while (true) {
      const batch = await readNextDirectoryBatch(reader);
      if (batch.length === 0) {
        break;
      }

      // 同一ディレクトリ内のファイルエントリを優先し、見つかり次第即打ち切りする
      for (const child of batch) {
        if (child.isFile) {
          const file = await readEntryAsFile(child as FileSystemFileEntry);
          if (file) {
            const relativePath = current.relativePrefix
              ? `${current.relativePrefix}/${child.name}`
              : child.name;
            return { file, parentLevels: nextDepth, relativePath };
          }
        }
      }

      // 最大探索深さ未満であればサブディレクトリを次階層の探索キューに追加
      if (nextDepth < maxDepth) {
        for (const child of batch) {
          if (child.isDirectory) {
            const nextPrefix = current.relativePrefix
              ? `${current.relativePrefix}/${child.name}`
              : child.name;
            queue.push({
              entry: child as FileSystemDirectoryEntry,
              depth: nextDepth,
              relativePrefix: nextPrefix,
            });
          }
        }
      }
    }
  }

  return null;
}

/**
 * ディレクトリ配下から最初に見つかったプローブ用 File・階層深さ・相対パスを探索する
 *
 * 変更理由: WebView2 での parentLevels 親パス逆算に加え、フォールバックの
 * resolveAndAddDroppedFolder で同名フォルダを厳密識別するための relativePath も取得するため
 * （幅優先探索により浅い階層から最小コストで探索）。
 *
 * @param dirEntry 探索起点となるディレクトリの FileSystemDirectoryEntry
 * @param maxDepth 探索する最大階層数（起点直下を 1 とし、デフォルトは 4）
 * @returns 最初に見つかった File・parentLevels・relativePath（見つからない場合は null）
 */
export async function findFirstProbeFileInDirectory(
  dirEntry: FileSystemDirectoryEntry,
  maxDepth = WEBVIEW2_DROP_PROTOCOL.defaultProbeMaxDepth
): Promise<ProbeFileMatch | null> {
  if (!dirEntry || maxDepth < 1 || typeof dirEntry.createReader !== "function") {
    return null;
  }

  return searchFirstProbeInQueue(
    [{ entry: dirEntry, depth: 0, relativePrefix: "" }],
    maxDepth
  );
}

/**
 * WebView2 のネイティブブリッジオブジェクトを安全に取得する内部ヘルパー
 *
 * @returns WebView2 ブリッジオブジェクト（非対応環境では undefined）
 */
function getWebView2Bridge(): WebView2Bridge | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }
  return (window as unknown as { chrome?: { webview?: WebView2Bridge } }).chrome?.webview;
}

/**
 * ドロップ解決リクエスト用の一意な識別子を生成する内部ヘルパー
 *
 * @returns リクエストID文字列
 */
function generateDropRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `imv-drop-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * DataTransfer 内のローカル項目・Web URL 情報を await 前にすべて同期的に退避する内部ヘルパー
 *
 * @param dataTransfer ドロップイベントの DataTransfer オブジェクト
 * @returns 同期退避したスナップショット群と Web URL 判定フラグ
 */
function captureLocalDropDataSynchronously(dataTransfer: DataTransfer): {
  snapshots: SyncDropEntrySnapshot[];
  hasWebHttpUrl: boolean;
} {
  // ★ 重要: DataTransfer は最初の await 後にブラウザにより消去されるため、
  // files / items / webkitGetAsEntry / getAsFile / getData の読み取りをすべて同期実行する
  const rawFiles = Array.from(dataTransfer.files || []);
  const rawItems = Array.from(dataTransfer.items || []);
  const hasGetData = typeof dataTransfer.getData === "function";
  const htmlData = hasGetData ? dataTransfer.getData("text/html") || "" : "";
  const uriListData = hasGetData ? dataTransfer.getData("text/uri-list") || "" : "";
  const webUrls = hasGetData ? extractUrlsFromDataTransfer(dataTransfer) : {};

  const hasWebHttpUrl =
    Boolean(webUrls.imageUrl || webUrls.sourceUrl) ||
    /https?:\/\//i.test(htmlData) ||
    /https?:\/\//i.test(uriListData);

  const snapshots: SyncDropEntrySnapshot[] = [];
  if (rawItems.length > 0) {
    let fileCursor = 0;
    let itemIndex = 0;
    for (const item of rawItems) {
      // kind が "string" など "file" 以外の項目はローカルドロップ対象外としてスキップ
      if (item.kind && item.kind !== "file") {
        continue;
      }
      const entry =
        typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      const fileFromItem = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      const fallbackFile = rawFiles[fileCursor] ?? null;
      fileCursor += 1;
      snapshots.push({
        itemIndex,
        entry,
        file: fileFromItem || fallbackFile,
      });
      itemIndex += 1;
    }
  }

  if (snapshots.length === 0 && rawFiles.length > 0) {
    rawFiles.forEach((file, idx) => {
      snapshots.push({
        itemIndex: idx,
        entry: null,
        file,
      });
    });
  }

  return { snapshots, hasWebHttpUrl };
}

/**
 * ドロップされた DataTransfer からローカルファイル／フォルダの絶対パスを非同期解決する
 *
 * 変更理由: Tauri v2 で Web画像D&D用に `"dragDropEnabled": false` を維持したまま、
 * Windows WebView2 の `postMessageWithAdditionalObjects` と `ICoreWebView2File` を連携させ、
 * ディスク探索ゼロかつ 100% の精度でローカルパス（`.clip` 等やフォルダ含む）を取得するため。
 *
 * @param dataTransfer ドロップイベントの DataTransfer オブジェクト
 * @returns 解決されたローカルドロップ項目配列。Webドロップ・非対応環境・失敗時は null
 */
export async function resolveDroppedLocalPaths(
  dataTransfer: DataTransfer | null
): Promise<ResolvedLocalDropItem[] | null> {
  if (!dataTransfer) {
    return null;
  }

  // ★ 重要: DataTransfer へのアクセスは最初の await の前にすべて同期的に完了させる
  const { snapshots, hasWebHttpUrl } = captureLocalDropDataSynchronously(dataTransfer);
  if (hasWebHttpUrl || snapshots.length === 0) {
    return null;
  }

  // 第1段階: 既存の File.path が付与されている環境（Electron等）では即座に返却
  const directResolved: ResolvedLocalDropItem[] = [];
  for (const snap of snapshots) {
    const directPath = (snap.file as (File & { path?: string }) | null)?.path;
    if (directPath) {
      directResolved.push({
        path: directPath,
        isDirectory: Boolean(snap.entry?.isDirectory),
      });
    }
  }
  if (directResolved.length > 0) {
    return directResolved;
  }

  // 第2段階: Windows WebView2 の postMessageWithAdditionalObjects によるネイティブパス解決
  const webview = getWebView2Bridge();
  if (!webview || typeof webview.postMessageWithAdditionalObjects !== "function") {
    return null;
  }

  const additionalObjects: File[] = [];
  const entries: DropObjectMeta[] = [];

  for (const snap of snapshots) {
    if (snap.entry && snap.entry.isDirectory) {
      if (snap.file) {
        const objectIndex = additionalObjects.length;
        additionalObjects.push(snap.file);
        entries.push({
          itemIndex: snap.itemIndex,
          isDirectory: true,
          objectIndex,
          parentLevels: 0,
        });
      }

      const probe = await findFirstProbeFileInDirectory(
        snap.entry as FileSystemDirectoryEntry,
        WEBVIEW2_DROP_PROTOCOL.defaultProbeMaxDepth
      );
      if (probe) {
        const objectIndex = additionalObjects.length;
        additionalObjects.push(probe.file);
        entries.push({
          itemIndex: snap.itemIndex,
          isDirectory: true,
          objectIndex,
          parentLevels: probe.parentLevels,
        });
      }
    } else {
      const targetFile =
        snap.file ??
        (snap.entry && snap.entry.isFile
          ? await readEntryAsFile(snap.entry as FileSystemFileEntry)
          : null);
      if (targetFile) {
        const objectIndex = additionalObjects.length;
        additionalObjects.push(targetFile);
        entries.push({
          itemIndex: snap.itemIndex,
          isDirectory: false,
          objectIndex,
          parentLevels: 0,
        });
      }
    }
  }

  if (additionalObjects.length === 0) {
    return null;
  }

  const requestId = generateDropRequestId();
  let unlisten: (() => void) | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  return await new Promise<ResolvedLocalDropItem[] | null>((resolve) => {
    let settled = false;

    const finish = (result: ResolvedLocalDropItem[] | null) => {
      if (settled) return;
      settled = true;
      if (timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // 購読解除失敗時は無視
        }
        unlisten = undefined;
      }
      resolve(result);
    };

    listen<NativeDropResolveResponse>(
      WEBVIEW2_DROP_PROTOCOL.resolvedEventName,
      (event) => {
        if (event.payload?.requestId !== requestId) {
          return;
        }
        const resolved = Array.isArray(event.payload.resolvedItems)
          ? event.payload.resolvedItems.map((item) => ({
              path: item.path,
              isDirectory: Boolean(item.isDirectory),
            }))
          : [];
        finish(resolved);
      }
    )
      .then((registeredUnlisten) => {
        if (settled) {
          registeredUnlisten();
          return;
        }
        unlisten = registeredUnlisten;

        timerId = setTimeout(() => {
          finish(null);
        }, WEBVIEW2_DROP_PROTOCOL.resolveTimeoutMs);

        // 注意: wry v0.57 の WebMessageReceived ハンドラで TryGetWebMessageAsString が
        // E_INVALIDARG で失敗するのを防ぐため JSON.stringify した文字列として送信し、
        // ネイティブオブジェクトの this 束縛を維持するためメソッド形式で呼び出す
        const sendPayload = (targetEntries: DropObjectMeta[], targetObjects: File[]) => {
          const messageJson = JSON.stringify({
            kind: WEBVIEW2_DROP_PROTOCOL.messageKind,
            requestId,
            entries: targetEntries,
          });
          webview.postMessageWithAdditionalObjects!(messageJson, targetObjects);
        };

        try {
          sendPayload(entries, additionalObjects);
        } catch {
          // FileSystemFileEntry.file() 由来の仮想 File（parentLevels > 0）が WebView2 で拒否され
          // 例外を投げた場合は、DataTransfer.files 由来の直接 File（parentLevels === 0）のみで再試行する
          const hasProbeEntries = entries.some((entry) => entry.parentLevels > 0);
          if (!hasProbeEntries) {
            finish(null);
            return;
          }

          const directObjects: File[] = [];
          const directEntries: DropObjectMeta[] = [];
          for (const entry of entries) {
            if (entry.parentLevels === 0) {
              const directFile = additionalObjects[entry.objectIndex];
              if (directFile) {
                const newObjectIndex = directObjects.length;
                directObjects.push(directFile);
                directEntries.push({
                  ...entry,
                  objectIndex: newObjectIndex,
                });
              }
            }
          }

          if (directObjects.length === 0) {
            finish(null);
            return;
          }

          try {
            sendPayload(directEntries, directObjects);
          } catch {
            finish(null);
          }
        }
      })
      .catch(() => {
        finish(null);
      });
  });
}
