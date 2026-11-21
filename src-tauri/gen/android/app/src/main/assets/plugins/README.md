# ImageMediaViewer プラグイン開発・設定ガイド

本ディレクトリ（`plugins/`）は、ImageMediaViewer の拡張機能（画像フォーマット対応および外部ツール連携アクション）の開発・設定を行うためのドキュメントおよび標準プラグイン集です。
Windows インストーラー（NSIS / MSI）によってインストールされた場合、アプリケーションのインストール先ディレクトリ直下（`\ImageMediaViewer\plugins\`）に本ディレクトリが展開されます。

---

## 1. プラグインアーキテクチャの概要

ImageMediaViewer は、特定形式（CLIP STUDIO PAINT 等）のデコード・抽出ロジックを本体コードから分離し、独立バイナリ（C-ABI 動的ライブラリ `.dll` / `.so` / `.dylib` および独立実行バイナリ CLI）として別クレート・別ターゲットでビルド・配置・動的ロードする分離型プラグインアーキテクチャを採用しています。

ClipStudio 形式（`.clip`）を含む特定フォーマット抽出ロジックは本体コードから分離されており、マニフェストファイル（`plugin.json`）とプラグインバイナリを配置するだけで、**本体の再ビルド（`cargo build`）を行わずに**独自形式の追加や外部ツール連携アクションの登録が可能です。

### ディレクトリ構成
```text
plugins/
├── README.md                              # 本開発・設定ガイド（本書）
└── clipstudio/                            # ClipStudio プラグイン（plugins-src/clipstudio から自動同期）
    ├── plugin.json                        # ClipStudio形式の抽出ルール・アクション定義マニフェスト
    ├── imv_clipstudio.dll                 # C-ABI 動的ライブラリ（Windows x64環境）
    ├── libimv_clipstudio.so               # C-ABI 動的ライブラリ（Android向け動的ライブラリ）
    └── clipstudio_plugin.exe              # 独立実行CLIバイナリ（Windows向けフォールバック用）
