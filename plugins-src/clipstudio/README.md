# CLIP STUDIO PAINT (`.clip`) Format Plugin for ImageMediaViewer

ImageMediaViewer 本体から分離された、CLIP STUDIO PAINT（`.clip`）形式向けの独立プラグインプロジェクトです。

## 機能概要
- **メタデータ・プレビュー抽出**: `.clip` コンテナ内の `CSFCHUNK` / `CHNKSQLi` チャンクから埋め込み SQLite データベースを切り出し、インメモリで `CanvasPreview` の PNG バイナリおよび画像寸法を抽出します。
- **C-ABI 動的ライブラリ (`imv_clipstudio.dll` / `.so` / `.dylib`)**: プロセス起動オーバーヘッドなしで ImageMediaViewer 本体から呼び出されます（動作確認済みは Windows x64 `.dll` および Android `.so` です。Linux `.so` / macOS `.dylib` はマニフェスト仕様上の定義であり、実機検証環境がないため未検証です）。
- **CLI 実行バイナリ (`clipstudio_plugin`)**: 単体でのデバッグ・検証やデスクトップ環境での CLI フォールバックとして使用できます。
- **外部連携アクション**: コンテキストメニューに「CLIP STUDIO PAINTで開く」を追加します（Android では `jp.co.celsys.clipstudiopaint.googleplay` 連携）。

## 単体ビルド・テスト手順

### 1. 単体テストの実行
```bash
cd plugins-src/clipstudio
cargo test
```

### 2. ビルドと配布パッケージ（ZIP）の作成
プロジェクトルートから以下のコマンドを実行すると、ビルドおよび配布用 ZIP パッケージ（`dist-plugins/clipstudio-plugin-v1.0.0-<os>.zip`）が生成されます。

```bash
npm run package:plugins
```

## ユーザーによる導入方法
1. ImageMediaViewer のコンテキストメニュー **「プラグイン・メニュー設定...」** を開きます。
2. **「プラグイン管理」** タブを選択します。
3. **「ZIPから追加...」** または **「フォルダから追加...」** をクリックし、配布された `.zip` ファイルまたは `clipstudio` フォルダを選択すると導入・有効化されます。
