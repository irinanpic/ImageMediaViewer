import { describe, it, expect, vi } from "vitest";
import {
  builtInActionPlugins,
  copyImageWithToast,
  createCustomActionPlugin,
  createDynamicPluginAction,
  ContextMenuRegistry,
  executeSimilarImageSearch,
  isLikelyDirectImageUrl,
  isPluginIdEnabled,
  resolveSearchEngines,
} from "../registry";
import { backendApi } from "../../../lib/ipc";
import type { ImageRecord } from "../../../types/generated/ImageRecord";
import type { ImageDetail } from "../../../types/generated/ImageDetail";
import {
  DEFAULT_IMAGE_SEARCH_ENGINES,
  type AppSettings,
  type CustomContextMenuItem,
} from "../../../types/settings";

describe("ContextMenuRegistry & Plugins", () => {
  const dummyRecord: ImageRecord = {
    id: 1,
    takenAt: 1600000000,
    width: 800,
    height: 600,
    rev: 1,
  };

  const dummyClipRecord: ImageRecord = {
    id: 2,
    takenAt: 1600000000,
    width: 1920,
    height: 1080,
    rev: 1,
  };

  const dummyClipDetail: ImageDetail = {
    id: 2,
    takenAt: 1600000000,
    width: 1920,
    height: 1080,
    rev: 1,
    folderId: 1,
    filePath: "/test/illustration.clip",
    fileSize: 2048,
    format: "clip",
    takenAtSource: "mtime",
    originalAvailable: true,
    sourceUrl: null,
    tags: [],
  };

  const dummyJpgDetail: ImageDetail = {
    id: 1,
    takenAt: 1600000000,
    width: 800,
    height: 600,
    rev: 1,
    folderId: 1,
    filePath: "/test/image.jpg",
    fileSize: 1024,
    format: "jpeg",
    takenAtSource: "mtime",
    originalAvailable: true,
    sourceUrl: null,
    tags: [],
  };

  it("本体 builtInActionPlugins には特定外部ソフト（ClipStudio等）がハードコードされていないこと", () => {
    const clipInBuiltIn = builtInActionPlugins.find(
      (p) => p.id === "action.open_clip_studio"
    );
    expect(clipInBuiltIn).toBeUndefined();
  });

  it("isPluginIdEnabled がワイルドカードおよび否定パターン(!id)を正しく判定すること", () => {
    expect(isPluginIdEnabled("format.clipstudio", ["*"])).toBe(true);
    expect(isPluginIdEnabled("format.clipstudio", ["format.*"])).toBe(true);
    expect(
      isPluginIdEnabled("format.clipstudio", ["*", "!format.clipstudio"])
    ).toBe(false);
    expect(isPluginIdEnabled("action.open_default", ["format.*"])).toBe(false);
  });

  it("createCustomActionPlugin が拡張子フィルタリングを正しく処理すること", () => {
    const customItem: CustomContextMenuItem = {
      id: "ps",
      name: "Photoshopで開く",
      appPath: "/usr/bin/photoshop",
      args: "-f",
      targetExtensions: ["psd", ".clip"],
      enabled: true,
    };

    const plugin = createCustomActionPlugin(customItem, 0);
    expect(plugin.id).toBe("custom.ps");
    expect(plugin.label("ja")).toBe("Photoshopで開く");
    expect(plugin.order).toBe(100);

    // .clip はマッチする
    expect(plugin.isAvailable(dummyClipRecord, [], dummyClipDetail)).toBe(true);

    // .jpg はマッチしない
    expect(plugin.isAvailable(dummyRecord, [], dummyJpgDetail)).toBe(false);

    // targetExtensions が空の場合は全拡張子で有効
    const allPlugin = createCustomActionPlugin(
      { ...customItem, targetExtensions: [] },
      1
    );
    expect(allPlugin.isAvailable(dummyRecord, [], dummyJpgDetail)).toBe(true);

    // enabled: false の場合は無効
    const disabledPlugin = createCustomActionPlugin(
      { ...customItem, enabled: false },
      2
    );
    expect(disabledPlugin.isAvailable(dummyClipRecord, [], dummyClipDetail)).toBe(
      false
    );
  });

  it("ContextMenuRegistry.getAvailableActions が優先度順でアクションを返すこと", () => {
    const settings: AppSettings = {
      stay_in_tray: false,
      locale: "ja",
      enabled_plugins: ["action.open_default", "action.copy_path"],
      custom_context_menu_items: [
        {
          id: "custom1",
          name: "外部ビューワ",
          appPath: "/bin/viewer",
          targetExtensions: [],
          enabled: true,
        },
      ],
    };

    const actions = ContextMenuRegistry.getAvailableActions(
      dummyRecord,
      settings,
      dummyJpgDetail
    );

    const ids = actions.map((a) => a.id);
    expect(ids).toContain("action.open_default");
    expect(ids).toContain("action.copy_path");
    expect(ids).toContain("action.add_to_board"); // 常に有効
    expect(ids).toContain("custom.custom1");
    expect(ids).not.toContain("action.show_in_folder"); // enabled_plugins にない

    // 順序が昇順になっていること
    for (let i = 0; i < actions.length - 1; i++) {
      expect(actions[i].order).toBeLessThanOrEqual(actions[i + 1].order);
    }
  });

  it("plugins-src/clipstudio/plugin.json のアクション定義が動的アクションプラグインとして正常にロード・実行可能であること", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");

    const clipManifestPath = path.resolve(
      __dirname,
      "../../../../plugins-src/clipstudio/plugin.json"
    );
    expect(fs.existsSync(clipManifestPath)).toBe(true);

    const clipManifest = JSON.parse(fs.readFileSync(clipManifestPath, "utf-8"));
    expect(clipManifest.id).toBe("format.clipstudio");
    expect(clipManifest.actions.length).toBeGreaterThan(0);

    const actionDef = {
      ...clipManifest.actions[0],
      pluginId: clipManifest.id,
    };
    const dynamicAction = createDynamicPluginAction(actionDef);

    expect(dynamicAction.id).toBe("action.open_clip_studio");
    expect(dynamicAction.label("ja")).toBe("CLIP STUDIO PAINTで開く");
    expect(dynamicAction.label("en")).toBe("Open with CLIP STUDIO PAINT");

    // .clip では有効（完全一致、format.* 前方一致、* 全一致）
    expect(
      dynamicAction.isAvailable(dummyClipRecord, ["format.clipstudio"], dummyClipDetail)
    ).toBe(true);
    expect(
      dynamicAction.isAvailable(dummyClipRecord, ["format.*"], dummyClipDetail)
    ).toBe(true);
    expect(
      dynamicAction.isAvailable(dummyClipRecord, ["*"], dummyClipDetail)
    ).toBe(true);

    // 親プラグインが "!format.clipstudio" で明示的に無効化されている場合は無効
    expect(
      dynamicAction.isAvailable(
        dummyClipRecord,
        ["*", "!format.clipstudio"],
        dummyClipDetail
      )
    ).toBe(false);

    // .jpg では無効（拡張子フィルタにより除外）
    expect(
      dynamicAction.isAvailable(dummyRecord, ["format.clipstudio"], dummyJpgDetail)
    ).toBe(false);

    // ContextMenuRegistry.loadPluginActions の統合テスト
    ContextMenuRegistry.loadPluginActions([actionDef]);
    const available = ContextMenuRegistry.getAvailableActions(
      dummyClipRecord,
      {
        stay_in_tray: true,
        locale: "ja",
        enabled_plugins: ["format.clipstudio"],
        custom_context_menu_items: [],
      },
      dummyClipDetail
    );
    expect(available.some((a) => a.id === "action.open_clip_studio")).toBe(true);

    const availableWildcard = ContextMenuRegistry.getAvailableActions(
      dummyClipRecord,
      {
        stay_in_tray: true,
        locale: "ja",
        enabled_plugins: ["format.*"],
        custom_context_menu_items: [],
      },
      dummyClipDetail
    );
    expect(availableWildcard.some((a) => a.id === "action.open_clip_studio")).toBe(
      true
    );
  });

  it("action.trash_file が確認ダイアログキャンセル時に削除せず、承認時にビューアと選択状態を同期クリーンアップすること", async () => {
    const { vi } = await import("vitest");
    const { useAppStore } = await import("../../../store");
    const { backendApi } = await import("../../../lib/ipc");

    const trashAction = builtInActionPlugins.find((p) => p.id === "action.trash_file")!;
    expect(trashAction).toBeDefined();

    const trashSpy = vi.spyOn(backendApi, "trashFile").mockResolvedValue(undefined);
    const hadWindow = typeof globalThis.window !== "undefined";
    if (!hadWindow) {
      (globalThis as unknown as { window: Record<string, unknown> }).window = {};
    }
    const origConfirm = window.confirm;

    try {
      // 1. キャンセル時は trashFile が呼ばれないこと
      window.confirm = vi.fn().mockReturnValue(false);
      useAppStore.setState({
        isViewerOpen: true,
        activeImageId: 1,
        selectedImageIds: [1, 2],
      });

      await trashAction.execute({ record: dummyRecord, detail: dummyJpgDetail });
      expect(trashSpy).not.toHaveBeenCalled();
      expect(useAppStore.getState().isViewerOpen).toBe(true);
      expect(useAppStore.getState().selectedImageIds).toEqual([1, 2]);

      // 2. 承認時は trashFile が呼ばれ、activeImageId が一致していればビューアを閉じ、selectedImageIds から除外されること
      window.confirm = vi.fn().mockReturnValue(true);
      await trashAction.execute({ record: dummyRecord, detail: dummyJpgDetail });
      expect(trashSpy).toHaveBeenCalledWith(1);
      expect(useAppStore.getState().isViewerOpen).toBe(false);
      expect(useAppStore.getState().activeImageId).toBeNull();
      expect(useAppStore.getState().selectedImageIds).toEqual([2]);
    } finally {
      if (hadWindow) {
        window.confirm = origConfirm;
      } else {
        delete (globalThis as unknown as { window?: unknown }).window;
      }
      trashSpy.mockRestore();
    }
  });

  it("sourceUrlが存在する場合にaction.open_source_urlが表示され、実行できること", async () => {
    const webDetail: ImageDetail = {
      ...dummyJpgDetail,
      sourceUrl: "https://example.com/art.png",
    };

    const actionsWithoutUrl = ContextMenuRegistry.getAvailableActions(
      dummyRecord,
      null,
      dummyJpgDetail
    );
    expect(actionsWithoutUrl.some((a) => a.id === "action.open_source_url")).toBe(false);

    const actionsWithUrl = ContextMenuRegistry.getAvailableActions(
      dummyRecord,
      null,
      webDetail
    );
    const sourceAction = actionsWithUrl.find((a) => a.id === "action.open_source_url");
    expect(sourceAction).toBeDefined();

    const openSpy = vi.spyOn(backendApi, "openSourceUrl").mockResolvedValue(undefined as never);
    await sourceAction!.execute({ record: dummyRecord, detail: webDetail });
    expect(openSpy).toHaveBeenCalledWith("https://example.com/art.png");
    openSpy.mockRestore();
  });

  it("アーカイブ内仮想パス (!/) の画像に対しては action.trash_file が非表示となり、archive.* プラグイン設定が有効化されること", () => {
    const archiveEntryDetail: ImageDetail = {
      ...dummyJpgDetail,
      filePath: "D:/manga/vol1.zip!/page01.jpg",
    };

    const actionsForNormal = ContextMenuRegistry.getAvailableActions(
      dummyRecord,
      null,
      dummyJpgDetail
    );
    expect(actionsForNormal.some((a) => a.id === "action.trash_file")).toBe(true);

    const actionsForArchive = ContextMenuRegistry.getAvailableActions(
      dummyRecord,
      null,
      archiveEntryDetail
    );
    expect(actionsForArchive.some((a) => a.id === "action.trash_file")).toBe(false);

    expect(isPluginIdEnabled("archive.zip", ["archive.*"])).toBe(true);
    expect(isPluginIdEnabled("archive.zip", ["archive.*", "!archive.zip"])).toBe(false);
  });

  it("action.search_similar_web が sourceUrl の有無およびバックエンドアップロード結果に応じて正しく分岐すること", async () => {
    const callOrder: string[] = [];
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockImplementation(async () => {
        callOrder.push("copyImageToClipboard");
      });
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockImplementation(async () => {
        callOrder.push("uploadImageForSimilarSearch");
        return {
          resultUrl: "https://lens.google.com/search?p=uploaded123",
          sharedNatively: false,
        };
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockImplementation(async () => {
        callOrder.push("openSourceUrl");
      });

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;

      // 1. sourceUrl が http(s) で存在する場合: クリップボードにコピーしつつ urlTemplate で直接検索を開き、アップロードは呼ばない
      const webDetail: ImageDetail = {
        ...dummyJpgDetail,
        sourceUrl: "https://example.com/illust/123.jpg",
      };
      await executeSimilarImageSearch(1, 1, webDetail, googleLens, "ja");
      expect(copySpy).toHaveBeenCalledWith(1);
      expect(uploadSpy).not.toHaveBeenCalled();
      expect(openUrlSpy).toHaveBeenCalledWith(
        `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(
          "https://example.com/illust/123.jpg"
        )}`
      );

      callOrder.length = 0;
      copySpy.mockClear();
      uploadSpy.mockClear();
      openUrlSpy.mockClear();

      // 2. ローカル画像で uploadImageForSimilarSearch が resultUrl を返した場合:
      //    copyImageToClipboard 呼び出し後にその resultUrl が openSourceUrl で開かれること
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");
      expect(copySpy).toHaveBeenCalledWith(1);
      expect(uploadSpy).toHaveBeenCalledWith({
        id: 1,
        engineId: "google_lens",
        pasteUrl: googleLens.pasteUrl,
        engineName: googleLens.name,
        locale: "ja",
      });
      expect(openUrlSpy).toHaveBeenCalledWith("https://lens.google.com/search?p=uploaded123");
      expect(callOrder).toEqual([
        "copyImageToClipboard",
        "uploadImageForSimilarSearch",
        "openSourceUrl",
      ]);

      openUrlSpy.mockClear();
      uploadSpy.mockClear();

      // 3. uploadImageForSimilarSearch が { resultUrl: null, sharedNatively: true } を返した場合:
      //    Android ネイティブ共有インテントが起動済みのため openSourceUrl は呼ばれないこと
      uploadSpy.mockResolvedValueOnce({ resultUrl: null, sharedNatively: true });
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");
      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(openUrlSpy).not.toHaveBeenCalled();

      openUrlSpy.mockClear();
      uploadSpy.mockClear();

      // 4. uploadImageForSimilarSearch が { resultUrl: null, sharedNatively: false } を返した場合:
      //    フォールバックとして pasteUrl が openSourceUrl で開かれること
      uploadSpy.mockResolvedValueOnce({ resultUrl: null, sharedNatively: false });
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");
      expect(openUrlSpy).toHaveBeenCalledWith("https://www.google.com/?olud");

      openUrlSpy.mockClear();
      uploadSpy.mockClear();

      // 5. uploadImageForSimilarSearch が例外を投げた場合:
      //    フォールバックとして pasteUrl が openSourceUrl で開かれること
      uploadSpy.mockRejectedValueOnce(new Error("network error"));
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");
      expect(openUrlSpy).toHaveBeenCalledWith("https://www.google.com/?olud");

      // 6. resolveSearchEngines が有効エンジンとデフォルトエンジンを正しく解決すること
      const resolved = resolveSearchEngines({
        stay_in_tray: true,
        locale: "ja",
        enabled_plugins: ["*"],
        custom_context_menu_items: [],
        default_search_engine_id: "saucenao",
        image_search_engines: DEFAULT_IMAGE_SEARCH_ENGINES,
      });
      expect(resolved.defaultEngine?.id).toBe("saucenao");
      expect(resolved.enabledEngines.length).toBe(4);
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
    }
  });

  it("Android User-Agent（モバイル環境）でも action.copy_image および action.search_similar_web が利用可能で、コピー処理が実行されること", async () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    });
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({ resultUrl: null, sharedNatively: true });

    try {
      const actions = ContextMenuRegistry.getAvailableActions(
        dummyRecord,
        {
          stay_in_tray: false,
          locale: "ja",
          enabled_plugins: ["*"],
          custom_context_menu_items: [],
        },
        dummyJpgDetail
      );

      const ids = actions.map((a) => a.id);
      expect(ids).toContain("action.copy_image");
      expect(ids).toContain("action.search_similar_web");

      // Android環境でも copyImageWithToast がスキップされずバックエンドコピーを実行すること
      await copyImageWithToast({ imageId: 1, filePath: dummyJpgDetail.filePath, rev: 1 });
      expect(copySpy).toHaveBeenCalledWith({
        imageId: 1,
        filePath: dummyJpgDetail.filePath,
        rev: 1,
      });

      // Android環境でも executeSimilarImageSearch がバックエンドコピーを最優先実行すること
      copySpy.mockClear();
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");
      expect(copySpy).toHaveBeenCalledWith(1);
      expect(uploadSpy).toHaveBeenCalledTimes(1);
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("copyImageWithToast でバックエンドコピー失敗時、ClipboardItem の Promise<Blob> 渡しおよび同期 Blob フォールバックが機能すること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockRejectedValue(new Error("clipboard unavailable"));

    const mockBlob = new Blob(["png-bytes"], { type: "image/png" });
    const writeSpy = vi.fn().mockResolvedValue(undefined);
    const createdPayloads: unknown[] = [];

    class MockImage {
      crossOrigin = "";
      naturalWidth = 100;
      naturalHeight = 100;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }

    const mockDocument = {
      getElementById: () => null,
      createElement: (tag: string) => {
        if (tag === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: vi.fn() }),
            toBlob: (cb: (b: Blob | null) => void) => cb(mockBlob),
          };
        }
        return {
          id: "",
          className: "",
          textContent: "",
          style: { opacity: "1" },
          remove: vi.fn(),
        };
      },
      body: { appendChild: vi.fn() },
    };

    try {
      // 1. Promise<Blob> を直接受け入れる環境
      class PromiseCapableClipboardItem {
        constructor(data: Record<string, unknown>) {
          createdPayloads.push(data["image/png"]);
        }
      }
      vi.stubGlobal("document", mockDocument);
      vi.stubGlobal("Image", MockImage);
      vi.stubGlobal("ClipboardItem", PromiseCapableClipboardItem);
      vi.stubGlobal("navigator", {
        userAgent: "Linux x86_64",
        clipboard: { write: writeSpy },
      });

      await copyImageWithToast({ imageId: 1, rev: 1 });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(typeof (createdPayloads[0] as Promise<unknown>).then).toBe("function");

      // 2. ClipboardItem が Promise<Blob> 未対応で同期 Blob のみ受け入れる環境
      createdPayloads.length = 0;
      writeSpy.mockClear();
      class SyncOnlyClipboardItem {
        constructor(data: Record<string, unknown>) {
          const val = data["image/png"] as { then?: unknown };
          if (val && typeof val.then === "function") {
            throw new TypeError("Promise is not supported in ClipboardItem");
          }
          createdPayloads.push(val);
        }
      }
      vi.stubGlobal("ClipboardItem", SyncOnlyClipboardItem);

      await copyImageWithToast({ imageId: 1, rev: 1 });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(createdPayloads[0]).toBe(mockBlob);
    } finally {
      copySpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("isLikelyDirectImageUrl が公開画像直リンク・既知CDN・記事ページURL・Hotlink制限ドメイン・非HTTPスキームを正しく判定すること", () => {
    // 公開されている直接取得可能な画像URLは true
    expect(isLikelyDirectImageUrl("https://example.com/illust/123.jpg")).toBe(true);
    expect(isLikelyDirectImageUrl("https://cdn.example.com/assets/photo.PNG?w=800")).toBe(true);
    expect(isLikelyDirectImageUrl("http://example.com/img/sample.webp")).toBe(true);
    expect(isLikelyDirectImageUrl("https://example.com/anim/loop.gif")).toBe(true);
    expect(isLikelyDirectImageUrl("https://example.com/photo.avif")).toBe(true);
    expect(isLikelyDirectImageUrl("https://example.com/photo.jfif")).toBe(true);

    // 既知の画像CDN（pbs.twimg.com/media/...?format=...）は拡張子なしでも true
    expect(
      isLikelyDirectImageUrl("https://pbs.twimg.com/media/F1xYzAb?format=jpg&name=orig")
    ).toBe(true);
    expect(
      isLikelyDirectImageUrl("https://pbs.twimg.com/media/F1xYzAb?format=webp&name=large")
    ).toBe(true);
    expect(
      isLikelyDirectImageUrl("https://pbs.twimg.com/media/F1xYzAb?format=mp4")
    ).toBe(false);

    // Web記事ページURLは画像直リンクではないため false
    expect(isLikelyDirectImageUrl("https://www.pixiv.net/artworks/12345")).toBe(false);
    expect(isLikelyDirectImageUrl("https://x.com/user/status/12345")).toBe(false);
    expect(isLikelyDirectImageUrl("https://www.pinterest.com/pin/123")).toBe(false);

    // Hotlink制限ドメインおよびローカルホストは直接取得不可のため false
    expect(
      isLikelyDirectImageUrl("https://i.pximg.net/img-original/img/2024/01/01/00/00/00/123_p0.jpg")
    ).toBe(false);
    expect(isLikelyDirectImageUrl("https://pximg.net/sample.png")).toBe(false);
    expect(isLikelyDirectImageUrl("http://localhost:3000/image.jpg")).toBe(false);
    expect(isLikelyDirectImageUrl("http://127.0.0.1:8080/image.png")).toBe(false);
    expect(isLikelyDirectImageUrl("http://[::1]:8080/image.webp")).toBe(false);
    expect(isLikelyDirectImageUrl("http://0.0.0.0:8080/image.jpg")).toBe(false);

    // 非 HTTP(S) スキームや不正URLは false
    expect(isLikelyDirectImageUrl("file:///C:/test/image.jpg")).toBe(false);
    expect(isLikelyDirectImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
    expect(isLikelyDirectImageUrl("ftp://example.com/image.jpg")).toBe(false);
    expect(isLikelyDirectImageUrl("not-a-valid-url")).toBe(false);
    expect(isLikelyDirectImageUrl("   ")).toBe(false);
  });

  it("記事ページURLをsourceUrlに持つ画像がurlTemplateではなくuploadImageForSimilarSearchへルーティングされること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: "https://saucenao.com/search.php?id=999",
        sharedNatively: false,
        openedViaForm: false,
        method: "direct_upload",
        diagnostic: null,
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      const pixivPageDetail: ImageDetail = {
        ...dummyJpgDetail,
        sourceUrl: "https://www.pixiv.net/artworks/12345",
      };

      await executeSimilarImageSearch(1, 1, pixivPageDetail, googleLens, "ja");

      // urlTemplate へ記事ページURLをそのまま渡さず、バックエンド自動アップロードへ流すこと
      expect(uploadSpy).toHaveBeenCalledWith({
        id: 1,
        engineId: "google_lens",
        pasteUrl: googleLens.pasteUrl,
        engineName: googleLens.name,
        locale: "ja",
      });
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
      expect(openUrlSpy).toHaveBeenCalledWith("https://saucenao.com/search.php?id=999");
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
    }
  });

  it("openedViaFormがtrueの返却時にopenSourceUrlを呼ばず正常完了すること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: null,
        sharedNatively: false,
        openedViaForm: true,
        method: "browser_form",
        diagnostic: null,
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, googleLens, "ja");

      expect(uploadSpy).toHaveBeenCalledTimes(1);
      expect(openUrlSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("類似画像検索のIPC例外発生時にconsole.error、フォールバック・コピー失敗時にconsole.warnが出力されること", async () => {
    const copyError = new Error("clipboard busy");
    const uploadError = new Error("ipc timeout");
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockRejectedValue(copyError);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockRejectedValueOnce(uploadError)
      .mockResolvedValueOnce({
        resultUrl: null,
        sharedNatively: false,
        openedViaForm: false,
        method: "fallback",
        diagnostic: "server returned 403",
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const bing = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "bing")!;

      // 1回目: copyImageToClipboard 失敗 (warn) + uploadImageForSimilarSearch 例外 (error) + pasteUrl フォールバック (warn)
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, bing, "en");

      expect(errorSpy).toHaveBeenCalledWith(
        "[SimilarSearch] uploadImageForSimilarSearch failed:",
        {
          engineId: "bing",
          error: uploadError,
        }
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[SimilarSearch] copyImageToClipboard failed, trying browser canvas fallback:",
        copyError
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[SimilarSearch] Falling back to pasteUrl:",
        {
          engineId: "bing",
          method: undefined,
          diagnostic: undefined,
        }
      );
      expect(openUrlSpy).toHaveBeenCalledWith(bing.pasteUrl);

      warnSpy.mockClear();
      openUrlSpy.mockClear();

      // 2回目: バックエンドが fallback と diagnostic を返却した場合に診断情報が warn に含まれること
      copySpy.mockResolvedValueOnce(undefined as never);
      await executeSimilarImageSearch(1, 1, dummyJpgDetail, bing, "ja");

      expect(warnSpy).toHaveBeenCalledWith(
        "[SimilarSearch] Falling back to pasteUrl:",
        {
          engineId: "bing",
          method: "fallback",
          diagnostic: "server returned 403",
        }
      );
      expect(openUrlSpy).toHaveBeenCalledWith(bing.pasteUrl);
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("クロップ済み画像で公開直リンク sourceUrl が存在する場合、urlTemplate をバイパスして copyImageToClipboard と uploadImageForSimilarSearch に変換パラメータが渡されること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: "https://lens.google.com/search?p=cropped123",
        sharedNatively: false,
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      const webDetail: ImageDetail = {
        ...dummyJpgDetail,
        sourceUrl: "https://example.com/illust/123.jpg",
      };
      const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.4 };

      await executeSimilarImageSearch(1, 1, webDetail, googleLens, "ja", {
        crop,
        flipH: true,
        flipV: false,
      });

      expect(copySpy).toHaveBeenCalledWith({
        id: 1,
        crop,
        flipH: true,
        flipV: false,
      });
      expect(uploadSpy).toHaveBeenCalledWith({
        id: 1,
        engineId: "google_lens",
        pasteUrl: googleLens.pasteUrl,
        engineName: googleLens.name,
        locale: "ja",
        crop,
        flipH: true,
        flipV: false,
      });
      // urlTemplate (uploadbyurl) は呼ばれず、アップロード結果URLのみ開かれること
      expect(openUrlSpy).toHaveBeenCalledTimes(1);
      expect(openUrlSpy).toHaveBeenCalledWith("https://lens.google.com/search?p=cropped123");
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
    }
  });

  it("反転のみ（クロップなし）の場合も公開直リンク sourceUrl の urlTemplate をバイパスしてオンザフライアップロードへ進むこと", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: null,
        sharedNatively: false,
        openedViaForm: true,
        method: "browser_form",
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      const webDetail: ImageDetail = {
        ...dummyJpgDetail,
        sourceUrl: "https://example.com/illust/flipped.png",
      };

      await executeSimilarImageSearch(1, 1, webDetail, googleLens, "ja", {
        crop: { x: 0, y: 0, w: 1, h: 1 },
        flipH: true,
        flipV: false,
      });

      expect(copySpy).toHaveBeenCalledWith({
        id: 1,
        crop: undefined,
        flipH: true,
        flipV: false,
      });
      expect(uploadSpy).toHaveBeenCalledWith({
        id: 1,
        engineId: "google_lens",
        pasteUrl: googleLens.pasteUrl,
        engineName: googleLens.name,
        locale: "ja",
        crop: undefined,
        flipH: true,
        flipV: false,
      });
      expect(openUrlSpy).not.toHaveBeenCalled();
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
    }
  });

  it("copyImageWithToast がクロップ＋反転付き呼び出しおよびブラウザ Canvas フォールバック描画を正しく処理すること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);

    const mockBlob = new Blob(["png-cropped"], { type: "image/png" });
    const writeSpy = vi.fn().mockResolvedValue(undefined);
    const saveSpy = vi.fn();
    const translateSpy = vi.fn();
    const scaleSpy = vi.fn();
    const drawImageSpy = vi.fn();
    const restoreSpy = vi.fn();
    const canvasRef = {
      width: 0,
      height: 0,
      getContext: () => ({
        save: saveSpy,
        translate: translateSpy,
        scale: scaleSpy,
        drawImage: drawImageSpy,
        restore: restoreSpy,
      }),
      toBlob: (cb: (b: Blob | null) => void) => cb(mockBlob),
    };

    class MockImage {
      crossOrigin = "";
      naturalWidth = 200;
      naturalHeight = 100;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }

    const mockDocument = {
      getElementById: () => null,
      createElement: (tag: string) => {
        if (tag === "canvas") {
          return canvasRef;
        }
        return {
          id: "",
          className: "",
          textContent: "",
          style: { opacity: "1" },
          remove: vi.fn(),
        };
      },
      body: { appendChild: vi.fn() },
    };

    class MockClipboardItem {
      data: Record<string, unknown>;
      constructor(data: Record<string, unknown>) {
        this.data = data;
      }
    }

    try {
      const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.4 };

      // 1. バックエンド成功時は変換パラメータ付きで copyImageToClipboard が呼ばれること
      await copyImageWithToast({
        imageId: 1,
        filePath: dummyJpgDetail.filePath,
        rev: 1,
        crop,
        flipH: true,
        flipV: true,
      });
      expect(copySpy).toHaveBeenCalledWith({
        imageId: 1,
        filePath: dummyJpgDetail.filePath,
        crop,
        flipH: true,
        flipV: true,
      });

      // 2. バックエンド失敗時のブラウザ Canvas フォールバックでクロップ＋水平反転描画が行われること
      copySpy.mockRejectedValueOnce(new Error("native clipboard error"));
      vi.stubGlobal("document", mockDocument);
      vi.stubGlobal("Image", MockImage);
      vi.stubGlobal("ClipboardItem", MockClipboardItem);
      vi.stubGlobal("navigator", {
        userAgent: "Linux x86_64",
        clipboard: { write: writeSpy },
      });

      await copyImageWithToast({
        imageId: 1,
        rev: 1,
        crop,
        flipH: true,
        flipV: false,
      });

      // 200x100 の画像に対して (0.1, 0.2, 0.5, 0.4) -> sx=20, sy=20, sw=100, sh=40
      expect(canvasRef.width).toBe(100);
      expect(canvasRef.height).toBe(40);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(translateSpy).toHaveBeenCalledWith(100, 0);
      expect(scaleSpy).toHaveBeenCalledWith(-1, 1);
      expect(drawImageSpy).toHaveBeenCalledWith(
        expect.anything(),
        20,
        20,
        100,
        40,
        0,
        0,
        100,
        40
      );
      expect(restoreSpy).toHaveBeenCalledTimes(1);
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      copySpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("組み込みアクション action.copy_image および action.search_similar_web が ActionContext.transform を引き継ぐこと", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: null,
        sharedNatively: false,
        openedViaForm: true,
      });

    try {
      const crop = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
      const transform = { crop, flipH: false, flipV: true };
      const copyAction = builtInActionPlugins.find((p) => p.id === "action.copy_image")!;
      const searchAction = builtInActionPlugins.find((p) => p.id === "action.search_similar_web")!;

      await copyAction.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
        transform,
      });
      expect(copySpy).toHaveBeenCalledWith({
        imageId: 1,
        filePath: dummyJpgDetail.filePath,
        crop,
        flipH: false,
        flipV: true,
      });

      copySpy.mockClear();
      await searchAction.execute({
        record: dummyRecord,
        detail: { ...dummyJpgDetail, sourceUrl: "https://example.com/origin.png" },
        transform,
      });
      expect(copySpy).toHaveBeenCalledWith({
        id: 1,
        crop,
        flipH: false,
        flipV: true,
      });
      expect(uploadSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 1,
          crop,
          flipH: false,
          flipV: true,
        })
      );
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
    }
  });

  it("createCustomActionPlugin が引用符付き appPath を正規化して openFileWithApp へ渡すこと", async () => {
    const openSpy = vi
      .spyOn(backendApi, "openFileWithApp")
      .mockResolvedValue(undefined);
    try {
      const customItem: CustomContextMenuItem = {
        id: "clip",
        name: "CLIP STUDIOで開く",
        appPath:
          '"C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe"',
        args: "{path}",
        targetExtensions: [],
        enabled: true,
      };
      const plugin = createCustomActionPlugin(customItem, 0);
      await plugin.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
      });

      expect(openSpy).toHaveBeenCalledWith({
        appPath:
          "C:\\Program Files\\CELSYS\\CLIP STUDIO 1.5\\CLIP STUDIO PAINT\\CLIPStudioPaint.exe",
        filePath: dummyJpgDetail.filePath,
        args: ["{path}"],
      });
    } finally {
      openSpy.mockRestore();
    }
  });

  it("open_default / custom / dynamic plugin が変換あり時は変換パラメータを転送し、無変換時は従来引数を厳密維持すること", async () => {
    const openDefaultSpy = vi
      .spyOn(backendApi, "openFileWithDefaultApp")
      .mockResolvedValue(undefined);
    const openAppSpy = vi
      .spyOn(backendApi, "openFileWithApp")
      .mockResolvedValue(undefined);
    const execPluginSpy = vi
      .spyOn(backendApi, "executePluginAction")
      .mockResolvedValue(undefined);

    try {
      const openDefaultAction = builtInActionPlugins.find((p) => p.id === "action.open_default")!;
      const customAction = createCustomActionPlugin(
        {
          id: "clip",
          name: "Custom App",
          appPath: "/usr/bin/app",
          args: "{path}",
          targetExtensions: [],
          enabled: true,
        },
        0
      );
      const dynamicAction = createDynamicPluginAction({
        id: "action.open_clip_studio",
        pluginId: "format.clipstudio",
        name: "CLIP STUDIO PAINTで開く",
        nameEn: "Open with CLIP STUDIO PAINT",
        icon: "Palette",
        order: 20,
        extensions: ["clip"],
        command: {
          windows: [],
          default: "CLIPStudioPaint",
          args: ["{path}"],
        },
      });

      // 1. 無変換（および0°/360°相当の微小回転・全体クロップ）時は従来通りの引数のみを渡すこと
      const noopTransform = {
        crop: { x: 0, y: 0, w: 1, h: 1 },
        flipH: false,
        flipV: false,
        rotation: 360,
      };
      await openDefaultAction.execute({ record: dummyRecord, detail: dummyJpgDetail });
      expect(openDefaultSpy).toHaveBeenCalledWith({ id: 1 });

      openDefaultSpy.mockClear();
      await openDefaultAction.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
        transform: noopTransform,
      });
      expect(openDefaultSpy).toHaveBeenCalledWith({ id: 1 });

      await customAction.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
        transform: noopTransform,
      });
      expect(openAppSpy).toHaveBeenCalledWith({
        appPath: "/usr/bin/app",
        filePath: dummyJpgDetail.filePath,
        args: ["{path}"],
      });

      await dynamicAction.execute({
        record: dummyClipRecord,
        detail: dummyClipDetail,
        transform: noopTransform,
      });
      expect(execPluginSpy).toHaveBeenCalledWith({
        actionId: "action.open_clip_studio",
        id: 2,
        path: dummyClipDetail.filePath,
      });

      // 2. 有効な変換（クロップ＋反転＋回転）時はバックエンドへ転送されること
      openDefaultSpy.mockClear();
      openAppSpy.mockClear();
      execPluginSpy.mockClear();

      const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.4 };
      const activeTransform = {
        crop,
        flipH: true,
        flipV: false,
        rotation: -90,
      };

      await openDefaultAction.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
        transform: activeTransform,
      });
      expect(openDefaultSpy).toHaveBeenCalledWith({
        id: 1,
        crop,
        flipH: true,
        rotation: 270,
      });

      await customAction.execute({
        record: dummyRecord,
        detail: dummyJpgDetail,
        transform: activeTransform,
      });
      expect(openAppSpy).toHaveBeenCalledWith({
        appPath: "/usr/bin/app",
        id: 1,
        filePath: dummyJpgDetail.filePath,
        args: ["{path}"],
        crop,
        flipH: true,
        rotation: 270,
      });

      await dynamicAction.execute({
        record: dummyClipRecord,
        detail: dummyClipDetail,
        transform: activeTransform,
      });
      expect(execPluginSpy).toHaveBeenCalledWith({
        actionId: "action.open_clip_studio",
        id: 2,
        path: dummyClipDetail.filePath,
        crop,
        flipH: true,
        rotation: 270,
      });
    } finally {
      openDefaultSpy.mockRestore();
      openAppSpy.mockRestore();
      execPluginSpy.mockRestore();
    }
  });

  it("回転あり時の copyImageWithToast・ブラウザCanvasフォールバック・executeSimilarImageSearch が正しく動作すること", async () => {
    const copySpy = vi
      .spyOn(backendApi, "copyImageToClipboard")
      .mockResolvedValue(undefined as never);
    const uploadSpy = vi
      .spyOn(backendApi, "uploadImageForSimilarSearch")
      .mockResolvedValue({
        resultUrl: "https://lens.google.com/search?p=rot123",
        sharedNatively: false,
      });
    const openUrlSpy = vi
      .spyOn(backendApi, "openSourceUrl")
      .mockResolvedValue(undefined as never);

    const mockBlob = new Blob(["png-rotated"], { type: "image/png" });
    const writeSpy = vi.fn().mockResolvedValue(undefined);
    const saveSpy = vi.fn();
    const translateSpy = vi.fn();
    const rotateSpy = vi.fn();
    const scaleSpy = vi.fn();
    const drawImageSpy = vi.fn();
    const restoreSpy = vi.fn();
    const canvasRef = {
      width: 0,
      height: 0,
      getContext: () => ({
        save: saveSpy,
        translate: translateSpy,
        rotate: rotateSpy,
        scale: scaleSpy,
        drawImage: drawImageSpy,
        restore: restoreSpy,
      }),
      toBlob: (cb: (b: Blob | null) => void) => cb(mockBlob),
    };

    class MockImage {
      crossOrigin = "";
      naturalWidth = 200;
      naturalHeight = 100;
      onload: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }

    const mockDocument = {
      getElementById: () => null,
      createElement: (tag: string) => {
        if (tag === "canvas") {
          return canvasRef;
        }
        return {
          id: "",
          className: "",
          textContent: "",
          style: { opacity: "1" },
          remove: vi.fn(),
        };
      },
      body: { appendChild: vi.fn() },
    };

    class MockClipboardItem {
      data: Record<string, unknown>;
      constructor(data: Record<string, unknown>) {
        this.data = data;
      }
    }

    try {
      const googleLens = DEFAULT_IMAGE_SEARCH_ENGINES.find((e) => e.id === "google_lens")!;
      const webDetail: ImageDetail = {
        ...dummyJpgDetail,
        sourceUrl: "https://example.com/illust/rotated.png",
      };

      // 1. 回転あり時は urlTemplate をバイパスし、正規化された rotation が渡されること
      await executeSimilarImageSearch(1, 1, webDetail, googleLens, "ja", {
        rotation: -45,
      });
      expect(copySpy).toHaveBeenCalledWith({
        id: 1,
        crop: undefined,
        flipH: false,
        flipV: false,
        rotation: 315,
      });
      expect(uploadSpy).toHaveBeenCalledWith({
        id: 1,
        engineId: "google_lens",
        pasteUrl: googleLens.pasteUrl,
        engineName: googleLens.name,
        locale: "ja",
        crop: undefined,
        flipH: false,
        flipV: false,
        rotation: 315,
      });
      expect(openUrlSpy).toHaveBeenCalledWith("https://lens.google.com/search?p=rot123");

      // 2. 0.005°（無回転扱い）時は urlTemplate 検索に進み rotation が渡されないこと
      copySpy.mockClear();
      uploadSpy.mockClear();
      openUrlSpy.mockClear();
      await executeSimilarImageSearch(1, 1, webDetail, googleLens, "ja", {
        rotation: 0.005,
      });
      expect(copySpy).toHaveBeenCalledWith(1);
      expect(uploadSpy).not.toHaveBeenCalled();
      expect(openUrlSpy).toHaveBeenCalledTimes(1);

      // 3. Canvas フォールバックで 90° 回転時に幅・高さが入れ替わった AABB サイズで回転描画されること
      copySpy.mockRejectedValueOnce(new Error("native clipboard error"));
      vi.stubGlobal("document", mockDocument);
      vi.stubGlobal("Image", MockImage);
      vi.stubGlobal("ClipboardItem", MockClipboardItem);
      vi.stubGlobal("navigator", {
        userAgent: "Linux x86_64",
        clipboard: { write: writeSpy },
      });

      await copyImageWithToast({
        imageId: 1,
        rev: 1,
        flipH: true,
        rotation: 90,
      });

      // 200x100 を 90° 回転 -> 100x200
      expect(canvasRef.width).toBe(100);
      expect(canvasRef.height).toBe(200);
      expect(translateSpy).toHaveBeenCalledWith(50, 100);
      expect(rotateSpy).toHaveBeenCalledWith(Math.PI / 2);
      expect(scaleSpy).toHaveBeenCalledWith(-1, 1);
      expect(drawImageSpy).toHaveBeenCalledWith(
        expect.anything(),
        0,
        0,
        200,
        100,
        -100,
        -50,
        200,
        100
      );
      expect(writeSpy).toHaveBeenCalledTimes(1);
    } finally {
      copySpy.mockRestore();
      uploadSpy.mockRestore();
      openUrlSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