```
（※ プラグインのソースコードおよびマニフェストの原本は `plugins-src/<plugin_name>/` で独立管理され、`npm run build:plugins` または `npm run package:plugins` により `plugins/` および配布用ZIPパッケージ `dist-plugins/` へ出力されます。）

### プラグインの種類
1. **動的画像フォーマットプラグイン (`plugin.json` + 独立バイナリ)**:
   - 独自バイナリ形式や特定ソフトウェア（CLIP STUDIO PAINT 等）のファイルから、内蔵サムネイル・プレビュー画像・メタデータを抽出し、カタログ化および原寸ビューワ表示を可能にする拡張。
   - メモリ内呼び出し（C-ABI `cdylib`）と、独立プロセスフォールバック（CLI バイナリ）の両方式に対応しており、本体再コンパイルは不要です。
2. **プラグインアクション (`plugin.json` 内 `actions`)**:
   - コンテキストメニュー（タイムライン・詳細ビューア・ムードボード共通）に、対象形式専用の外部アプリ起動メニュー項目（例: 「CLIP STUDIO PAINTで開く」）を登録する拡張。
3. **カスタムメニュー項目 (`app_settings.json` 内 `custom_context_menu_items`)**:
   - ユーザーが設定画面から任意のペイントソフトや外部ツールをコンテキストメニューへ登録する拡張。

---

## 2. マニフェスト（`plugin.json`）仕様

プラグインディレクトリ配下に `plugin.json` を配置することで、ランタイムが起動時および設定保存時に認識します。

### 2.1 マニフェスト基本構造
```json
{
  "id": "format.clipstudio",
  "name": "CLIP STUDIO PAINT (.clip) Support",
  "version": "1.0.0",
  "description": "CLIP STUDIO PAINT形式（.clip）のプレビュー画像抽出およびアプリ連携プラグイン",
  "extensions": [
    "clip"
  ],
  "magic_header": "CSFCHUNK",
  "extractor": {
    "type": "binary",
    "library": {
      "windows": "imv_clipstudio.dll",
      "linux": "libimv_clipstudio.so",
      "macos": "libimv_clipstudio.dylib",
      "android": "libimv_clipstudio.so"
    },
    "executable": {
      "windows": "clipstudio_plugin.exe",
      "default": "clipstudio_plugin"
    }
  },
  "actions": [
    {
      "id": "action.open_clip_studio",
      "name": "CLIP STUDIO PAINTで開く",
      "name_en": "Open with CLIP STUDIO PAINT",
      "icon": "Palette",
      "order": 20,
      "extensions": [
        "clip"
      ],
      "command": {
        "windows": [
          "C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe",
          "C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5 EN\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe",
          "C:\\Program Files\\CELSYS\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe"
        ],
        "default": "CLIPStudioPaint",
        "args": [
          "{path}"
        ]
      }
    }
  ]
}
```

### 2.2 抽出タイプ (`extractor.type`)

| タイプ | 説明 | 適用例 |
| :--- | :--- | :--- |
| `binary` | 独立ビルドされた動的ライブラリ（C-ABI `cdylib`）または独立 CLI バイナリを呼び出して画像やメタデータを抽出。C-ABI メモリ内直接呼び出し（`libloading`）を優先し、未ロード時や環境非対応時は CLI 実行へフォールバック。 | CLIP STUDIO PAINT（`.clip`）、各種独自形式等 |
| `binary_slice` | ファイル内部から開始シグネチャと終端シグネチャ（16進文字列または ASCII）で画像バイナリを切り出し。 | ヘッダ内蔵サムネイル形式等 |
| `command` | 外部ツールやスクリプトを実行し、`{input}` から `{output}` 画像を抽出・生成。 | 外部 RAW 現像ツール、コマンドライン変換器等 |

#### A. `binary` の設定パラメータ
- `library`: プラットフォーム別動的ライブラリ名または相対パス（`windows`, `linux`, `macos`, `android`, `default`）。
  - Windows (x64・動作確認済み): `imv_clipstudio.dll`
  - Android (arm64-v8a / x86_64 等・動作確認済み): `libimv_clipstudio.so`（APK 内 `jniLibs/<abi>/` または `nativeLibraryDir` から Bionic `dlopen` により動的ロード。起動時に `assets/plugins` の `plugin.json` は内部ストレージへ自動展開されます）
  - Linux (`libimv_clipstudio.so`) / macOS (`libimv_clipstudio.dylib`): マニフェスト仕様上のプラットフォーム定義です（※ ビルド・実機動作検証環境がないため、Windows / Android 以外は未検証です）。
- `executable`: プラットフォーム別独立 CLI 実行バイナリ名または相対パス（`windows`, `linux`, `macos`, `default`）。デスクトップ環境でのフォールバック実行用（Linux / macOS 用キーもマニフェスト仕様上の定義であり未検証です）。

##### C-ABI 動的ライブラリ エクスポート仕様
動的ライブラリ（`.dll` / `.so` / `.dylib`）は以下の C-ABI 関数をエクスポートします：
```rust
#[no_mangle]
pub unsafe extern "C" fn imv_plugin_init() -> i32;

#[no_mangle]
pub unsafe extern "C" fn imv_plugin_extract_metadata(
    path: *const std::os::raw::c_char,
    out_width: *mut u32,
    out_height: *mut u32,
) -> i32;

#[no_mangle]
pub unsafe extern "C" fn imv_plugin_extract_preview(
    path: *const std::os::raw::c_char,
    out_buf: *mut *mut u8,
    out_len: *mut usize,
) -> i32;

