# ImageMediaViewer システム設計書 (Architecture & Design)

本書は、**ImageMediaViewer** の内部構造、データ設計、コンポーネント構成、高速化アルゴリズム、およびインターフェース仕様を記述したシステム設計書です。

---

## 1. システム全体アーキテクチャ

ImageMediaViewer は、**フロントエンド（React / TypeScript / Tailwind CSS）** と **バックエンド（Rust 高速ネイティブエンジン）** が同一プロセス内で一体化されたクロスプラットフォーム・デスクトップ/モバイルアプリケーションです。TCP/IP ポートを使用せず、Tauri Native IPC および内部カスタムプロトコル（`thumb://`, `original://`）によって高速・安全に連携します。

プラットフォーム固有の機能（タスクトレイ常駐制御、二重起動防止プラグイン等）は `#[cfg(desktop)]` によりデスクトップ限定に抽象化・分離されており、デスクトップ版の動作を維持したまま Android / ChromeOS 等へのクロスプラットフォーム展開が可能なアーキテクチャを採用しています。


```mermaid
flowchart TD
    subgraph App ["ポートレス一体型アプリ (image-media-viewer)"]
        subgraph UI ["ユーザーインターフェース (WebView2 / React)"]
            Timeline["仮想タイムライン (VirtualTimeline)"]
            Scrubber["高速スクロールバー (TimelineScrubber)"]
            Viewer["詳細画像ビューア (ImageViewerModal)"]
            Board["ムードボード (MoodboardCanvas)"]
            Sidebar["監視フォルダ管理 (Sidebar)"]
            Store["グローバル状態 (Zustand)"]
        end

        subgraph Transport ["メモリ内プロトコル & IPC (ポートレス)"]
            IPC["Native IPC (invoke commands)"]
            ThumbProtocol["カスタムプロトコル (thumb://)"]
            OrigProtocol["カスタムプロトコル (original://)"]
        end

        subgraph Core ["ネイティブエンジン (Rust)"]
            SingleInstance["二重起動防止 (tauri-plugin-single-instance)"]
            Tray["タスクトレイ常駐制御 (TrayIcon / Settings)"]
            Pipeline["サムネイルパイプライン (ThumbnailPipeline)"]
            WorkerPool["ワーカースレッド群 (CPU並列)"]
            Watcher["アイドルウォッチャー (IdleWatcher)"]
            Scanner["ディレクトリ走査 (Fast Walker)"]
        end

        subgraph Storage ["データ・ストレージ"]
            DB[("カタログDB (SQLite WALモード)\n%APPDATA%/com.imagemediaviewer.desktop/catalog.db")]
            ThumbDB[("サムネイル専用DB (SQLite WALモード WITHOUT ROWID)\n%LOCALAPPDATA%/com.imagemediaviewer.desktop/thumbnails.db")]
            OriginalFiles[("元画像ファイル (読み取り専用保護)\nユーザー指定ディレクトリ")]
            SettingsFile[("アプリ設定 (app_settings.json)\n%APPDATA%/com.imagemediaviewer.desktop/app_settings.json")]
        end
    end

    Timeline --> Store
    Scrubber --> Store
    Viewer --> Store
    Board --> Store
    Sidebar --> Store

    Store --> IPC
    Timeline -. "サムネイル要求" .-> ThumbProtocol
    Viewer -. "原寸画像要求" .-> OrigProtocol

    IPC --> Core
    ThumbProtocol --> Core
    OrigProtocol --> Core

    Core --> DB
    Core --> ThumbDB
    Core --> SettingsFile
    ThumbProtocol --> ThumbDB
    OrigProtocol --> OriginalFiles
    Pipeline --> WorkerPool
    WorkerPool --> OriginalFiles
    WorkerPool --> ThumbDB
    WorkerPool --> DB
    Watcher --> Scanner
    Scanner --> DB
```

---

## 2. フロントエンド設計 (Frontend Architecture)

### 2.1 コンポーネントツリー
```text
src/
├── App.tsx                     # メインシェル、ビュー切替 (Timeline / Board)
├── components/
│   ├── Sidebar/
│   │   └── Sidebar.tsx         # 登録フォルダ一覧、ドラッグ並替、進捗バッジ、再作成ボタン
│   ├── StatusBar/
│   │   └── StatusBar.tsx       # 全体進捗バー、走査ステータス、生成中インジケータ
│   ├── TimelineGrid/
│   │   ├── VirtualTimeline.tsx # @tanstack/react-virtual による仮想化タイムライン
│   │   ├── TimelineToolbar.tsx # 検索、ソート順、グリッドサイズ、しおりボタン
│   │   ├── TimelineScrubber.tsx# 縦型タイムラインスクラブバー（年月・枚数バッジ追従）
│   │   ├── BookmarkPopover.tsx # しおり保存・一覧ポップオーバー
│   │   ├── GridCell.tsx        # 各画像セル、多層リトライ、スケルトン表示
│   │   └── DateHeader.tsx      # 日付（日別）ヘッダーブロック
│   ├── Viewer/
│   │   ├── ImageViewerModal.tsx# 原寸画像表示モーダル、回転・反転・パン・ズーム
│   │   └── useViewerGestures.ts# マウス・タッチジェスチャー制御
│   ├── Moodboard/
│   │   ├── MoodboardCanvas.tsx # 無限キャンバス、アイテム/メモ自由配置、クリッピング
│   │   └── AddToBoardModal.tsx # タイムライン画像追加モーダル
│   └── Common/
│       ├── ImageDetailPanel.tsx# 共通画像詳細パネル（タイムライン/ムードボード共用）
│       └── LogViewerModal.tsx  # システムログ & サムネイル失敗診断モーダル
├── hooks/
│   ├── usePagedImages.ts       # ページ単位の画像取得・キャッシュ・世代同期
│   ├── useTimelineLayout.ts    # ウィンドウ幅連動の動的列数追従 (4, 6, 8, 12列)
│   ├── useScrollVelocity.ts    # スクロール速度検知 (800px/s 閾値パージ)
│   ├── useViewportPrioritizer.ts# 現画面の画像IDをバックエンドへ優先通知
│   ├── useBackendEvents.ts     # 進捗・カタログ変更イベントのポーリング・購読
│   └── useWindowState.ts       # ハートビート送信、終了検知、ウィンドウ状態復元
└── utils/
    └── imageMetadata.ts        # フォーマット解析、可逆/非可逆判定、生データ比・圧縮率計算
```

### 2.2 仮想スクロールと動的列レイアウト設計
* **ウィンドウ幅連動の列数自動計算**:
  * 画面幅 `< 768px`: 4列
  * `768px 〜 1280px`: 6列
  * `1280px 〜 1920px`: 8列
  * `> 1920px`: 12列
* **行データ構造 (`buildRows.ts`)**:
  * タイムラインは「日付ヘッダー行」と「画像サムネイル行」の2種類の行（Row）から構成。
  * 日別バケット情報から各日の画像枚数を列数で割って行数を算出し、フラットな仮想アイテム配列を生成。10万件であっても初期描画に必要なデータは数KBのバケット配列のみ。

### 2.3 キャッシュと世代同期 (`usePagedImages.ts`)
* 画面に表示される行のインデックスから、必要なページ（1ページ=50件）を動的に要求。
* インメモリキャッシュ（`cacheRef`）により、一度取得したページは再マウント時でも 0ms で描画。
* スクロールにより世代番号が進んだ場合でも、受信したページデータは安全にキャッシュに格納され、無条件で `setVersionTick` を発行してスケルトン固まりを防止。

### 2.4 しおり（ブックマーク）位置高精度復元アルゴリズム (`VirtualTimeline.tsx`, `BookmarkPopover.tsx`)
* **ビューポート左上画像アンカー (`firstVisibleItem` / `imageIndex`)**:
  * 仮想スクロール（`overscan`）が存在する場合、仮想要素リストの先頭アイテムは画面外（上部バッファ）に位置するため、そのまま保存すると復元時に画面が下にずれる課題を解消。
  * `containerRef.current.scrollTop` と各仮想アイテムの `start` / `end` 座標を交差判定し、**ビューポート最上端に現実に表示されている行**（`firstVisibleItem`）を特定。
  * ヘッダー行であれば日付（`day`）、画像セル行であればその行の先頭画像通し番号（`imageIndex = item.startIndex`）をしおりデータに永続化。
* **動的行逆引きスクロール (`scrollToIndex`)**:
  * ウィンドウリサイズやズーム倍率の変更によりグリッド列数（4, 6, 8, 12列）が変わると、同一行番号に同じ画像が存在しなくなる問題に対応。
  * スクロール復元時、現在の `rows` 配列から記録された `targetScroll.imageIndex` を含む行（`r.kind === "cells" && targetImgIdx >= r.startIndex && targetImgIdx < r.startIndex + r.count`）を動的に逆引き検索。
  * 特定された現在行インデックスに対し `virtualizer.scrollToIndex(foundRowIdx, { align: "start" })` を実行することで、列数やズームが異なっていても常に目的の画像行が画面最上端へ高精度に復元。

### 2.5 タイムライン複数選択とラバーバンドドラッグ選択設計 (`VirtualTimeline.tsx`, `GridCell.tsx`)
* **グローバル選択状態管理 (`store/index.ts`)**:
  * `selectedImageIds: number[]` を Zustand ストアで一元管理。
  * `toggleSelectImageId(id)`: 個別選択のトグル。
  * `setSelectedImageIds(ids)`: 範囲選択や全選択時の一括更新。
  * `clearSelectedImageIds()`: 一括選択解除。
* **仮想スクロール環境下での AABB 矩形交差判定**:
  * グリッド背景のドラッグ開始時（ドラッグ距離 > 6px）にラバーバンド選択モードへ移行。
  * ドラッグ開始点 $(x_1, y_1)$ と現在点 $(x_2, y_2)$ から選択矩形 $B = [\min(x_1, x_2), \max(x_1, x_2)] \times [\min(y_1, y_2), \max(y_1, y_2)]$ を算出。
  * 画面内に仮想マウントされている全画像セル（`[data-grid-cell="true"]`）の `getBoundingClientRect()` と $B$ との交差（Axis-Aligned Bounding Box Intersection）を高速判定し、交差した全画像の `data-image-id` を即座に `selectedImageIds` に反映。
* **操作性と安全ガード**:
  * スクラブバー、ツールバー、各種ボタン、モーダル上のクリックを `target.closest` によりドラッグ選択開始から除外。
  * グローバル `window.addEventListener("mouseup")` リスナーにより、ウィンドウ外やスクロールバー上でマウスを離した場合でも確実にドラッグ状態を解除。
  * `Esc` キー押下で即座に全選択解除、`Ctrl + A` で現在読み込み済みの全画像を全選択。
  * 選択中セルは青枠＋シャドウ＋半透明ブルーオーバーレイ＋左上チェックバッジで強調。未選択セルもホバー時に薄いチェックバッジを表示して選択可能性を明示。
* **一括アクションバー＆ツールバー連携**:
  * 1枚以上選択されている場合、タイムライン最上部に「○枚選択中」「➕ ムードボードに登録」「✕ 選択解除」の固定バーを表示。
  * ツールバー右側の「ボードに追加」ボタンも「ボードに追加 (○枚)」へと動的に切り替わり、既存の `AddToBoardModal` へ選択配列をシームレスに引き渡し。

### 2.6 ムードボードと共通メタデータ設計 (`MoodboardCanvas.tsx`, `ImageDetailPanel.tsx`, `imageMetadata.ts`)
* **画像アイテムとテキストメモ矩形のハイブリッド描画＆原寸高画質レンダリング**:
  * ムードボード上には、写真画像アイテム（`BoardItem`）とテキスト付箋メモ（`BoardNote`）が混在配置可能。
  * **原寸ファイルベース高精細描画**: タイムラインのようなサムネイル画像ではなく、常に実画像ファイル（`/raw/:id`）から読み込み、拡大縮小時も `image-rendering: auto`（バイキュービック/バイリニア補間）を適用してジャギーやボケのない最高画質表示を担保。
  * 共通の `z_index` を用いて、画像の上にメモを置いたり、メモの下に画像を潜り込ませる自然なコラージュ制御を実現。
  * 各アイテムはマウスドラッグによる自由な移動、右下ハンドルによる直感的なリサイズに対応。
  * 付箋メモはダブルクリックまたはアクションバーから即座にテキスト編集可能（`Ctrl+Enter` で確定）。カラーパレット（イエロー、ブルー、グリーン、ピンク、パープル、ダーク）の切替もワンクリックで反映。
* **高精度変形操作（回転バグ解消）＆永続化安全ガード**:
  * **回転ハンドル操作とアクティブRef同期**: 回転操作開始時、`rotatingItemIdRef.current = item.id` を設定し、`useCallback` の古いステート（stale closure）に依存せず常に操作対象の最新IDを参照。未選択の他画像が誤って回転する不具合を解消。
  * React の非同期ステートやクロージャ依存による移動先座標・対象IDの取りこぼしを防ぐため、ドラッグ中・リサイズ中の最新座標（`currentNotePosRef`）および対象ID（`draggingNoteIdRef`）を `useRef` でリアルタイム同期。
  * ウィンドウ外や他UI要素上でマウスボタンを離した場合のドラッグ残留（マウス追従）を防止するため、グローバルな `window.addEventListener("mouseup")` 安全ガードリスナーを装備。
  * テキスト入力中の誤ドラッグ防止（`stopPropagation`）およびブラウザ標準テキスト選択との競合防止制御を実装。
* **自動並び替え（Row-based Flow Packing）アルゴリズム (`handleAutoArrange`)**:
  * **手動実行トリガー**: ユーザーが意図して重ねたりレイアウトした配置を勝手に破壊しないよう、上部コントロールバーの「📐 自動並び替え」ボタンからのみ明示的に実行。
  * **実占有サイズの算出**:
    * 各画像アイテムの幅・高さ: $W_i = \text{item.width} \times \text{item.scale}$, $H_i = \text{item.height} \times \text{item.scale}$
    * 各付箋メモの幅・高さ: $W_n = \text{note.width}$, $H_n = \text{note.height}$
  * **行ベース・フロー配置**:
    * アイテム間隔（マージン）を $M = 28\text{px}$、行の最大幅ターゲットを $W_{\max} = 1800\text{px}$ と設定。
    * アイテムを左から右へ順に並べ、現在の行幅 $+ W_k + M > W_{\max}$ となった場合に次行へ折り返し。
    * 行内の最大高さ $\max(H_{\text{row}})$ にマージンを加算して次の行の Y 座標とし、すべての要素同士の重複（被り）を幾何学的に排除。
    * 矩形の角の衝突や視認性低下を防ぐため、整列時に回転角（`rotation`）を 0° にリセット。
  * **カメラの自動追従 (Zoom to Fit)**:
    * 全整列要素の外接矩形 $[\min X, \max X] \times [\min Y, \max Y]$ を計算。
    * キャンバスの表示領域（幅 $W_c$, 高さ $H_c$）と外接矩形寸法を比較し、全体が画面にすっぽり収まる最適なズーム率 $Z = \text{clamp}(0.9 \times \min(W_c / W_{\text{all}}, H_c / H_{\text{all}}), 0.2, 1.0)$ を算出。
    * ビューポート中央に配置されるパン座標 $(P_x, P_y)$ を設定し、整列直後に全体像を美しく俯瞰可能。
  * **非同期一括永続化**:
    * 整列後の新座標を `backendApi.updateBoardItem` および `backendApi.updateBoardNote` により SQLite DB へ一括永続化。
