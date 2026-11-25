pub mod migrations;
pub mod repo;
pub mod thumb_store;

pub use thumb_store::ThumbnailStore;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use rusqlite::{Connection, OpenFlags, Result};
use tracing::info;

/// 読み取り接続の同時貸出数を制限する軽量セマフォ
///
/// 変更理由: 並列スキャンや HTTP/プロトコルリクエストが同時に集中した際に、
/// プール上限（16本）を超えて一時接続と mmap がスパイク生成されるのを防ぐため。
pub(crate) struct ReaderSemaphore {
    state: Mutex<usize>,
    cvar: Condvar,
    max_permits: usize,
}

impl ReaderSemaphore {
    /// 指定した上限数でセマフォを生成する
    ///
    /// @param max_permits 同時貸出許可の最大数
    pub(crate) fn new(max_permits: usize) -> Self {
        Self {
            state: Mutex::new(max_permits),
            cvar: Condvar::new(),
            max_permits,
        }
    }

    /// 読み取り許可を1つ取得する（空きが出るまで待機）
    ///
    /// @return 解放時に許可を返却する RAII ガード
    pub(crate) fn acquire(self: &Arc<Self>) -> ReaderPermit {
        let mut count = self.state.lock().expect("ReaderSemaphore lock poisoned");
        while *count == 0 {
            count = self.cvar.wait(count).expect("ReaderSemaphore cvar poisoned");
        }
        *count -= 1;
        ReaderPermit {
            sem: Arc::clone(self),
        }
    }
}

/// 読み取り接続セマフォの RAII 許可トークン
pub(crate) struct ReaderPermit {
    sem: Arc<ReaderSemaphore>,
}

impl Drop for ReaderPermit {
    fn drop(&mut self) {
        if let Ok(mut count) = self.sem.state.lock() {
            if *count < self.sem.max_permits {
                *count += 1;
            }
            self.sem.cvar.notify_one();
        }
    }
}

/// Android とデスクトップ環境で最適な `mmap_size` PRAGMA 文字列を返す
#[cfg(target_os = "android")]
const CATALOG_MMAP_PRAGMA: &str = "PRAGMA mmap_size = 33554432;";
#[cfg(not(target_os = "android"))]
const CATALOG_MMAP_PRAGMA: &str = "PRAGMA mmap_size = 134217728;";

/// 接続ごとに必須となるPRAGMA設定およびカスタムCollation（自然順ソート）を適用する
///
/// 変更理由: 仕様書§4「以下のPRAGMAは接続ごとに毎回設定する（特にforeign_keys）」の要件に加え、
/// `page_size = 8192` と `auto_vacuum = INCREMENTAL` は `journal_mode = WAL` より先に実行して
/// 新規 DB ヘッダへ確実に反映させるため。
///
/// @param conn SQLite接続
/// @return 成功時はOk(())
pub fn configure_connection(conn: &Connection) -> Result<()> {
    let pragmas = format!(
        "PRAGMA foreign_keys = ON;
         PRAGMA page_size = 8192;
         PRAGMA auto_vacuum = INCREMENTAL;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA cache_size = -16384;
         PRAGMA temp_store = MEMORY;
         {}",
        CATALOG_MMAP_PRAGMA
    );
    conn.execute_batch(&pragmas)?;
    register_collations(conn)?;
    Ok(())
}

/// データベース接続に自然順ソート用 Collation を登録する
///
/// 変更理由: アーカイブ内画像およびファイル名順ソートで自然順（1, 2, ..., 10）を実現するため。
/// 予約語回避のための NATURALSORT と後方互換性用の NATURAL の両方を登録する。
fn register_collations(conn: &Connection) -> Result<()> {
    conn.create_collation("NATURALSORT", |a, b| {
        crate::plugins::compare_natural(a, b)
    })?;
    conn.create_collation("NATURAL", |a, b| {
        crate::plugins::compare_natural(a, b)
    })?;
    Ok(())
}

/// 読み取り接続プールの最大保持数
const READER_POOL_MAX: usize = 16;

/// データベース接続管理マネージャ
///
/// 変更理由: 仕様書§4「書き込み接続1本（Mutex）＋読み取り接続」の接続戦略を満たし、
/// WALモードによる高パフォーマンスな並行読み書きを実現するため。
/// 読み取り接続はプールで再利用し、リクエスト毎のオープン/PRAGMA実行コストを排除する。
#[derive(Clone)]
pub struct Database {
    db_path: PathBuf,
    writer: Arc<Mutex<Connection>>,
    reader_pool: Arc<Mutex<Vec<Connection>>>,
    reader_sem: Arc<ReaderSemaphore>,
}

/// プールから貸し出された読み取り接続。Drop時に自動でプールへ返却される。
///
/// `Deref<Target = Connection>` を実装しているため、従来どおり `&conn` で
/// `&Connection` を要求する関数へそのまま渡せる（後方互換）。
pub struct PooledReader {
    conn: Option<Connection>,
    pool: Arc<Mutex<Vec<Connection>>>,
    _permit: ReaderPermit,
}

impl std::ops::Deref for PooledReader {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("PooledReader: 接続は返却済み")
    }
}

impl Drop for PooledReader {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            if let Ok(mut pool) = self.pool.lock() {
                if pool.len() < READER_POOL_MAX {
                    pool.push(conn);
                }
            }
        }
    }
}