#[no_mangle]
pub unsafe extern "C" fn imv_plugin_free_buffer(buf: *mut u8, len: usize);
```

##### 独立実行 CLI バイナリ仕様
独立 CLI バイナリは以下のサブコマンドを実装します：
- `info`: プラグイン情報・対応拡張子を JSON で stdout に出力
- `metadata <FILE_PATH>`: 幅・高さ・フォーマットを JSON（`{"width": 1200, "height": 800, "format": "clip"}`）で stdout に出力
- `preview <FILE_PATH> <OUT_PATH>`: プレビュー画像をファイルへ出力
- `preview-pipe <FILE_PATH>`: プレビュー画像の生バイト列を stdout に直接出力

#### B. `binary_slice` の設定パラメータ
- `start_signature`: 切り出し開始バイト列（16進文字列または ASCII。例: `"89504E470D0A1A0A"`）。
- `end_signature`: 切り出し終了バイト列（例: `"49454E44AE426082"`）。
- `include_end_signature`: 終端バイト列を含めるか否か（既定値: `true`）。
- `mime_type`: 抽出画像の MIME タイプ（既定値: `"image/png"`）。

#### C. `command` の設定パラメータ
- `command`: 実行するコマンド名またはプラグインディレクトリ相対パス。
- `args`: コマンドライン引数配列（`"{input}"` が元ファイルパス、`"{output}"` が出力先一時画像パスへ置換）。
- `output_format`: 出力画像形式（`"png"`, `"webp"`, `"jpeg"` 等、既定値: `"png"`）。

---

## 3. スキャナーの動的走査拡張と自動再走査

1. **プラグイン配置場所**:
   - アプリインストール先ディレクトリ: `<InstallDir>\plugins\<plugin_name>\plugin.json`
   - ユーザーデータディレクトリ（Windows）: `%APPDATA%\com.imagemediaviewer.desktop\plugins\<plugin_name>\plugin.json`
2. **動的登録と走査合流**:
   - アプリ起動時および設定画面保存時、上記ディレクトリを自動スキャンします。
   - `app_settings.json` の `enabled_plugins` に記載されたプラグインが有効化されます。
   - 有効化された全プラグインの `extensions`（例: `["clip"]`）がディレクトリ監視スキャナー（`walker.rs`）へ動的に合流します。
3. **新規拡張子の自動再走査**:
   - 新しい拡張子が追加された場合、登録済み監視フォルダに対してバックグラウンドで自動的に再走査がトリガーされ、該当拡張子のファイルがカタログ DB へ取り込まれます。

---

## 4. ユーザーによる新規プラグインの導入手順（GUI 導入・再ビルド不要）

本体のソースコード修正や再コンパイル（`cargo build`）、および手動での設定ファイル（`app_settings.json`）編集は不要です。

### 方法A: アプリ内 GUI からの導入（推奨）
1. ImageMediaViewer のコンテキストメニュー下部の **「プラグイン・メニュー設定...」** を開きます。
2. **「プラグイン管理」** タブを選択します。
3. **「ZIPから追加...」**（配布された `.zip` パッケージを選択）または **「フォルダから追加...」**（`plugin.json` が入ったフォルダを選択）をクリックします。
4. ユーザー用プラグインフォルダへ展開・検証・リロードが行われ、再起動なしで対象拡張子のファイルがスキャン・表示されます。
5. 各プラグインの **有効 / 無効チェックボックス** から、いつでも個別に有効化・無効化を切り替えられます。

### 方法B: プラグインフォルダへの直接配置
1. 設定モーダルの **「プラグインフォルダを開く」** ボタンからユーザー用プラグインフォルダ（Windows: `%APPDATA%\com.imagemediaviewer.desktop\plugins\`）を開きます。
2. プラグインフォルダ（例: `my_format/plugin.json` およびバイナリ）を配置し、右上の **「プラグインを再読み込み」** ボタン（更新アイコン）を押します（既定でワイルドカード `"*"` により自動有効化されます）。

---

## 5. プラグイン個別開発・配布パッケージ作成・テスト手順

プラグインは `plugins-src/<plugin_name>/` 配下で本体とは独立して開発・ビルド・単体配布パッケージ化（`.zip`）が可能です。

```bash
# 1. 独立プラグインバイナリビルド（plugins-src/* を自動検出し plugins/ 配下へ同期）
npm run build:plugins

# 2. 個別配布用スタンドアロンZIPパッケージの生成（dist-plugins/<name>-plugin-v<version>-<os>.zip 出力）
npm run package:plugins

# 3. ClipStudioプラグイン単体のテスト実行
cd plugins-src/clipstudio
cargo test

# 4. バックエンド単体・結合テスト
cd src-tauri
cargo test

# 5. フロントエンド単体テスト & 本番Webアセットビルド
npm test
npm run build
```
