# ImageMediaViewer システム設計書 (Architecture & Design)

本書は、**ImageMediaViewer**（v0.2.0）の内部構造、データ設計、コンポーネント構成、高速化アルゴリズム、およびインターフェース仕様を記述したシステム設計書です。

---

## 1. システム全体アーキテクチャ

ImageMediaViewer は、**フロントエンド（React / TypeScript / Tailwind CSS）** と **バックエンド（Rust ネイティブエンジン）** が同一プロセス内で一体化されたポートレス・ネイティブアプリケーションです。TCP/IP ポートを使用せず、Tauri Native IPC および内部カスタムプロトコル（`thumb://`, `original://`）によって連携します。

プラットフォーム固有の機能（タスクトレイ常駐制御、二重起動防止プラグイン、`opener` / `trash` / `arboard` 等）は `#[cfg(not(any(target_os = "android", target_os = "ios")))]` によりデスクトップ向けに分離され、Android 固有機能は `android_native.rs` と `AndroidMediaPlugin.kt` に分離されています。ビルドおよび実機動作確認済み環境は **Windows 10/11 (x64)** と **Android（minSdk 24）** であり、macOS / Linux 向けにもクロスプラットフォーム設計上の配慮を行っていますが、実機検証環境がないため未検証・公式ビルド未提供です。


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
├── App.tsx                         # メインシェル、ビュー切替 (Timeline / Board)、右クリック抑制
├── components/
│   ├── Sidebar/
│   │   ├── Sidebar.tsx             # 登録フォルダ/サブフォルダ/ボード一覧、並替、リサイザー、言語切替
│   │   ├── AddFolderModal.tsx      # モバイル/フォールバック用フォルダ追加モーダル（全ファイル権限導線含む）
│   │   └── folderStatus.ts         # フォルダ別サムネイル進捗ステータス判定ヘルパー
│   ├── StatusBar/
│   │   └── StatusBar.tsx           # 進捗バー、走査・生成ステータス、ログ導線、ズーム操作
│   ├── TimelineGrid/
│   │   ├── VirtualTimeline.tsx     # @tanstack/react-virtual による仮想化タイムライン、複数選択
│   │   ├── TimelineToolbar.tsx     # 検索（ワイルドカード・AND/OR）、複合フィルタ、ソート、しおり、更新
│   │   ├── TimelineScrubber.tsx    # 縦型タイムラインスクラブバー（年月・枚数バッジ追従）
│   │   ├── BookmarkPopover.tsx     # しおり保存・一覧ポップオーバー（画像アンカー連携）
│   │   ├── ArchiveStackCard.tsx    # アーカイブスタックカード表示コンポーネント
│   │   ├── GridCell.tsx            # 各画像セル、多層リトライ、アーカイブ/CLIPバッジ、長押しメニュー
│   │   └── DateHeader.tsx          # 日付（日別）ヘッダーブロック
│   ├── Viewer/
│   │   ├── ImageViewerModal.tsx    # 原寸画像表示モーダル、回転・反転・パン・ズーム・レスポンシブバー
│   │   └── useViewerGestures.ts    # マウス・タッチジェスチャー制御（ピンチ・スワイプ・長押し450ms）
│   ├── Moodboard/
│   │   ├── MoodboardCanvas.tsx     # 無限キャンバス、画像/メモ/グループ自由配置、複数選択、非破壊クロップ、スコープ別PNG出力、グループ/空白右クリックメニュー
│   │   ├── MoodboardToolbar.tsx    # 上部共通ツールバー（2モード自動並べ替えメニュー、複数選択モード、アプリに送る/出力、ズーム）
│   │   ├── GroupActionBar.tsx      # 複数選択・グループ選択時アクションバー（グループ化、アプリに送る、インライン名編集、低彩度6色、ロック、Z順、解除）
│   │   ├── MoodboardSendMenu.tsx   # ボード全体/グループ/複数選択共通の外部アプリ送信・コピー・PNG保存・出力オプションメニュー
│   │   └── AddToBoardModal.tsx     # タイムライン画像追加モーダル（遷移タイマー安全解放・エラー通知付き）
│   ├── ContextMenu/
│   │   ├── ContextMenu.tsx         # 右クリック/長押しメニュー（デスクトップ座標クランプ / モバイルボトムシート / ボードグループ操作）
│   │   └── ContextMenuSettingsModal.tsx # プラグイン管理・類似画像検索・カスタム外部アプリ設定モーダル
│   └── Common/
│       ├── ImageDetailPanel.tsx    # 共通画像詳細パネル（タイムライン/ムードボード共用）
│       ├── TagEditModal.tsx        # タグ新規作成・3状態一括付与・削除モーダル
│       └── LogViewerModal.tsx      # システムログ & サムネイル失敗診断モーダル
├── hooks/
│   ├── usePagedImages.ts           # ページ単位の画像取得・共有キャッシュ（scopeToken / peek / 可視ページ再検証）
│   ├── useTimelineLayout.ts        # ウィンドウ幅連動の動的列数追従 (4, 6, 8, 12列)
│   ├── useScrollVelocity.ts        # スクロール速度検知 (800px/s 閾値パージ)
│   ├── useViewportPrioritizer.ts   # 現画面の画像IDをバックエンドへ優先通知 (visibleIds / nearbyIds)
│   ├── useBackendEvents.ts         # Tauri イベント駆動購読（scan-progress / thumb-progress / catalog-changed / thumb-ready）
│   ├── useWindowState.ts           # ウィンドウサイズ・位置・最大化状態の自動保存（Tauri環境ではRust物理px保存へ委譲）
│   ├── useResponsiveLayout.ts      # 画面幅・プラットフォームに基づく isCompact 判定
│   └── useBackNavigation.ts        # Android 戻るボタン・履歴スタックの階層連動制御
├── lib/
│   ├── ipc.ts                      # Tauri Native IPC 型安全ラッパー（グループCRUD・一括レイアウト更新含む）
│   ├── thumbReadyBus.ts            # thumb-ready イベントを表示中 GridCell のみへ配信する軽量Pub/Subバス
│   ├── thumbUrl.ts                 # thumb:// / original:// URL生成およびプラットフォーム判定
│   └── buildRows.ts                # 日別バケットからの仮想スクロール行データ生成
├── plugins/actions/
│   ├── registry.ts                 # 右クリックアクション定義、画像コピー、類似画像Web検索ルーティング
│   └── types.ts                    # ContextMenuActionPlugin / ActionContext 型定義
└── utils/
    ├── menuPosition.ts             # フローティングメニュー座標クランプ、セーフエリア読取、サブメニュー方向判定
    ├── boardCrop.ts                # ムードボード非破壊クロップ・反転・回転正規化・幾何計算、位置補償、実効変換判定
    ├── moodboardGroup.ts           # ムードボード低彩度6色グループパレット、グループ外枠AABB・移動・Z順一括計算
    ├── moodboardLayout.ts          # ムードボード自動並べ替え（サイズ維持 preserveSize / 横幅中央値揃え uniformWidth）
    ├── moodboardAppTargets.ts       # ムードボード送信先候補解決（command定義プラグイン・カスタム外部アプリ・OS既定アプリ）
    ├── moodboardExporter.ts        # ムードボードPNG 1枚画像合成エクスポート（グループ枠背面描画・グループ要素抽出対応）
    ├── imageMetadata.ts            # フォーマット解析、可逆/非可逆判定、生データ比・圧縮率計算
    ├── gestureMath.ts              # ピンチズーム・パン境界クランプ・スワイプ方向判定
    ├── webDropParser.ts            # Web/ローカルD&D解析、WebView2 ネイティブパス解決連携
    ├── dialog.ts                   # Tauri ネイティブ確認/警告ダイアログ共通ラッパー
    └── path.ts                     # OS非依存ファイル名抽出ヘルパー（末尾セパレータ除去対応）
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
* 画面に表示される行のインデックスから、必要なページ（1ページ=200件、最大50ページLRU保持）を動的に要求し、前後の近傍ページ（`p - 1` および `p + 1`）を両方向プリフェッチ。
* **スコープ世代トークン (`scopeToken`)**: `syncScope(folderId, sort, filterKey)` でスコープ変更時にトークンを進め、高速なフォルダ・ソート・フィルタ切り替え中に遅延到着した旧スコープのレスポンスがキャッシュへ混入するレースコンディションを防止。
* **副作用なし参照 (`peek`)**: 描画ループ内の `getImageByIndex` では Map の delete/set を行わない `peek(pageIndex)` を使用し、レンダリング中の LRU 書き換え負荷を排除。
* **可視ページ限定再検証 (`revalidateActivePages`)**: カタログ更新や手動リフレッシュ時は最大50ページの一斉再取得を行わず、非表示キャッシュページを即座に破棄した上で現在表示中のアクティブページのみを再取得して `mergePageRecords` で差分マージ（未変更レコードは同一オブジェクト参照を維持して再デコードとチラつきを防止）。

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
  * 1枚以上選択されている場合、タイムライン最上部に「○枚選択中」「タグを一括追加」「ムードボードに登録」「選択解除」の固定バーを表示。
  * ツールバー右側の「ボードに追加」ボタンも「ボードに追加 (○枚)」へと動的に切り替わり、既存の `AddToBoardModal` へ選択配列を引き渡し。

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
* **非破壊タイト枠クリッピング・可視領域その場反転・位置補償 (`boardCrop.ts`, `MoodboardCanvas.tsx`, `moodboardExporter.ts`)**:
  * **タイト外枠への統一 (`getEffectiveItemRect`)**: `board_items` の `cropX`, `cropY`, `cropW`, `cropH`（常に未反転元画像座標系 `[0, 1]` を保持）および元画像全体表示サイズ（`fullWidth = width * scale`, `fullHeight = height * scale`）から実効可視矩形 `{ x, y, width, height, centerX, centerY }` を算出し、選択枠・回転中心・リサイズハンドル・全体表示（`getRotatedEffectiveBounds`）・自動並び替え・PNG 1枚合成エクスポートの基準をすべて可視領域へ密着させ、透明余白の発生を排除。`normalizeCropRect` / `isCropActive`（`CROP_EPSILON = 0.001`）により `NaN` や範囲外値も安全にクランプする。
  * **DOM CSS ビューポート切り抜きと可視領域その場反転 (`getVisualCropRect` / `visualCropToSourceCrop`)**: 通常描画ではタイト外枠コンテナを `overflow-hidden` とし、内部の反転レイヤーへ `scale(flipH ? -1 : 1, flipV ? -1 : 1)` を適用した上でフル画像ラッパーを負オフセット配置する（Tailwind Preflight の `img { max-width: 100% }` による潰れを防止するため `maxWidth: "none", maxHeight: "none"` を明示）。これにより「切り抜かれた可視領域そのものをその場で反転」する直感的な挙動を実現しつつ、元画像およびキャッシュへの派生ファイル保存を行わない容量ゼロ設計を維持。
  * **再クリッピング時の位置不変展開と逆回転座標変換 (`screenPointToVisualNormalized`)**: 再クリッピング編集モード展開時は `getVisualCropRect` に基づき現在の可視切り抜き位置に一致させた状態で元画像全体を展開し（他アイテムに隠れないよう `zIndex` を一時引き上げ）、回転状態のアイテム上でも `screenPointToVisualNormalized` の逆回転変換により歪みなく矩形ドラッグ指定が可能。確定・リセット時は `computeCropUpdateWithPositionCompensation` が回転角を考慮した重心変位だけ基準座標 `(x, y)` を補償し、画像の画面位置がジャンプしないよう補正保存する。
  * **リサイズ時の左上角アンカー維持 (`computeResizedItemTransform`)**: 回転およびクロップ適用済みアイテムの右下リサイズ時は、ドラッグ開始時のスナップショットにおけるクロップ左上角ワールド座標を不変アンカーとして固定し、`scale` と基準座標 `(x, y)` を同時に更新する。PNG 1枚画像エクスポート（`moodboardExporter.ts`）も同じくクロップ中心回転と可視領域その場反転を Canvas 描画へ反映する。