impl Database {
    /// 指定されたパスでデータベースを初期化しマイグレーションを適用する
    ///
    /// @param path データベースファイルのパス
    /// @return 成功時はDatabaseインスタンス
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let db_path = path.as_ref().to_path_buf();
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).ok();
        }

        let mut write_conn = Connection::open(&db_path)?;
        configure_connection(&write_conn)?;
        migrations::apply_migrations(&mut write_conn)?;

        info!("Database initialized successfully: {:?}", db_path);

        Ok(Self {
            db_path,
            writer: Arc::new(Mutex::new(write_conn)),
            reader_pool: Arc::new(Mutex::new(Vec::new())),
            reader_sem: Arc::new(ReaderSemaphore::new(READER_POOL_MAX)),
        })
    }

    /// インメモリデータベース（テスト用）を初期化
    ///
    /// @return 成功時はテスト用Databaseインスタンス
    pub fn open_in_memory() -> Result<Self> {
        let mut write_conn = Connection::open_in_memory()?;
        configure_connection(&write_conn)?;
        migrations::apply_migrations(&mut write_conn)?;

        Ok(Self {
            db_path: PathBuf::from(":memory:"),
            writer: Arc::new(Mutex::new(write_conn)),
            reader_pool: Arc::new(Mutex::new(Vec::new())),
            reader_sem: Arc::new(ReaderSemaphore::new(READER_POOL_MAX)),
        })
    }

    /// 排他書き込み接続を取得する
    ///
    /// @return 書き込み接続のMutexGuard
    pub fn writer(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.writer.lock().expect("DB writer lock poisoned")
    }

    /// 並行読み取り専用接続をプールから取得する（無ければ新規オープン）
    ///
    /// @return 読み取り用接続（Drop時にプールへ返却）
    /// @throws rusqlite::Error 接続オープンに失敗した場合
    pub fn reader(&self) -> Result<PooledReader> {
        let permit = self.reader_sem.acquire();
        let pooled = self.reader_pool.lock().ok().and_then(|mut p| p.pop());
        let conn = match pooled {
            Some(c) => c,
            None => self.open_reader()?,
        };
        Ok(PooledReader {
            conn: Some(conn),
            pool: Arc::clone(&self.reader_pool),
            _permit: permit,
        })
    }

    /// 読み取り接続を新規にオープンする
    fn open_reader(&self) -> Result<Connection> {
        if self.db_path == Path::new(":memory:") {
            // インメモリモードでは独立DBになるためテスト用途のみ
            let conn = Connection::open(&self.db_path)?;
            register_collations(&conn)?;
            Ok(conn)
        } else {
            let conn = Connection::open_with_flags(
                &self.db_path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            // 読み取り専用接続では journal_mode 変更は不要なため最小限のPRAGMAと mmap / temp_store を適用
            let pragmas = format!(
                "PRAGMA busy_timeout = 5000;
                 PRAGMA cache_size = -8192;
                 PRAGMA temp_store = MEMORY;
                 {}",
                CATALOG_MMAP_PRAGMA
            );
            conn.execute_batch(&pragmas)?;
            register_collations(&conn)?;
            Ok(conn)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_db_init_and_pragmas() {
        let db = Database::open_in_memory().expect("インメモリDBのオープンに失敗");
        let conn = db.writer();

        // foreign_keysが有効か確認
        let fk: i32 = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);

        // user_versionが12（マイグレーションv12適用済み）になっているか確認
        let uv: i32 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(uv, 12);

        // bookmarksテーブルにv11カラム（image_id, file_path）が存在することを確認
        let has_image_id: bool = conn
            .prepare("SELECT image_id, file_path FROM bookmarks LIMIT 0;")
            .is_ok();
        assert!(has_image_id);
    }

    #[test]
    fn test_real_file_db_pragma_order_and_reader_semaphore() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("catalog_pragma_test.db");
        let db = Database::open(&db_path).expect("実ファイルDBのオープンに失敗");

        {
            let conn = db.writer();
            let page_size: i64 = conn.pragma_query_value(None, "page_size", |r| r.get(0)).unwrap();
            assert_eq!(page_size, 8192, "page_size=8192 が WAL 化前に確定していること");

            let auto_vacuum: i64 = conn.pragma_query_value(None, "auto_vacuum", |r| r.get(0)).unwrap();
            assert_eq!(auto_vacuum, 2, "auto_vacuum=INCREMENTAL(2) が確定していること");

            let journal_mode: String = conn.pragma_query_value(None, "journal_mode", |r| r.get(0)).unwrap();
            assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        }

        // 読み取りセマフォ（上限 16）とプールの貸出・返却を検証
        let reader_conn = db.reader().expect("reader 取得失敗");
        let temp_store: i64 = reader_conn.pragma_query_value(None, "temp_store", |r| r.get(0)).unwrap();
        assert_eq!(temp_store, 2, "temp_store=MEMORY(2) が設定されていること");
        drop(reader_conn);

        let mut held = Vec::new();
        for _ in 0..READER_POOL_MAX {
            held.push(db.reader().expect("最大16本まで同時取得可能であること"));
        }
        assert_eq!(*db.reader_sem.state.lock().unwrap(), 0);
        held.clear();
        assert_eq!(*db.reader_sem.state.lock().unwrap(), READER_POOL_MAX);
    }
}