* **共通詳細情報パネル連携 (`ImageDetailPanel`)**:
  * タイムラインのビューアモーダルとムードボードのキャンバス右下で全く同一のコンポーネントを利用し、UI/UX の一貫性を担保。
  * 選択中画像の詳細をキーボードショートカット `I` またはアクションバーの「詳細情報」ボタンで即座に展開・格納。
* **画像メタデータ・圧縮率解析アルゴリズム (`imageMetadata.ts`)**:
  * **フォーマット正規化**: 拡張子および MIME タイプに基づき、大文字フォーマット名（JPEG, PNG, WebP, GIF, BMP, TIFF, AVIF等）および Camera RAW 9形式のメーカー別ラベル（`arw` → `RAW (Sony ARW)`, `cr2` → `RAW (Canon CR2)`, `cr3` → `RAW (Canon CR3)`, `nef` → `RAW (Nikon NEF)`, `raf` → `RAW (Fujifilm RAF)`, `orf` → `RAW (OM / Olympus ORF)`, `rw2` → `RAW (Panasonic RW2)`, `pef` → `RAW (Pentax PEF)`, `dng` → `RAW (Adobe DNG)`）へ統一。
  * **可逆 / 非可逆判定**:
    * PNG, BMP, GIF, TIFF: 可逆圧縮（Lossless）
    * JPEG: 非可逆圧縮（Lossy）
    * WebP / AVIF: 拡張子・mime・メタデータから判定
    * Camera RAW 9形式: `metadata.compressionRaw`（`ja`: `"カメラRAW (センサー記録データ)"` / `en`: `"Camera RAW (Sensor Data)"`、翻訳関数省略時は `"カメラRAW (センサー記録データ)"`）を返却
  * **生RGB比と圧縮率計算**:
    * 画像の非圧縮24bit RGB生データサイズを算出: $\text{RawSize} = \text{width} \times \text{height} \times 3 \text{ bytes}$
    * 削減率（Compression Ratio）: $\text{Reduction} = \frac{\text{RawSize} - \text{file\_size}}{\text{RawSize}} \times 100\%$
    * 生データ比: $\text{RawPercent} = \frac{\text{file\_size}}{\text{RawSize}} \times 100\%$
    * 1ピクセルあたり実効ビット数: $\text{bpp} = \frac{\text{file\_size} \times 8}{\text{width} \times \text{height}}$
    * 寸法不明時やBMP等の非圧縮ファイル時も適切なフォールバック表示を実施。

### 2.7 詳細画像ビューアの高品質レンダリング＆ピクセル等倍ズーム設計 (`ImageViewerModal.tsx`, `useViewerGestures.ts`)
* **速度優先（タイムライン）と品質優先（ビューア）の分離**:
  * タイムライン一覧では、スクロール性能（60fps）と省メモリを最優先し、軽量な WebP サムネイルのみを仮想スクロールで描画。
  * 詳細画像ビューアでは、しっかり鑑賞・確認する用途に特化し、原寸画像ファイル（`/raw/:id`）から同期デコード（`decoding="sync"`）で読み込み、最高品質のバイキュービック補間（`imageRendering: "auto"`）を適用。
* **原寸ピクセル等倍（1:1 Pixel Scale）アルゴリズム**:
  * 回転後の実画像寸法（$W, H$）とコンテナ表示寸法（$W_c, H_c$）から、画面フィット時の縮小率 $S_{\text{fit}} = \min(W_c / W, H_c / H)$ を算出。
  * 原寸 1 ピクセルがディスプレイの 1 ピクセルに一致するスケール倍率 $Z_{100\%} = 1.0 / S_{\text{fit}}$ を動的に計算。
  * `1` キー押下、上部ツールバーの等倍ボタン、またはダブルクリックにより、瞬時に $Z_{100\%}$（原寸等倍）とフィット表示（$Z=1.0$）をトグル切替。
* **ハードウェアアクセラレーションと高品質スケーリング**:
  * `translate3d` による 3D GPU 加速レイヤーを適用しつつ、`backfaceVisibility: "hidden"` によりズーム操作時のモアレ・ジャギーやチラつきを抑制。
  * 最大 16 倍までの高倍率ズームに対応し、高解像度写真の細部（ピント、微細な文字、テクスチャ）まで鮮明に確認可能。

---

## 3. バックエンド設計 (Backend Architecture)

### 3.1 ローカル HTTP サーバー設計 (`server.rs`)
* **固定スレッドプール**:
  * Windows 環境でのスレッド生成オーバーヘッドを排除するため、CPU コア数に応じた固定スレッドプール（8〜16スレッド）を起動。
* **サムネイル配信ハンドラ (`/thumbs/:id`) の高速配信＆実アクセス時更新検知**:
  ```text
  クライアント要求: GET /thumbs/:id
       │
       ├─ [1] 実アクセス時更新検知 (On-Access Change Detection):
       │        └─ std::fs::metadata で実ファイルの (size, mtime) を軽量確認 (< 0.05ms)
       │        └─ 変更検知時: 新 quick_hash / EXIF 再計算 → images レコード更新
       │                        → 新サムネ生成キュー投入 (High) → 503 即時返却 (リトライ誘導)
       │                        （CAS原則: 旧ハッシュのBLOBは他画像が共有している可能性があるため即時削除せず維持）
       │
       ├─ [2] インメモリ WebP キャッシュにあれば即返却 (0ms)
       ├─ [3] サムネイル専用DB (thumbnails.db) にあれば mmap ゼロコピー返却 (< 0.5ms)
       ├─ [4] 旧ファイルキャッシュ (thumbs/v1/{hash}.webp) があれば DB へ自動移行して返却 (< 1ms)
       └─ [5] サムネイル未存在の場合:
               ├─ パイプラインへ高優先度 (High) でジョブ投入
               └─ HTTPスレッドは待機せず直ちに「503 Service Unavailable」を返却 (0ms)
                  （HTTPスレッドは即解放され、次のAPI通信に影響を与えない）
  ```

### 3.2 高速サムネイル生成パイプライン (`queue.rs`, `thumbnail.rs`)
* **優先度ヒープキュー (Priority Queue)**:
  * `High`: 現在画面に見えている画像セル
  * `Mid`: 画面の周辺（先読み対象）
  * `Low`: バックグラウンド自動補完（空き時間に全件走査生成）
* **世代管理 (Generation Tracking)**:
  * ユーザーがスクロールするたびに世代番号（`generation`）をインクリメント。
  * 古い世代の待機要求は即座に破棄（パージ）され、現在見えている位置の画像に全 CPU リソースを集中。
* **EXIF IFD1 内蔵サムネイル最優先抽出アルゴリズム**:
  ```text
  元画像ファイル (source_path)
       │
       ├─ EXIF解析 (kamadak-exif)
       │   └─ IFD1 に Tag::JPEGInterchangeFormat が存在するか？
       │        ├─ [YES]: 内蔵サムネイルJPEGバイトを抽出
       │        │         └─ 数MB〜数十MBの元画像フル展開を回避
       │        │         └─ 内蔵JPEGを直接デコード・WebP化 (所要時間: 1〜3ms)
       │        └─ [NO]: 元画像全体を制限付きリーダーで安全にデコード (フォールバック)
       │
       ├─ fast_image_resize による SIMD 縮小リサイズ
       ├─ WebP lossy エンコード (品質 60.0)
       └─ サムネイル専用DB (thumbnails.db) へ BLOB 格納 (WITHOUT ROWID)
  ```

### 3.3 自動差分走査＆アイドルウォッチャー＆孤立サムネイルGC (`walker.rs`, `watcher.rs`)
* **高速走査**: `walkdir` による再帰走査と `rayon` による並行メタデータ抽出。
* **クイックハッシュ (`hash.rs`)**:
  * ファイル先頭・中間・末尾の各 64KB ＋ ファイルサイズを組み合わせた BLAKE3 ハッシュにより、巨大画像やRAWでも一瞬で重複検知・一意識別キーを生成。
* **アイドルウォッチャー**:
  * サムネイルキューが空、かつユーザー操作がないアイドル時（45秒経過後）に登録フォルダの差分スキャンを自動実行。
* **孤立サムネイル回収 (Garbage Collection: GC)**:
  * フォルダ差分スキャン完了後のアイドル時に、`thumbnails.db` のハッシュ一覧と `catalog.db` の `images` テーブルを照合。
  * 画像ファイルの更新や削除によりどの画像からも参照されなくなった孤立 BLOB（参照数 0）を特定し、安全に増分一括削除（`delete_batch`）。キューへのジョブ到着時は即座に中断。

---

## 4. データベース設計 (Database Schema)

カタログデータは SQLite データベース（WAL モード）で管理されます。

### 4.1 テーブル定義

#### ① `watched_folders` (監視対象フォルダ)
```sql
CREATE TABLE watched_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,          -- 正規化済みディレクトリパス
    added_at INTEGER NOT NULL,          -- 追加日時 (UNIXエポック秒)
    last_scanned_at INTEGER             -- 最終走査日時 (UNIXエポック秒)
);
-- Migration v8: ムードボード直接配置・クリップボード貼り付け画像用のシステム予約レコード
-- INSERT OR IGNORE INTO watched_folders (id, path, added_at, last_scanned_at) VALUES (0, '__moodboard_standalone__', 0, NULL);
```
* **スタンドアロン画像管理 (`folder_id = 0`, Migration v8)**:
  * 監視フォルダに含まれない外部ドロップ画像およびクリップボード貼り付け画像は `folder_id = 0` として `images` テーブルに登録。
  * タイムライン一覧（`get_timeline_images`）、日別/フォルダ別サマリ（`get_timeline_summary`）、監視フォルダ一覧（`get_watched_folders`）、および全体サムネイル進捗（`get_thumb_progress`）では `folder_id > 0`（`f.id > 0`）をフィルタ条件とすることで、タイムラインに一切混入させずに `thumb://` / `original://` プロトコルやフォーマットプラグイン機構を共通利用できる。

#### ② `images` (画像メタデータ)
```sql
CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_id INTEGER NOT NULL REFERENCES watched_folders(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL UNIQUE,     -- 元ファイルの絶対パス
    file_size INTEGER NOT NULL,         -- ファイルサイズ (バイト)
    file_mtime INTEGER NOT NULL,        -- ファイル更新日時 (UNIXエポック秒)
    taken_at INTEGER NOT NULL,          -- 撮影日時 (EXIFまたはmtime)
    taken_at_source INTEGER NOT NULL,   -- 0: Exif, 1: mtime
    width INTEGER,                      -- 幅 (Orientation適用後)
    height INTEGER,                     -- 高さ (Orientation適用後)
    orientation INTEGER NOT NULL DEFAULT 1, -- EXIF Orientation (1〜8)
    format TEXT,                        -- 拡張子 / フォーマット ('jpg', 'png' 等)
    quick_hash TEXT NOT NULL,           -- BLAKE3 クイックハッシュ (サムネファイル名)
    thumb_status INTEGER NOT NULL DEFAULT 0, -- 0: 未生成, 1: 生成済, 2: 失敗
    indexed_at INTEGER NOT NULL         -- カタログ登録日時
);

CREATE INDEX idx_images_taken_at_id ON images(taken_at DESC, id DESC);
CREATE INDEX idx_images_folder_id ON images(folder_id);
CREATE INDEX idx_images_thumb_status ON images(thumb_status);
CREATE INDEX idx_images_quick_hash ON images(quick_hash);
```

#### ③ `boards` (ムードボード)
```sql
CREATE TABLE boards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    background_color TEXT NOT NULL DEFAULT '#121214',
    pan_x REAL NOT NULL DEFAULT 0.0,
    pan_y REAL NOT NULL DEFAULT 0.0,
    zoom REAL NOT NULL DEFAULT 1.0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
```

#### ④ `board_items` (ボード配置アイテム)
```sql
CREATE TABLE board_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    x REAL NOT NULL DEFAULT 0.0,
    y REAL NOT NULL DEFAULT 0.0,
    width REAL NOT NULL DEFAULT 240.0,
    height REAL NOT NULL DEFAULT 180.0,
    rotation REAL NOT NULL DEFAULT 0.0,
    z_index INTEGER NOT NULL DEFAULT 0,
    crop_x REAL NOT NULL DEFAULT 0.0,
    crop_y REAL NOT NULL DEFAULT 0.0,
    crop_width REAL NOT NULL DEFAULT 1.0,
    crop_height REAL NOT NULL DEFAULT 1.0,
    flip_h INTEGER NOT NULL DEFAULT 0,
    flip_v INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
```

#### ⑤ `board_notes` (ボード配置テキストメモ: マイグレーション v5)
```sql
CREATE TABLE board_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    text TEXT NOT NULL DEFAULT '',
    x REAL NOT NULL DEFAULT 0.0,
    y REAL NOT NULL DEFAULT 0.0,
    width REAL NOT NULL DEFAULT 200.0,
    height REAL NOT NULL DEFAULT 150.0,
    color TEXT NOT NULL DEFAULT '#fef08a', -- 付箋背景カラーコード
    z_index INTEGER NOT NULL DEFAULT 0,
    is_locked INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX idx_board_notes_board_id ON board_notes(board_id);
```

#### ⑥ `bookmarks` (タイムラインしおり: マイグレーション v6)
```sql
CREATE TABLE bookmarks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    folder_id INTEGER REFERENCES watched_folders(id) ON DELETE SET NULL,
    folder_name TEXT,
    sort TEXT NOT NULL,
    scroll_top REAL NOT NULL,
    row_index INTEGER NOT NULL,
    image_index INTEGER,
    day_label TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX idx_bookmarks_created ON bookmarks(created_at DESC);
```

#### ⑦ `thumbnails` (サムネイル専用BLOBストア: `%LOCALAPPDATA%/.../cache/thumbnails.db`)
```sql
CREATE TABLE thumbnails (
    quick_hash  TEXT PRIMARY KEY,       -- BLAKE3 サンプリングハッシュ
    data        BLOB NOT NULL,          -- WebP バイナリ
    byte_size   INTEGER NOT NULL,       -- バイト数
    created_at  INTEGER NOT NULL        -- 生成日時 (UNIXエポック秒)
) WITHOUT ROWID;
```
* **WITHOUT ROWID の採用**: B-Tree リーフに直接 BLOB を配置し、インデックス引きとテーブル探索の二重ルックアップを排除して SQLite 公式ベンチマーク通りの最高速度を達成。
* **最適化 PRAGMA**: `page_size = 8192` (8KB), `mmap_size = 268435456` (256MB), `journal_mode = WAL`, `synchronous = NORMAL`。

---

## 5. 通信インターフェース仕様 (REST API)