* **グループ化アーキテクチャと低彩度カラー設計 (`moodboardGroup.ts`, `GroupActionBar.tsx`, `MoodboardCanvas.tsx`)**:
  * **低彩度6色カラーパレット (`GROUP_COLOR_PALETTE`)**: イラストや写真資料の色彩・明度知覚を歪めないよう、半透明の低彩度カラー6色（`slate`, `warmGray`, `sage`, `steelBlue`, `mauve`, `sand`；背景 `fill` 不透明度 `0.10`、枠線 `border` 不透明度 `0.36`、ヘッダー背景 `headerBg` 不透明度 `0.18`）を定義。
  * **動的バウンディングボックスと背面 Z 制御**: `computeGroupBounds(group, members)` は所属メンバーの `getRotatedEffectiveBounds` の和集合にパディング（`GROUP_PADDING_X = 16`, `GROUP_PADDING_BOTTOM = 16`, `GROUP_HEADER_HEIGHT = 32`, `GROUP_PADDING_TOP = 12`）を加えた外接枠を返す（メンバー0件時は `null`）。`computeGroupRenderZIndex(group, members)` は $\min(z_{\text{group}}, \min z_{\text{member}} - 1)$ を返し、常に所属メンバー画像の背面に枠を描画する。
  * **明示的メンバー管理と暗黙編入の排除**: グループへの追加・作成・解除は、`GroupActionBar`（2枚以上選択時の「グループ化」ボタン）、キーボードショートカット（`Ctrl/Cmd+G`、`Ctrl/Cmd+Shift+G`）、およびコンテキストメニュー（`onAddToGroup`, `onCreateGroupFromItem`, `onRemoveFromGroup` → `set_board_items_group`）の明示操作に限定。通常の単体アイテムドラッグ終了時は `updateBoardItem(itemId, { x, y })` のみを呼び出し、グループ枠内へ画像をドラッグしても暗黙的にグループへ編入しない。
  * **一括移動と Z 順序シフト**: グループ枠ドラッグ時は `computeGroupMoveUpdates(members, dx, dy)` で全メンバーに均一な平行移動を適用し、ドロップ時に `batchUpdateBoardLayout` で単一トランザクション保存。グループ全体の最前面／最背面移動は `computeGroupZShiftUpdates` によりメンバー間の相対上下関係を保ったまま一括更新する。
* **2モード自動並び替えアルゴリズム (`moodboardLayout.ts`, `MoodboardToolbar.tsx`, `handleAutoArrange`)**:
  * **手動実行トリガーとロック要素保護**: 上部ツールバー（`MoodboardToolbar.tsx`）の「並べ替え」メニューから `preserveSize`（サイズ維持で並べる）または `uniformWidth`（横幅を揃えて並べる）を選択した際のみ実行。`isLocked === true` の単独画像・メモ・グループ（およびロック済みメンバーを含むグループ）は `lockedBoxes` として固定保護し、移動可能ブロックはロック領域と重ならないよう `AUTO_LAYOUT_GAP = 28px` の余白を保って配置される。
  * **モード1: サイズ維持で並べる (`preserveSize`)**:
    * 単独画像は現在のクロップ適用後実効サイズを維持（回転角 0° リセット）。
    * グループは `computeGroupBounds` で算出した外接枠を **1つの塊（`preserveGroup` ブロック）** として扱い、内部メンバーの相対座標・スケール・回転角を一切変更せず枠全体に同一の平行移動 `(dx, dy)` を適用。
  * **モード2: 横幅を揃えて並べる (`uniformWidth` / 中央値基準・縦横比維持・グループ別途扱い)**:
    * **横幅中央値 $W_{\text{med}}$ の算出 (`calculateMedianWidth`)**: 移動可能な全画像（単独画像＋移動可能グループ内の全メンバー画像）のクロップ適用後実効横幅を昇順ソートし、中央値（偶数時は中央2値の平均、下限 `MIN_EFFECTIVE_WIDTH_PX = 40px`）を算出。外れ値（極端に巨大な画像や微小アイコン）に引きずられない基準幅を決定する。
    * **縦横比維持スケール算出 (`computeUniformWidthScale`)**: 各画像のクロップ適用後実効幅 `item.width * scale * eff.crop.w` が $W_{\text{med}}$ に一致する単一の等方 `scale` を算出し、縦横比（アスペクト比）を厳密に保持。
    * **グループの別途扱い（全体幅を縮小しない内部パッキング）**: グループ枠全体を $W_{\text{med}}$ へ縮小することはせず、グループ内の各メンバー画像を個別に横幅 $W_{\text{med}}$（縦横比維持・回転角 0°）へ揃えた上で、グループ内部で重ならないようミニ行パッキング（`GROUP_INNER_GAP = 16px`、列数 $\min(4, \lceil\sqrt{n}\rceil)$）を実行してグループ枠寸法を再計算（`uniformGroup` ブロック）。
    * **全体フローパッキング**: 単独画像ブロック・グループブロック・メモブロックを `zIndex` 昇順で行ベース・フローパッキングし、配置座標 `(item.x, item.y)` はクロップ左上角がターゲット座標に一致するよう逆算設定。
  * **カメラの自動追従 (Zoom to Fit) と単一トランザクション一括保存**:
    * 配置後の全要素（ロック済み要素およびグループ外枠を含む）の外接矩形 `overallBounds` を算出し、キャンバス中央へカメラ（`pan`, `zoom`）を自動フィット。
    * 算出された `itemUpdates` と `noteUpdates` を `backendApi.batchUpdateBoardLayout` により単一 SQLite トランザクションで高速に一括永続化。
  * **PNG 1枚画像エクスポート＆スコープ別送信 (`moodboardExporter.ts`, `moodboardAppTargets.ts`, `MoodboardSendMenu.tsx`)**:
    * `calculateMoodboardExportLayout` がグループ枠の外接矩形を含めて全体 AABB を拡張し、`renderMoodboardToPngBytes` が `computeGroupRenderZIndex` に従って所属メンバーの背面に低彩度角丸背景・枠線・ヘッダーバー・グループ名タイトルを Canvas 描画する。
    * `collectGroupExportElements`（`moodboardExporter.ts`）と `resolveBoardSendAppTargets`（`moodboardAppTargets.ts`）により、ボード全体・単一グループ・複数選択範囲の 3 スコープ出力、グループ枠／重なりメモの同梱切替、および `command` 定義付きプラグインを含む送信先一覧構築を共通化している（詳細は §22 を参照）。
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
  * `1` キー押下、上部ツールバーの等倍ボタン、またはダブルクリックにより、即座に $Z_{100\%}$（原寸等倍）とフィット表示（$Z=1.0$）をトグル切替。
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

### 3.2 高速サムネイル生成パイプライン＆カスタムプロトコル配信 (`protocol.rs`, `queue.rs`, `thumbnail.rs`, `state.rs`)
* **`thumb://` カスタムプロトコルのメモリ直返却と `original://` ロック安全性 (`protocol.rs`)**:
  * `handle_thumb_protocol` は、`TwoGenLookupCache`（2世代バケット方式の `thumb_lookup_cache`）と `ThumbBinaryLruCache` の双方がメモリヒットした場合、`tokio::task::spawn_blocking` を一切介さず非同期タスク上から即座に WebP バイト列を返却する。
  * メモリミス時のみ単一の `spawn_blocking` 内で DB メタデータ確認・`thumbnails.db` 取得・実ファイル存在確認を実行し、新規生成完了時はワーカースレッドが格納したメモリキャッシュから直接返却することで二重の `thumb_store.get()` を排除。
  * `handle_original_protocol` のオンアクセス更新検知では、`db.writer()` の Mutex ガードを `drop(conn)` で明示解放してから `bump_catalog_version()` を呼び出し、同一スレッドでの再ロックによる自己デッドロックを防止。
* **`set_viewport` 事前ウォームアップと未生成限定キュー投入 (`commands.rs`, `queue.rs`)**:
  * `set_viewport(visible_ids, nearby_ids)` は `repo::get_thumb_sources_with_status` で対象画像群の `ThumbSource` と `thumb_status` を一括取得し、`state.warm_thumb_lookup_cache` で直後の `thumb://` リクエスト向けにメモリキャッシュを事前ウォームアップする。
  * 既に生成済み（`thumb_status == 1`）や失敗確定（`thumb_status == 2`）の画像を除外し、**未生成（`thumb_status == 0`）の画像のみ**を優先度ヒープキューへ投入する。投入後のヒープが空であれば `condvar.notify_all()` を呼ばず、不要なワーカースレッド起床を抑止する。
  * ヒープ再構築時は、同一画像に対して既存の優先度・世代以上のジョブのみを `state.queued` に保持し、古い Low ジョブによる High/新世代の上書き（優先度逆転）を防止。
* **優先度ヒープキューと `thumb-ready` 40ms バッチ通知 (`queue.rs`)**:
  * `High`（現在画面内）、`Mid`（画面周辺先読み）、`Low`（バックグラウンド自動補完）の3段階優先度と世代番号（`generation`）で管理。Android 環境では `pipeline_resource_limits` によりワーカー上限4スレッド・デコードメモリ予算 128MB に自動抑制。
  * High/Mid ジョブ完了時は、`thumbnails.db` への SQLite 書き込みより先にインメモリ LRU（`put_thumbnail_bytes`）への格納と待機中リクエストの即時解放（`waiter.send(true)`）を実行し、同時に専用ディスパッチャスレッド（`thumb-ready-emitter`）から **40ms バッチ**で Tauri イベント `"thumb-ready"`（ペイロード: `Vec<i64>`）をフロントエンドへ送信。フロントエンドは `thumbReadyBus.ts` を通じて該当 `imageId` を表示中の `GridCell` のみをピンポイントで即時再読込させる。
  * `thumb_store.put` / `put_batch` が失敗した場合には `thumb_status = 1` へ更新せず整合性を保護。
* **EXIF IFD1 内蔵サムネイル抽出と縮小先行・RGB8 高速エンコード (`thumbnail.rs`)**:
  ```text
  元画像ファイル (source_path)
       │
       ├─ EXIF解析 (JPEG / TIFF 拡張子のみに限定して kamadak-exif を実行)
       │   └─ IFD1 に Tag::JPEGInterchangeFormat (長辺 80px 以上) が存在するか？
       │        ├─ [YES]: 内蔵サムネイルJPEGバイトを直接デコード (元画像フル展開を回避)
       │        └─ [NO]: 元画像全体を制限付きリーダー (上限2億px / 256MB) で安全にデコード
       │
       ├─ 縮小先行リサイズ: thread_local! の fast_image_resize::Resizer を再利用し、
       │  回転前の元画像から目標サムネイル寸法 (短辺256px / 長辺上限512px) へ直接 SIMD 縮小
       │  （透過なし画像は RGBA8 へ拡張せず RGB8 [U8x3] のまま縮小・エンコード）
       ├─ 縮小後の小画像に対してのみ apply_orientation (回転・反転) を適用
       ├─ WebP lossy エンコード (品質 60.0)
       └─ インメモリ LRU 即時格納 & サムネイル専用DB (thumbnails.db) へ BLOB 格納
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

### 4.1 テーブル定義（SQLite Schema / Migration v12）

現在の DB スキーマバージョン（`PRAGMA user_version`）は **v12** である（`src-tauri/src/db/migrations.rs`）。
`catalog.db` および `thumbnails.db` ともに、接続初期化時は `PRAGMA page_size = 8192;` と `PRAGMA auto_vacuum = INCREMENTAL;` を `PRAGMA journal_mode = WAL;` より先に実行し、読み取り接続プールには軽量セマフォ（`ReaderSemaphore`、最大同時貸出数 16）を適用して高負荷時の接続・mmap スパイクを防止している。

#### ① `meta` (カタログメタデータ: Migration v1)
```sql
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- 初期値: ('thumb_spec_version', '1'), ('catalog_version', '1')
```

#### ② `watched_folders` (監視対象フォルダ: Migration v1 / v8)
```sql
CREATE TABLE IF NOT EXISTS watched_folders (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    path            TEXT NOT NULL UNIQUE,          -- 正規化済みディレクトリパス
    added_at        INTEGER NOT NULL,              -- 追加日時 (UNIXエポック秒)
    last_scanned_at INTEGER                        -- 最終走査日時 (UNIXエポック秒)
);
-- Migration v8: ムードボード直接配置・クリップボード貼り付け画像用のシステム予約レコード
-- INSERT OR IGNORE INTO watched_folders (id, path, added_at, last_scanned_at) VALUES (0, '__moodboard_standalone__', 0, NULL);
```
* **スタンドアロン画像管理 (`folder_id = 0`, Migration v8)**:
  * 監視フォルダに含まれない外部ドロップ画像およびクリップボード貼り付け画像は `folder_id = 0` として `images` テーブルに登録。
  * タイムライン一覧（`get_timeline_images`）、日別/フォルダ別サマリ（`get_timeline_summary`）、監視フォルダ一覧（`get_watched_folders`）、および全体サムネイル進捗（`get_thumb_progress`）では `folder_id > 0`（`f.id > 0`）をフィルタ条件とすることで、タイムラインへ混入させずに `thumb://` / `original://` プロトコルやフォーマットプラグイン機構を共通利用できる。

