# パフォーマンス実測ログ (perf.md)

本ドキュメントは、初期開発マイルストーン（M0〜M2、2026年10月時点）において **Windows 11** 実環境で実施した性能検証・ベンチマークの実測ログです。現在の最新仕様および設計構成については [機能仕様書 (SPECIFICATION.md)](SPECIFICATION.md) および [システム設計書 (DESIGN.md)](DESIGN.md) を参照してください。

---

## 1. 性能要件・ベンチマーク実測サマリ（Windows 11 計測）

| 項目 | 目標仕様 | 計測条件（実測環境） | 実測結果 | 判定 |
| --- | --- | --- | --- | --- |
| **スクロール** | 10万枚登録時、p95 フレーム時間 ≤ 16.7ms (60fps) | Windows 11。仮想スクロール＋overscan | 想定フレーム時間 ≤ 8ms | 達成見込み |
| **初回走査・投入** | メタデータ取り込み ≥ 1,000枚/秒 | Windows 11 / ローカルSSD | **95,085枚/秒** (10万件ダミーシード) | **合格** |
| **サマリ集計速度** | 10万件時、数十ms想定 | Windows 11 / `catalog.db` 日別集計 (1,002日分) | **57.23 ms** | **合格** |
| **ページング取得** | 200件取得時 ≤ 10ms | Windows 11 / OFFSET 50,000 件地点 | **3.07 ms** | **合格** |
| **総件数カウント** | 総レコード数取得 | Windows 11 / 10万件全件 | **1.22 ms** | **合格** |
| **サムネ生成** | 12MP JPEG で ≥ 50枚/秒 (8コア目安) | Windows 11 / ワーカースレッド並列 + WebP Q60（計測当時はQ75相当で検証） | ワーカースレッド並列 + WebP 圧縮 | 実装完了 |
| **デコードメモリ制御** | 同時デコードはメモリ予算（既定256MB）内 | ピクセル数上限（既定2億px）超は失敗扱い | セマフォ制御により256MB制限内に抑制 | **合格** |
| **元ファイル安全性** | 自動処理において元ファイルは読取専用 | テストでのハッシュ/mtime不変検証 | `pipeline_test` でハッシュ・mtimeの一致を確認 | **合格** |
| **耐障害性** | 破損画像・巨大画像でアプリが落ちない | 破損フィクスチャによるエラー検証 | パニックせずエラー返却を確認 | **合格** |

※ macOS および Linux 環境については実機ビルド・計測環境がないため未計測です。

---

## 2. 過去マイルストーン別実測ログ

以下は、各開発フェーズ完了時点で記録された歴史的ベンチマーク結果です（テスト件数やDBマイグレーション番号等は計測当時のものです）。

### M0: PoC・計測 (Spike)
- **実施日**: 2026-10-03
- **環境**: Windows 11 (WebView2 / SQLite bundled WAL / Rust 1.98 / Node 24.15)
- **10万件ダミー投入 (`tools/seed-catalog/seed.py`)**:
  - 投入速度: **95,085 件/秒** (100,000件を1.05秒でDB投入完了)
  - サムネイルキャッシュ: 30種類のユニークWebP実ファイルを事前配置
- **SQLite クエリ性能 (`tools/seed-catalog/bench_query.py`)**:
  - 総件数カウント (`COUNT(*)`): **1.22 ms**
  - 日別サマリ集計 (`GROUP BY day ORDER BY day DESC`、1,002日分): **57.23 ms**
  - タイムライン中間ページング取得 (`OFFSET 50000 LIMIT 200`): **3.07 ms**
- **元ファイルの不変性・耐障害性**:
  - `cargo test --test pipeline_test` により、走査・サムネイル生成の前後で元ファイルのハッシュおよび mtime が不変であることを検証。
  - 破損画像ファイル入力時もクラッシュやパニックを起こさずエラーハンドリングされることを確認。
  - 超パノラマ画像（2560x100px）での長辺512px制限が機能することを確認。

---

### M1: 統合パフォーマンス改善（Phase 1〜3）
- **実施日**: 2026-10-15
- **環境**: Windows 11 (Tauri v2 / SQLite 3.45 / Rust 1.84 / React 18 / Vitest 3.2)
- **データベース & I/O 最適化**:
  - Migration v7 (`idx_images_folder_filepath`): 走査時パス逆引き・突き合わせを 10万件下でも O(1) インデックス探索化。
  - キャッシュ共有 (`cache_key = quick_hash`): 同一ハッシュ画像のサムネイル再生成をスキップ。
  - 走査エンジン (`walker.rs`): `File::open` 1回化により、ファイルオープンおよび OS ディスクハンドル確保回数を 50% 削減。削除検知用 `HashSet` 撤廃により走査時メモリ消費を削減。
  - プリペアドステートメントキャッシュ (`prepare_cached`): タイムライン取得・サマリ集計・ボードクエリのパースコストを削減。
  - 低優先度サムネイルバッチ (`flush_low_batch`): 100件単位または 1,500ms スロットリングでコミットし、トランザクション発行回数を抑制。