| メソッド | パス | 機能概要 | レスポンス / 挙動 |
| :--- | :--- | :--- | :--- |
| `GET` | `/thumbs/:id` | サムネイル画像配信 | `image/webp` (キャッシュヒット時 200、生成中は 503 + Retry-After) |
| `GET` | `/raw/:id` | 原寸元画像配信 (ビューア用) | 各種 MIME タイプ (jpeg, png, 等) |
| `GET` | `/api/watch_folders` | 登録フォルダ一覧取得 | `WatchedFolder[]` (登録数、サムネ完了数、オンライン状態) |
| `POST` | `/api/watch_folders` | 新規フォルダ登録 | `{ path: string }` |
| `DELETE` | `/api/watch_folders/:id` | フォルダ登録解除 | レコードのみ削除（元ファイル保護） |
| `POST` | `/api/rescan` | フォルダ再走査実行（全フォルダを単一ワーカースレッド内で順次直列走査し、DBロック競合・CPU過熱を防止） | `{ folder_id?: number }` |
| `GET` | `/api/timeline/summary` | タイムライン日別サマリ | `{ total: number, buckets: DayBucket[], version: number }` |
| `GET` | `/api/timeline/images` | タイムライン画像一覧取得 | `GetImagesPayload` に応じた `ImageRecord[]` |
| `GET` | `/api/images/:id` | 画像メタデータ詳細取得 | `ImageDetail` (EXIF情報含む) |
| `GET` | `/api/boards` | ボード一覧取得 | `Board[]` |
| `POST` | `/api/boards` | 新規ボード作成 | `{ name: string }` → `Board` |
| `GET` | `/api/boards/:id/items` | ボード内アイテム一覧取得 | `BoardItem[]` |
| `POST` | `/api/boards/:id/items` | ボード内画像追加 | `AddBoardItemsPayload` → `BoardItem[]` |
| `PUT` | `/api/board_items/:id` | ボードアイテム更新 | `UpdateBoardItemPayload` → `BoardItem` |
| `DELETE` | `/api/board_items/:id` | ボードアイテム削除 | 200 OK |
| `GET` | `/api/boards/:id/notes` | ボード内メモ一覧取得 | `BoardNote[]` |
| `POST` | `/api/boards/:id/notes` | 新規メモ作成 | `CreateBoardNotePayload` → `BoardNote` |
| `PUT` | `/api/board_notes/:id` | メモ更新 (位置/サイズ/テキスト/色/Z/ロック) | `UpdateBoardNotePayload` → `BoardNote` |
| `DELETE` | `/api/board_notes/:id` | メモ削除 | 200 OK |
| `POST` | `/api/viewport` | 現画面表示範囲の通知 | `{ visibleIds: number[], nearbyIds: number[] }` |
| `POST` | `/api/clear_queue` | サムネイルキュー即時パージ | 古い待機リクエストを一掃解放 |
| `POST` | `/api/thumbnails/rescan_missing` | 未生成・失敗サムネ一括再作成 | 失敗ステータスリセット ＆ バックグラウンド生成開始 |
| `GET` | `/api/thumb_progress` | サムネイル全体進捗取得 | `{ done: number, failed: number, total: number, isGenerating: boolean }` |
| `GET` | `/api/thumbnails/failed` | 失敗画像レコード一覧取得 | `FailedImageRecord[]`（破損・空ファイル診断） |
| `GET` | `/api/logs` | 直近ログ取得 | `LogEntry[]`（メモリリングバッファから最新順取得） |
| `POST` | `/api/logs/open` | ログ保存先フォルダ表示 | OSファイルマネージャでログ保存先を開く |
| `GET` / `POST` | `/api/heartbeat` | フロントエンド・サーバー死活確認 | `{ alive: true, status: "ok", version: "0.1.0" }` |
| `GET` | `/api/health` | サーバーヘルスチェック | `{ alive: true, status: "ok", version: "0.1.0" }` |
| `POST` | `/api/shutdown` | バックエンド終了要求 | バックエンドプロセスを安全に終了 |

---

## 6. プロセス・ライフサイクルとシステムトレイ設計

```mermaid
flowchart LR
    subgraph OS ["OS ネイティブ環境 (Windows / macOS / Linux)"]
        Tray["システムトレイ (Taskbar / MenuBar / AppIndicator)"]
        Protocol["カスタムURIプロトコル (imagemediaviewer://)"]
    end

    subgraph Backend ["バックエンドサーバー (Rust / Port 14201)"]
        MainWindow["Tauri メインウィンドウ (WebView2 / React UI)"]
        NativeIPC["Tauri Native IPC (メモリ内通信)"]
        CustomProtocol["カスタム URI プロトコル (thumb://, original://)"]
        TrayHandler["トレイイベントハンドラ (TrayIcon)"]
        ScannerCore["バックグラウンド走査 / サムネ生成"]
        SettingsManager["設定永続化 (app_settings.json)"]
    end

    Tray -->|左クリック / 右クリックメニュー| AppProcess
    TrayHandler -->|クライアントを開く| MainWindow
    TrayHandler -->|常駐するトグル| SettingsManager
    MainWindow <-->|IPC| NativeIPC
    MainWindow <-->|サムネ・画像取得| CustomProtocol
```

### 6.1 ポートレス一体化とタスクトレイ常駐制御 (Portless Lifecycle & Tray)
* **ポートレス一体型アーキテクチャ**:
  * TCP/IPポート（14201 等）を開かないポートレス構成を採用。
  * データ通信は Tauri Native IPC（メモリ内メッセージパイプ）、画像・サムネイル配信は内部プロトコル（`thumb://`, `original://`）で直接完結。
  * ポート競合、ファイアウォール警告、およびサーバー・クライアント間の非同期による片肺停止を根本的に解消。
* **タスクトレイ常駐ライフサイクル**:
  * **デフォルト常駐（ON）**: メインウィンドウの「×」ボタンを押した際、`WindowEvent::CloseRequested` を捕捉して `api.prevent_close()` を実行し、ウィンドウを非表示（Hide）にしてタスクトレイに常駐。
  * **ウィンドウの復元**: タスクトレイアイコンの左クリック、または右クリックメニューの「クライアントを開く」から、非表示中のメインウィンドウを最前面に即座に再表示。
  * **停止**: タスクトレイメニューの「終了」を実行することで、アプリケーション全体を停止（`app_handle.exit(0)`）。
* **「常駐する」設定メニューと設定の永続化**:
  * タスクトレイ右クリックメニューに「✔ 常駐する」（`CheckMenuItem`）を搭載。初期状態は **ON**。
  * クリックにより ON / OFF を切り替え可能。設定値は `%APPDATA%\com.imagemediaviewer.desktop\app_settings.json` へ自動保存され、次回起動時にも復元。
  * **OFF の場合**: メインウィンドウの「×」ボタンを押すと、トレイに残らずアプリケーション全体が即座に終了。
* **トレイ右クリックメニュー構成**:
  * **クライアントを開く**: メインウィンドウを表示・最前面化。
  * **✔ 常駐する**: 常駐モードの有効/無効を切り替え（設定は自動保存）。
  * ──────────────（セパレータ）
  * **フォルダを再走査**: 登録済みフォルダの差分スキャンをバックグラウンド実行。
  * **データフォルダを開く**: カタログDBおよびサムネイルキャッシュのディレクトリをOSファイルマネージャで開く。
  * **ログフォルダを開く**: ログ保存先ディレクトリを開く。
  * ──────────────（セパレータ）
  * **終了**: アプリケーション全体を終了。

### 6.2 通信状態監視と再接続 (Heartbeat & Multi-platform Recovery)
* **常時監視**: クライアント上部右側の `ConnectionStatusIndicator` により、定期ハートビート（`/api/heartbeat`）で通信状態を可視化。
* **多重起動防止型ワンクリック起動**:
  * カスタムプロトコル `imagemediaviewer://launch` のターゲットを、クライアント起動スクリプト（`run.bat`）からサーバー専用ランチャー（`run-server.bat`）へ設定。
  * `run-server.bat` はリリース版バイナリ（`image-media-viewer.exe`）を優先探索し、`--server-only` 引数を渡して WMI（`Win32_Process.Create`）経由で呼び出し元の親プロセス（ブラウザやシェル等の Job Object）から切り離された独立バックグラウンドプロセスとして起動。
  * バックエンドバイナリ起動時の無条件クライアント表示呼び出し（`launch_client()`）を NOP 化することで、サーバー起動時に余計な Chrome ウィンドウがもう一つ開いてしまう多重起動問題を抑止。すでに開いているクライアント画面のみが自動再接続されてシームレスに継続利用可能。
  * フロントエンドからの呼び出しは、最新の Chromium セキュリティポリシー（iframe からの外部プロトコル遮断）に対応し、トップレベルナビゲーション（`window.location.href = "imagemediaviewer://launch"`）を採用。タイマーと段階的バックオフリトライ（1.2秒、3秒、5秒、7.5秒）により、画面遷移を発生させず接続復旧を待機。
* **URI プロトコルの自動登録と自己修復**:
  * バックエンド本体（`image-media-viewer.exe`）の初期化エントリポイント（`lib.rs` 内 `ensure_custom_protocol_registered()`）およびデスクトップランチャー（`run.ps1`）の双方に、Windows レジストリ（`HKCU:\Software\Classes\imagemediaviewer`）の自動登録・自己修復ロジックを統合。
  * インストーラーによるインストール後（`C:\Program Files\ImageMediaViewer` 等）の初回起動時でも、バッチスクリプトに依存せず自身の EXE フルパス（`image-media-viewer.exe --server-only "%1"`）が管理者権限不要（HKCU）で即座に登録される。
  * プロジェクト移動、再インストール、ポータブル展開時にも常に現在実行中の EXE パスへ自動同期。
  * プロトコルハンドラ呼び出し時に OS から渡される引数（`%1`）を安全に受け取れるコマンドライン構文を採用。
  * バッチファイル（`run-server.bat`）内の構文エラーを防止し、CRLF 改行コードを保証。インストーラ配布物（`bundle.resources`）にも同梱。
* **OS自動判定によるクロスプラットフォーム回復対応**:
  * フロントエンドがユーザーの `navigator.userAgent` / `navigator.platform` から稼働OS（Windows / macOS / Linux）を自動判定。
  * 手動回復用コマンドのコピーボタンを、Windows環境では `.\run-server.bat`、macOS / Linux 環境では `./run-server.sh` に自動で切り替え。
* **段階的自動リトライ機構とユーザーフィードバック**:
  * URIスキーム呼び出し直後、ボタン上に「サーバー起動を試行中...」とスピナーを表示。
  * OSプロセス起動のタイムラグ（1.2秒、3秒、5秒、7.5秒）を考慮した段階的自動再接続リトライを実施し、復旧成功率を大幅に向上。万一自動起動しない場合もワンクリックで起動コマンドをコピーして手動実行可能。
* **自動復帰**: 切断状態からサーバーが再起動・復帰した場合、自動的にタイムラインや画像サマリを再同期。

---

## 7. ログ・エラー診断アーキテクチャ (Logging & Diagnostics)

```mermaid
flowchart TD
    subgraph Engine ["ネイティブエンジン内部"]
        TracingEvents["tracing イベント\n(info!, warn!, error!)"]
        CustomLayer["カスタムレイヤー\n(MemoryAndFileLoggerLayer)"]
        LogMgr["ログマネージャ\n(LogManager)"]
        LogFile["ログファイル永続化\n%APPDATA%/.../logs/app.log"]
        RingBuffer["インメモリリングバッファ\n(直近500件)"]
    end

    subgraph StatusManagement ["サムネイル状態管理"]
        Queue["キューワーカー (queue.rs)"]
        Repo["DBリポジトリ (repo.rs)"]
        CatalogDB[("カタログDB (imagesテーブル)")]
    end

    subgraph ClientDiag ["クライアントUI (診断)"]
        StatusBar["StatusBar (進捗・失敗バッジ)"]
        LogModal["LogViewerModal (ログ・失敗一覧)"]
        Tray["システムトレイメニュー"]
    end

    TracingEvents --> CustomLayer
    CustomLayer --> LogMgr
    LogMgr --> LogFile
    LogMgr --> RingBuffer

    Queue -->|生成失敗時 (thumb_status=2)| Repo
    Repo -->|未生成(0)と失敗(2)を厳密分離| CatalogDB
    Queue -->|エラー詳細・パス・画像ID出力| TracingEvents

    RingBuffer -->|GET /api/logs| LogModal
    CatalogDB -->|GET /api/thumbnails/failed| LogModal
    CatalogDB -->|GET /api/thumb_progress| StatusBar
    Tray -->|POST /api/logs/open| LogFile
```

### 7.1 ログ多層出力とインメモリバッファ
* **多層出力パイプライン**:
  * `tracing-subscriber` のカスタム `Layer` 実装により、標準出力へのリアルタイム出力と同時に、ファイル永続出力および最新500件のインメモリリングバッファへ逐次記録。
* **ファイル永続化**:
  * `%APPDATA%\com.imagemediaviewer.desktop\logs\app.log` へ常時アペンド保存。Windows GUI / 非表示バックグラウンド稼働時でもログが消失しない。
* **低レイテンシAPI取得**:
  * クライアントは `/api/logs` により、ディスク読み取り負荷なしにインメモリバッファから瞬時に直近ログを取得可能。

### 7.2 サムネイル生成失敗管理と無限ループ防止
* **状態コードの厳密分離**:
  * `thumb_status = 0`: 未生成（生成対象）
  * `thumb_status = 1`: 生成完了
  * `thumb_status = 2`: 生成失敗（破損画像、0バイトファイル、未対応動画/特殊形式等）
* **補充ループ防止**:
  * `get_pending_thumb_sources` で `thumb_status = 0` のみを抽出対象とし、失敗した画像（`thumb_status = 2`）がキューへ延々と再投入される無限ループを防止。
* **原因特定・診断UI**:
  * `StatusBar` で「○件完了 / △件失敗」を明確に示し、ワンクリックで `LogViewerModal` を起動。失敗画像のパス・サイズ・形式を確認し、エクスプローラでの直接確認およびワンクリック再試行（リセット＆再スキャン）を実行可能。

---

## 8. 省電力・静音スロットリングアーキテクチャ (Eco & Quiet Throttling)

常駐型デスクトップアプリケーションとして、長期間のバックグラウンド稼働時にCPUファンが高速回転したりCPU使用率を無駄に消費しないための多層スロットリング制御を実装しています。

```mermaid
flowchart TD
    subgraph IdleDetection ["アイドル監視制御 (watcher.rs)"]
        IdleCheck{"パイプラインが\nアイドルか？"}
        CoolingTimer{"30秒間の\nクーリング経過？"}
        IntervalTimer{"前回の走査から\n5分経過？"}
    end

    subgraph ThrottledScan ["省電力スロットル走査 (walker.rs)"]
        WalkLoop["ファイル走査ループ (WalkDir)"]
        SleepWalk["100ファイル毎に 5ms 休止"]
        UserInterrupt{"ユーザー操作検知\n(!is_idle)"}
        Abort["走査を即座に中断して譲る"]
        IndexLoop["メタデータ抽出・DB登録"]
        SleepIndex["100件毎に 30ms 休止"]
    end

    subgraph PipelineThrottling ["パイプライン省電力制御 (queue.rs)"]
        JobType{"ジョブ優先度判定"}
        HighMid["High / Mid (表示中)"]
        FastProcess["休止なし・最高速生成 (1〜2ms)"]
        LowJob["Low (バックグラウンド)"]
        CoolingSleep["生成後に 20ms 休止 (ファン回転抑止)"]
        EmptyWait["ヒープ空・未生成なし時は 60秒 静止待機 (CPU 0.0%)"]
    end

    IdleCheck -->|Yes| CoolingTimer
    CoolingTimer -->|Yes| IntervalTimer
    IntervalTimer -->|Yes| WalkLoop

    WalkLoop --> SleepWalk
    WalkLoop --> UserInterrupt
    UserInterrupt -->|Yes| Abort
    UserInterrupt -->|No| IndexLoop
    IndexLoop --> SleepIndex

    JobType -->|表示要求| HighMid --> FastProcess
    JobType -->|バックグラウンド| LowJob --> CoolingSleep
    JobType -->|キュー空| EmptyWait
```

