import fs from "fs";
import path from "path";

/**
 * Cargo の肥大化しやすい内部キャッシュディレクトリ名（再帰走査スキップ対象）
 *
 * 変更理由: `cmd.exe /c attrib /s /d` で target 全体を無条件走査すると、
 * incremental / deps / .fingerprint 配下の数万〜十数万ファイルに対して同期I/Oが発生し、
 * インストーラービルド (`npm run build:installer`) が数十分間フリーズする問題があったため。
 * ディレクトリ自体の ReadOnly 解除は行いつつ、これら内部キャッシュ配下のファイル列挙をスキップすることで
 * 数ミリ秒で確実に ReadOnly 属性解除を完了させる。
 */
/**
 * Cargo の肥大化しやすい内部キャッシュディレクトリ名（再帰走査スキップ対象）
 *
 * 変更理由: `cmd.exe /c attrib /s /d` で target 全体を無条件走査すると、
 * incremental / deps / .fingerprint 配下の数万〜十数万ファイルに対して同期I/Oが発生し、
 * インストーラービルド (`npm run build:installer`) が数十分間フリーズする問題があったため。
 * ディレクトリ自体の ReadOnly 解除は行いつつ、これら内部キャッシュ配下のファイル列挙をスキップすることで
 * 数ミリ秒で確実に ReadOnly 属性解除を完了させる。
 */
const CARGO_SKIP_RECURSE_DIRS = new Set(["incremental", ".fingerprint", "deps"]);

/**
 * Android Gradle ビルドディレクトリ用のスキップ対象
 *
 * 変更理由: Android ビルドでは `app/build/intermediates/incremental` 配下に
 * `packageUniversalRelease` 等のタスク一時ディレクトリが生成されるため、
 * Cargo と同じ `incremental` スキップを適用すると ReadOnly 属性が解除されず
 * `Unable to delete directory` で APK ビルドが失敗する問題を防止する。
 */
const ANDROID_SKIP_RECURSE_DIRS = new Set();

/**
 * 対象ディレクトリ配下のフォルダおよび主要ファイルから ReadOnly 属性を再帰的に解除する（Windows 専用）
 *
 * 変更理由: Windows NTFS において target ディレクトリ配下（特に build/<crate>/out 等）や
 * Android 中間ディレクトリに ReadOnly 属性が付加されると、Cargo の内部クレート（autocfg等）や
 * Gradle のタスク（packageUniversalRelease等）がエラーで失敗する問題を高速かつ確実に解消するため。
 *
 * @param {string} dir 解除対象のディレクトリパス
 * @param {Set<string>} [skipDirs=CARGO_SKIP_RECURSE_DIRS] 再帰走査をスキップするディレクトリ名の集合
 */
export function clearReadOnlyAttributes(dir, skipDirs = CARGO_SKIP_RECURSE_DIRS) {
  if (process.platform !== "win32" || !dir || !fs.existsSync(dir)) return;

  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;

    try {
      fs.chmodSync(current, 0o777);
    } catch (_) {}

    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        try {
          fs.chmodSync(fullPath, 0o777);
        } catch (_) {}
        if (!skipDirs.has(entry.name)) {
          stack.push(fullPath);
        }
      } else {
        try {
          fs.chmodSync(fullPath, 0o666);
        } catch (_) {}
      }
    }
  }
}

/**
 * プロジェクト内外のすべての Cargo target および Android build 出力先ディレクトリから
 * ReadOnly 属性を一括解除する
 *
 * @param {string[]} [customDirs] 対象ディレクトリ一覧（省略時はプロジェクト既定値を使用）
 */
export function cleanAllTargetReadOnly(customDirs) {
  if (process.platform !== "win32") return;

  /** @type {Array<{ dir: string, skipDirs: Set<string> }>} */
  const targets = [];

  if (customDirs) {
    for (const dir of customDirs) {
      if (dir) targets.push({ dir, skipDirs: CARGO_SKIP_RECURSE_DIRS });
    }
  } else {
    const projectRoot = process.cwd();
    targets.push(
      { dir: path.join(projectRoot, "src-tauri", "target"), skipDirs: CARGO_SKIP_RECURSE_DIRS },
      {
        dir: path.join(projectRoot, "src-tauri", "gen", "android", "app", "build"),
        skipDirs: ANDROID_SKIP_RECURSE_DIRS,
      }
    );

    const pluginsSrcDir = path.join(projectRoot, "plugins-src");
    if (fs.existsSync(pluginsSrcDir)) {
      try {
        for (const entry of fs.readdirSync(pluginsSrcDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            targets.push({
              dir: path.join(pluginsSrcDir, entry.name, "target"),
              skipDirs: CARGO_SKIP_RECURSE_DIRS,
            });
          }
        }
      } catch (_) {}
    }

    const localAppData = process.env.LOCALAPPDATA || process.env.TEMP || "";
    if (localAppData) {
      targets.push({
        dir: path.join(localAppData, "ImageMediaViewer", "target"),
        skipDirs: CARGO_SKIP_RECURSE_DIRS,
      });
    }

    if (process.env.CARGO_TARGET_DIR) {
      targets.push({ dir: process.env.CARGO_TARGET_DIR, skipDirs: CARGO_SKIP_RECURSE_DIRS });
    }
  }

  // 重複パスを除去して安全かつ最小限の呼び出しで解除
  const seen = new Set();
  for (const { dir, skipDirs } of targets) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    clearReadOnlyAttributes(dir, skipDirs);
  }
}

// スクリプトとして直接実行された場合の処理
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("clean-target-readonly.mjs")) {
  cleanAllTargetReadOnly();
}