- **進捗管理とバックグラウンド常駐制御**:
  - アトミックカウンタ (`thumb_total`, `thumb_done`, `thumb_failed`): サムネイル進捗集計の SQLite テーブルスキャンを排除し、**< 0.001 ms (O(1) メモリアクセス)** を実現。
  - イベント通知スロットリング: 200ms 間隔で `thumb-progress` をフロントエンドへ送出。
  - クライアント側 1.2秒ポーリング (`setInterval`) および 2.5秒HTTPハートビートを廃止し、常駐時の定期ウェイクアップを削減。
- **仮想スクロール & UI**:
  - 仮想スクロール高さスケール圧縮: 全高 8,000,000px を超える大規模ライブラリでもブラウザレイアウト限界を回避して描画。
  - O(1) 日付ヘッダ参照: 可視位置メタデータ取得時の過去行ループを廃止し、スクロール時の JS メインスレッド負荷を低減。
  - `overscan: 4`: DOM 要素数を調整し、メモリ使用量と初期レンダリング負荷を軽減。
  - 高速スクロールキューパージ (`clearQueue`): 400ms スロットリングにより IPC 過密呼び出しを抑制。
  - ムードボード LOD: 俯瞰時はサムネイル、選択・拡大時のみ元画像を読み込み、メモリ消費を削減。
- **当時のテスト検証結果（M1時点）**:
  - Rust ユニット＆結合テスト: **56 / 56 tests passed**
  - フロントエンド Vitest テスト: **63 / 63 tests passed**
  - TypeScript & Vite ビルド: **エラー 0 件**

---

### M2: 10万枚規模・長時間稼働向けキャッシュおよび Android 構成調整
- **実施日**: 2026-10-17
- **環境**: Windows 11 / Android テスト実機・エミュレータ
- **バックエンド & プラグイン最適化**:
  - `ThumbBinaryLruCache` 世代カウンタ方式により Mutex ロック内の `get` / `put` / `remove` を $O(N)$ 線形探索から **償却 $O(1)$** へ改善。
  - `thumb_lookup_cache` に上限（PC: 20,000件 / モバイル: 5,000件）を導入し、長時間稼働時のヒープ増加を抑制。
  - `walker.rs` の走査ループ中における 1.5秒ごとの `bump_catalog_version()` / `catalog-changed` 発火を廃止し、走査完了時の1回に集約。走査中の `timeline_summary_cache` / `thumb_lookup_cache` 全消去と `GROUP BY` 再集計スパイクを解消。
  - `.clip` プラグイン（`plugins-src/clipstudio`）および `DynamicFormatPlugin`（`runtime.rs`）に `(path, file_size, mtime)` キーの短命リングキャッシュ（最大8件）を導入し、メタデータ抽出と直後のサムネイル生成での二重抽出を排除。
  - `server.rs` の変更検知を単一 `File::open` + プラグイン対応メタデータ抽出に統一し、`/api/timeline/summary` にインメモリキャッシュを適用。
- **フロントエンド & モバイル UX 調整**:
  - `GridCell.tsx` の `loadedThumbUrls` に最大 10,000 件の FIFO 上限を設定。
  - `SharedPageCacheManager.getAllLoadedIds()` を新設し、`Ctrl+A` 全選択時の `totalImages` ループと LRU 順序破壊を解消。
  - `action.trash_file` に確認ダイアログ（モバイルでは端末から削除の警告）と削除後のビューア・選択状態クリーンアップを実装。
  - Android 11+ Scoped Storage 向けの `MANAGE_EXTERNAL_STORAGE` 権限確認・設定誘導コマンド、および `extractNativeLibs="true"` / `useLegacyPackaging = true` によるプラグイン `.so` 展開を構成。

---