### 8.1 アイドル走査スロットリング (walker.rs & watcher.rs)
* **適正な実行インターバルとクーリング期間**:
  * 差分走査の間隔を従来の45秒から **5分（300秒）** に拡大。
  * サムネイルパイプラインがアイドルになった後、**30秒間のクーリング期間** を待機してから走査を開始し、ユーザーの連続作業の合間に無駄なI/Oが発生するのを抑制。
* **Walking フェーズの I/O スロットリング**:
  * 100ファイル走査するごとに **5ms のスレッド休止** を挿入。ディスクI/Oキューの過熱とCPUコアへの負荷集中を防ぎ、平均CPU負荷 1〜3% で静かに走査を完了。
* **ユーザー最優先の即時中断 (Preemption)**:
  * バックグラウンド走査中、50ファイル毎および各バッチ処理時にパイプラインのアイドル状態を監視。ユーザーがスクロールや画像クリック等を行った場合は、即座に走査を安全中断してCPU・ディスクリソースを最優先でUIへ明け渡す。
* **Indexing フェーズの負荷分散**:
  * メタデータ抽出バッチを100件単位に縮小し、バッチ毎に **30ms のクーリング休止** を挿入。

### 8.2 バックグラウンドサムネイル生成のクーリング休止 (queue.rs)
* **表示中ジョブとバックグラウンドジョブの分離**:
  * ユーザーが見ている画面（High / Mid 優先度）は休止なしで **最速生成（1〜2ms / 枚）** を維持。
  * 画面外の事前生成（Low 優先度）は、1枚のサムネイル生成完了ごとに **20ms のクーリング休止** を挿入。
  * これにより、何千枚ものサムネイルを連続生成している最中でも、CPU使用率は 10〜15% 程度に抑制され、**ノートPCやデスクトップのCPUファンが唸るのを確実に防止**。

### 8.3 ワーカースレッドのアイドル待機 (queue.rs)
* **無駄な定期起床の抑止**:
  * キューが空で未生成サムネイルもない定常時、ワーカースレッド群の条件変数タイムアウトを従来の5秒から **60秒** へ延長。
  * 常駐アイドル時のCPU使用率は **0.0%** を維持し、バッテリー消費や発熱を最小限に抑える。
  * 新規画像の追加や表示スクロールが発生した際は、`Condvar::notify_one` / `notify_all` により **0ミリ秒で即座に起床** するため、応答性への悪影響は皆無。

---

## 9. 多言語対応 (i18n) アーキテクチャ

ImageMediaViewer は、プログラム本体のロジックと言語リソースを分離し、外部ライブラリ（i18next 等）を追加せずに型安全・超軽量・ゼロアロケーションの独自多言語機構を採用しています。

```mermaid
flowchart LR
    subgraph Frontend ["フロントエンド (React / TypeScript)"]
        UIComp["UIコンポーネント (t() / useTranslation)"]
        StoreLocale["Zustand store (locale: ja | en)"]
        Fallback["透過的フォールバック (enマスター)"]
        JaRes["日本語リソース (ja.ts)"]
        EnRes["英語マスターリソース (en.ts)"]
    end

    subgraph Backend ["バックエンド (Rust / Tauri v2)"]
        Tray["OSタスクトレイメニュー (update_tray_locale)"]
        Settings["設定永続化 (app_settings.json)"]
        RustLocales["Rust言語リソース (locales.rs)"]
    end

    StoreLocale -->|言語変更| UIComp
    UIComp --> Fallback
    Fallback --> JaRes
    Fallback -. "翻訳未達キー" .-> EnRes
    StoreLocale -->|backendApi.setLocale| Settings
    Settings --> Tray
    Tray --> RustLocales
```

### 9.1 フロントエンド多言語機構 (`src/locales/`)
* **独立言語リソース部品 (`en.ts`, `ja.ts`)**:
  * 英語 (`en.ts`) をマスター型定義（`TranslationSchema`）とし、すべてのカテゴリ（`sidebar`, `statusBar`, `timeline`, `viewer`, `metadata`, `moodboard`, `logModal`, `connection`, `addToBoardModal`, `errorBoundary` 等）のキー構造を型推論。
  * 新たな言語を追加する際は、単に辞書オブジェクト（`zh.ts`, `es.ts` 等）を追加・登録するだけで容易に拡張可能。
* **開発先行時の自動英語フォールバック**:
  * 機能開発が先行し、特定言語リソースへの翻訳登録が追いつかない場合でも、キー単位で自動的に英語マスターリソースから取得して表示。未翻訳箇所でアプリがクラッシュしたりキー名（`timeline.toolbar.reload` 等）がそのまま露出することを防止。
* **ホットパスのゼロアロケーション・性能劣化防止**:
  * タイムライン仮想スクロールグリッド（`GridCell`）等、1秒間に数百回呼び出される可能性のあるホットパスでのオーバーヘッドを徹底排除。
  * `getNestedValue`: ドット区切り文字列（`category.item`）を split 配列生成せず、`indexOf('.')` で直接切り出すゼロヒープアロケーション検索を実装。
  * 置換パラメータ（`{param}`）が含まれない静的テキストは、正規表現マッチングをバイパスして即座に返却。
* **UI言語切替トグル**:
  * サイドバー下部に「日本語 / English」切り替えUIを常設。LocalStorage およびバックエンド設定へ即時永続化。

### 9.2 Rust バックエンド多言語機構 (`src-tauri/src/locales.rs`, `tray.rs`)
* **タスクトレイの動的言語切替**:
  * OSタスクトレイのメニュー（「メイン画面を開く」「常に最前面表示」「常駐する」「終了」）およびトレイアイコンのツールチップを、アプリを再起動することなく実行時に即座に切り替え。
  * `setup_system_tray` 時に作成した各メニューアイテムのハンドルを `TrayMenuHandles` 構造体として `app.manage` に保持し、`set_locale` コマンド呼び出し時に `tray.rs` の `update_tray_locale` が各ハンドルの `set_text` を呼んで即時更新。
* **ゼロアロケーション `&'static str` 参照**:
  * バックエンドのトレイメッセージはヒープ割り当てを行わず、静的参照（`&'static TrayMessages`）を直接返却。未知の言語コードに対しても英語（`TRAY_EN`）へ安全にフォールバック。
* **設定の自動同期永続化**:
  * 言語設定は `AppSettings` の `locale` フィールドにシリアライズされ、次回起動時もトレイメニューおよびUIが前回の言語で復元。

---

## 10. モバイル & タッチジェスチャー設計 (Mobile & Touch Gesture Architecture)

Android 実機および Android Studio エミュレータ環境におけるドラッグ・ピンチ・スワイプ等のタッチ操作を保証するため、フロントエンドのイベントパイプラインを最新の Web 標準（Pointer Events & Touch Events）へ刷新し、Windows デスクトップ版の操作性を損なうことなくマルチプラットフォーム展開を実現しています。

```mermaid
flowchart TD
    subgraph Input ["入力イベントソース"]
        Mouse["マウス (PC)"]
        Touch1["1本指タッチ (モバイル)"]
        Touch2["2本指マルチタッチ (ピンチ)"]
        Pen["スタイラスペン"]
    end

    subgraph Pipeline ["統一イベントハンドラ (Pointer & Touch)"]
        PE["Pointer Events (onPointerDown / Move / Up)\nsetPointerCapture()"]
        TE["Touch Events (passive: false)\ntouch-action: none"]
        MathUtil["gestureMath ユーティリティ\n(クランプ・比率・スワイプ判定)"]
    end

    subgraph Actions ["各画面のジェスチャー動作"]
        ViewerAction["画像ビューア\n・2本指ピンチズーム&パン\n・等倍時左右スワイプ送り\n・ダブルタップ等倍トグル\n・ズーム時ドラッグパン"]
        BoardAction["ムードボード\n・2本指キャンバスピンチズーム&パン\n・アイテム/メモ/ハンドルの追従ドラッグ\n・任意角度回転/リサイズ/クロップ"]
        TimelineAction["タイムライン & スクラバー\n・指スクラバー高速スクロール\n・縦スクロール保護 (矩形選択誤発火防止)"]
        SidebarAction["サイドバー\n・上下移動ボタン(▲/▼)による並び替え"]
    end

    Mouse --> PE
    Pen --> PE
    Touch1 --> PE
    Touch1 --> TE
    Touch2 --> TE

    PE --> MathUtil
    TE --> MathUtil

    MathUtil --> ViewerAction
    MathUtil --> BoardAction
    MathUtil --> TimelineAction
    MathUtil --> SidebarAction
```

### 10.1 Pointer Events API への統一と PointerCapture
* **マウス・タッチ・ペンの統一パイプライン**:
  * `MouseEvent`（`onMouseDown`, `onMouseMove`, `onMouseUp`）のみに依存していた旧実装から、最新の `PointerEvent` へ統一。
  * `e.currentTarget.setPointerCapture(e.pointerId)` を呼ぶことで、移動中にポインターが要素の枠外へ飛び出しても確実にイベントを追従させ、画面外で指を離した際も確実に完了・位置永続化を実行。
* **`touch-action: none` の徹底**:
  * ビューア画像領域、ムードボードキャンバス、スクラバー等のドラッグ操作要素に CSS `touch-action: none` を適用。
  * Android WebView 標準のオーバースクロールやジェスチャーナビゲーション（戻る・進む）によるイベント中断（`pointercancel`）を遮断。

### 10.2 画像ビューアのタッチジェスチャー (`useViewerGestures.ts`, `gestureMath.ts`)
* **2本指ピンチズーム＆中心点パン**:
  * `calculateDistance` および `calculatePinchZoom` により、2本指の距離変化から直感的な拡大縮小倍率（0.5〜16倍）を算出。
  * `calculateZoomCenterPan` により、ピンチ中心点の移動に合わせたスムーズなパン追従を実現。
* **等倍時の左右フリック／スワイプ送り**:
  * 等倍（`zoom <= 1.05`）表示時は、横スワイプ移動量（`detectSwipeDirection`）を判定し、左右へのフリックで前後の画像へ即座にページ送り。
* **ダブルタップ等倍トグル**:
  * 300ms 以内の連続タップを検知し、元画像の解像度に基づいた原寸等倍（1:1 ピクセル）と画面フィットをワンアクションで切り替え。

### 10.3 ムードボードキャンバスのマルチタッチ対応 (`MoodboardCanvas.tsx`)
* **2本指ピンチによるキャンバスズーム＆パン**:
  * キャンバス全体に対して 2本指タッチを監視し、キャンバスのピンチイン/ピンチアウトズームおよび2本指パン移動をサポート。
* **アイテム・メモ・ハンドルのドラッグ操作**:
  * アイテム移動、回転ハンドル、リサイズハンドル、メモ移動・リサイズ、クリッピング矩形選択のすべてを PointerEvent 化。
  * ポインターキャプチャにより、指でハンドルを隠してしまうような小さなUIでも外れることなく快適に操作可能。

### 10.4 タイムラインとサイドバーのモバイル最適化 (`VirtualTimeline.tsx`, `Sidebar.tsx`, `TimelineScrubber.tsx`)
* **スクラバーのポインタードラッグ**:
  * タイムライン右端の高速スクロールバーを PointerEvent 化し、指でなぞるだけで数万枚のライブラリを瞬時にスクロール可能に。
* **タイムライン縦スクロールの保護**:
  * モバイル環境（`isMobileEnvironment`）およびタッチ操作時（`pointerType === "touch"`）は、デスクトップ用のドラッグ矩形選択（ラバーバンド選択）を抑止し、指による上下フリックスクロールを最優先。
* **サイドバーのフォルダおよびムードボード並び替え**:
  * モバイル環境（`isMobileEnvironment`）では行内の上下移動ボタン（▲ / ▼）によりタップ操作で並び替え可能。
  * デスクトップ環境では、子要素のポインタイベント分離（`pointer-events-none`）と `dataTransfer` 経由の確実なインデックス授受により、チラつきや解除のない安定したドラッグ＆ドロップ並び替えを実現。
  * フォルダ（`imv_folder_order`）およびムードボード（`imv_board_order`）の順序を `localStorage` に永続化。また、ムードボードのDBクエリ（`get_boards`）を `created_at ASC, id ASC` で固定することで、閲覧や自動カメラ保存に伴う意図しない並び順変動を根絶。

---

## 11. システム最適化およびモバイル・デスクトップ統合設計（Phase 1〜3）

### 11.1 データベース＆ファイル I/O 最適化 (`migrations.rs`, `repo.rs`, `walker.rs`)
* **同一ハッシュのサムネイルキャッシュ共有**:
  * 走査時に計算された `quick_hash` が同一である既存画像が存在する場合、サムネイルBLOBを再生成せず既存キャッシュを参照・共有。重複画像の無駄なデコード・エンコード処理をスキップ。
* **複合インデックス追加（Migration v7）**:
  * `CREATE INDEX IF NOT EXISTS idx_images_folder_filepath ON images(folder_id, file_path ASC);`
  * フォルダ内走査時の既存レコード突き合わせおよびパス検索をインデックスシーク化。
* **プリペアドステートメントキャッシュ (`prepare_cached`)**:
  * 頻繁に発行されるタイムライン画像取得、サマリ集計、ボード取得、しおり取得クエリをキャッシュし、SQLパース・コンパイルオーバーヘッドを削減。
* **ディスク I/O の 1 ハンドル集約**:
  * ファイル走査（`walker.rs`）時、1画像に対して `File::open` を1度だけ行い、`calculate_quick_hash_from_file` と `extract_metadata_from_file` で同一ファイル記述子（Seek対応）を共有。
  * `File::open` 発行回数とOSファイルハンドル確保のコストを 50% 削減。
* **走査時メモリ半減（インプレース削除検知）**:
  * `existing_map` を初期化後、走査で見つかったパスを `remove` していくことで、実ファイル一覧用の追加 `HashSet` を排除。走査完了時に残ったエントリを削除対象とすることで、メモリ消費を約 50% 圧縮。
* **低優先度サムネイルのバッチコミット**:
  * バックグラウンドサムネイル生成結果を 100件単位または最大 1,500ms 間隔で `flush_low_batch`（`thumb_store.put_batch` + `update_thumb_status_batch`）にまとめ、SQLite トランザクション発行頻度を大幅に削減。

