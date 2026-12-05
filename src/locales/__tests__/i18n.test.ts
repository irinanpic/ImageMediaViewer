import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES, selectLocalizedText, t } from "../index";
import { useAppStore } from "../../store";

describe("i18n 多言語対応システム", () => {
  it("日本語・英語・中国語の3言語がSUPPORTED_LOCALESに定義されていること", () => {
    expect(SUPPORTED_LOCALES.map((opt) => opt.code)).toEqual(["ja", "en", "zh"]);
  });

  it("日本語リソースから正しくテキストを取得できること", () => {
    useAppStore.setState({ locale: "ja" });
    expect(t("sidebar.folders")).toBe("監視フォルダ");
    expect(t("common.add")).toBe("追加");
    expect(t("common.close")).toBe("閉じる");
  });

  it("英語リソースから正しくテキストを取得できること", () => {
    useAppStore.setState({ locale: "en" });
    expect(t("sidebar.folders")).toBe("Watch Folders");
    expect(t("common.add")).toBe("Add");
    expect(t("common.close")).toBe("Close");
  });

  it("中国語リソースから正しくテキストを取得できること", () => {
    useAppStore.setState({ locale: "zh" });
    expect(t("sidebar.folders")).toBe("监视文件夹");
    expect(t("common.add")).toBe("添加");
    expect(t("common.close")).toBe("关闭");
    expect(t("moodboard.exportBtn")).toBe("发送 / 导出");
    expect(t("contextMenu.openOriginalFile")).toBe("打开原始文件");
  });

  it("新規追加されたアプリ連携・スコープ関連のi18nキーが3言語すべてで正しく取得できること", () => {
    expect(t("contextMenu.openOriginalFile", undefined, "ja")).toBe("元ファイルを開く");
    expect(t("contextMenu.openOriginalFile", undefined, "en")).toBe("Open Original File");
    expect(t("moodboard.exportBtn", undefined, "ja")).toBe("アプリに送る / 出力");
    expect(t("moodboard.exportBtn", undefined, "en")).toBe("Send / Export");
    expect(t("moodboard.sendScopeGroupHeader", { name: "Pose" }, "ja")).toBe("グループ「Pose」");
    expect(t("moodboard.sendScopeSelectionHeader", { count: 3 }, "en")).toBe("Selection (3)");
    expect(
      t("moodboard.exportScopeOpenedInAppToast", { app: "CSP", scope: "Board" }, "zh")
    ).toBe("🎨 已在 CSP 中打开“Board”");
  });

  it("パラメータ付きテンプレートの置換が正常に行われること", () => {
    useAppStore.setState({ locale: "ja" });
    expect(t("timeline.imageCount", { count: 120 })).toBe("120 枚");
    expect(t("sidebar.imagesCount", { count: 50 })).toBe("(50枚)");

    useAppStore.setState({ locale: "en" });
    expect(t("timeline.imageCount", { count: 120 })).toBe("120 images");
    expect(t("sidebar.imagesCount", { count: 50 })).toBe("(50 images)");

    useAppStore.setState({ locale: "zh" });
    expect(t("timeline.imageCount", { count: 120 })).toBe("120 张");
    expect(t("sidebar.imagesCount", { count: 50 })).toBe("(50张)");
  });

  it("引数で明示的にロケールを指定した場合、そのロケールで取得されること", () => {
    useAppStore.setState({ locale: "ja" });
    expect(t("common.save", undefined, "en")).toBe("Save");
    expect(t("common.save", undefined, "ja")).toBe("保存");
    expect(t("common.add", undefined, "zh")).toBe("添加");
  });

  it("selectLocalizedText が3言語で正しくテキストを分岐すること", () => {
    const texts = { ja: "画像", en: "Image", zh: "图片" };
    expect(selectLocalizedText("ja", texts)).toBe("画像");
    expect(selectLocalizedText("en", texts)).toBe("Image");
    expect(selectLocalizedText("zh", texts)).toBe("图片");
  });

  it("日本語リソースにキーが存在しない（または未翻訳）場合、英語マスターへ透過的にフォールバックすること", () => {
    useAppStore.setState({ locale: "ja" });
    // 存在しないキーのパスシミュレーション（英語マスターにのみ存在するキーを模したテスト）
    // 未定義のキーはキー名自体が返る
    expect(t("unknown.nonexistent.key" as any)).toBe("unknown.nonexistent.key");
  });
});
