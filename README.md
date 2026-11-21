# ImageMediaViewer (v0.2.0)

複数のローカルフォルダを横断して時系列に閲覧・検索・整理し、ムードボード上で資料を参照できる画像カタログ＆メディアビューアです。Rust + SQLite（Tauri v2）と React + TypeScript によるポートレス一体型ネイティブアプリケーションとして実装されています。

---

## ドキュメント

- **[機能仕様書 (docs/SPECIFICATION.md)](docs/SPECIFICATION.md)**: 要件一覧、対応フォーマット、非機能要件指標
- **[システム設計書 (docs/DESIGN.md)](docs/DESIGN.md)**: 全体アーキテクチャ、パイプライン設計、DBスキーマ、IPC仕様
- **[アーキテクチャ概要 (docs/architecture.md)](docs/architecture.md)**: ポートレス一体型構造と技術選定の概要
- **[ユーザマニュアル (docs/MANUAL.md)](docs/MANUAL.md)**: 画面構成、基本操作、ショートカット一覧、モバイル操作、FAQ
- **[性能検証記録 (docs/perf.md)](docs/perf.md)**: 初期マイルストーン（Windows 11）での10万件走査・DBベンチマーク記録
- **[プラグイン開発・設定ガイド (plugins/README.md)](plugins/README.md)**: `plugin.json` 仕様、C-ABI / CLI プラグイン導入・開発手順

---

## 主な機能（v0.2.0）

- **複数フォルダ横断タイムライン**:
  - 複数の監視フォルダを登録し、撮影日時（EXIF / mtime）・登録フォルダ順・ファイル名順（自然順）で一覧表示。
  - 日別バケットに基づく `@tanstack/react-virtual` 仮想スクロール（高さスケール圧縮・200件ページングキャッシュ・800px/s超高速移動時のキューパージ）。
  - 縦型スクラブバーおよび画像アンカー型しおり（`bookmarks` DB永続化＋位置追従復元）。
- **複合検索・フィルタリング**:
  - ファイル名検索（`*` / `?` ワイルドカード、スペース区切り AND/OR 切替、`-` / `!` 除外指定）。
  - タグ（カラー付き複数タグの作成・一括付与、AND/OR/NOT 絞り込み）、拡張子（含む / 除外）、縦横比（横長 / 縦長 / 正方形）の複合フィルタ。
- **サブフォルダ階層＆ZIP/CBZアーカイブ直接閲覧**:
  - 監視フォルダ配下のサブフォルダツリーおよび `.zip` / `.cbz` アーカイブを仮想フォルダとして展開せずに閲覧。
  - タイムライン上のアーカイブスタックカード表示と、「先頭から読む」連続閲覧に対応。
- **Camera RAW 9形式対応（ビルトイン `format.raw`）**:
  - `.arw`, `.cr2`, `.cr3`, `.nef`, `.raf`, `.orf`, `.rw2`, `.pef`, `.dng` に Pure Rust で対応。内蔵プレビュー JPEG を高速抽出し、EXIF Orientation に合わせて正立表示。
- **独立 `.clip` プラグイン（`format.clipstudio`）**:
  - CLIP STUDIO PAINT（`.clip`）の抽出ロジックを本体から分離した独立プラグインとして同梱。設定画面から ZIP / フォルダ単位でプラグインを追加・ON/OFF 切替可能。
- **詳細画像ビューア**:
  - キャッシュ済みサムネイルを即時表示し、原寸画像を非同期読み込みして差し替え。
  - 原寸等倍（1:1）と画面フィットの切替、90度回転、水平/垂直反転、最大16倍ズーム＆パン、画像メタデータ・圧縮率パネル表示に対応。
- **ムードボード**:
  - タイムライン選択画像の一括追加に加え、ローカル画像ファイル・Webブラウザ上の画像 D&D、クリップボード画像貼り付け（`Ctrl+V`）に対応（監視フォルダ外画像は `folder_id = 0` で分離管理し、タイムラインへ混入させません）。
  - 選択枠密着の非破壊クロップ・可視領域その場反転、カラー・文字サイズ調整対応の付箋メモ、手動の自動並び替え・全体表示（Fit All）、およびボード全体の 1枚 PNG 出力（クリップボードコピー / ファイル保存 / 外部ドローソフト連携）に対応。
- **画像コピー＆類似画像Web検索**:
  - タイムライン・ビューア・ムードボードから画像本体をクリップボードへコピー可能（ムードボードのクロップ・反転も反映）。
  - Google Lens / Yandex Images / Bing Visual Search / SauceNAO 等での類似画像検索に対応（デスクトップの一時HTML自動POST送信 / Yandex直接POST、Android共有インテント連携）。