### 11.2 進捗管理とイベント駆動設計 (`state.rs`, `queue.rs`, `useBackendEvents.ts`)
* **アトミックカウンタによる O(1) 進捗集計**:
  * サムネイルの完了数・失敗数・総数を `AtomicI64`（`thumb_done`, `thumb_failed`, `thumb_total`）で常時管理。
  * `get_thumb_progress` 呼び出し時の SQLite テーブルフルスキャンを排除し、O(1) メモリアクセス化。
* **200ms スロットリングによるイベント通知**:
  * ワーカースレッドがサムネイルを生成するごとに `emit_thumb_progress_throttled` を呼び出し、200ms 間隔または全件完了時のみ `thumb-progress` をフロントエンドへ送出。IPCバスの詰まりを防止。
* **定周期ポーリングおよび不要ハートビートの廃止**:
  * クライアントの `useBackendEvents.ts` に存在していた 1.2秒ごとの `getThumbProgress` 定期ポーリングを削除。Tauri イベント駆動（`scan:progress`, `thumb:progress`, `catalog:changed`）へ一本化。
  * `useWindowState.ts` 内の 2.5秒ごとの HTTP `/api/heartbeat` 送信を削除し、クライアント・サーバー双方の無駄な CPU ウェイクアップを排除。

### 11.3 仮想スクロール最適化 (`VirtualTimeline.tsx`, `usePagedImages.ts`, `useScrollVelocity.ts`)
* **仮想スクロール高さスケール圧縮**:
  * 推定全高が 8,000,000px を超える超巨大ライブラリ（数万〜数十万枚）において、ブラウザの描画・レイアウト限界を超えないよう最大高さ 8,000,000px へのスケール圧縮（`scaleCompression`）を適用。
  * スクロールオフセット（`observeElementOffset` / `scrollToFn`）を実スクロール量と仮想スクロール量の双方向比率マッピングとし、行自体の高さ（`virtualRow.size`）を潰すことなくビューポート相対位置へ正確に配置することで、行同士の重複や空白化を防止。
* **O(1) 日付ヘッダ参照**:
  * `TimelineRow` の `cells` 行に所属日付 `day` を保持させ、現在可視行の特定時に過去数千行を遡る線形探索ループを廃止。O(1) で即座に現在日付ラベルを解決。
* **`overscan` の最適化**:
  * 事前描画バッファを 12行から 4行へ最適化。レンダリングDOM要素数および画像読込要求数を削減。
* **共有ページキャッシュ (`usePagedImages.ts`)**:
  * コンポーネント個別インスタンス管理だったページキャッシュをモジュールシングルトンマネージャー（`SharedPageCacheManager`）へ統合。
  * `VirtualTimeline` でフェッチされたページデータを `TimelineToolbar` や `ImageViewerModal` が即座に参照可能とし、空振りや重複フェッチを解消。
* **スクロール速度監視の 400ms スロットリング (`useScrollVelocity.ts`)**:
  * 800px/s 超過時の `backendApi.clearQueue()` 呼び出しを 400ms スロットルし、高速スクロール中の IPC 乱発を防止。

### 11.4 モバイル体験強化 (`StatusBar.tsx`, `GridCell.tsx`, `useBackNavigation.ts`, `MoodboardCanvas.tsx`)
* **Android 13+ (API 33+) メディア権限対応**:
  * Android 13以降で変更された細分化パーミッション（`READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`）を AndroidManifest に宣言し、安全な画像アクセスを実現。
* **初期セルサイズとステータスバー列数調整**:
  * モバイル環境での初期セルサイズを 96px に設定（3〜4列の適正密度を自動確保）。
  * コンパクト画面（`isCompact`）時、下部ステータスバーに縮小・拡大（列数増減）ボタンを常設し、多言語対応ツールチップを提供。
* **タッチ長押し（500ms）複数選択 (`GridCell.tsx`)**:
  * タッチデバイスにおいて 500ms の長押しで複数選択モードへ直感的に移行。誤操作防止のため移動距離 > 10px でキャンセル。バイブレーション連動。
* **Android 戻るボタン階層ナビゲーション (`useBackNavigation.ts`)**:
  * `window.history` / `popstate` とストア状態を連動させ、最上位ダイアログ（Log / AddToBoard）→ ビューア → 複数選択解除 → ムードボードからタイムラインへ復帰 → モバイルサイドバー閉の優先順序で安全に 1段ずつ戻すUXを実現。UIボタンによるクローズ時も履歴スタックと同期。
* **ムードボード LOD (Level of Detail) 制御 (`MoodboardCanvas.tsx`)**:
  * 俯瞰表示時は軽量なサムネイル（`thumbUrl`）を表示し、選択時、クロップ時、または実効表示サイズが大きい場合のみ高解像度元画像（`rawSrc`）をロード。大量画像配置時のメモリ消費を抑制。

### 11.5 クロスプラットフォーム・ビルド整合性とリンカー設計 (`build.rs`, `scripts/build-android.mjs`, `scripts/clean-target-readonly.mjs`)
* **ビルドスクリプト（`build.rs`）におけるターゲットOS/環境の動的検証**:
  * Windowsホスト環境上で Android ターゲット（`aarch64-linux-android` 等）向けクロスコンパイルを行う場合、ホストOSではなくターゲット環境変数 `CARGO_CFG_TARGET_OS`（`windows`）および `CARGO_CFG_TARGET_ENV`（`msvc`）を動的に判定。
  * Android NDK Clang リンカー等の非MSVCツールチェーンに対して不要または不正なリンカー引数が渡されるのを隔離・防止。
* **Windows NTFS ReadOnly 属性自動解除パイプライン (`scripts/clean-target-readonly.mjs`)**:
  * Windows 環境において `src-tauri/target` や `CARGO_TARGET_DIR`、Android `app/build` 配下のディレクトリに NTFS ReadOnly 属性が付加された場合、Cargo 内部の `autocfg` 等が `output path is not a writable directory` でパニックを起こし終了コード 101 でビルドが停止する。
  * これを根本から予防するため、高速・確実な native コマンド `cmd /c attrib -r /s /d` を用いた一括解除スクリプト（`scripts/clean-target-readonly.mjs`）を新設。
  * `package.json` の `prebuild:installer` / `pretauri:build` フック、および `scripts/build-android.mjs` のビルド開始・ターゲット設定直後の各ポイントで自動実行するようパイプラインを統合。
* **ビルドパイプラインの検証**:
  * **Windows Installer**: `npm run build:installer`（`tauri build`）により MSI および NSIS インストーラーが正常生成されることを確認。
  * **Android Release**: `npm run build:android:release`（`scripts/build-android.mjs --release`）により、NDK Clang ツールチェーンおよび Gradle による Universal Release APK（`app-universal-release.apk`）が正常生成されることを確認。

---

## 12. プラグインアーキテクチャおよび機能拡張設計

### 12.1 バックエンド・完全分離型動的プラグインランタイム機構 (`src-tauri/src/plugins/`)
* **動機と本体からの完全分離・独立バイナリ化**:
  * 独自バイナリ画像形式や専門ソフトウェア形式（CLIP STUDIO PAINT 等）のデコード・抽出ロジックを本体コードに統合・ハードコードすると、フォーマットの追加や修正のたびにアプリ本体全体の再コンパイル（`cargo build`）が必要となる。
  * これを抜本的に解決するため、特定形式のデコード・抽出ロジックおよび固有IDハードコード（`format.clipstudio` や専用コマンド `open_in_clip_studio`）を本体コアから完全に撤廃し、**独立バイナリ（C-ABI動的ライブラリ `cdylib` および独立実行バイナリ `bin`）として完全分離**。
  * マニフェストファイル（`plugin.json`）と独立バイナリを配置（またはGUIからインポート）するだけで、本体の再ビルドや設定ファイルの手動編集を一切行うことなく動的ロード・実行できるアーキテクチャを確立。
* **マニフェスト（`plugin.json`）駆動の画像抽出エンジン (`plugins/extractor.rs`, `plugins/runtime.rs`)**:
  * `binary`: 独立ビルドされた動的ライブラリ（`cdylib`）または独立実行CLIバイナリ（`bin`）をロード・実行する抽出器。
    * **C-ABI 動的呼び出し (`libloading`)**: プラットフォーム固有ライブラリ（`.dll` / `.so` / `.dylib`）を動的ロードし、エクスポート関数（`imv_plugin_init`, `imv_plugin_extract_metadata`, `imv_plugin_extract_preview`, `imv_plugin_free_buffer`）をインメモリで高速直接呼び出し。
    * **独立CLIプロセスフォールバック**: C-ABI ロード失敗時や別プロセス分離実行環境において、CLIコマンド（`metadata`, `preview-pipe`）へフェイルセーフに自動フォールバック。
  * `binary_slice`: ヘッダやシグネチャ（16進文字列またはASCII）による画像バイナリ切り出し。
  * `command`: 外部ツールやスクリプト（`tools/xxx.exe "{input}" "{output}"` 等）を実行してサムネイル・プレビューを抽出。
* **ワイルドカード既定有効化と否定ルール (`is_plugin_enabled_by_patterns`)**:
  * 既定の `enabled_plugins` を `["*", "format.*"]` とし、新しいプラグインを導入した際に `app_settings.json` を手動編集せずとも即座に自動認識・有効化される設計を採用。
  * 特定プラグインをUIから個別に無効化する場合は `"!<plugin_id>"`（例: `"!format.clipstudio"`）の否定パターンを優先評価することで、ワイルドカード下でもクリーンな個別ON/OFF制御を実現。
* **GUIからのワンクリック導入・ZIP展開機構 (`commands::install_plugin_from_path`)**:
  * ユーザーが `.zip` アーカイブ、プラグインフォルダ、または `plugin.json` を指定してインポートできる `install_plugin` IPC コマンドを実装。
  * 新規外部クレート依存を増やさず、OS標準の `tar -xf`（Windows 10/11+, macOS, Linux 標準搭載）および Windows PowerShell `Expand-Archive` フォールバックを用いて一時ディレクトリへ展開し、マニフェスト検証後に `%APPDATA%\com.imagemediaviewer.desktop\plugins\<folder>` へ配置・即時リロード＆監視フォルダ差分再走査を実行。
* **スキャナーの動的走査拡張と確実なインデックス合流**:
  * **網羅的探索パス (`get_plugin_search_dirs`)**:
    * 実行ファイル直下（`<exe_dir>/plugins`）、Tauriリソース配下（`<exe_dir>/../plugins`）、開発環境（`CARGO_MANIFEST_DIR/../plugins`）、ユーザーデータディレクトリ（`%APPDATA%/.../plugins/`）を網羅的に探索。
  * **優先順位制御**: ユーザーデータディレクトリの定義が最も高い優先度を持ち、同IDのプラグインが存在する場合はユーザー定義が同梱定義をオーバーライド。
  * **スレッドセーフな動的レジストリ (`plugins/format.rs`)**:
    * `FormatPluginRegistry` の内部状態を `RwLock` で保護し、インストール済みプラグイン一覧取得（`list_installed_plugins`）や実行中のホットリロード、並列サムネイル生成時の安全な参照を保証。

### 12.2 ClipStudio形式等の完全独立プラグイン化および個別配布パッケージ (`plugins-src/clipstudio/`)
* **自己完結型クレートとしての切り離し**:
  * CLIP STUDIO PAINT（`.clip`）の抽出ロジック・マニフェスト（`plugin.json`）・単体ドキュメント（`README.md`）をすべて独立ディレクトリ `plugins-src/clipstudio/` に集約。
  * `CSFCHUNK` ヘッダ検証、`CHNKSQLi` チャンクからの SQLite クエリ実行（`SELECT ImageData FROM CanvasPreview`）、破損時バイナリシグネチャ探索、IHDR チャンクによる高速 O(1) 寸法取得、WebP/PNG エンコードをプラグイン側で完結。
* **動的検出ビルド＆単体配布ZIPパッケージ生成 (`scripts/build-plugins.mjs`)**:
  * `plugins-src/` 配下のプラグインディレクトリを自動検出し、`npm run build:plugins` で本体 `plugins/<name>/` へ同期。
  * `npm run package:plugins`（`node scripts/build-plugins.mjs --package`）により、プラグイン単体で第三者が配布・導入可能なスタンドアロンZIPパッケージ（`dist-plugins/clipstudio-plugin-v1.0.0-<os>.zip`）を自動生成。

### 12.3 ビューワ左右ナビゲーション改善 (`ImageViewerModal.tsx`)
* **没入感保護と直感的ナビゲーションの両立**:
  * 原寸画像鑑賞時の没入感を損なわないよう、通常時は前へ・次へボタン（◀ / ▶）を不可視（`opacity-0`）に設定。
  * 画面左端および右端の領域をホバー検知エリア（`group`）として配置し、マウスカーソルが接近した際のみスムーズに半透明ボタン（`opacity-70 group-hover:opacity-100`）がフェードイン表示。
* **検知エリア全体のクリック連動とズーム時非干渉制御**:
  * 小さな矢印ボタンを正確にクリックしなくても、画面左右端の検知エリアをクリックするだけで前後の画像へ即座にページ送り（`handlePrev` / `handleNext`）を実行。
  * 拡大表示中（`transform.zoom > 1.05`）は画像細部のパン（ドラッグ移動）やダブルタップ操作を阻害しないよう、検知エリアを自動で非表示・非活性化し、誤操作を防止。

### 12.4 カスタムコンテキストメニュー（タイムライン・ビューワ・ムードボード対応）およびプラグイン管理UI (`ContextMenu.tsx`, `ContextMenuSettingsModal.tsx`, `plugins/actions/`)
* **動的アクションプラグイン機構と親プラグインIDの明示的紐付け**:
  * フロントエンド側のアクションを `ContextMenuActionPlugin`（`id`, `pluginId`, `label`, `icon`, `order`, `isAvailable`, `execute`）として抽象化。
  * バックエンドが `PluginActionDefinition` に親フォーマットプラグインの `plugin_id` を自動付与して返却するため、フロントエンド側で不安定な正規表現推測を行うことなく、親プラグインの有効/無効状態およびアクション自身の有効/無効状態を `isPluginIdEnabled` で正確に判定。
* **ムードボードへのコンテキストメニュー適用 (`MoodboardCanvas.tsx`, `ContextMenu.tsx`)**:
  * ムードボード上の画像アイテム（`BoardItem`）右クリック時に `openContextMenu(x, y, imageId, imageRecord, boardItemContext)` を呼び出し、タイムラインやビューワと共通のファイル操作・外部アプリ連携（CLIP STUDIO PAINTで開く等）を提供。
  * `boardItemContext` が存在する場合は、コンテキストメニュー上部に「ムードボード操作」セクション（最前面へ移動、最背面へ移動、左右反転、上下反転、位置ロック切替、ボードから外す）を統合表示。
  * 右クリックメニューから「ゴミ箱へ移動」が実行された場合も `timelineRefreshTick` の変化を検知してボードアイテム一覧を即座に再同期。