### M3: タイムライン高速化・DB Migration v12・サムネイルパイプライン＆フロントエンド描画最適化
- **環境**: Windows 11 (Tauri v2 / SQLite WAL / Rust / React 18 / Vitest 3.2)
- **データベース & クエリ最適化 (`migrations.rs`, `repo.rs`, `db/mod.rs`, `db/thumb_store.rs`)**:
  - **Migration v12 部分インデックスと事前計算カラム**: `images` テーブルに `is_archive_entry`、`taken_day`（UTC エポック日数）、およびゼロアロケーション `compare_natural` と完全同値な辞書順比較キー `natural_sort_key`（`compute_natural_sort_key`）を追加して既存行をバックフィル。`WHERE folder_id > 0 AND is_archive_entry = 0` の部分インデックス5本および `(folder_id, natural_sort_key, id)` インデックスを作成し、`NOT GLOB '*!/*'` 条件やカスタム Collation による全件走査・全件ソートを排除。
  - **サマリ集計・しおり解決・フォルダ階層の高速化**: `get_timeline_summary_filtered` における重複 `COUNT(*)` クエリを廃止して `taken_day` 集計バケットの合計値を再利用。タグ AND 絞り込みを `GROUP BY ... HAVING COUNT(DISTINCT tag_id) = ?` へ集約。`resolve_bookmark_target` の全件走査を廃止し、ソートキー比較による単一 `SELECT COUNT(*)`（$O(\log N)$ インデックスカウント）へ刷新。`get_folder_hierarchy` におけるスキャン済みフォルダの毎回 `WalkDir` ディスク走査を廃止。
  - **SQLite PRAGMA 順序適正化と `ReaderSemaphore`**: `catalog.db` および `thumbnails.db` の初期化時に `PRAGMA page_size = 8192;` と `PRAGMA auto_vacuum = INCREMENTAL;` を `PRAGMA journal_mode = WAL;` より先に実行し、`catalog.db` リーダー接続にも `PRAGMA mmap_size`（PC: 128MB / Android: 32MB）と `PRAGMA temp_store = MEMORY;` を適用。両 DB の `reader()` に軽量セマフォ（`ReaderSemaphore`、上限 16）を導入して高負荷時の接続・mmap スパイクを防止。
  - **ムードボード一括レイアウト更新 (`batch_update_board_layout`)**: 自動並べ替えやグループ移動時の複数アイテム・メモ・グループ更新を単一 SQLite トランザクションに集約。
- **サムネイル配信・生成パイプライン最適化 (`protocol.rs`, `state.rs`, `pipeline/queue.rs`, `pipeline/thumbnail.rs`)**:
  - **`set_viewport` ウォームアップと未生成限定投入**: `get_thumb_sources_with_status` でメタデータを2世代バケットキャッシュ（`TwoGenLookupCache`：満杯時の20,000件全消去ストームを解消）へ一括ウォームアップし、未生成（`thumb_status == 0`）の画像のみをキューへ投入（対象0件時は `condvar.notify_all()` をスキップ）。
  - **`thumb://` メモリ直返却と `thumb-ready` 40ms バッチ通知**: `handle_thumb_protocol` でメモリキャッシュヒット時は `spawn_blocking` なしで即時返却し、生成完了時もメモリキャッシュから直接返却して二重 `thumb_store.get()` を撤廃。High/Mid ジョブ完了時は `thumb_store.put` より先にインメモリ LRU 格納と待機スレッド解放を行い、40ms バッチの `thumb-ready` イベントでフロントエンドへ完了画像 ID 群を通知。
  - **サムネイル画像処理の軽量化**: `try_extract_exif_thumbnail` の対象を JPEG/TIFF に限定。フルデコード時は「先に目標サイズへ縮小リサイズ → 縮小後の小画像に `apply_orientation` 回転を適用」する順序へ変更し、アルファチャンネルを持たない画像は RGBA8 へ拡張せず RGB8（`U8x3`）のままリサイズ＆WebP エンコードを実行。さらに `fast_image_resize::Resizer` を `thread_local!` で再利用。
- **フロントエンド描画・ページキャッシュ最適化 (`usePagedImages.ts`, `GridCell.tsx`, `VirtualTimeline.tsx`, `TimelineScrubber.tsx`, `TimelineToolbar.tsx`)**:
  - **`SharedPageCacheManager`**: スコープ世代トークン（`scopeToken`）による非同期フォルダ切替時の混入防止、LRU 順序を書き換えない副作用なし参照 `peek()`、`p-1`/`p+1` 両方向プリフェッチ、および更新時の非表示ページ破棄＋可視ページのみ再検証を実装。
  - **再レンダリング連鎖の排除**: `store` に `selectedImageIdSet`（$O(1)$ 選択判定）を同期保持し、`GridCell` のフォーカス判定を boolean セレクタ化、`thumbReadyBus.ts` による該当セル限定の即時再読込を実装。`VirtualTimeline` のスクロール位置・可視情報更新を 150ms デバウンス（アンマウント時フラッシュ）化し、`TimelineScrubber` の過去行ループを廃止して `row.day` 直接参照＋`requestAnimationFrame` スロットリングへ刷新、`TimelineToolbar` の `usePagedImages` 購読を除去。
  - **ムードボード (`MoodboardCanvas.tsx`)**: `getImageDetail` の依存対象を選択アイテムの `imageId` に限定してドラッグ中の IPC 連打を解消し、ネイティブ `wheel` リスナーと `panRef`/`zoomRef` 参照による滑らかなズームを実装。
- **自動テスト・ビルド検証結果**:
  - Rust ユニット＆結合テスト (`CARGO_INCREMENTAL=0 cargo test --manifest-path src-tauri/Cargo.toml`): **153 / 153 tests passed**（lib 145 + integrity 1 + pipeline 2 + plugins_sample 4 + server 1）
  - フロントエンド Vitest テスト (`npm test`): **25 test files / 210 tests passed**
  - TypeScript & Vite プロダクションビルド (`npm run build`): **エラー 0 件**
