import { describe, expect, it } from "vitest";
import { getFileName, normalizeExternalAppPath } from "../path";

/**
 * パス操作ユーティリティの単体テスト
 */
describe("getFileName 単体テスト", () => {
  it("Windows 形式のバックスラッシュ区切りパスからファイル名を抽出できること", () => {
    expect(getFileName("C:\\Users\\test\\Pictures\\photo.jpg")).toBe("photo.jpg");
    expect(getFileName("D:\\Images\\subfolder\\canvas.PNG")).toBe("canvas.PNG");
  });

  it("Unix / macOS / Android 形式のスラッシュ区切りパスからファイル名を抽出できること", () => {
    expect(getFileName("/home/user/Pictures/vacation.webp")).toBe("vacation.webp");
    expect(getFileName("/sdcard/DCIM/Camera/IMG_20261011.jpg")).toBe("IMG_20261011.jpg");
  });

  it("スラッシュとバックスラッシュが混在するパスでも正しくファイル名を抽出できること", () => {
    expect(getFileName("C:/Users/test\\Pictures/mixed_path.png")).toBe("mixed_path.png");
  });

  it("ファイル名単体または空文字列・null の場合も安全に処理できること", () => {
    expect(getFileName("single_file.jpg")).toBe("single_file.jpg");
    expect(getFileName("")).toBe("");
    expect(getFileName(null)).toBe("");
    expect(getFileName(undefined)).toBe("");
  });

  it("末尾にスラッシュやバックスラッシュが付与されたパスでも末尾要素を抽出できること", () => {
    expect(getFileName("C:\\Users\\test\\Pictures\\")).toBe("Pictures");
    expect(getFileName("/home/user/Pictures/")).toBe("Pictures");
    expect(getFileName("C:/Users/test/mixed///\\\\")).toBe("mixed");
    expect(getFileName("/")).toBe("");
    expect(getFileName("\\\\\\")).toBe("");
  });
});

describe("normalizeExternalAppPath 単体テスト", () => {
  it("ダブルクォートで囲まれた Windows パスの前後引用符を除去すること", () => {
    expect(
      normalizeExternalAppPath(
        '"C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe"'
      )
    ).toBe(
      "C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe"
    );
  });

  it("シングルクォートで囲まれたパスおよび前後空白付きパスを正規化すること", () => {
    expect(normalizeExternalAppPath("  'C:\\Tools\\My App\\app.exe'  ")).toBe(
      "C:\\Tools\\My App\\app.exe"
    );
    expect(normalizeExternalAppPath('  "C:\\Tools\\paint.exe"  ')).toBe(
      "C:\\Tools\\paint.exe"
    );
  });

  it("引用符なしのスペース含有パスやコマンド名単体をそのまま保持すること", () => {
    const unquoted =
      "C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe";
    expect(normalizeExternalAppPath(unquoted)).toBe(unquoted);
    expect(normalizeExternalAppPath("  mspaint.exe  ")).toBe("mspaint.exe");
  });

  it("先頭引用符パスの後ろに引数が続く場合はバックエンド解析のためそのまま保持すること", () => {
    const withArg = '"C:\\Program Files\\App\\app.exe" --flag';
    expect(normalizeExternalAppPath(withArg)).toBe(withArg);
    const quotedWithQuotedArg = '"C:\\Program Files\\App\\app.exe" "--flag"';
    expect(normalizeExternalAppPath(quotedWithQuotedArg)).toBe(quotedWithQuotedArg);
  });

  it("空文字・引用符のみ・null・undefined を安全に処理すること", () => {
    expect(normalizeExternalAppPath("")).toBe("");
    expect(normalizeExternalAppPath('""')).toBe("");
    expect(normalizeExternalAppPath("''")).toBe("");
    expect(normalizeExternalAppPath(null)).toBe("");
    expect(normalizeExternalAppPath(undefined)).toBe("");
  });
});