* **プラグイン管理 & 外部アプリ連携設定モーダル (`ContextMenuSettingsModal.tsx`)**:
  * **「プラグイン管理」タブ**: 導入済み・ビルトインプラグイン（`format.raw`, `archive.zip` 等）一覧の表示、個別の有効/無効（ON/OFF）トグル、「ZIPから追加」「フォルダから追加」によるワンクリック導入、プラグインフォルダを開くボタン、即時再読込ボタンを提供。`handleTogglePlugin` で有効/無効を切り替えた際は、`updateAppSettings` と一覧再取得（`fetchPlugins`）の完了直後に `await backendApi.rescan()` を呼び出してから `refreshTimeline()` を実行し、監視フォルダの再スキャンとタイムライン更新を即座に反映。
  * **「カスタム外部アプリ連携」タブ**: 任意の外部ペイントソフトやツールの実行ファイルパス、引数テンプレート（`{path}` 置換）、対象拡張子リスト（カンマ区切り）を GUI から追加・編集・削除可能。
* **環境非依存・モバイル互換原則（最重要設計）**:
  * **初期設定の環境独立性**: `AppSettings` の `custom_context_menu_items` 初期値は空配列 `[]` とし、特定OS依存パスや特定プラグインIDを本体コードにハードコードしない。
  * **プラットフォーム抽象化レイヤー**:
    * デスクトップ環境では `trash` クレイトによる OS ごみ箱移動および `std::process::Command` によるコマンド起動を実行。
    * モバイル（Android）環境では外部プロセスコマンド起動を行わず、OS標準共有インテント（`tauri_plugin_opener`）および標準ファイル削除へ自動フォールバック。

### 12.5 インストーラー配布パッケージおよびプラグイン同梱構成 (`tauri.conf.json`, `plugins/`)
* **リソースバンドルマッピング (`tauri.conf.json`)**:
  * `bundle.resources` に `"../plugins": "plugins"` を定義。
  * インストール時、アプリケーション実行ファイルと同じインストールルートに `plugins/README.md` およびビルド済みプラグイン（`plugins/clipstudio/`）を展開。不要なダミーサンプルファイルを排除し、クリーンな構成を維持。
* **安全性と設定ファイル分離**:
  * ユーザーがGUIから追加したプラグインや設定は `%APPDATA%\com.imagemediaviewer.desktop\` 配下に保存され、アプリケーション本体のアップデート時にもユーザーの個人設定や追加プラグインが上書き・初期化されるリスクを防止。

---

## 13. 全プラットフォーム共通・独立外部バイナリプラグインアーキテクチャ

### 13.1 背景と設計原則（本体コアの純化）
* **特定独自形式コードの本体からの完全排除**:
  * CLIP STUDIO PAINT（.clip）をはじめとする各種独自プロプライエタリ形式のデコード処理、専用IPCコマンド（旧 `open_in_clip_studio`）、および特定プラグインID文字列を本体コア（`src-tauri` および `src/`）から完全に分離・削除。
  * 本体コアはフォーマット固有の知識を一切持たない「純粋なプラグインホスト」に徹し、コードベースの肥大化と特定形式への依存を恒久的に防止。

### 13.2 プラットフォーム別バイナリ設定 (`PlatformBinaryConfig`)
* **OS別マッピングと自動解決**:
  * `src-tauri/src/plugins/manifest.rs` の `PlatformBinaryConfig::PerPlatform` に `android: Option<String>` を追加。
  * `target_os = "android"` の場合、`android` 設定値を最優先し、未定義時は `linux` → `default` へフォールバック解決。
* **各プラットフォームのバイナリ形式**:
  * **Windows**: `imv_clipstudio.dll`（C-ABI cdylib） / `clipstudio_plugin.exe`（CLI）
  * **Linux**: `libimv_clipstudio.so`（C-ABI cdylib） / `clipstudio_plugin`（CLI）
  * **macOS**: `libimv_clipstudio.dylib`（C-ABI cdylib） / `clipstudio_plugin`（CLI）
  * **Android**: `libimv_clipstudio.so`（C-ABI cdylib）

### 13.3 Android における C-ABI 動的ライブラリロードおよびマニフェスト展開機構 (`extractor.rs`, `MainActivity.kt`)
* **Bionic `dlopen` / `libloading` の有効化**:
  * 動的ライブラリロード処理のコンパイル条件を `#[cfg(not(target_os = "ios"))]` に統一し、Android 環境でも高速なインメモリ C-ABI 呼び出しを有効化。
* **APK ネイティブライブラリパス解決 (W^X セキュリティ準拠)**:
  * Android 10+（API 29+）ではアプリ内部書き込み可能ストレージ（`filesDir` 等）からの `dlopen` が OS レベルでブロックされるため、`BinaryPluginHost` は `target_os = "android"` においてライブラリ名単体（例: `libimv_clipstudio.so`）によるシステムライブラリ検索パス（Bionic linker による `nativeLibraryDir` 探索）からの直接ロードを最優先で試行。
* **マニフェスト自動展開と不要バイナリ混入防止 (`MainActivity.kt`, `scripts/build-plugins.mjs`)**:
  * `scripts/build-plugins.mjs` は Android 向けの `assets/plugins/<name>/` には `plugin.json` のみをクリーンに同期し、Windows用の `.dll` / `.exe` 等が Android APK の assets に混入しないよう厳密に分離。
  * アプリ起動時（`onCreate`）に `assets/plugins` 内の `plugin.json` を `filesDir/plugins` へ自動展開し、ネイティブバイナリ（`.so`）は `jniLibs/<abi>/` から OS が直接ロード。

### 13.4 自動クロスコンパイルおよびビルドスクリプト連携
* **NDK Clang クロスコンパイル (`scripts/build-plugins.mjs`)**:
  * Android NDK の LLVM ツールチェーンを自動探索し、`plugins-src/` 配下の全プラグインをターゲットアーキテクチャ（`aarch64-linux-android`, `x86_64-linux-android` 等）向けに自動コンパイル。
* **APK 自動同梱連携 (`scripts/build-android.mjs`)**:
  * `npm run build:android:release` の実行時、Tauri CLI 呼び出しの直前に `buildAndroidPlugins()` を自動トリガーし、生成された `.so` を `src-tauri/gen/android/app/src/main/jniLibs/<abi>/` へ自動配置して APK へ同梱。

---

## 14. Android ネイティブメディア連携ブリッジ＆タッチ操作性最適化アーキテクチャ

### 14.1 課題とアーキテクチャ設計
* **課題**:
  * `tauri-plugin-opener` のモバイル実装は Web URL (`https://`) のみを想定しており、ローカルファイルパス (`/storage/emulated/0/...`) を渡すと Android 7+ (API 24+) の `FileUriExposedException` によりクラッシュまたは無言で失敗する。
  * Android のフォルダ表示はエクスプローラーのような単一のファイルパス起動に対応しておらず、`DocumentsContract` または MIME `resource/folder` 構造が必要。
  * CLIP STUDIO PAINT 等の外部ツール連携は CLI 実行バイナリではなく Android パッケージインテント（Chooser + MIME `application/x-clip`）で連携する必要がある。
  * Scoped Storage（Android 10+）環境下では、外部ストレージの写真削除において `MediaStore` ContentResolver の連携削除が必要。
  * モバイル・タッチデバイスにおいて、長押し操作がタイムライン複数選択に奪われ、ビューワやムードボードでもコンテキストメニューが開けない操作性の課題が存在した。
* **アーキテクチャ概要**:
  * 新規外部クレートへの依存を一切追加せず（`AGENTS.md` §2）、Tauri v2 標準の Android プラグイン登録機構（`api.register_android_plugin` / `PluginHandle.run_mobile_plugin`）を活用したゼロ依存のネイティブブリッジを構築。

```mermaid
flowchart TD
    subgraph UI ["フロントエンド層 (React / TypeScript)"]
        GridCell["GridCell (長押し 450ms)"]
        Viewer["ImageViewerModal (長押し 450ms & ⋮ ボタン)"]
        Moodboard["MoodboardCanvas (長押し 450ms & ⋮ ボタン)"]
        ContextMenuUI["ContextMenu (共通UI)"]
    end

    subgraph RustBridge ["Tauri バックエンド層 (src-tauri/src/android_native.rs)"]
        Commands["commands.rs (open_file, show_in_folder, trash_file)"]
        PluginHandle["AndroidMediaHandle (run_mobile_plugin)"]
    end

    subgraph NativeAndroid ["Android ネイティブ層 (Kotlin)"]
        Plugin["AndroidMediaPlugin.kt"]
        FileProvider["androidx.core.content.FileProvider"]
        ContentResolver["MediaStore ContentResolver"]
        OSChooser["Intent.createChooser (アプリ選択シート)"]
        DocumentsUI["DocumentsContract (Files アプリ)"]
    end

    GridCell --> ContextMenuUI
    Viewer --> ContextMenuUI
    Moodboard --> ContextMenuUI
    ContextMenuUI --> Commands
    Commands --> PluginHandle
    PluginHandle --> Plugin
    Plugin --> FileProvider --> OSChooser
    Plugin --> DocumentsUI
    Plugin --> ContentResolver
```

### 14.2 ネイティブ連携コンポーネント詳細
1. **`AndroidMediaPlugin.kt` (`src-tauri/gen/android/app/src/main/java/com/imagemediaviewer/desktop/`)**:
   * `@TauriPlugin` アノテーションを持つネイティブ Kotlin プラグイン。
   * `@Command openFile(invoke)`: `FileProvider.getUriForFile` により安全な `content://com.imagemediaviewer.desktop.fileprovider` URI を動的発行し、`FLAG_GRANT_READ_URI_PERMISSION` を付与。MIME タイプを自動判定（`.clip` は `application/x-clip`）し、指定されたパッケージ（`jp.co.celsys.clipstudiopaint.googleplay` 等）または OS 標準 Chooser シートを表示。
   * `@Command openFolder(invoke)`: `DocumentsContract` を用いて Android 標準 Files アプリ（`content://com.android.externalstorage.documents/document/primary%3A<相対パス>`）をダイレクト起動。フォールバックとして MIME `resource/folder` の Intent Chooser およびストレージ設定画面表示と Toast フィードバックを多層的に実装。
   * `@Command trashFile(invoke)`: `File.delete()` を実行し、Scoped Storage 制約による失敗時は `MediaStore.Images.Media.EXTERNAL_CONTENT_URI` に対する ContentResolver 削除を試行。削除後は `MediaScannerConnection.scanFile` で OS メディアインデックスを即座に更新。
2. **`android_native.rs` (`src-tauri/src/android_native.rs`)**:
   * Tauri アプリ起動時に `tauri::plugin::Builder` から `com.imagemediaviewer.desktop.AndroidMediaPlugin` を安全に登録。
   * `open_file`, `open_folder`, `trash_file` のディスパッチャを提供し、非 Android ビルド時は自動でノーオペレーションまたはエラーハンドリングを行うマルチプラットフォーム透過設計。
3. **`file_paths.xml` 拡張**:
   * `<root-path name="root" path="." />`, `<files-path>`, `<external-files-path>`, `<external-cache-path>`, `<cache-path>` を登録し、端末内ストレージおよび SD カード内のあらゆる画像ファイルに対して有効な `content://` URI 生成を可能にした。

### 14.3 タッチジェスチャー＆長押し操作性設計
* **450ms 長押し共通検知**:
  * `GridCell.tsx`, `useViewerGestures.ts`, `MoodboardCanvas.tsx` のすべてで 450ms タイマーを採用。
  * 10px 以上の移動検知で自動キャンセルし、誤判定を防止。
  * タイマー発火時に `navigator.vibrate?.(40)` による触覚フィードバックを与えた上で、タッチ座標にコンテキストメニューを展開。
* **ワンタップ「⋮」メニューボタン**:
  * 詳細ビューアの上部ツールバー、およびムードボード選択中アイテムのアクションバーに `MoreVertical` ボタンを常設配置。タッチ長押しに不慣れなユーザーでもワンタップでコンテキストメニューへアクセス可能。
* **パスコピーの即時フィードバック**:
  * クリップボードコピー成功時にバイブレーション（30ms）と画面下部への自動消去型トースト通知を表示し、操作完了を明示。

---

## 15. リリース品質強化および 10 万枚規模・長時間稼働向け最終最適化

### 15.1 ファイル削除の安全性と状態整合性 (`registry.ts`)
* **誤削除防止の確認ダイアログとモバイル文言の明確化**:
  * `action.trash_file` の実行先頭で確認ダイアログ（`window.confirm`）を必須化。
  * デスクトップ環境では「ゴミ箱へ移動」、モバイル環境（Android / iOS）では物理削除となるためラベルを「端末から削除 (Delete from Device)」に切り替え、復元不能である旨を警告。
* **ビューア・複数選択状態の自動同期**:
  * 削除完了時、`activeImageId === record.id` の場合は全画面ビューアを即座にクローズ（`closeViewer()`）し、削除済み画像の残留表示を防止。
  * `selectedImageIds` に削除対象 ID が含まれている場合は選択配列から自動除外。

### 15.2 Android 11+ Scoped Storage における独自形式走査権限とネイティブライブラリ展開 (`AndroidMediaPlugin.kt`, `AndroidManifest.xml`, `build.gradle.kts`)
* **オンデマンド「すべてのファイルへのアクセス (`MANAGE_EXTERNAL_STORAGE`)」権限導線**:
  * 起動時は標準の `READ_MEDIA_IMAGES` 権限のみを要求して UX を損なわず、`AddFolderModal` および `ContextMenuSettingsModal`（プラグイン管理タブ）に「すべてのファイルへのアクセス設定を開く (`checkAllFilesAccess` / `requestAllFilesAccess`)」ボタンを提供。
  * Android 11（API 30）以降の FUSE ファイルシステム層による非標準拡張子（`.clip` 等）の隠蔽や他アプリ作成ファイルの削除制限を、ユーザーの明示的な操作で解除可能にした。
* **`libimv_clipstudio.so` の確実な実ファイル展開**:
  * `AndroidManifest.xml` に `android:extractNativeLibs="true"`、`build.gradle.kts` に `packaging { jniLibs { useLegacyPackaging = true } }` を設定し、`nativeLibraryDir` への `.so` 展開を保証。

### 15.3 Android 戻るジェスチャー・モーダル階層の完全統合 (`useBackNavigation.ts`, `AddFolderModal.tsx`, `ContextMenuSettingsModal.tsx`)
* `useBackNavigation.ts` の管理レイヤー最上位に `contextMenu`（右クリック/長押しメニュー）および `contextMenuSettings`（プラグイン・右クリック設定モーダル）を追加。
* `AddFolderModal` および `ContextMenuSettingsModal` に `Escape` キーおよび背景（バックドロップ）クリックによるクローズハンドラを統一実装。

### 15.4 10 万枚規模・長時間稼働に向けたキャッシュ・I/O 最適化 (`state.rs`, `walker.rs`, `server.rs`, `GridCell.tsx`, `usePagedImages.ts`, `clipstudio`)
* **インメモリ LRU キャッシュの償却 $O(1)$ 化と上限管理 (`state.rs`)**:
  * `ThumbBinaryLruCache` にアクセス世代カウンタ（`access_counter: u64`）を導入し、`VecDeque::position` の $O(N)$ 線形探索を排除して `get` / `put` / `remove` をすべて償却 $O(1)$ 化。
  * `thumb_lookup_cache` に上限（デスクトップ: 20,000 件 / モバイル: 5,000 件）を設定し、無制限肥大化を防止。