#### ③ `images` (画像メタデータ: Migration v1 / v3 / v7 / v9 / v12)
```sql
CREATE TABLE IF NOT EXISTS images (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_id        INTEGER NOT NULL REFERENCES watched_folders(id) ON DELETE CASCADE,
    file_path        TEXT NOT NULL UNIQUE,          -- 元ファイルの絶対パス（アーカイブ内は "zipパス!/エントリパス"）
    file_size        INTEGER NOT NULL,              -- ファイルサイズ (バイト)
    file_mtime       INTEGER NOT NULL,              -- ファイル更新日時 (UNIXエポック秒)
    taken_at         INTEGER NOT NULL,              -- 撮影日時 (EXIFまたはmtime)
    taken_at_source  INTEGER NOT NULL DEFAULT 0,    -- 0: Exif, 1: mtime
    width            INTEGER,                       -- 幅 (Orientation適用後)
    height           INTEGER,                       -- 高さ (Orientation適用後)
    orientation      INTEGER NOT NULL DEFAULT 1,    -- EXIF Orientation (1〜8)
    format           TEXT,                          -- 拡張子 / フォーマット ('jpg', 'png' 等)
    quick_hash       TEXT NOT NULL,                 -- BLAKE3 クイックハッシュ (サムネファイル名)
    thumb_status     INTEGER NOT NULL DEFAULT 0,    -- 0: 未生成, 1: 生成済, 2: 失敗
    indexed_at       INTEGER NOT NULL,              -- カタログ登録日時
    source_url       TEXT,                          -- Migration v9: Web画像ドロップ時の取得元URL
    is_archive_entry INTEGER NOT NULL DEFAULT 0,    -- Migration v12: アーカイブ内仮想エントリ ("!/") なら 1、通常ファイルは 0
    taken_day        INTEGER NOT NULL DEFAULT 0,    -- Migration v12: taken_at.div_euclid(86400) によるUTCエポック日バケットキー
    natural_sort_key TEXT NOT NULL DEFAULT ''       -- Migration v12: BINARY照合で自然順と一致する事前計算ソートキー
);

-- Migration v1
CREATE INDEX IF NOT EXISTS idx_images_timeline ON images (taken_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_images_folder ON images (folder_id);
CREATE INDEX IF NOT EXISTS idx_images_hash ON images (quick_hash);
CREATE INDEX IF NOT EXISTS idx_images_thumb_pending ON images (id) WHERE thumb_status = 0;
-- Migration v3
CREATE INDEX IF NOT EXISTS idx_images_folder_timeline ON images (folder_id, taken_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_images_filepath ON images (file_path ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_images_filepath_desc ON images (file_path DESC, id DESC);
-- Migration v7
CREATE INDEX IF NOT EXISTS idx_images_folder_filepath ON images (folder_id, file_path ASC);
-- Migration v12 (タイムライン高速化用部分インデックスおよび自然順ソートキーインデックス)
CREATE INDEX IF NOT EXISTS idx_images_active_taken_at
    ON images (taken_at DESC, id DESC) WHERE folder_id > 0 AND is_archive_entry = 0;
CREATE INDEX IF NOT EXISTS idx_images_active_folder_taken_at
    ON images (folder_id ASC, taken_at DESC, id DESC) WHERE folder_id > 0 AND is_archive_entry = 0;
CREATE INDEX IF NOT EXISTS idx_images_active_taken_day
    ON images (taken_day DESC) WHERE folder_id > 0 AND is_archive_entry = 0;
CREATE INDEX IF NOT EXISTS idx_images_active_natural_sort_key
    ON images (natural_sort_key ASC, id ASC) WHERE folder_id > 0 AND is_archive_entry = 0;
CREATE INDEX IF NOT EXISTS idx_images_active_file_path
    ON images (file_path ASC) WHERE folder_id > 0 AND is_archive_entry = 0;
CREATE INDEX IF NOT EXISTS idx_images_folder_natural_sort_key
    ON images (folder_id ASC, natural_sort_key ASC, id ASC);
```

#### ④ `boards` (ムードボード: Migration v2)
```sql
CREATE TABLE IF NOT EXISTS boards (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    name             TEXT NOT NULL,
    background_color TEXT NOT NULL DEFAULT '#1e1e24',
    pan_x            REAL NOT NULL DEFAULT 0.0,
    pan_y            REAL NOT NULL DEFAULT 0.0,
    zoom             REAL NOT NULL DEFAULT 1.0,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
);
```

#### ⑤ `board_items` (ボード配置アイテム: Migration v2 / v4 / v12)
```sql
CREATE TABLE IF NOT EXISTS board_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id   INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    image_id   INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    x          REAL NOT NULL DEFAULT 0.0,
    y          REAL NOT NULL DEFAULT 0.0,
    width      REAL NOT NULL,
    height     REAL NOT NULL,
    scale      REAL NOT NULL DEFAULT 1.0,
    rotation   REAL NOT NULL DEFAULT 0.0,
    z_index    INTEGER NOT NULL DEFAULT 0,
    crop_x     REAL NOT NULL DEFAULT 0.0,
    crop_y     REAL NOT NULL DEFAULT 0.0,
    crop_w     REAL NOT NULL DEFAULT 1.0,
    crop_h     REAL NOT NULL DEFAULT 1.0,
    opacity    REAL NOT NULL DEFAULT 1.0,
    is_locked  INTEGER NOT NULL DEFAULT 0,
    flip_h     INTEGER NOT NULL DEFAULT 0, -- Migration v4
    flip_v     INTEGER NOT NULL DEFAULT 0, -- Migration v4
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    group_id   INTEGER REFERENCES board_groups(id) ON DELETE SET NULL -- Migration v12
);

CREATE INDEX IF NOT EXISTS idx_board_items_board_id ON board_items (board_id);
CREATE INDEX IF NOT EXISTS idx_board_items_image_id ON board_items (image_id);
CREATE INDEX IF NOT EXISTS idx_board_items_group_id ON board_items (group_id); -- Migration v12
```

#### ⑤-b `board_groups` (ムードボードアイテムグループ: Migration v12)
```sql
CREATE TABLE IF NOT EXISTS board_groups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id   INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT '',
    color      TEXT NOT NULL DEFAULT 'slate', -- 低彩度カラーパレット識別子 ('slate', 'warmGray', 'sage', 'steelBlue', 'mauve', 'sand')
    z_index    INTEGER NOT NULL DEFAULT 0,
    is_locked  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_groups_board_id ON board_groups (board_id);
```

#### ⑥ `board_notes` (ボード配置テキストメモ: Migration v5)
```sql
CREATE TABLE IF NOT EXISTS board_notes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    board_id   INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    text       TEXT NOT NULL DEFAULT '',
    x          REAL NOT NULL DEFAULT 0.0,
    y          REAL NOT NULL DEFAULT 0.0,
    width      REAL NOT NULL DEFAULT 240.0,
    height     REAL NOT NULL DEFAULT 160.0,
    scale      REAL NOT NULL DEFAULT 1.0,
    rotation   REAL NOT NULL DEFAULT 0.0,
    z_index    INTEGER NOT NULL DEFAULT 0,
    color      TEXT NOT NULL DEFAULT '#fef08a', -- 付箋背景カラーコード
    font_size  INTEGER NOT NULL DEFAULT 14,
    is_locked  INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_notes_board_id ON board_notes (board_id);
```

#### ⑦ `bookmarks` (タイムラインしおり: Migration v6 / v11)
```sql
CREATE TABLE IF NOT EXISTS bookmarks (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    folder_id   INTEGER REFERENCES watched_folders(id) ON DELETE SET NULL,
    folder_name TEXT,
    sort        TEXT NOT NULL,
    scroll_top  REAL NOT NULL,
    row_index   INTEGER NOT NULL,
    image_index INTEGER,
    day_label   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    image_id    INTEGER, -- Migration v11: しおり復元対象の画像ID
    file_path   TEXT     -- Migration v11: しおり復元対象のファイルパス
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_created ON bookmarks (created_at DESC);
```

#### ⑧ `tags` / `image_tags` (タグ管理: Migration v10)
```sql
CREATE TABLE IF NOT EXISTS tags (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    color      TEXT NOT NULL DEFAULT '#6366f1',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS image_tags (
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    image_id   INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (tag_id, image_id)
);

CREATE INDEX IF NOT EXISTS idx_image_tags_image_id ON image_tags(image_id);
```

#### ⑨ `thumbnails` (サムネイル専用BLOBストア: アプリキャッシュ配下 `cache/thumbnails.db`)
```sql
CREATE TABLE thumbnails (
    quick_hash  TEXT PRIMARY KEY,       -- BLAKE3 サンプリングハッシュ
    data        BLOB NOT NULL,          -- WebP バイナリ
    byte_size   INTEGER NOT NULL,       -- バイト数
    created_at  INTEGER NOT NULL        -- 生成日時 (UNIXエポック秒)
) WITHOUT ROWID;
```
* **WITHOUT ROWID の採用**: B-Tree リーフに直接 BLOB を配置し、インデックス引きとテーブル探索の二重ルックアップを排除してBLOB読み取りを高速化。
* **最適化 PRAGMA**: `page_size = 8192` (8KB), `mmap_size = 268435456` (256MB), `journal_mode = WAL`, `synchronous = NORMAL`。

---

## 5. 通信インターフェース仕様 (REST API / 互換モジュール)

> **位置づけ**: 本アプリの通常起動におけるメインデータ通信は Tauri Native IPC（`invoke`）およびカスタム URI プロトコル（`thumb://`, `original://`）で直接完結する。以下は `src-tauri/src/server.rs` に残置されている HTTP インターフェース（互換・単体テスト用）の仕様であり、ヘルスチェック応答の `version` は `env!("CARGO_PKG_VERSION")`（v0.2.0 時点 `"0.2.0"`）と連動する。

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
| `GET` / `POST` | `/api/heartbeat` | サーバー死活確認（`CARGO_PKG_VERSION`連動） | `{ alive: true, status: "ok", version: "0.2.0" }` |
| `GET` | `/api/health` | サーバーヘルスチェック（`CARGO_PKG_VERSION`連動） | `{ alive: true, status: "ok", version: "0.2.0" }` |
| `POST` | `/api/shutdown` | バックエンド終了要求 | バックエンドプロセスを安全に終了 |

---

## 6. プロセス・ライフサイクルとシステムトレイ設計

```mermaid
flowchart LR
    subgraph OS ["OS ネイティブ環境（動作確認: Windows 10/11・Android / macOS・Linux 未検証）"]
        Tray["システムトレイ (Windows タスクトレイ / Linux・macOS 未検証)"]
    end

    subgraph Backend ["Tauri v2 アプリプロセス (Rust バックエンド)"]
        MainWindow["Tauri メインウィンドウ (WebView2 / Android WebView + React UI)"]
        NativeIPC["Tauri Native IPC (メモリ内通信)"]
        CustomProtocol["カスタム URI プロトコル (thumb://, original://)"]
        TrayHandler["トレイイベントハンドラ (TrayIcon)"]
        ScannerCore["バックグラウンド走査 / サムネ生成"]
        SettingsManager["設定永続化 (app_settings.json)"]
    end

    Tray -->|左クリック / 右クリックメニュー| TrayHandler
    TrayHandler -->|クライアントを開く| MainWindow
    TrayHandler -->|常駐するトグル| SettingsManager
    MainWindow <-->|IPC| NativeIPC
    MainWindow <-->|サムネ・画像取得| CustomProtocol
```

### 6.1 ポートレス一体化とタスクトレイ常駐制御 (Portless Lifecycle & Tray)
* **ポートレス一体型アーキテクチャ**:
  * 通常起動では TCP/IP ポートを開かないポートレス構成を採用。
  * データ通信は Tauri Native IPC（メモリ内メッセージパイプ）、画像・サムネイル配信は内部プロトコル（`thumb://`, `original://`）で直接完結。
  * ポート競合、ファイアウォール警告、およびサーバー・クライアント間の片肺停止を解消。
* **タスクトレイ常駐ライフサイクル**:
  * **デフォルト常駐（ON）**: メインウィンドウの「×」ボタンを押した際、`WindowEvent::CloseRequested` を捕捉して `api.prevent_close()` を実行し、ウィンドウを非表示（Hide）にしてタスクトレイに常駐。
  * **ウィンドウの復元**: タスクトレイアイコンの左クリック、または右クリックメニューの「クライアントを開く」から、非表示中のメインウィンドウを再表示・最前面化。
  * **停止**: タスクトレイメニューの「終了」を実行することで、アプリケーション全体を停止（`app_handle.exit(0)`）。
* **「常駐する」設定メニューと設定の永続化**:
  * タスクトレイ右クリックメニューに「✔ 常駐する」（`CheckMenuItem`）を搭載。初期状態は **ON**。
  * クリックにより ON / OFF を切り替え可能。設定値はアプリデータディレクトリ（Windows 例: `%APPDATA%\com.imagemediaviewer.desktop\app_settings.json`）へ自動保存され、次回起動時にも復元。
  * **OFF の場合**: メインウィンドウの「×」ボタンを押すと、トレイに残らずアプリケーション全体が終了。