- **日英中3言語対応＆モバイルUI**:
  - UI辞書およびデスクトップトレイメニューを含め、日本語・英語・簡体字中国語の3言語を切り替え可能。
  - Android 向けにドロワーサイドバー、ボトムシート型コンテキストメニュー、セーフエリア回避、450ms長押しメニュー、ピンチ/スワイプ操作、システム戻るボタン階層連動を実装。
- **非破壊設計と明示的削除**:
  - 走査、サムネイル生成、閲覧、ムードボードの変形・切り抜きなどの自動処理や表示操作では、元画像ファイルを変更・削除しません。
  - コンテキストメニューからユーザーが明示的に「ゴミ箱へ移動」（Android では「端末から削除」）を実行し、確認ダイアログで承認した場合のみ対象ファイルを削除します。

---

## 対応 OS・動作要件

### ビルド・動作確認済み環境
- **Windows 10 / 11 (x64)**: デスクトップアプリ、タスクトレイ常駐、二重起動防止、NSIS インストーラー検証済み。
- **Android (minSdk 24 / targetSdk 37、主要検証 Android 13+)**: 実機・エミュレータおよび Release APK ビルド検証済み。

### 未検証環境（クロスプラットフォーム設計上の配慮のみ）
- **macOS / Linux**: Tauri v2 および Rust によりコード上のクロスプラットフォーム配慮（`cfg` 分岐やマニフェスト定義等）は行っていますが、ビルド環境および実機検証環境がないため**動作未検証であり、公式ビルドは提供していません**。

### 開発・ビルド環境要件
- Node.js 18+（または Bun 1.2+）
- Rust 1.80+（Tauri v2 対応）
- Android ビルド時は Android Studio / Android SDK / NDK / Java (JBR)

---

## 開発・ビルド手順

### 1. 依存関係のインストール

```bash
npm install
# または bun を使用する場合: bun install
```

### 2. アプリケーションの起動（Windows）

#### デスクトップアプリの起動
プロジェクト直下の `run.bat` を実行します。
```cmd
run.bat
```
- **ポート不使用の一体型アーキテクチャ**: TCP/IP ポートを開かず、Tauri 内部通信（Native IPC / カスタムプロトコル `thumb://`, `original://`）で完結します。
- **タスクトレイ常駐制御**:
  - メインウィンドウを閉じてもタスクトレイに常駐します（初期設定 ON）。
  - トレイアイコンをクリック（または「クライアントを開く」）で再表示されます。
  - トレイ右クリックメニューの「常駐する」を OFF にすると、ウィンドウを閉じた際にアプリ全体を終了します。

#### 開発モード起動 (Tauri Dev)
```bash
npm run tauri dev
```

### 3. フロントエンドのビルド・型チェック

```bash
npm run build
```

### 4. Windows インストーラーの作成

Windows NSIS セットアップ EXE をビルドします：

```bash
npm run build:installer
```

※ ビルド開始時に自動的に `scripts/clean-target-readonly.mjs` および `scripts/build-plugins.mjs` が実行され、Windows NTFS の読み取り専用属性に起因するビルドエラー防止とプラグインバイナリ同期が行われます。

ビルド完了後、`src-tauri/target/release/bundle/nsis/` 配下にインストーラー実行ファイル（例: `ImageMediaViewer_0.2.0_x64-setup.exe`）が生成されます。

### 5. Android APK のビルド

Android デバイス向け APK パッケージをビルドします：

```bash
# デバッグビルド (aarch64 / arm64-v8a)
npm run build:android

# リリースビルド
npm run build:android:release

# x86_64 エミュレータ向け
npm run build:android:x86_64
```

### 6. ユニットテスト・統合テストの実行

#### フロントエンド単体テスト (Vitest)
```bash
npm test
```

#### バックエンド単体・統合テスト (Rust)
```bash
cd src-tauri
cargo test
```

#### 独立プラグインテスト (ClipStudio)
```bash
cd plugins-src/clipstudio
cargo test
```

---

## 10万件ダミーシードおよびベンチマーク

10万枚規模での DB クエリや走査性能を検証するためのツールが同梱されています。

```bash
# 10万件のダミー画像レコードおよび実WebPサムネイルを投入
python tools/seed-catalog/seed.py

# 10万件データに対するDBクエリ性能を計測
python tools/seed-catalog/bench_query.py
```

初期マイルストーン（Windows 11）での実測ログは [docs/perf.md](docs/perf.md) を参照してください。