* **走査中の中間キャッシュ全消去・再集計スパイクの抑止 (`walker.rs`)**:
  * `ScanPhase::Indexing` ループ中の 1.5 秒ごとの `bump_catalog_version()` および `catalog-changed` 発火を廃止し、走査中は `scan-progress` のみを通知。完了時（`Cleanup` 後）の 1 回のみカタログバージョンを更新することで、走査中の `GROUP BY` 再計算とキャッシュ全消去を防止。
* **フロントエンド `loadedThumbUrls` の FIFO 上限管理と `Ctrl+A` 高速化 (`GridCell.tsx`, `usePagedImages.ts`, `VirtualTimeline.tsx`)**:
  * `GridCell.tsx` の `loadedThumbUrls` Set に最大 10,000 件の FIFO 上限を設定。
  * `SharedPageCacheManager` に LRU 順序を崩さずキャッシュ済み全画像 ID をページ昇順で一括返却する `getAllLoadedIds()` を実装し、`Ctrl+A` 時の `0..totalImages` ループを排除。
* **プラグイン（`.clip` 等）のプレビュー短命リングキャッシュ (`plugins-src/clipstudio/src/lib.rs`, `runtime.rs`)**:
  * `(path, file_size, mtime_secs)` をキーとする最大 8 件の短命リングキャッシュを導入し、走査時の寸法取得（`extract_metadata`）と直後のサムネイル生成（`generate_thumbnail`）における二重の SQLite デシリアライズ・PNG 抽出を排除。
* **HTTP サーバー (`server.rs`) の更新検知統一**:
  * `/thumbs/:id` と `/raw/:id` の実ファイル変更検知を単一 `File::open` + `calculate_quick_hash_from_file` + `extract_metadata_from_file_with_plugins` に統一し、`/api/timeline/summary` にも `timeline_summary_cache` を適用。

---

## 16. UI改善・状態管理および堅牢化（v0.1.1）

### 16.1 監視フォルダの初期折りたたみ状態（デフォルト閉じ）
* **自動展開の廃止**:
  * アーカイブ含有フォルダに対する初回ロード時の自動展開 `useEffect` を削除。
  * `expandedFolderIds` の初期状態を空オブジェクト（`{}`）とし、ユーザーが明示的にトグルするまで閉じた状態を維持。
  * サブフォルダ階層ノードの初期値も折りたたまれた状態（`false`）に統一。

### 16.2 ClipStudio (.clip) の一覧右上ファイル種別バッジ
* **`ImageRecord` への `format` 追加**:
  * `ImageRecord` に `format: Option<String>` を追加し、DB クエリ `query_timeline_images` で取得したフォーマット情報をフロントエンドへ透過。
* **一覧右上バッジ描画**:
  * `GridCell.tsx` にて `isClip`（フォーマットまたは拡張子が `.clip`）と判定された画像に対し、ZIPアーカイブ同様に右上に「CLIP」バッジ（`PenTool` アイコン + スカイブルー系バッジ）を表示。

### 16.3 処理不可ファイル存在時の「警告終了」ステータス
* **`WatchedFolder.thumb_failed_count` の導入**:
  * パスワード付きZIPや0バイト破損ファイルなど `thumb_status = 2`（失敗）となったファイルの件数を `get_watched_folders` クエリで集計。
* **「生成中」停滞の防止と「警告終了」バッジ表示**:
  * `processed = thumbCount + thumbFailedCount` とし、`processed >= imageCount` で未処理が解消されたと判定。
  * `thumbFailedCount > 0` の場合はステータスを「警告終了（`⚠ 完了 ({done}/{total})`）」として表示し、ツールチップにスキップ件数を表示。
  * 「すべての写真」についても同様に `thumbProgress.failed > 0` 時に警告完了表示を実施。

### 16.4 プラグイン説明文の適正化
* **開発者向け内部用語の削除**:
  * `plugin.json` および `format.rs` の説明文から「（本体分離バイナリ）」「（内蔵プラグイン）」等の内部構造用語を削除し、機能のみを自然かつ簡潔に説明する表現へ改定。

### 16.5 アプリ終了時の画面サイズ・位置保存と起動時復元
* **Rust ネイティブによる同期保存**:
  * `WindowEvent::CloseRequested`、`WindowEvent::Resized`、`WindowEvent::Moved` の各イベントを Rust 側で捕捉し、同期的に `window_state.json` へ保存。
* **起動時復元**:
  * Tauri の `setup` ライフサイクル内でメインウィンドウ表示前に `get_window_state_sync()` を呼び出し、`set_size`、`set_position`、`maximize` を直接適用。

### 16.6 拡張子フィルタの整理
* **実対応フォーマットのみの提示**:
  * `TimelineToolbar.tsx` の `FILTERABLE_FORMATS` から未対応形式（`svg`, `avif`, `tiff`）を除外し、実際にインデックス・デコード可能な形式（`jpg`, `png`, `webp`, `gif`, `bmp`, `clip`）のみを一覧表示。

### 16.7 監視フォルダおよび「すべての写真」の2段表示レイアウト
* **上段・下段の役割分離**:
  * 監視フォルダ行および「すべての写真」行を横1行から2段構成へ再設計。
  * **上段**: アイコン・展開トグル・ドラッグハンドルに加え、フォルダ名が横幅いっぱい（`flex-1`）を使えるように配置。長大なフォルダ名でも途切れることなく視認可能。
  * **下段**: 左側にステータスバッジ（生成中、警告完了、全件完了、枚数）、右側に操作アクションボタン群（上へ、下へ、再作成、再走査、解除）を配置。フォルダ選択時やホバー時に操作アイコン群が表示されても、上段のフォルダ名が縮小・隠蔽される問題を解消。

### 16.8 デスクトップ環境におけるサイドバー可変幅リサイザー（ペイン比率変更）
* **ドラッグによる自由な幅調整**:
  * デスクトップ環境において、サイドバー右端にマウスドラッグ可能なスプリッター境界線を配置（最小 200px 〜 最大 600px）。
  * 掴みやすい 8px のヒットエリアとホバー/ドラッグ時のアクセントカラーハイライト、ダブルクリックによる初期幅（256px）リセット機能を実装。
* **状態の永続化**:
  * ユーザーが調整したサイドバー幅は Zustand ストアおよび `localStorage`（キー: `imv_sidebar_width`）に自動保存され、アプリ再起動後も忠実に復元される。

---

## 17. Camera RAW ビルトインプラグイン設計 (`format.raw` / `raw_extractor.rs`)

### 17.1 Pure Rust ビルトインプラグイン構成とキャッシュ設計 (`runtime.rs`, `format.rs`)
* **設計意図**:
  * ベイヤーRAWのフル現像は 500ms〜3秒/枚 を要し、大量写真フォルダで深刻なCPU負荷と色味乖離（カメラプロファイル非適用）を招く。また `LibRaw` 等の C/C++ 依存は Android クロスコンパイルの障害となる。
  * そのため、カメラ自身が生成・埋め込み済みの高解像度プレビューJPEGを Pure Rust で高速抽出し、`ImageFormatPlugin` トレイトを実装するビルトインプラグイン `BuiltinRawFormatPlugin`（ID: `format.raw`、名称: `Camera RAW フォーマット対応プラグイン`）として `FormatPluginRegistry`（`list_installed_plugins` および `reload`）へ登録する構成を採用。
  * 外部クレートを一切追加せず、`kamadak-exif` / `imagesize` / `image` の既存依存のみで完結。`is_plugin_enabled_by_patterns` により、ワイルドカード（`*`, `format.*`）での既定有効化と `!format.raw` による個別無効化（RAW+JPEG同時記録ユーザーの非表示ニーズ）を両立。
* **対象拡張子と容量ガード**:
  * `RAW_EXTENSIONS = ["arw", "cr2", "cr3", "nef", "raf", "orf", "rw2", "pef", "dng"]`
  * `MAX_RAW_FILE_SIZE = 128 * 1024 * 1024`（128MB）。0バイトまたは上限超過ファイルはエラー返却してメモリスパイクを抑止。
* **8エントリ短期リングキャッシュ (`PLUGIN_PREVIEW_CACHE_CAP = 8`)**:
  * キー `(PathBuf, file_size, mtime_secs)` で直近抽出結果を保持し、走査時の `extract_metadata` 直後に走る `generate_thumbnail` やビューア表示時の `extract_original_preview` での二重ファイル解析を回避。

### 17.2 2段階ハイブリッド埋め込みプレビューJPEG抽出・SOF3除外 (`raw_extractor.rs`)

```mermaid
flowchart TD
    Start["extract_raw_preview_and_exif(path)"] --> SizeCheck{"サイズ検証\n0超〜128MB以下"}
    SizeCheck -->|範囲外| ErrOut["エラー返却"]
    SizeCheck -->|OK| Stage1{"Stage 1: 固有コンテナ判定"}
    Stage1 -->|"Fujifilm .raf\nFUJIFILMCCD-RAW "| RafSeek["offset 84..88 / len 88..92\nBE u32 でダイレクト Seek+Read"]
    Stage1 -->|"Canon .cr3\nftypcrx (ISO BMFF)"| Cr3Box["PRVW / THMB 等ボックス探索"]
    RafSeek -->|成功| ExifMerge
    Cr3Box -->|成功| ExifMerge
    Cr3Box -->|未検出・失敗| Stage2
    Stage1 -->|TIFFベース等その他| Stage2

    Stage2["Stage 2: 高速JPEGマーカースキャン\nFF D8 FF + C0/C2/DB/E0/E1/EE/FE"] --> ScanSeg["セグメント長走査\n(FF 00 / RSTn 考慮して FF D9 特定)"]
    ScanSeg --> CheckSOF{"フレーム種別判定"}
    CheckSOF -->|"SOF3 (FF C3)\nLossless JPEG生データ"| Skip["厳密に除外"]
    CheckSOF -->|"SOF0 (FF C0) / SOF2 (FF C2)\nデコード検証済JPEG"| MaxPick["画素面積 width*height 最大\n(同面積はバイト長最大) を選出"]

    MaxPick --> ExifMerge["EXIF統合 (kamadak-exif)\n親RAW優先 + 抽出JPEGフォールバック"]
    ExifMerge --> OrientSwap{"Orientation 5..=8 ?"}
    OrientSwap -->|Yes| SwapWH["width / height をスワップ"]
    OrientSwap -->|No| KeepWH["width / height 維持"]
    SwapWH --> TagSync
    KeepWH --> TagSync
    TagSync["非破壊 Orientation タグ整合\nAPP1書換 or 最小APP1挿入 (再エンコードなし)"] --> Result["RawExtractionResult 返却"]
```

* **Lossless JPEG (`SOF3`) の厳密除外**:
  * `.cr2` や一部の `.dng` 内部にはセンサー生データが Lossless JPEG (`FF D8 FF C3`) として格納されているため、マーカースキャン時に `SOF3 (FF C3)` を含むストリームを除外し、`SOF0`（Baseline）および `SOF2`（Progressive）かつ `imagesize` / `image` で寸法検証可能な有効JPEGのみから最大面積のプレビューを選択。

### 17.3 EXIF統合・Orientation整合・二重回転防止
* **撮影日時の統一正規化**:
  * 親RAWファイルから優先的に EXIF を読み取り、欠損項目は抽出プレビューJPEG側から補完。撮影日時（`DateTimeOriginal` → `DateTimeDigitized` → `DateTime`）は `pipeline/exif.rs` と同一の Wall-clock UTC 秒へ変換。
* **非破壊回転制御（ピクセル再エンコード禁止）**:
  * 抽出 `jpeg_bytes` のデコード・再エンコードによるピクセル回転を行わないことで、原寸配信（`original://` / `/raw/:id`）のレイテンシを極小化。
  * 代わりに抽出 `jpeg_bytes` 内の EXIF Orientation タグ値を親RAWの `orientation`（`1..=8`, 既定 `1`）と一致させる（既存 APP1 EXIF に Orientation タグがあれば値書換、無ければ `FF D8` 直後へ最小構成 APP1 EXIF セグメントを挿入）。
  * これにより、WebView / ブラウザ側の原寸表示では EXIF Orientation に従って正立表示され、同時にサムネイルパイプライン（`image::load_from_memory` は EXIF を解釈せず生ピクセルを返し、`resize_and_encode_webp` / `apply_orientation` で DB の `orientation` に基づき 1 回だけ回転）でも二重回転せず正しく表示される。

### 17.4 フロントエンドメタデータ表示・設定画面即時再スキャン
* **メタデータ表示 (`src/utils/imageMetadata.ts`, `src/locales/en.ts`, `src/locales/ja.ts`)**:
  * `getImageFormatName` で RAW 9種の拡張子を可読名（`RAW (Sony ARW)` 等）へ変換し、`getCompressionType` で `metadata.compressionRaw`（日本語: `"カメラRAW (センサー記録データ)"` / 英語: `"Camera RAW (Sensor Data)"`）を返却。
* **プラグインON/OFF時の即時再スキャン (`src/components/ContextMenu/ContextMenuSettingsModal.tsx`)**:
  * `handleTogglePlugin` 内で設定保存（`updateAppSettings`）および導入済みプラグイン再取得（`fetchPlugins`）完了後に `await backendApi.rescan();` を実行してから `refreshTimeline();` を呼び出すことで、プラグイン有効化時の即時取り込みと無効化時の即時除外を確実に同期。

---

## 18. WebView2 ネイティブ連携によるフォルダ＆ローカルファイル D&D パス解決設計 (`webview_drop.rs`)

### 18.1 背景と設計課題（`"dragDropEnabled": false` との両立）
* **HTML5 DataTransfer との両立要件**:
  * Chrome や Firefox 等の外部ブラウザからムードボード（`MoodboardCanvas.tsx`）へ画像を直接ドラッグ＆ドロップした際、HTML5 `DataTransfer`（`text/html`, `text/uri-list` 等）から画像URLおよびソースURLを取得するため、`src-tauri/tauri.conf.json` では `"dragDropEnabled": false` を維持する必要がある。
* **従来の制約と課題**:
  * `"dragDropEnabled": false` 環境では Tauri 標準の `onDragDropEvent` が発火せず、HTML5 の `File` オブジェクトにも `.path` が付与されない。
  * そのため従来はサイドバーへのフォルダ D&D でディスク走査による逆引き推定を行っており、別ドライブ・深い階層での取りこぼしや走査遅延のリスクがあった。またムードボードへのローカル画像／`.clip` D&D でパスが解決できず `web_clips` 複製や無視が発生する課題があった。