* **トレイ右クリックメニュー構成 (`src-tauri/src/tray.rs`)**:
  * **クライアントを開く**: メインウィンドウを表示・最前面化。
  * **✔ 常駐する**: 常駐モードの有効/無効を切り替え（設定は自動保存）。
  * ──────────────（セパレータ）
  * **フォルダを再走査**: 登録済みフォルダの差分スキャンをバックグラウンド実行。
  * **データフォルダを開く**: カタログDBおよびサムネイルキャッシュのディレクトリをOSファイルマネージャで開く。
  * **ログフォルダを開く**: ログ保存先ディレクトリを開く。
  * ──────────────（セパレータ）
  * **終了**: アプリケーション全体を終了。

### 6.2 廃止済みローカル HTTP 再接続機構の整理
* **ポートレス移行による廃止**:
  * Tauri Native IPC への一本化に伴い、過去のローカル HTTP サーバー連携用コンポーネント・スクリプト（`ConnectionStatusIndicator` のUI組み込み、2.5秒間隔の `/api/heartbeat` 定期ポーリング、カスタムプロトコル `imagemediaviewer://launch`、`register-protocol.bat`、`run-server.bat`、`run-server.sh`）は廃止済み。現在は同一プロセス内で完結するため外部再接続UIを使用しない。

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
* **低レイテンシ取得**:
  * クライアントは `get_logs`（および互換 API `/api/logs`）により、ディスク読み取り負荷なしにインメモリバッファから直近ログを取得可能。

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

ImageMediaViewer は、プログラム本体のロジックと言語リソースを分離し、外部ライブラリ（i18next 等）を追加せずに型安全・ゼロアロケーションの独自多言語機構を採用しています。

```mermaid
flowchart LR
    subgraph Frontend ["フロントエンド (React / TypeScript)"]
        UIComp["UIコンポーネント (t() / useTranslation)"]
        StoreLocale["Zustand store (locale: ja | en | zh)"]
        Fallback["透過的フォールバック (enマスター / selectLocalizedText)"]
        JaRes["日本語リソース (ja.ts)"]
        ZhRes["簡体字中国語リソース (zh.ts)"]
        EnRes["英語マスターリソース (en.ts)"]
    end

    subgraph Backend ["バックエンド (Rust / Tauri v2)"]
        Tray["OSタスクトレイメニュー (update_tray_locale)"]
        Settings["設定永続化 (app_settings.json)"]
        RustLocales["Rust言語リソース (locales.rs: TRAY_JA / TRAY_EN / TRAY_ZH)"]
    end

    StoreLocale -->|言語変更| UIComp
    UIComp --> Fallback
    Fallback --> JaRes
    Fallback --> ZhRes
    Fallback -. "翻訳未達キー" .-> EnRes
    StoreLocale -->|backendApi.setLocale| Settings
    Settings --> Tray
    Tray --> RustLocales
```

### 9.1 フロントエンド多言語機構 (`src/locales/`)
* **独立言語リソース部品 (`en.ts`, `ja.ts`, `zh.ts`)**:
  * 英語 (`en.ts`) をマスター型定義（`TranslationSchema`）とし、すべてのカテゴリ（`sidebar`, `statusBar`, `timeline`, `viewer`, `metadata`, `moodboard`, `contextMenu`, `tagEdit`, `contextMenuSettings`, `logModal`, `addToBoardModal`, `errorBoundary` 等）のキー構造を型推論。
  * `SUPPORTED_LOCALES` で対応言語（`ja`, `en`, `zh`）の選択肢を一元管理し、`selectLocalizedText` ヘルパーによる動的な文言選択も共通化。
* **開発先行時の自動英語フォールバック**:
  * 機能開発が先行し、特定言語リソースへの翻訳登録が追いつかない場合でも、キー単位で自動的に英語マスターリソースから取得して表示。未翻訳箇所で表示崩れやキー名（`timeline.toolbar.reload` 等）がそのまま露出することを防止。
* **ホットパスのゼロアロケーション・性能劣化防止**:
  * タイムライン仮想スクロールグリッド（`GridCell`）等、1秒間に数百回呼び出される可能性のあるホットパスでのオーバーヘッドを徹底排除。
  * `getNestedValue`: ドット区切り文字列（`category.item`）を split 配列生成せず、`indexOf('.')` で直接切り出すゼロヒープアロケーション検索を実装。
  * 置換パラメータ（`{param}`）が含まれない静的テキストは、正規表現マッチングをバイパスしてそのまま返却。
* **UI言語切替ドロップダウン (`Sidebar.tsx`)**:
  * サイドバー最下部に `SUPPORTED_LOCALES` を参照するドロップダウン（`select#sidebar-locale-select`: 日本語 / English / 简体中文）を常設。`localStorage` およびバックエンド設定へ即時永続化。

### 9.2 Rust バックエンド多言語機構 (`src-tauri/src/locales.rs`, `tray.rs`)
* **タスクトレイの動的言語切替**:
  * OSタスクトレイのメニュー（「クライアントを開く」「常駐する」「フォルダを再走査」「データフォルダを開く」「ログフォルダを開く」「終了」）およびトレイアイコンのツールチップを、アプリを再起動することなく実行時に即座に切り替え。
  * `setup_system_tray` 時に作成した各メニューアイテムのハンドルを `TrayMenuHandles` 構造体として `app.manage` に保持し、`set_locale` コマンド呼び出し時に `tray.rs` の `update_tray_locale` が各ハンドルの `set_text` を呼んで即時更新。
* **ゼロアロケーション `&'static str` 参照 (`get_tray_messages`)**:
  * バックエンドのトレイメッセージ（`TRAY_EN`, `TRAY_JA`, `TRAY_ZH`）はヒープ割り当てを行わず、静的参照（`&'static TrayMessages`）を直接返却。未知の言語コードに対しても英語（`TRAY_EN`）へ安全にフォールバック。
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
  * ポインターキャプチャにより、指でハンドルを隠してしまうような小さなUIでも外れることなく操作可能。

### 10.4 タイムラインとサイドバーのモバイル最適化 (`VirtualTimeline.tsx`, `Sidebar.tsx`, `TimelineScrubber.tsx`)
* **スクラバーのポインタードラッグ**:
  * タイムライン右端の高速スクロールバーを PointerEvent 化し、指でなぞって任意の期間へ素早くスクロール可能。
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
  * AndroidManifest に静止画アクセス用の細分化パーミッション `READ_MEDIA_IMAGES`（および下位互換・全ファイル管理権限）を宣言し、画像ファイルへのアクセスに対応。
* **初期セルサイズとステータスバー列数調整**:
  * モバイル環境での初期セルサイズを 96px に設定（3〜4列の適正密度を確保）。
  * コンパクト画面（`isCompact`）時、下部ステータスバーに縮小・拡大（列数増減）ボタンを常設し、多言語対応ツールチップを提供。
* **タッチ長押し（450ms）コンテキストメニュー＆複数選択トグル (`GridCell.tsx`, `ContextMenu.tsx`)**:
  * タッチデバイスにおいて 450ms の長押しで `ContextMenu`（モバイルではボトムシート）を起動する統一仕様を採用（移動距離 > 10px でキャンセル、`navigator.vibrate(40)` 連動）。メニュー内の「この画像を選択 / 選択を解除」および選択モード切替ボタンから複数選択を行える（詳細は §14 / §20 を参照）。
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

### 12.1 バックエンド・分離型動的プラグインランタイム機構 (`src-tauri/src/plugins/`)
* **動機と本体からの分離・独立バイナリ化**:
  * 独自バイナリ画像形式や専門ソフトウェア形式（CLIP STUDIO PAINT 等）のデコード・抽出ロジックを本体コードに統合・ハードコードすると、フォーマットの追加や修正のたびにアプリ本体全体の再コンパイル（`cargo build`）が必要となる。
  * これを解決するため、特定形式のデコード・抽出ロジックおよび固有IDハードコード（`format.clipstudio` や専用コマンド `open_in_clip_studio`）を本体コアから撤廃し、**独立バイナリ（C-ABI動的ライブラリ `cdylib` および独立実行バイナリ `bin`）として分離**。
  * マニフェストファイル（`plugin.json`）と独立バイナリを配置（またはGUIからインポート）するだけで、本体の再ビルドや設定ファイルの手動編集を行うことなく動的ロード・実行できるアーキテクチャを確立。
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
  * 新規外部クレート依存を増やさず、OS標準の `tar -xf`（Windows 10/11 標準搭載。macOS / Linux 向けの同名コマンドも実装上考慮しているが実機未検証）および Windows PowerShell `Expand-Archive` フォールバックを用いて一時ディレクトリへ展開し、マニフェスト検証後に `%APPDATA%\com.imagemediaviewer.desktop\plugins\<folder>` へ配置・即時リロード＆監視フォルダ差分再走査を実行。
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
  * ムードボード上の画像アイテム（`BoardItem`）右クリック時に `openContextMenu({ x, y, record, boardItemContext })` を呼び出し、タイムラインやビューワと共通のファイル操作・外部アプリ連携（CLIP STUDIO PAINTで開く等）を提供。
  * `boardItemContext`（`BoardItemContextMenuProps`）には現在の `crop`（`NormalizedCropRect | null`）、`flipH`、`flipV`、`rotation`、および `onStartCrop` / `onResetCrop` コールバックを含め、コンテキストメニュー上部の「ボード配置操作」セクションに最前面へ移動、最背面へ移動、左右反転、上下反転、未ロック時の「クリッピングを編集」、クロップ済みかつ未ロック時の「クリッピングをリセット」、位置ロック切替、ボードから外すを統合表示する。
  * さらに `ContextMenu.tsx` は `boardCtx` から有効変換をまとめた `boardTransform: ImageTransformParams | undefined`（`crop` / `flipH` / `flipV` / `rotation`）を構築して `ActionContext.transform`（`action.open_default`、カスタムアプリ、動的プラグインアクション、`action.copy_image`、`action.search_similar_web`）および `executeSimilarImageSearch` へ引き渡し、右クリックからの画像コピー・類似画像Web検索・外部アプリ起動が見かけ通りの切り抜き＋反転＋回転状態で実行されるようにする。また `boardCtx && boardTransform` が真のときのみ `action.open_default` 直下に「元ファイルを開く」（`contextMenu.openOriginalFile`）を表示し、変換パラメータなしで `openFileWithDefaultApp({ id })` を実行できるようにする（無変換時は非表示）。
  * 右クリックメニューから「ゴミ箱へ移動」が実行された場合も `timelineRefreshTick` の変化を検知してボードアイテム一覧を即座に再同期。
* **プラグイン管理 & 外部アプリ連携設定モーダル (`ContextMenuSettingsModal.tsx`)**:
  * **「プラグイン管理」タブ**: 導入済み・ビルトインプラグイン（`format.raw`, `archive.zip` 等）一覧の表示、個別の有効/無効（ON/OFF）トグル、「ZIPから追加」「フォルダから追加」によるワンクリック導入、プラグインフォルダを開くボタン、即時再読込ボタンを提供。`handleTogglePlugin` で有効/無効を切り替えた際は、`updateAppSettings` と一覧再取得（`fetchPlugins`）の完了直後に `await backendApi.rescan()` を呼び出してから `refreshTimeline()` を実行し、監視フォルダの再スキャンとタイムライン更新を即座に反映。
  * **「カスタム外部アプリ連携」タブ**: 任意の外部ペイントソフトやツールの実行ファイルパス（デスクトップ環境では「参照...」ファイル選択ダイアログも利用可）、引数テンプレート（`{path}` 置換）、対象拡張子リスト（カンマ区切り）を GUI から追加・編集・削除可能。
    * Windows エクスプローラーの「パスのコピー」等で付与される前後引用符（`"` / `'`）は保存時（フロントエンド `normalizeExternalAppPath`）および実行時（バックエンド `resolve_external_app_command`）の二重防御で自動サニタイズし、引用符付き実行ファイル＋先頭引数の組み合わせにも対応。
    * バックエンド `open_file_with_app` はパス区切り文字を含む指定時に実行ファイルの実在性とディレクトリ誤指定を事前検証し、失敗時はログ出力および `AppError` 返却を行い、コンテキストメニュー側（`ContextMenu.tsx`）でもエラートースト（`showCopyToast(..., "error")`）でユーザーへ失敗理由を即時通知する。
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

## 13. プラットフォーム横断・独立外部バイナリプラグインアーキテクチャ

### 13.1 背景と設計原則（本体コアの純化）
* **特定独自形式コードの本体からの分離**:
  * CLIP STUDIO PAINT（.clip）をはじめとする各種独自プロプライエタリ形式のデコード処理、専用IPCコマンド（旧 `open_in_clip_studio`）、および特定プラグインID文字列を本体コア（`src-tauri` および `src/`）から分離・削除。
  * 本体コアはフォーマット固有の知識を持たない「プラグインホスト」に徹し、コードベースの肥大化と特定形式への依存を防止。

