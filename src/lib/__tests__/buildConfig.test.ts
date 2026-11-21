import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import packageJson from "../../../package.json";
import tauriConfig from "../../../src-tauri/tauri.conf.json";

/**
 * Cargo.toml の `[package]` セクションから version 文字列を抽出する
 *
 * 変更理由: 他のセクション（`[dependencies]` 等）の `version` と誤認せず、
 * クレート本体のバージョンを正確に比較・検証するため。
 *
 * @param cargoTomlText Cargo.toml の全文文字列
 * @return 抽出されたバージョン文字列（見つからない場合は null）
 */
function extractCargoPackageVersion(cargoTomlText: string): string | null {
  const lines = cargoTomlText.split(/\r?\n/);
  let inPackageSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inPackageSection = line === "[package]";
      continue;
    }
    if (!inPackageSection || line.startsWith("#")) continue;
    const match = line.match(/^version\s*=\s*"([^"]+)"/);
    if (match) {
      return match[1];
    }
  }
  return null;
}

/**
 * ビルドおよびインストーラー設定の整合性検証テスト
 *
 * npmスクリプトおよびTauri設定ファイルが、インストール用ビルド（インストーラー生成）を
 * 正常に行える構成になっているかを自動検証します。
 */
describe("ビルドおよびインストーラー設定 (BuildConfig)", () => {
  it("package.json にインストール用ビルドスクリプト (build:installer) が定義されていること", () => {
    expect(packageJson.scripts).toBeDefined();
    expect(packageJson.scripts["build:installer"]).toBe("tauri build");
  });

  it("package.json に Tauri ビルドショートカット (tauri:build) が定義されていること", () => {
    expect(packageJson.scripts).toBeDefined();
    expect(packageJson.scripts["tauri:build"]).toBe("tauri build");
  });

  it("tauri.conf.json のバンドル設定が有効でインストーラーがターゲットに含まれていること", () => {
    expect(tauriConfig.bundle).toBeDefined();
    expect(tauriConfig.bundle.active).toBe(true);
    expect(tauriConfig.bundle.targets).toBe("all");
    expect(tauriConfig.bundle.windows).toBeDefined();
    expect(tauriConfig.bundle.windows.nsis).toBeDefined();
  });

  it("package.json・tauri.conf.json・Cargo.toml のバージョンがすべて一致していること", () => {
    const cargoTomlPath = path.resolve(process.cwd(), "src-tauri/Cargo.toml");
    const cargoTomlText = fs.readFileSync(cargoTomlPath, "utf8");
    const cargoVersion = extractCargoPackageVersion(cargoTomlText);

    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(cargoVersion).not.toBeNull();
    expect(tauriConfig.version).toBe(packageJson.version);
    expect(cargoVersion).toBe(packageJson.version);
  });
});