### 18.2 2段ハイブリッドパス解決アーキテクチャ (`postMessageWithAdditionalObjects` ＋ プローブファイル逆算)
* **WebView2 ネイティブ拡張の活用**:
  * `src-tauri/src/lib.rs` の `.setup` にてメインウィンドウ取得時に `crate::webview_drop::register_webview2_drop_handler(&w)` を呼び出し、Windows 環境では `webview_window.with_webview` から `controller().CoreWebView2()` を取得して `add_WebMessageReceived` リスナーを登録する（非 Windows 環境は no-op）。
  * フロントエンドが `window.chrome.webview.postMessageWithAdditionalObjects(JSON.stringify({ kind: "imv_resolve_drop_paths", requestId, entries }), additionalObjects)` のように JSON 文字列としてドロップされた `File` 群を送信すると（`this` 束縛を維持するためメソッド形式で呼び出し）、Rust 側が `ICoreWebView2WebMessageReceivedEventArgs2::AdditionalObjects()` → `ICoreWebView2File::Path()` により完全なローカル絶対パスを 0ms で取得し、Tauri イベント `"imv://drop-paths-resolved"` でフロントエンドへ返却する。
  * なお、`FileSystemFileEntry.file()` 由来のプローブ用仮想 `File`（`parentLevels > 0`）を同梱した送信が WebView2 側で例外を投げ拒否された場合は、`DataTransfer.files` 由来の直接 `File`（`parentLevels === 0`）のみに `objectIndex` を再マッピングして再試行するフォールバックを備える（直接対象も無ければ即終了し、§18.4 の安全網へ移行する）。
* **プローブファイル逆算によるフォルダ解決保証**:
  * WebView2 ランタイムのバージョンによってはフォルダの `File` オブジェクト自体を `ICoreWebView2File` にキャストできない（または空パスになる）場合がある。
  * そのため、フォルダ D&D 時はフォルダ本体（`parentLevels: 0`）に加えて、フォルダ配下の最初の実ファイル 1 件をプローブファイル（`parentLevels: relativeDepth`）として `additionalObjects` に同梱する。
  * 純粋関数 `resolve_drop_items_from_raw_paths` は各 `item_index` について以下の2段階で確定する：
    1. **(a) 直接解決優先 (`parentLevels == 0`)**: `raw_paths[object_index]` が非空であり、かつ `!is_directory || Path::new(&p).is_dir()` を満たす場合はそのまま採用する。
    2. **(b) プローブ逆算フォールバック (`parentLevels > 0`)**: (a) で未確定の項目について、プローブファイルのパスから `parent_levels` 回 `.parent()` を辿って親ディレクトリパスを算出する。
  * 同一 `item_index` および同一パスの重複を排除し、`item_index` 昇順で返却する。

```mermaid
flowchart TD
    Drop["OS エクスプローラからドロップ (DataTransfer)"] --> PostMsg["JS: window.chrome.webview.postMessageWithAdditionalObjects\n(JSON文字列: imv_resolve_drop_paths + File配列 / 仮想File拒否時は直接Fileのみ再試行)"]
    PostMsg --> MsgRecv["Rust: CoreWebView2::add_WebMessageReceived\n(WebMessageReceivedEventHandler)"]
    MsgRecv --> CheckKind{"TryGetWebMessageAsString /\nWebMessageAsJson 判定"}
    CheckKind -->|"Tauri標準IPC等 無関係メッセージ"| Ignore["即 Ok(()) で早期リターン"]
    CheckKind -->|"imv_resolve_drop_paths"| ExtractObjs["args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>()\n-> AdditionalObjects() -> ICoreWebView2File::Path()\n(webview2_com::take_pwstr で CoTaskMemFree 解放)"]
    ExtractObjs --> ResolveFn["resolve_drop_items_from_raw_paths\n(a) parentLevels==0 かつ is_dir確認\n(b) parentLevels>0 から .parent() 逆算"]
    ResolveFn --> EmitEv["app_handle.emit('imv://drop-paths-resolved', response)"]
```

### 18.3 メッセージ仕様とネイティブ COM ハンドラ詳細
* **依存関係 (`src-tauri/Cargo.toml`)**:
  * `[target.'cfg(target_os = "windows")'.dependencies]` に `webview2-com = "0.39"` および `windows = { version = "0.62", features = ["Win32_Foundation", "Win32_System_Com"] }` を追加（`Cargo.lock` の解決済みバージョンと整合）。
* **Tauri 標準 IPC との共存・メモリ安全性**:
  * `wry` v0.57 の既存 `WebMessageReceived` ハンドラ（`TryGetWebMessageAsString` 呼び出し）でオブジェクト送信時に `E_INVALIDARG` となるのを回避するため、フロントエンドは `JSON.stringify(...)` による JSON 文字列形式で `postMessageWithAdditionalObjects` を送信する。
  * Rust 側の `extract_web_message_text` はまず `TryGetWebMessageAsString` でメッセージ文字列を取得し、万一失敗または空文字列となった場合（オブジェクト受信等）も `WebMessageAsJson` ＋二重クォート JSON 文字列アンラップ（`unwrap_json_string_if_quoted`）へフォールバックしてデシリアライズできる両対応設計とする。
  * COM から受け取った `PWSTR` はすべて `webview2_com::take_pwstr` 経由で `String` へ変換し、`CoTaskMemFree` によるメモリ解放を保証する。
* **ペイロード型（すべて `#[serde(rename_all = "camelCase")]`）**:
  * 要求: `NativeDropResolveRequest { kind, request_id, entries: Vec<DropObjectMeta> }`、`DropObjectMeta { item_index, is_directory, object_index, parent_levels }`
  * 応答: `NativeDropResolveResponse { request_id, resolved_items: Vec<ResolvedDropItem> }`、`ResolvedDropItem { item_index, path, is_directory }`

### 18.4 フォールバック逆引き探索の高速化・エクスプローラー連携 (`commands.rs`)
* **適用範囲**: 空フォルダや WebView2 仮想 `File` 制約（`FileSystemFileEntry.file()` で取得した `File` が OS パスを持たないケース）または非 Windows 環境でのフォールバック安全網（`resolve_and_add_dropped_folder` / `find_matching_folder_path` / `find_matching_folder_in_roots`）。
* **Stage 0（Windows エクスプローラー開中フォルダ・選択項目の O(1) 照合）**:
  * `query_open_explorer_paths`（Windows 専用、`CREATE_NO_WINDOW` 付き隠し PowerShell 経由で `(New-Object -ComObject Shell.Application).Windows()` を問い合わせ、UTF-8 出力から `Folder.Self.Path` と `SelectedItems()` の実在ディレクトリを抽出）を追加。
  * `find_matching_folder_in_roots` 先頭の Stage 0 で、以下を O(1) で照合・収集する：
    1. `explorer_selected` の `file_name()` 一致（競合時に最優先となる `+50` バイアス付き）。
    2. `explorer_roots` の各 `root` について、(a) `root.join(folder_name)`、(b) `root` 自身の `file_name()` 一致、(c) `root.parent().join(folder_name)`、(d) `root` 直下1階層サブディレクトリ `sub.join(folder_name)`。
  * `probe_relative_path` 一致、`child_names` 全一致、または唯一候補（`len() == 1`）のいずれかを満たした場合は後続の `WalkDir` を回さず即確定する。
* **`probe_relative_path` による厳密照合とパストラバーサル防止**:
  * `resolve_and_add_dropped_folder` および `score_candidate_dir` に `probe_relative_path: Option<&str>` を追加。
  * `sanitize_relative_probe_path` で `..` や絶対パス・ドライブ指定を含む不正パスを拒否した上で `path.join(rel).is_file()` を検査し、一致しない候補は `None`（別フォルダ除外）、一致した候補にはボーナススコア `+500` を加算する。
* **Stage 1〜2 の走査最適化と除外ルール**:
  * `priority_roots` の先頭に `explorer_roots`（およびその1階層上の親）を配置し、続けて監視フォルダ（自身と1階層上の親）・ユーザー標準フォルダ・OneDrive サブフォルダを追加（`C:\Users` 等の全祖先や `home_dir()` は除外し、挿入順を保ったまま重複除去）。
  * `is_excluded_search_dir_name` により `.` 始まり（隠しディレクトリ）・`$` 始まり・`node_modules` / `target` 等のビルド／システムディレクトリを除外。ただし `WalkDir` の `filter_entry` では `e.depth() == 0`（`explorer_roots` や `watched_folders` 等の探索起点自身）が `target` / `build` 等を含むパスであってもスキップされないよう保護する。
  * `score_candidate_dir` で `!child_names.is_empty()` かつ `matched == 0` 時に `None` を返却し、`child_names.is_empty()` 時は `full_child_match_threshold = 10`（プローブ無し時）で即早期リターンする。全ドライブ `WalkDir`（深さ6）は廃止（ドライブ直下 O(1) チェックのみ維持）し、第2段階 `WalkDir` 最大深さは `3` に制限する。
* **診断トレーシング**:
  * `webview_drop::handle_web_message` にて `request_id`、`entries` 数、`raw_paths` 総数/有効数、`resolved_items` 数を `tracing::info!` 出力し、`resolve_and_add_dropped_folder` / `find_matching_folder_path` にて探索開始・ルート内訳・特定成功/失敗を `tracing::info!` / `tracing::warn!` 出力する。

---

## 19. サイドバー操作信頼性・カタログ同期・ネイティブ確認ダイアログ設計

### 19.1 Tauri ネイティブ確認・警告ダイアログ設計 (`src/utils/dialog.ts`, `capabilities/default.json`)
* **採用理由（`window.confirm` 問題への対処）**:
  * `tauri-plugin-dialog-2.8.1` の初期化スクリプト（`init-iife.js`）は WebView の `window.confirm` を `async function`（Rust プラグイン側に存在しない `plugin:dialog|confirm` コマンドを invoke する実装）で上書きするため、従来の同期 `confirm()` / `window.confirm()` を用いる監視フォルダ解除・ムードボード削除・タグ削除・プラグイン削除確認等が正常に動作しなかった。
* **ダイアログユーティリティ仕様 (`src/utils/dialog.ts`)**:
  * `isTauriEnvironment()` により Tauri 環境とブラウザ／テスト環境を判定し、共通の非同期ダイアログ関数 `confirmDialog(messageText, title?)` および `alertDialog(messageText, title?)` を提供する（既定タイトル `DEFAULT_DIALOG_TITLE`）。
  * **Tauri 環境**: `@tauri-apps/plugin-dialog` の `confirm()` / `message()`（内部的にはともに `plugin:dialog|message` を呼び出す）を使用する。例外発生時は `console.error` を記録して安全に `false` / 完了を返し、壊れた `window.confirm` / `window.alert` は呼び出さない。
  * **非 Tauri 環境（ブラウザ / Vitest）**: `Boolean(window.confirm(messageText))` / `window.alert(messageText)` にフォールバックする（`window` 未定義時は `false` / no-op）。
  * `Sidebar.tsx`、`TagEditModal.tsx`、`plugins/actions/registry.ts`、`MoodboardCanvas.tsx` の全 `confirm()` / `alert()` を `confirmDialog` / `alertDialog` へ統一する。
* **Capability 権限構成 (`src-tauri/capabilities/default.json`)**:
  * `tauri-plugin-dialog-2.8.1/permissions` では `confirm()` / `ask()` / `message()` のすべてが実体として `message` コマンドを要求し、`allow-ask` / `allow-confirm` は `allow-message` への非推奨エイリアスとなっているため、`dialog:default` / `dialog:allow-open` に加えて `"dialog:allow-message"` を明示的に付与する。

### 19.2 監視フォルダ追加・解除時のカタログ同期およびロック安全性 (`commands.rs`)
* **課題**:
  * 従来の `remove_watch_folder` は `state.db.writer()` の `std::sync::MutexGuard` を保持したまま内部で再び `self.db.writer()` を取得する `state.bump_catalog_version()` を呼び出しており自己デッドロックの危険があった（同種のロックネストは `update_tag` / `delete_tag` にも存在）。また、`remove_watch_folder` は `"catalog-changed"` やサムネイル進捗リセットを発行しておらず、「すべての写真」表示時に UI が即時同期されなかった。
* **解決設計**:
  * `remove_watch_folder(app, state, id)`（内部処理 `remove_watch_folder_and_sync_state`）は、まず明示的なスコープ内で `crate::db::repo::remove_watched_folder(&conn, id)?` を完了し **DB 書き込みロックを解放した後**に、以下の順序で状態と UI を同期する：
    1. `let ver = state.bump_catalog_version();`（カタログバージョン更新＆サマリ／サムネメタキャッシュ破棄）
    2. `state.init_thumb_progress();` ＋ `state.emit_thumb_progress_throttled();`（サムネイル進捗カウンタの再計算と通知）
    3. `let _ = app.emit("catalog-changed", serde_json::json!({ "version": ver }));`（`"すべての写真"` 表示を含む全ビューへ即時再取得を通知）
  * `update_tag` / `delete_tag` についても同様に DB 書き込みロックをスコープ解放してから `state.bump_catalog_version()` を呼ぶように統一し、自己デッドロックを排除する。
  * `add_watch_folder` も監視フォルダ DB 登録完了・ロック解放直後（バックグラウンド `scan_folder` 起動前）に `bump_catalog_version()` および `"catalog-changed"` イベントを発行し、空フォルダ追加時でも UI サマリ・フォルダ一覧が即座に同期するよう改善する。
  * 監視フォルダ操作（`add_watch_folder`, `remove_watch_folder`）およびムードボード操作（`create_board`, `update_board`, `delete_board`）に対し、`tracing::info!` / `tracing::warn!` による監査・障害切り分けログを追加する。

### 19.3 サイドバー UI 操作性・イベント競合保護・ムードボード新規作成改善 (`Sidebar.tsx`)
* **`draggable` 行内の操作ボタン保護**:
  * 並び替え可能な監視フォルダ行・ムードボード行内のボタン（解除・更新・編集・削除等）をクリックした際、1px のマウス移動で HTML5 Drag が開始し `click` イベントが失われるのを防ぐため、行の `onDragStart` 冒頭で `(e.target as HTMLElement | null)?.closest("button, input, select, a")` を判定してドラッグを抑止し、アクションボタンコンテナおよびツリー展開ボタンへ `draggable={false}` と `onDragStart` 抑止を付与する（ボード行のアクションボタン表示は `isMobileEnvironment()` に応じてタッチ操作可能にする）。
* **フォルダ追加・解除時の状態同期**:
  * `handleRemoveFolder` は `confirmDialog` による確認後、状態および `localStorage`（`imv_expanded_folders`, `imv_folder_order`）をクリーンアップし、「すべての写真」表示時も含めて無条件に `refreshTimeline()` を実行する。
  * `addFolderByPath`（D&D 追加を含む）は `Promise<WatchedFolder | null>` を返し（非 Tauri・エラー時は安全に `null` を返却）、追加成功時は `setSelectedFolderId(added.id)`、`updateFilterState({ subFolderPath: null })`、`setCurrentView("timeline")` で即座に選択状態＆タイムライン表示へ切り替えて管理操作をすぐに行えるようにする。
* **ムードボードインライン新規作成 UX 改善**:
  * 「＋」ボタン押下時はデフォルト名（`${t("sidebar.newBoardDefaultName") || "新規ボード"} ${boards.length + 1}`）を初期セットして `newBoardInputRef` で入力欄をフォーカス・全選択・表示領域内へスクロールし、既に作成モード中であれば閉じずに再フォーカスする。
  * 空欄確定時もデフォルト名で作成を継続し（明示キャンセルは `×` ボタン / `Escape` キーのみ）、二重送信防止フラグ（`isSubmittingBoardRef`）および新規作成・名称編集 `<input>` の `onKeyDown` での `e.stopPropagation()`＋IME 変換中ガードによりグローバルショートカットとの競合を防止する。