### 13.2 プラットフォーム別バイナリ設定 (`PlatformBinaryConfig`)
* **OS別マッピングと自動解決**:
  * `src-tauri/src/plugins/manifest.rs` の `PlatformBinaryConfig::PerPlatform` に `android: Option<String>` を追加。
  * `target_os = "android"` の場合、`android` 設定値を最優先し、未定義時は `linux` → `default` へフォールバック解決。
* **各プラットフォームのバイナリ形式**:
  * **Windows（動作確認済み）**: `imv_clipstudio.dll`（C-ABI cdylib） / `clipstudio_plugin.exe`（CLI）
  * **Android（動作確認済み）**: `libimv_clipstudio.so`（C-ABI cdylib）
  * **Linux（マニフェスト定義・実機ビルド未検証）**: `libimv_clipstudio.so`（C-ABI cdylib） / `clipstudio_plugin`（CLI）
  * **macOS（マニフェスト定義・実機ビルド未検証）**: `libimv_clipstudio.dylib`（C-ABI cdylib） / `clipstudio_plugin`（CLI）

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
  * Android 環境ではデスクトップ用クリップボードクレート（`arboard`）が動作せず、またブラウザ Canvas の非同期処理に伴う User Activation 消失や WebView 制約により画像コピーおよび類似画像検索時の「ブラウザへ `Ctrl+V` 貼り付け」操作が困難であった。
  * モバイル・タッチデバイスにおいて、長押し操作がタイムライン複数選択に奪われ、ビューワやムードボードでもコンテキストメニューが開けない操作性の課題が存在した。
* **アーキテクチャ概要**:
  * 新規外部クレートへの依存を追加せず（`AGENTS.md` §2）、Tauri v2 標準の Android プラグイン登録機構（`api.register_android_plugin` / `PluginHandle.run_mobile_plugin`）を活用したゼロ依存のネイティブブリッジを構築。

```mermaid
flowchart TD
    subgraph UI ["フロントエンド層 (React / TypeScript)"]
        GridCell["GridCell (長押し 450ms)"]
        Viewer["ImageViewerModal (長押し 450ms & ⋮ ボタン)"]
        Moodboard["MoodboardCanvas (長押し 450ms & ⋮ ボタン)"]
        ContextMenuUI["ContextMenu / ActionRegistry (isLikelyDirectImageUrl)"]
    end

    subgraph RustBridge ["Tauri バックエンド層 (commands.rs / similar_search.rs / android_native.rs)"]
        Commands["commands.rs (open_file, show_in_folder, trash_file, copy_image_to_clipboard, upload_image_for_similar_search)"]
        SimilarSearch["similar_search.rs (BrowserFormSpec / execute_similar_search_upload)"]
        DesktopForm["Desktop: 一時HTML自動POSTフォーム (imv_search_forms / AssocQueryStringW)"]
        SearchHttp["強化版 ureq 直接 POST (Yandex / フォールバック)"]
        PluginHandle["AndroidMediaHandle (run_mobile_plugin)"]
    end

    subgraph NativeAndroid ["Android ネイティブ層 (Kotlin)"]
        Plugin["AndroidMediaPlugin.kt"]
        FileProvider["androidx.core.content.FileProvider"]
        ContentResolver["MediaStore ContentResolver"]
        ClipboardMgr["ClipboardManager (ClipData.newUri)"]
        LensShare["shareImageForSearch (com.google.ar.lens -> googlequicksearchbox -> OS Chooser)"]
        DocumentsUI["DocumentsContract (Files アプリ)"]
    end

    GridCell --> ContextMenuUI
    Viewer --> ContextMenuUI
    Moodboard --> ContextMenuUI
    ContextMenuUI --> Commands
    Commands --> SimilarSearch
    SimilarSearch --> DesktopForm
    SimilarSearch --> SearchHttp
    SimilarSearch --> PluginHandle
    Commands --> PluginHandle
    PluginHandle --> Plugin
    Plugin --> FileProvider --> LensShare
    FileProvider --> ClipboardMgr
    Plugin --> DocumentsUI
    Plugin --> ContentResolver
```

### 14.2 ネイティブ連携コンポーネント詳細
1. **`AndroidMediaPlugin.kt` (`src-tauri/gen/android/app/src/main/java/com/imagemediaviewer/desktop/`)**:
   * `@TauriPlugin` アノテーションを持つネイティブ Kotlin プラグイン。
   * `@Command openFile(invoke)`: `FileProvider.getUriForFile` により安全な `content://com.imagemediaviewer.desktop.fileprovider` URI を動的発行し、`FLAG_GRANT_READ_URI_PERMISSION` を付与。`commands.rs` の `resolve_android_plugin_open_params` により実ファイル拡張子基準で MIME タイプ（`.clip` は `application/x-clip`、`.png` は `image/png`、その他は自動判定）を解決し、指定されたパッケージ（`action.open_clip_studio` または `.clip` 指定時は `jp.co.celsys.clipstudiopaint.googleplay`）または OS 標準 Chooser シートを表示。
   * `@Command openFolder(invoke)`: `DocumentsContract` を用いて Android 標準 Files アプリ（`content://com.android.externalstorage.documents/document/primary%3A<相対パス>`）をダイレクト起動。フォールバックとして MIME `resource/folder` の Intent Chooser およびストレージ設定画面表示と Toast フィードバックを多層的に実装。
   * `@Command trashFile(invoke)`: `File.delete()` を実行し、Scoped Storage 制約による失敗時は `MediaStore.Images.Media.EXTERNAL_CONTENT_URI` に対する ContentResolver 削除を試行。削除後は `MediaScannerConnection.scanFile` で OS メディアインデックスを即座に更新。
   * `@Command copyImage(invoke)`: ファイル実在検証後、`FileProvider.getUriForFile` で `content://` URI を生成し、Android システムサービスの `ClipboardManager` へ `ClipData.newUri(activity.contentResolver, "Image", contentUri)` として設定。
   * `@Command shareImageForSearch(invoke)`: `FileProvider.getUriForFile` で取得した `content://` URI と拡張子ベースの MIME タイプを用いて `Intent(Intent.ACTION_SEND)`（`EXTRA_STREAM`, `clipData`, `FLAG_GRANT_READ_URI_PERMISSION`, `FLAG_ACTIVITY_NEW_TASK`）を構築。`engineId` が `"google_lens"` または未指定時は、`<queries>` に宣言済みの候補パッケージ群 `listOf("com.google.ar.lens", "com.google.android.googlequicksearchbox")`（単体版 Google Lens → Google アプリ内蔵 Lens）を順に試行し、`sendIntent.setPackage(pkg)` の上で `sendIntent.resolveActivity(activity.packageManager) != null` により `ACTION_SEND` + 対象 MIME を実際に受理可能か事前確認してから起動する（未解決・例外時は必ず `sendIntent.setPackage(null)` に戻して次候補へ移行）。全候補失敗または他エンジン時は `Intent.createChooser`（タイトル「類似画像を検索するアプリを選択」）を起動。
2. **`android_native.rs` (`src-tauri/src/android_native.rs`)**:
   * Tauri アプリ起動時に `tauri::plugin::Builder` から `com.imagemediaviewer.desktop.AndroidMediaPlugin` を安全に登録。
   * `open_file`, `open_folder`, `trash_file`, `copy_image`, `share_image_for_search` のディスパッチャを提供し、非 Android ビルド時は自動でノーオペレーションまたはエラーハンドリングを行うマルチプラットフォーム透過設計。
3. **`file_paths.xml` 拡張**:
   * `<root-path name="root" path="." />`, `<files-path>`, `<external-files-path>`, `<external-cache-path>`, `<cache-path>` を登録し、端末内ストレージ・SDカード内の画像ファイルおよびキャッシュ領域（`imv_share_cache/`）に書き出した変換PNG/JPEGに対しても有効な `content://` URI 生成を可能にした。

### 14.3 タッチジェスチャー＆長押し操作性設計
* **450ms 長押し共通検知**:
  * `GridCell.tsx`, `useViewerGestures.ts`, `MoodboardCanvas.tsx` のすべてで 450ms タイマーを採用。
  * 10px 以上の移動検知で自動キャンセルし、誤判定を防止。
  * タイマー発火時に `navigator.vibrate?.(40)` による触覚フィードバックを与えた上で、タッチ座標にコンテキストメニューを展開。
* **ワンタップ「⋮」メニューボタン**:
  * 詳細ビューアの上部ツールバー、およびムードボード選択中アイテムのアクションバーに `MoreVertical` ボタンを常設配置。タッチ長押しに不慣れなユーザーでもワンタップでコンテキストメニューへアクセス可能。
* **パス・画像コピーの即時フィードバック**:
  * クリップボードコピー成功時にバイブレーション（30ms）と画面下部への自動消去型トースト通知を表示し、操作完了を明示。

### 14.4 画像クリップボードコピー＆類似画像Web検索の多層連携設計 (`ipc.ts`, `registry.ts`, `similar_search.rs`, `commands.rs`)
* **全プラットフォーム統一クリップボードコピー (`copyImageWithToast`, `copyImageViaBrowserCanvasFallback`, `copy_image_to_clipboard`)**:
  * `action.copy_image` のモバイル非表示制限および `copyImageWithToast` 冒頭の早期リターンを廃止し、Android を含む全プラットフォームで `backendApi.copyImageToClipboard` を最優先実行。
  * **オンザフライ切り抜き＋反転＋回転対応＆容量ゼロ設計 (`copy_image_to_clipboard_with_transform`)**: `copyImageWithToast`、`copyImageToClipboard`、および Rust コマンド `copy_image_to_clipboard` はオプショナルな変換パラメータ `crop?: NormalizedCropRect | null`, `flipH?: boolean`, `flipV?: boolean`, `rotation?: number` を受け取れる契約を持つ（未指定時は互換維持のため余分なキーを含めない）。デスクトップ環境では `load_oriented_dynamic_image` の結果に対しインメモリで `apply_image_transform`（`apply_image_crop_and_flip` ＋ 90°/180°/270° 無劣化回転または `rotate_rgba_arbitrary` 任意角回転）を適用してクリップボードへ転送し、ディスクへの一時ファイル保存ゼロを達成。
  * **Android バックエンド処理**: `load_oriented_dynamic_image` を共通ヘルパーとして切り出し（DRY）、アーカイブ仮想パス（`!/`）・プラグイン形式・EXIF `orientation != 1`、または有効なクロップ／反転／回転（`needs_transform`）が必要な画像はデコード・変換（`apply_image_transform`）してキャッシュ配下 `imv_share_cache/clipboard_image.png` へ単一上書き保存してから `android_native::copy_image` を呼び出す。無変換の正立通常ファイルは実パスを直接 `android_native::copy_image` へ渡し、ムードボード合成PNG（`copy_png_bytes_to_clipboard`）も `imv_share_cache/clipboard_board.png` 経由でコピー。
  * **ブラウザ Canvas フォールバック (`copyImageViaBrowserCanvasFallback`)**: バックエンドコピー失敗時、画像IDが存在すれば Canvas フォールバックを実行。非同期画像ロードと `canvas.toBlob` 待機による User Activation 消失を防ぐため、`new ClipboardItem({ "image/png": blobPromise })` で `Promise<Blob>` を直接渡す方式を優先し、`ClipboardItem` が `Promise` 未対応の環境・テストモック向けには解決済み `Blob` を渡す同期再試行フォールバックを備える。有効な `transform`（`ImageTransformParams`）が渡された場合は元画像サイズから `(sx, sy, sw, sh)` を切り抜き、回転角が 0° 以外のときは回転後 AABB 寸法（90°/270° は幅高入替、任意角は `ceil(sw*|cos|+sh*|sin|)`）の Canvas へ中心基準で `ctx.rotate(rad)` ＋ `ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1)` 描画を行ってからエンコードする（無変換時は従来どおり `ctx.drawImage(img, 0, 0)` のみを実行）。
* **類似画像Web検索のモジュール分離と多層ルーティング (`registry.ts`, `similar_search.rs`, `commands.rs`)**:
  * **バックエンド責務分離とデータ駆動設計 (`similar_search.rs`)**: 類似画像検索ロジックおよびユニットテストを `commands.rs` から独立モジュール `similar_search.rs` へ移設・刷新し、`commands.rs` の `upload_image_for_similar_search` は `execute_similar_search_upload_with_transform`（および後方互換ラッパー `execute_similar_search_upload`）へ委譲する。検索エンジン種別は `SimilarSearchEngine`（`GoogleLens`, `Yandex`, `Bing`, `SauceNao`）で識別し、各エンジンのブラウザ自動 POST フォーム仕様を `BrowserFormSpec`（`BrowserFormPayloadKind::BinaryFileField` / `Base64HiddenField`）の定数テーブル `browser_form_spec(engine)` でデータ駆動管理する。
  1. **クリップボード保持**: プラットフォームを問わず最初に `backendApi.copyImageToClipboard` を実行し、失敗時は `console.warn` で警告を記録した上で `copyImageViaBrowserCanvasFallback` へフォールバック。`executeSimilarImageSearch` の第6引数 `transform?: ImageTransformParams` に有効な変換が存在する場合（`resolveEffectiveTransform` / `hasEffectiveImageTransform`）は `{ id, crop, flipH, flipV, rotation? }` 付きでクリップボードコピーと Canvas フォールバックを実行し、無変換時は従来どおり `copyImageToClipboard(recordId)` を呼び出す。
  2. **直リンク画像URLのみの `urlTemplate` 優先と変換時バイパス (`isLikelyDirectImageUrl`)**: `sourceUrl` が `http(s)://` で始まる場合でも、Pixiv 作品ページ（`pixiv.net/artworks/...`）・X ポストページ（`x.com/.../status/...`）・Pinterest ピンページ等の HTML 記事 URL や、`localhost` / `127.0.0.1` / `::1` / `0.0.0.0` / `pximg.net` 等の直接取得不可・Hotlink 制限ドメインを誤って `urlTemplate` へルーティングしないよう、`isLikelyDirectImageUrl` で画像拡張子末尾（`.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.bmp`, `.avif`, `.jfif`）または既知画像 CDN パターン（`pbs.twimg.com/media/` + `format=` クエリ等）と判定された場合のみ `urlTemplate` で直接検索を開く。さらに**ムードボード上でクロップ・反転・回転が適用された画像（`hasVisualTransform === true`）では、公開直リンク `sourceUrl` があっても元URL検索では可視領域と一致しないため `urlTemplate` を強制バイパス**し、記事 URL 等と同様に手順3以降のオンザフライ変換・アップロード経路へ誘導する。
  3. **オンザフライ切り抜き＋反転＋回転と拡張 IPC 契約 (`apply_image_transform`, `SimilarSearchUploadResult`)**: バックエンドは `load_oriented_dynamic_image` による正立デコード直後に `apply_image_transform` を通し、`is_effective_crop` が `true` の場合は安全クランプ済み矩形で `crop_imm` 切り抜きを行い、続いて切り抜き後の可視領域そのものに対して `fliph()` / `flipv()` を適用し、最後に `normalize_rotation_degrees` に応じて時計回り回転（90°/180°/270° は無劣化回転、それ以外はバイリニア補間＋透過背景 `rotate_rgba_arbitrary`）を適用する（無変換時は加工なしの透過返却）。その後、長辺 1000px 以内へ縮小・JPEG（品質 85）エンコードし、`upload_image_for_similar_search`（引数に `engineName`, `locale`, `crop`, `flipH`, `flipV`, `rotation` を対応。フロントエンドからは有効変換時のみ対応キーを送信）から `SimilarSearchUploadResult { resultUrl, sharedNatively, openedViaForm, method, diagnostic }`（`method` は `"browser_form"` | `"direct_upload"` | `"android_share"` | `"fallback"`）を返却する。切り抜き済み画像の恒久ファイル保存は行わず容量消費ゼロを保つ。
  4. **デスクトップ環境: 一時 HTML 自動 POST フォーム方式 (`browser_form`)**:
     * `GoogleLens`（`https://lens.google.com/v3/upload?re=df&ep=gisb` + `hl` / `st`、`encoded_image`）、`Bing`（`https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP`、`imageBin` Base64）、`SauceNAO`（`https://saucenao.com/search.php`、`file`）については、ユーザーの実ブラウザセッション・Cookie・TLS 指紋を活かしてボット判定や検索結果URL形式変更の影響を回避するため、一時 HTML 自動 POST フォームを生成して既定ブラウザで開く（`openedViaForm: true`, `method: "browser_form"`）。
     * **HTML 安全性・戻るループ防止 (`build_auto_submit_html`)**: `<meta name="referrer" content="no-referrer">` を付与し、`html_escape` / `js_string_literal` により XSS・スクリプト破壊を防止、`fallback_paste_url` も `http(s)://` のみ許可。JS で Base64 JPEG から `File` + `DataTransfer` を構築して `<input type="file">` に復元し、送信する。ブラウザの「戻る」ボタン押下時は `performance.getEntriesByType("navigation")[0]?.type === "back_forward"`、`pageshow`（`ev.persisted`）、および `try/catch` で保護された `sessionStorage` フラグを検知して自動送信を抑止し、「再検索する」ボタン＋「検索ページを開く」リンクを表示して無限ループを防止する（`<noscript>` フォールバックも同梱）。
     * **一時ファイルライフサイクル (`cleanup_expired_search_forms`)**: 一時 HTML は `cache_dir/imv_search_forms/search_<unix_ms>_<seq>.html` に出力し、アプリ起動時（`lib.rs`）および検索実行時に TTL 10分（600秒）を超過したファイルを自動清掃する。
     * **Windows 既定ブラウザ直接起動 (`resolve_windows_default_https_browser`)**: `.html` ファイルの関連付けがコードエディタ等に割り当てられている環境でエディタが誤起動するのを防ぐため、`Win32_UI_Shell` の `AssocQueryStringW` を `"https"` に対して呼び出して既定ブラウザ実行ファイルを特定し、`url::Url::from_file_path` で生成した RFC 8089 準拠 `file:///` URL（日本語・空白パス対応）を引数に `std::process::Command::spawn()` で直接起動する（`rundll32.exe` / `explorer.exe` / `cmd.exe` / PowerShell / `mshta.exe` 等の汎用ホスト除外、失敗時は `tauri-plugin-opener` へフォールバック）。
  5. **強化版 `ureq` 直接 POST (`Yandex` および一時 HTML 起動失敗時フォールバック)**:
     * `Yandex`（`https://yandex.com/images-apphost/image-download`、`Accept: application/json`、`Origin`/`Referer` 付与）は `ureq`（タイムアウト 8秒、リダイレクト抑止）で直接 POST し、JSON の `cbir_id` 等から検索 URL を生成して `resultUrl` を返却（`method: "direct_upload"`）。
     * 一時 HTML 起動失敗時のフォールバック等で行う Google Lens 直接 POST（`https://lens.google.com/v3/upload?ep=gisb&re=df&st=<now_ms>`）では、`extract_google_lens_result_url` が旧形式 `lens.google.com/search?...` に加えて新形式 `www.google.<tld>/search?...`（`vsrid=` / `udm=` / `lns_mode=` / `gsessionid=` / `p=` を含むもの）を抽出し、`consent.google.` / `accounts.google.` / `/sorry/` を除外する。全リクエストの HTTP ステータス・`Location` ホスト/パス概要・抽出成否を `app.log` へ詳細診断ログとして記録する。
  6. **Android ネイティブ共有優先＆段階フォールバック (`android_share`)**:
     * Android 環境では、`GoogleLens` 指定時に `ureq` による HTTP アップロード待機をスキップして即座に `imv_share_cache/search_share.jpg` を書き出し、`android_native::share_image_for_search` を起動して `sharedNatively: true, method: "android_share"` を返す（`AndroidMediaPlugin` 側で `com.google.ar.lens` → `com.google.android.googlequicksearchbox` → OS Chooser を段階解決）。
     * `Yandex` / `Bing` は強化版 `try_upload_similar_search` を試行し、失敗時およびその他エンジン時は同様に `share_image_for_search`（`android_share`）へフォールバックする。
  7. **フロントエンド結果ハンドリングと診断ログ可視化 (`registry.ts`)**:
     * `uploadRes?.openedViaForm === true` の場合は `openSourceUrl` を追加呼び出しせず完了トーストを表示して終了し、`uploadRes?.resultUrl` 取得時は `openSourceUrl(uploadRes.resultUrl)` + 3500ms 完了トースト、`uploadRes?.sharedNatively === true` 時は即時終了する。
     * IPC 例外発生時は `console.error` を必ず出力し、全自動検索経路が失敗して `pasteUrl` フォールバックへ移行した際は `method` / `diagnostic` を含めて `console.warn` を出力した上で `pasteUrl` を開き 4500ms の貼り付け案内トーストを表示する。

---

## 15. リリース品質強化および 10 万枚規模・長時間稼働向け最終最適化

### 15.1 ファイル削除の安全性と状態整合性 (`registry.ts`)
* **誤削除防止の確認ダイアログとモバイル文言の明確化**:
  * `action.trash_file` の実行先頭で確認ダイアログ（`confirmDialog`）を必須化。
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

### 15.3 Android 戻るジェスチャー・モーダル階層の統合 (`useBackNavigation.ts`, `AddFolderModal.tsx`, `ContextMenuSettingsModal.tsx`)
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

## 16. UI改善・状態管理および堅牢化（初期アップデート導入分）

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
  * 外部クレートを追加せず、`kamadak-exif` / `imagesize` / `image` の既存依存のみで完結。`is_plugin_enabled_by_patterns` により、ワイルドカード（`*`, `format.*`）での既定有効化と `!format.raw` による個別無効化（RAW+JPEG同時記録ユーザーの非表示ニーズ）を両立。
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
  * 抽出 `jpeg_bytes` のデコード・再エンコードによるピクセル回転を行わないことで、原寸配信（`original://` / `/raw/:id`）のレイテンシを最小限に抑える。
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

---

## 20. モバイルUI操作性・メニュー配置・ビューア最適化設計（v0.2.0）

### 20.1 レスポンシブ判定と動的ビューポート高 (`useResponsiveLayout.ts`, `index.html`, `App.tsx`)
* **コンパクトモード判定 (`useResponsiveLayout`, `resolveIsCompact`)**:
  * モバイル実環境（`isMobileEnvironment()` が `true`）または PC ウィンドウ幅 `768px` 未満（`auto` モード時）に `isCompact = true` を返し、全モーダル・ツールバー・コンテキストメニューが同一契約でモバイル表示へ切り替わる。
  * React の Hooks 規則（Rules of Hooks）を順守するため、`ContextMenu.tsx`、`VirtualTimeline.tsx`、`TagEditModal.tsx`、`ImageViewerModal.tsx` の各コンポーネントでは `useResponsiveLayout()` を含むすべてのフックを早期 `return` より前に呼び出す。
* **動的ビューポート高 (`100dvh`) の採用 (`index.html`, `src/App.tsx`)**:
  * モバイルブラウザや Android WebView のソフトキーボード表示・システムバー伸縮時にレイアウト下端が見切れる問題を抑止するため、`index.html` および `App.tsx` ルートコンテナへ `h-screen !h-[100dvh]` を適用し、`100vh` フォールバックを保ちつつ `100dvh` を優先有効化する。

### 20.2 フローティングメニュー画面内クランプ設計 (`src/utils/menuPosition.ts`)
* **配置計算モジュール (`computeFloatingMenuPosition`, `computeSubmenuPosition`, `readViewportMetrics`)**:
  * ポップアップおよびコンテキストメニューがビューポート外へはみ出す問題を解消するため、純粋計算モジュール `menuPosition.ts` を導入（`menuPosition.test.ts` で本体・サブメニュー配置を単体検証）。
  * `readViewportMetrics` は `window.visualViewport`（未対応時は `innerWidth` / `innerHeight` フォールバック）および CSS 安全領域変数 `--sat`, `--sar`, `--sab`, `--sal`（`ViewportSafeArea`）を取得する。
  * `computeFloatingMenuPosition`（入力型 `FloatingMenuPositionInput` / 戻り値型 `FloatingMenuPositionResult`）は既定の画面端余白 `padding = 12`、許容最大寸法の下限 `MIN_MAX_WIDTH = 160` / `MIN_MAX_HEIGHT = 120` を基準に、セーフエリアを除いた利用可能領域（`availLeft/Top/Right/Bottom`）内へ座標 `(x, y)` をクランプし、`{ x, y, maxWidth, maxHeight, needsScroll, submenuPlacement }`（`"right" | "left" | "inline"`）を算出する（`submenuPlacement` はコンパクト時は `"inline"`、通常時は右・左の空き領域に応じて `"right"` → `"left"` → `"inline"` を選択し、`menuHeight > maxHeight` 時は `needsScroll = true`）。
  * `computeSubmenuPosition`（入力型 `SubmenuPositionInput` / 戻り値型 `SubmenuPositionResult` / 起点矩形 `SubmenuAnchorRect`）は親メニュー行の矩形 `anchorRect` と実測サブメニュー寸法・優先方向 `preferredPlacement`（`"right" | "left"`）・既定余白 `padding = 12` / `gap = 4`・下限 `MIN_MAX_WIDTH = 160` / `MIN_MAX_HEIGHT = 120` を基準に、優先方向へ収まる場合はそのまま配置し、収まらず反対側へ収まる場合は自動反転、両方不足時は利用可能幅の広い側を選択して `[availLeft, Math.max(availLeft, availRight - effW)]` にクランプする。縦座標 `y` も `[availTop, Math.max(availTop, availBottom - effH)]` へクランプし、`submenuHeight > maxHeight` 時は `needsScroll = true` を返す。

### 20.3 ボトムシート型コンテキストメニュー＆タイムライン・ポップオーバー最適化
* **コンテキストメニュー (`src/components/ContextMenu/ContextMenu.tsx`)**:
  * **モバイル（`isCompact` 時）**: タイムライン・ムードボードの種別を問わずボトムシート UI として表示する。背景バックドロップ（`fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-end justify-center`）で背面へのタップ貫通を抑止し、ドラッグハンドル付き固定ヘッダー＋ `max-h-[75dvh]` のスクロール領域（`overflow-y-auto flex-1 overscroll-contain`）、`min-h-[44px]` の操作ボタン、下部セーフエリア余白（`paddingBottom: max(0.75rem, var(--sab))`）を適用。類似画像検索エンジン選択・グループ追加は横はみ出しを防ぐインラインアコーディオンとしてシート内で展開する。
  * **デスクトップ**: `useLayoutEffect` と `ResizeObserver` で親メニュー実寸を追跡し、`computeFloatingMenuPosition` + `readViewportMetrics` の結果を `style={{ left, top, maxWidth, maxHeight }}` ＋ `overflow-y-auto` で適用、`submenuPlacement`（`"right"` / `"left"` / `"inline"`）に応じてサブメニュー展開方向を切り替える。親メニュー位置計算 `useLayoutEffect` の依存配列からは横展開サブメニュー開閉状態を除外して親メニューの座標・寸法を不変に保つ。横展開時（`!isCompact && effectiveSubmenuPlacement !== "inline"`）の「グループに追加」「類似画像をWeb検索」サブメニューは、親メニューの `backdrop-blur-md` ＋ `overflow-y-auto` が `position: fixed` の包含ブロックになって振動ループを引き起こすのを防ぐため、`createPortal(..., document.body)`（`z-[60]`）で親メニュー外へ描画する。専用 `useLayoutEffect` で親行 `getBoundingClientRect()` と `activeSubmenuRef` 実寸から `computeSubmenuPosition()` を算出して配置し（初回未計測時は `left: -9999px; top: -9999px; visibility: hidden` でチラつき防止）、親メニューの `scroll` 購読による追従再計算および親行が可視枠外へ出た際の自動クローズを行う。また `isInsideMenuTree` 判定により `handlePointerDown` / `handleScroll` で Portal 側サブメニュー内のクリックやスクロールを除外し、ホバー離脱の遅延クローズは `180ms` とする。
  * **タイムライン画像メニューからの選択トグル**: `!boardCtx && contextMenu.record` 時に `toggleSelectImageId` を実行するメニュー項目（`contextMenu.selectImage` / `contextMenu.deselectImage`、3言語対応）を追加し、450ms 長押しメニューからそのまま複数選択へ移行できるようにした。
* **ツールバー・ポップオーバー・ステータスバー・モーダル群**:
  * **複数選択アクションバー (`VirtualTimeline.tsx`)**: モバイル時は `max-w-[calc(100vw-1rem)] flex-wrap justify-center gap-1.5 px-2.5 py-1.5` で折り返し対応し、区切り線を省略。
  * **フィルタ／しおり (`TimelineToolbar.tsx`, `BookmarkPopover.tsx`)**: `isCompact` 時は背景バックドロップ付き `fixed inset-x-3` / `top: calc(3.5rem + var(--sat))` / `max-h-[75dvh] overflow-y-auto` で幅超過を防止。`BookmarkPopover.tsx` では `touchstart` による外側タップ検知と削除ボタン常時視認化（`opacity-70`）を追加。
  * **ステータスバー (`StatusBar.tsx`)**: 左側表示域へ `min-w-0 flex-1 overflow-hidden` と `truncate` を適用してコンパクト時に省略表示とし、右側ズーム操作領域に `shrink-0` を指定。
  * **設定・登録モーダル (`TagEditModal.tsx`, `AddToBoardModal.tsx`, `ContextMenuSettingsModal.tsx`)**: `max-h-[85dvh]` と内部 `overflow-y-auto` を統一適用。`ContextMenuSettingsModal` のタブバーは `overflow-x-auto whitespace-nowrap` + `shrink-0` で横スクロール対応、`TagEditModal` はコンパクト時削除ボタンを `opacity-70` で常時表示、`AddToBoardModal` は背景クリック閉じに対応。

### 20.4 ムードボード・画像ビューアのモバイル操作性最適化 (`MoodboardCanvas.tsx`, `ImageViewerModal.tsx`)
* **ムードボードキャンバス (`MoodboardCanvas.tsx`)**:
  * **タッチジェスチャー分離とスクロール可能アクションバー**: 選択画像・メモの下部アクションバーへ `max-w-[calc(100vw-1rem-var(--sal)-var(--sar))] overflow-x-auto`、`bottom: calc(1.5rem + var(--sab))`、および各項目 `shrink-0` / `whitespace-nowrap` を適用し、キャンバスの `touchAction: "none"` を背景専用レイヤーへ分離してバーやシートのタッチスクロールを確保。
  * **メモの長押しメニューとボトムシート化**: メモに 450ms タッチ長押し（10px 超移動でキャンセル、`navigator.vibrate(40)`、アンマウント・ピンチ開始・ポインタ終了時に `noteLongPressTimerRef` 確実クリア）を実装。`noteContextMenu` は `isCompact` 時に `max-h-[70dvh]` ボトムシート（`min-h-[44px]`）、デスクトップ時に `computeFloatingMenuPosition` + `useLayoutEffect` で配置。
  * **エクスポートメニュー・詳細パネル・ハンドル拡大**: `renderExportPopoverMenu` は `isCompact` 時にツールバー（`backdrop-blur-md`）外へ出してバックドロップ付き `fixed inset-x-3` / `top: calc(3.75rem + var(--sat))` / `max-h-[70dvh] overflow-y-auto` で表示。画像詳細パネルラッパーにも `--sar` / `--sab` と画面幅上限を適用し、回転・画像リサイズ・メモリサイズハンドルは `after:absolute after:-inset-3 after:content-['']` でタッチ判定領域を拡張した。
* **詳細画像ビューア (`ImageViewerModal.tsx`)**:
  * **コンパクトヘッダー（5ボタン構成）**: 上部ツールバー左側を `min-w-0 flex-1 overflow-hidden` + ファイル名 `truncate` とし、右側アクション群は `isCompact` 時に `gap-1` の5ボタン（回転・情報・ボード追加・⋮ メニュー・閉じる）へ整理（等倍／フィット切替はダブルタップ等で操作し、左右／上下反転および等倍ボタンはデスクトップ表示時またはキーボードショートカット `H` / `V` / `1` 等で操作）。
  * **左右端ゾーン抑止**: `isCompact` 時は左右端クリック遷移エリアを非表示とし、ピンチやスワイプとの誤作動を防ぐ。

---

## 21. タイムライン高速化・DB Migration v12・ムードボードグループ化＆サイズ統一整列・信頼性強化設計

### 21.1 DB Migration v12 スキーマ拡張とインデックス指向クエリ (`migrations.rs`, `repo.rs`, `plugins/runtime.rs`)
* **自然順ソートキー (`compute_natural_sort_key`) と部分インデックス**:
  * `ORDER BY file_path COLLATE NATURALSORT` は SQLite の B-Tree インデックスを使用できず該当全行の動的比較ソートが発生するため、`images` テーブルに `natural_sort_key TEXT NOT NULL DEFAULT ''`、`is_archive_entry INTEGER NOT NULL DEFAULT 0`、および `taken_day INTEGER NOT NULL DEFAULT 0`（`taken_at.div_euclid(86400)`）を追加し、Migration v12 適用時および `walker.rs` / `repo.rs` の UPSERT 時に設定する。
  * `compute_natural_sort_key` は数字列の有意桁数タグ・先頭ゼロ除去後数字列・先頭ゼロ数タグと ASCII 小文字化を事前エンコードすることで、通常の `BINARY` 照合とゼロアロケーション自然順比較 `compare_natural` の順序を完全一致させる。
  * `WHERE folder_id > 0 AND is_archive_entry = 0` を条件とする部分インデックス5本（`idx_images_active_taken_at`, `idx_images_active_folder_taken_at`, `idx_images_active_taken_day`, `idx_images_active_natural_sort_key`, `idx_images_active_file_path`）および `idx_images_folder_natural_sort_key` により、通常タイムラインでの `NOT GLOB '*!/*'` フルスキャンを排除。
* **サマリ集計・タグ AND・しおり解決・フォルダ階層の計算量削減 (`repo.rs`)**:
  * `get_timeline_summary_filtered`: `TakenAtDesc` / `TakenAtAsc` / `Folder` ソート時に個別の `SELECT COUNT(*)` を廃止し、`taken_day`（またはフォルダ）グループ集計バケットの `count` 合計から `total` を算出。
  * タグ AND 絞り込み: タグ数分の `EXISTS` 相関サブクエリ連鎖を `id IN (SELECT it.image_id FROM image_tags it WHERE it.tag_id IN (...) GROUP BY it.image_id HAVING COUNT(DISTINCT it.tag_id) = ?)` へ集約。
  * `resolve_bookmark_target`: 全件 `SELECT id` 走査を廃止し、対象画像のソートキー取得後に先行レコード数を単一の `SELECT COUNT(*)` で求める $O(\log N)$ アルゴリズムへ刷新。
  * `get_folder_hierarchy`: スキャン済みフォルダ（`last_scanned_at IS NOT NULL`）における毎回の `WalkDir` ディスク走査を廃止し、DB 内の `file_path` から階層ツリーを高速構築。また Windows バックスラッシュ区切り下のサブフォルダ範囲検索上限を `'\\'` (ASCII 92) の次文字である `']'` (ASCII 93) へ修正。

### 21.2 サムネイルパイプライン・2世代キャッシュ・`thumb-ready` イベントバス (`state.rs`, `protocol.rs`, `queue.rs`, `thumbnail.rs`, `thumbReadyBus.ts`)
* **2世代バケットキャッシュ (`TwoGenLookupCache`) と事前ウォームアップ**:
  * `thumb_lookup_cache` を `current` / `prev` の2世代バケット方式（合計上限 PC: 20,000件 / Android: 5,000件）とし、上限到達時の全件 `clear()` による SQLite フォールバックストームを解消。
  * `set_viewport(visible_ids, nearby_ids)` 時に `get_thumb_sources_with_status` でメタデータを `TwoGenLookupCache` へ一括ウォームアップし、`thumb_status == 0` の未生成画像のみをパイプラインへ投入。
* **High/Mid 先行解放と `thumb-ready` 40ms バッチイベント**:
  * `process_high_mid_job` は WebP 生成直後にインメモリ LRU 格納（`put_thumbnail_bytes`）と待機リクエスト解放（`waiter.send(true)`）を完了させてから `thumbnails.db` への書き込みを行い、`thumb-ready-emitter` スレッドが 40ms バッチで `"thumb-ready"`（`Vec<i64>`）を `app.emit` する。
  * フロントエンドでは `useBackendEvents.ts` が `"thumb-ready"` を受信して `emitThumbReadyBatch(ids)`（`src/lib/thumbReadyBus.ts`）を呼び出し、`subscribeThumbReady(record.id, ...)` を購読している未ロード／エラー状態の `GridCell` のみが他セルの再レンダリングを伴わずに即座に画像を再読込する。

### 21.3 ムードボードグループ化・一括レイアウト更新 IPC 契約 (`models.rs`, `commands.rs`, `repo.rs`, `ipc.ts`, `board.ts`)
* **`ts-rs` 出力先の統一**: `models.rs`, `settings.rs`, `plugins/manifest.rs` の全 `#[ts(export)]` 出力先を `../../src/types/generated/` に統一し、旧 `src-tauri/src/types/generated/` を廃止。
* **明示的 `null` 解除対応デシリアライザ (`deserialize_double_option`)**: `UpdateBoardItemPayload.group_id` を `Option<Option<i64>>` とし、JSON キー未指定（`None`＝変更なし）、明示 `null`（`Some(None)`＝グループ解除）、数値指定（`Some(Some(id))`＝グループ所属変更）を厳密に区別。アイテム移動・解除・削除によりメンバーが 0 件となったグループは `delete_groups_if_empty` により同一トランザクション内で自動削除される。
* **新規 Tauri IPC コマンド（6本）**:
  * `get_board_groups(boardId: number): Promise<BoardGroup[]>` — 指定ボードのグループ一覧を `z_index ASC, id ASC` で取得。
  * `create_board_group(boardId: number, payload: CreateBoardGroupPayload): Promise<BoardGroup>` — 新規グループを作成し、`itemIds` の所属グループを更新（移動元の空グループは自動削除）。
  * `update_board_group(id: number, payload: UpdateBoardGroupPayload): Promise<{ success: boolean }>` — グループの名前・低彩度カラー・Zインデックス・ロック状態を部分更新。
  * `delete_board_group(id: number): Promise<{ success: boolean }>` — 所属アイテムの `group_id` を `NULL` へ解除した上でグループを削除。
  * `set_board_items_group(itemIds: number[], groupId: number | null): Promise<{ success: boolean }>` — 複数アイテムの所属グループを一括設定または解除（空グループ自動削除含む）。
  * `batch_update_board_layout(payload: BatchUpdateBoardLayoutPayload): Promise<{ success: boolean }>` — アイテム・メモ・グループの座標・スケール・回転・Z順等の変更を単一 SQLite トランザクションで一括永続化。

### 21.4 クロスプラットフォーム信頼性・セキュリティ強化 (`walker.rs`, `commands.rs`, `extractor.rs`, `useWindowState.ts`, Android / ビルドスクリプト)
* **パス正規化と実在ファイル保護 (`walker.rs`)**: Windows の拡張 UNC パス（`\\?\UNC\server\share` → `\\server\share`）正規化およびケースインセンシティブな `is_sub_directory` 判定を実装。Cleanup フェーズでは `!Path::new(path).exists()` を確認し、プラグイン一時無効化時などにディスク上に実在するファイルの DB レコードやタグ・ボード参照が CASCADE 削除されるのを防止。
* **Zip Slip / パストラバーサル防止 (`commands.rs`)**: `install_plugin_from_path` を外部コマンド非依存の Rust `zip::ZipArchive` + `entry.enclosed_name()` 検証へ移行し、`open_archive_folder_core` に `resolve_archive_path_within_root` を導入して監視フォルダ外へのパストラバーサルを遮断。また `trash_file` 等では `is_quick_hash_referenced_elsewhere` で他画像の参照有無を確認してからサムネイルキャッシュを削除。
* **プラグイン実行・トレイ常駐・ウィンドウ状態整合**: Windows での CLI プラグイン実行時に `CREATE_NO_WINDOW (0x0800_0000)` を付与し、動的ライブラリのロード結果（失敗含む）をキャッシュ。`AppState.stay_in_tray`（`Arc<AtomicBool>`）で設定変更とウィンドウクローズ挙動を即時同期し、終了時に `thumb_pipeline.shutdown()` を実行。Tauri 環境では `useWindowState.ts` の論理ピクセル保存を無効化して Rust 側の物理ピクセル保存（最大化時は非最大化サイズを保持）へ一元化。
* **Android & ビルドスクリプト (`AndroidMediaPlugin.kt`, `MainActivity.kt`, `build-plugins.mjs`, `build-android.mjs`)**: `openFolder` の `Uri.encode(relPath)` による `%2F` エンコード修正、起動時 `extractAssetsPlugins` の既存プラグイン上書き防止、`CARGO_TARGET_DIR` 尊重、および macOS / Linux 環境向けの SDK / NDK / `JAVA_HOME` 探索・ホストツールチェイン自動選択を実装。

---

## 22. ムードボード「見えている状態」外部アプリ連携・回転変換・スコープ別出力設計

### 22.1 非破壊回転対応と原寸一時 PNG 出力パイプライン (`similar_search.rs`, `commands.rs`, `boardCrop.ts`, `registry.ts`, `ipc.ts`)
* **フロントエンド・バックエンド間の回転判定統一 (`ROTATION_EPSILON = 0.01`)**:
  * `src/utils/boardCrop.ts`（`ROTATION_EPSILON`, `normalizeRotationDegrees`, `isRotationActive`, `hasEffectiveImageTransform`）および `src-tauri/src/similar_search.rs`（`ROTATION_EPSILON`, `normalize_rotation_degrees`, `is_effective_rotation`）で同一の角度正規化規則（非有限/`None` → `0.0`、`[0, 360)` 剰余正規化、`0°/360° ±0.01°` 未満は `0.0`）を共有し、浮動小数誤差による不要な再エンコードを防止。
  * `ImageTransformParams`（`crop`, `flipH`, `flipV`, `rotation`）および `BoardItemContextMenuProps.rotation` を追加し、`ContextMenu.tsx` の `rawBoardTransform` → `boardTransform` 経由で `ActionContext.transform` へ引き渡す。
* **変換適用順序と任意角度バイリニア回転 (`apply_image_transform`, `rotate_rgba_arbitrary`)**:
  * バックエンドは画面表示と同一順序（`load_oriented_dynamic_image` による EXIF Orientation 補正 → `apply_image_crop_and_flip` による正規化クロップ・可視領域その場反転 → 時計回り回転）で原寸ピクセル解像度のまま変換を適用。
  * 回転角 `norm_deg` が `90° / 180° / 270°`（`±0.01°` 以内）の場合は `rotate90()` / `rotate180()` / `rotate270()` で無劣化回転し、それ以外の任意角は `rotate_rgba_arbitrary`（出力寸法 `ceil(w*|cos θ| + h*|sin θ|) × ceil(w*|sin θ| + h*|cos θ|)`、中心基準逆写像による 4 近傍バイリニア補間、境界外 `[0, 0, 0, 0]` 透過）を外部クレート追加なしの純粋 Rust で実行する。
* **オンデマンド一時 PNG 生成と決定論的キャッシュ掃除 (`resolve_open_target_path`, `build_transformed_temp_filename`, `cleanup_old_temp_files`)**:
  * `open_file_with_default_app`、`open_file_with_app`、および `execute_plugin_action` の各 Tauri コマンドにオプショナル引数 `crop`, `flip_h`, `flip_v`, `rotation` を追加し、`spawn_blocking` 内で `resolve_open_target_path` を実行する（未指定・無変換時は余分な IPC キーを付けず、従来の元ファイル実体またはアーカイブ展開パスをそのまま返却）。
  * 有効な変換がある場合は `state.cache_dir.join("board_open_temp")` へ原寸 PNG を書き出し、ファイル名は `build_transformed_temp_filename`（`sanitize_export_file_stem` による安全化＋`raw_path`, `rev`, 有効 `crop`, `flip_h`, `flip_v`, 正規化 `rotation` の BLAKE3 ハッシュ先頭 12 桁による `{stem}_{hash12}.png`）で決定論的に生成。書き出し後に `cleanup_old_temp_files(&temp_dir, 50)` で更新日時降順に最新 50 件のみを保持する。
  * `open_board_export_in_app` が `state.data_dir.join("moodboard_exports")` へ書き出す一時 PNG についても同様に `cleanup_old_temp_files(&exports_dir, 50)` を呼び出してディスク肥大化を防止。
* **「元ファイルを開く」による未加工実体アクセス (`ContextMenu.tsx`, `registry.ts`)**:
  * `boardCtx && boardTransform` が真の（1つ以上の有効な変換が適用された）ムードボード画像のみ、`action.open_default` の直下に `contextMenu.openOriginalFile`（「元ファイルを開く」）を表示し、クリック時に変換パラメータなしの `backendApi.openFileWithDefaultApp({ id })` を実行して元ファイル実体（`.clip` 等）を直接開く（無変換時は非表示）。
* **Android プラグインアクション MIME 解決の拡張子ベース化 (`resolve_android_plugin_open_params`)**:
  * テスト容易性のため `#[cfg]` 外に配置した純粋関数 `resolve_android_plugin_open_params(action_id, target_path)` により、`.clip` は `Some("application/x-clip")`、`.png` は `Some("image/png")`、その他は `None` を返却し、`action_id == "action.open_clip_studio" || is_clip_file` の場合にパッケージ `jp.co.celsys.clipstudiopaint.googleplay` を指定する。これにより変換済み一時 PNG やボード出力 PNG をプラグインアクションへ渡した際に誤って `application/x-clip` が付与される問題を防止。

### 22.2 ムードボード送信先解決・スコープ別 1 枚出力＆メニュー統合 (`moodboardAppTargets.ts`, `moodboardExporter.ts`, `MoodboardSendMenu.tsx`, `GroupActionBar.tsx`, `MoodboardCanvas.tsx`)
* **送信先外部アプリ候補解決 (`src/utils/moodboardAppTargets.ts`)**:
  * `resolveBoardSendAppTargets` が `BoardSendAppTarget[]`（`kind: "plugin" | "custom" | "default"`）を一元生成。
  * プラグイン抽出時は否定パターン（`!def.id`, `!def.pluginId`）および `isPluginIdEnabled` に加え、`Boolean(def.command) || !def.extensions?.length || def.extensions に "png" を含む` を判定条件とすることで、`extensions: ["clip"]` かつ外部起動コマンド `command` を持つ CLIP STUDIO PAINT プラグイン等も合成 PNG の送信先候補として確実に提示する。続けて有効なカスタム外部アプリ（`custom:<正規化パス>`）と末尾の OS 既定アプリ（`default`）を連結する。
* **グループ出力要素抽出＆重なりメモ判定 (`src/utils/moodboardExporter.ts`)**:
  * `collectGroupExportElements({ group, items, notes, includeGroupFrame = true, includeOverlappingNotes = true })` により、対象グループ所属メンバーを抽出し、`computeGroupBounds(group, members)` の外接矩形 `[bounds.x, bounds.x + bounds.width] × [bounds.y, bounds.y + bounds.height]` 内に中心座標 `(note.x + note.width * note.scale / 2, note.y + note.height * note.scale / 2)` が含まれる `BoardNote` を重なりメモとして検出し、`overlappingNoteCount` と共に返却する。
  * `buildExportScopeLabel(boardName, scopeName)` によりボード全体・グループ名・選択範囲件数の統一表示／保存名を生成する。
* **共通送信・出力メニューと 4 つの UI 導線 (`MoodboardSendMenu.tsx`, `MoodboardToolbar.tsx`, `GroupActionBar.tsx`, `MoodboardCanvas.tsx`)**:
  * **共通コンポーネント (`MoodboardSendMenu.tsx`)**: スコープヘッダー → 「ドローソフト・外部アプリで開く」（`appTargets` 全件＋「連携アプリを設定...」）→ 「出力・コピー」（クリップボードコピー／PNG 保存）→ 出力オプション（背景透過、`showGroupFrameOption` 時の「グループ枠・タイトルを含める」、`groupNotesCount > 0` 時の「重なりメモを含める（`{count}`件）」）を描画するセクション部品 `MoodboardSendMenuSections` と外側シェル `MoodboardSendMenu` へ分割統合。デスクトップでは `"bottom-right"`（ツールバー直下）・`"top-center"`（下部バー上側）・`"floating"`（`computeFloatingMenuPosition` + `ResizeObserver` による画面端クランプ）の 3 配置モードを切り替え、モバイル（`isCompact`）時はタップ貫通防止バックドロップ付きボトムシート（`max-h-[75dvh]`）として表示する。
  * **スコープ別 4 導線と相互排他制御 (`MoodboardCanvas.tsx`)**:
    * 出力ロジックは `MoodboardExportScope`（`"board" | "group" | "selection"`）、`resolveExportScopeData`、および `buildScopedExportPngBytes` へ統合。
    1. **上部ツールバー (`MoodboardToolbar.tsx`)**: 「アプリに送る / 出力」（`Send` アイコン）からボード全体スコープで開閉。
    2. **下部バー (`GroupActionBar.tsx`)**: グループ選択時および 2 枚以上選択時に「アプリに送る」ボタンを表示し、`actionBarSendMenuScope`（`"group" | "selection" | null`）で `MoodboardSendMenu`（デスクトップ `placement="top-center"`、モバイルボトムシート）を `backdrop-blur`・`overflow-x-auto` コンテナ外側から開閉。
    3. **グループ枠右クリックメニュー (`groupContextMenu`)**: 静止右クリック（`suppressNextContextMenuRef` による右ドラッグパンとの競合抑止）時にグループを選択状態にし、`MoodboardSendMenuSections` によるグループ出力・出力オプションに加えて、グループ名変更（`groupRenameTriggerTick` 経由で `GroupActionBar` のインライン編集を起動）・ロック切替・最前面/最背面移動・グループ解除を提供。
    4. **キャンバス空白領域右クリックメニュー (`canvasContextMenu`)**: 静止右クリック時に開き、要素が存在する場合の `MoodboardSendMenuSections`（ボード全体送信・コピー・PNG 保存・背景透過切替）に加え、貼り付け（右クリック位置配置）・メモ追加・全体表示を提供。
  * 既存の画像 `ContextMenu`、メモ右クリックメニュー、各種送信・グループ・キャンバスメニューは `closeAllBoardMenus` により同時に複数開かないよう相互排他的にクローズする。




