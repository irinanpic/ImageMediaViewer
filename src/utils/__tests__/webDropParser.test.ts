import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { listen } from "@tauri-apps/api/event";
import {
  extractSourceUrl,
  extractUrlsFromDataTransfer,
  extractDroppedFileCandidates,
  extractWebDropImageData,
  extractDroppedDirectoryInfo,
  extractDroppedDirectoriesInfo,
  captureDroppedDirectorySnapshot,
  extractDroppedDirectoriesInfoFromSnapshot,
  findFirstProbeFileInDirectory,
  resolveDroppedLocalPaths,
} from "../webDropParser";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

describe("webDropParser", () => {
  describe("extractUrlsFromDataTransfer", () => {
    it("リンク付き画像（<a><img></a>）で imageUrl と sourceUrl が正しく分離して取得できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<div class="item"><a href="https://news.example.com/articles/123"><img src="https://cdn.example.com/photo.jpg" alt="Photo" /></a></div>';
          }
          return "";
        },
      } as unknown as DataTransfer;

      const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dt);
      expect(imageUrl).toBe("https://cdn.example.com/photo.jpg");
      expect(sourceUrl).toBe("https://news.example.com/articles/123");
    });

    it("リンクなし画像（単独<img>）では imageUrl と sourceUrl が同じ画像URLになること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<img src="https://cdn.example.com/single.png" alt="Single" />';
          }
          return "";
        },
      } as unknown as DataTransfer;

      const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dt);
      expect(imageUrl).toBe("https://cdn.example.com/single.png");
      expect(sourceUrl).toBe("https://cdn.example.com/single.png");
    });

    it("text/uri-list のみの場合でも両方にURLが設定されること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/uri-list") {
            return "https://example.com/direct.webp\r\n";
          }
          return "";
        },
      } as unknown as DataTransfer;

      const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dt);
      expect(imageUrl).toBe("https://example.com/direct.webp");
      expect(sourceUrl).toBe("https://example.com/direct.webp");
    });

    it("aタグのhrefが相対パス（/post/999）でも text/uri-list のベースURLから完全な記事URLを解決できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<a href="/user/status/999"><img src="https://pbs.example.com/media/abc.jpg" /></a>';
          }
          if (format === "text/uri-list") {
            return "https://social.example.com/user/status/999\r\n";
          }
          return "";
        },
      } as unknown as DataTransfer;

      const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dt);
      expect(imageUrl).toBe("https://pbs.example.com/media/abc.jpg");
      expect(sourceUrl).toBe("https://social.example.com/user/status/999");
    });

    it("プロトコル相対URL（//cdn.example.com/...）や srcset の最高解像度URLを正しく解決できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<a href="https://gallery.example.com/works/5"><img srcset="//cdn.example.com/thumb_320.jpg 320w, //cdn.example.com/full_1920.jpg 1920w" /></a>';
          }
          return "";
        },
      } as unknown as DataTransfer;

      const { imageUrl, sourceUrl } = extractUrlsFromDataTransfer(dt);
      expect(imageUrl).toBe("https://cdn.example.com/full_1920.jpg");
      expect(sourceUrl).toBe("https://gallery.example.com/works/5");
    });
  });

  describe("extractDroppedFileCandidates", () => {
    it("FileList / File 配列から name, size, lastModified を正しく抽出できること", () => {
      const files = [
        { name: "test1.png", size: 1024, lastModified: 1700000000000 },
        { name: "project.clip", size: 2048576, lastModified: 1700000050000 },
      ] as unknown as File[];

      const candidates = extractDroppedFileCandidates(files);
      expect(candidates).toHaveLength(2);
      expect(candidates[0]).toEqual({
        name: "test1.png",
        size: 1024,
        lastModified: 1700000000000,
      });
      expect(candidates[1]).toEqual({
        name: "project.clip",
        size: 2048576,
        lastModified: 1700000050000,
      });
    });
  });

  describe("extractSourceUrl", () => {
    it("text/html 内の img タグの src から抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<div class="gallery"><img src="https://cdn.example.com/art.jpg" alt="Art" /></div>';
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://cdn.example.com/art.jpg");
    });

    it("text/html 内の img タグの data-src から抽出できること（遅延読み込み画像）", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<img src="data:image/svg+xml,placeholder" data-src="https://cdn.example.com/highres.png" />';
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://cdn.example.com/highres.png");
    });

    it("text/html 内の a タグの href（リンク付き画像）から抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<a href="https://example.com/post/42"><img src="blob:http://localhost/blob-id" /></a>';
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://example.com/post/42");
    });

    it("text/uri-list の改行やコメント行を適切に処理して先頭URLを抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/uri-list") {
            return "# RFC 2483 format\r\n# Comment\r\nhttps://example.com/photo.webp\r\nhttps://example.com/other.png\r\n";
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://example.com/photo.webp");
    });

    it("text/x-moz-url (Firefox固有形式: URL + 改行 + タイトル) から抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/x-moz-url") {
            return "https://firefox.example.com/sketch.png\nSketch Title";
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://firefox.example.com/sketch.png");
    });

    it("URL キー（Chromium互換）から抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "URL") {
            return "https://chromium.example.com/pic.jpeg";
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://chromium.example.com/pic.jpeg");
    });

    it("text/plain 内の URL から抽出できること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/plain") {
            return "Check this image: https://plain.example.com/view.jpg in my post";
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBe("https://plain.example.com/view.jpg");
    });

    it("不正な javascript: スキームは除外されること", () => {
      const dt = {
        getData: (format: string) => {
          if (format === "text/html") {
            return '<img src="javascript:alert(1)" />';
          }
          return "";
        },
      } as unknown as DataTransfer;

      expect(extractSourceUrl(dt)).toBeUndefined();
    });
  });

  describe("extractWebDropImageData", () => {
    it("nullが渡された場合はnullを返すこと", async () => {
      const res = await extractWebDropImageData(null);
      expect(res).toBeNull();
    });

    it("【Chrome挙動】files に仮想画像ファイルがあり、text/html に img タグがある場合、imageData と sourceUrl の両方が正しく取得できること", async () => {
      const dummyFile = new Blob(["dummy-png-content"], { type: "image/png" });
      Object.defineProperty(dummyFile, "name", { value: "download.png" });

      // Chrome では files にファイルが生成され、text/uri-list は空、text/html に img src が入る
      const mockDataTransfer = {
        files: [dummyFile],
        getData: (format: string) => {
          if (format === "text/html") {
            return '<meta charset="utf-8"><a href="https://example.com/article/1"><img src="https://images.unsplash.com/photo-1234.jpg?w=1080" alt="Unsplash Photo" /></a>';
          }
          if (format === "text/plain") return "Unsplash Photo";
          return "";
        },
      } as unknown as DataTransfer;

      const res = await extractWebDropImageData(mockDataTransfer);
      expect(res).not.toBeNull();
      expect(res?.imageData).toMatch(/^data:image\/png;base64,/);
      expect(res?.extension).toBe("png");
      expect(res?.imageUrl).toBe("https://images.unsplash.com/photo-1234.jpg?w=1080");
      expect(res?.sourceUrl).toBe("https://example.com/article/1");
    });

    it("【Firefox挙動】files がなく、text/uri-list または text/html のみの場合でも imageUrl / sourceUrl と extension を取得できること", async () => {
      const mockDataTransfer = {
        files: [],
        getData: (format: string) => {
          if (format === "text/uri-list") return "https://example.com/photos/cat.webp\r\n";
          return "";
        },
      } as unknown as DataTransfer;

      const res = await extractWebDropImageData(mockDataTransfer);
      expect(res).not.toBeNull();
      expect(res?.imageUrl).toBe("https://example.com/photos/cat.webp");
      expect(res?.sourceUrl).toBe("https://example.com/photos/cat.webp");
      expect(res?.extension).toBe("webp");
      expect(res?.imageData).toBeUndefined();
    });

    it("HTML形式から data:image/png;base64,... インライン画像を抽出できること", async () => {
      const base64Data = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const mockDataTransfer = {
        files: [],
        getData: (format: string) => {
          if (format === "text/html") return `<img src="${base64Data}" />`;
          return "";
        },
      } as unknown as DataTransfer;

      const res = await extractWebDropImageData(mockDataTransfer);
      expect(res).not.toBeNull();
      expect(res?.imageData).toBe(base64Data);
      expect(res?.extension).toBe("png");
    });

    it("画像に関係のないテキストの場合はnullを返すこと", async () => {
      const mockDataTransfer = {
        files: [],
        getData: () => "単なるテキスト情報です",
      } as unknown as DataTransfer;

      const res = await extractWebDropImageData(mockDataTransfer);
      expect(res).toBeNull();
    });
  });

  describe("extractDroppedDirectoryInfo", () => {
    it("itemsが空または非ディレクトリの場合はnullを返すこと", async () => {
      const mockDataTransfer = {
        items: [],
      } as unknown as DataTransfer;

      const res = await extractDroppedDirectoryInfo(mockDataTransfer);
      expect(res).toBeNull();
    });

    it("ディレクトリEntryが存在する場合にfolderNameとchildNamesを取得できること", async () => {
      const mockEntries = [
        { name: "img1.png", isFile: true, isDirectory: false },
        { name: "subfolder", isFile: false, isDirectory: true },
      ];

      const mockReader = {
        readEntries: (success: (entries: unknown[]) => void) => {
          if (!mockReader._called) {
            mockReader._called = true;
            success(mockEntries);
          } else {
            success([]);
          }
        },
        _called: false,
      };

      const mockDirEntry = {
        name: "MyFavorites",
        isDirectory: true,
        createReader: () => mockReader,
      };

      const mockItem = {
        webkitGetAsEntry: () => mockDirEntry,
      };

      const mockDataTransfer = {
        items: [mockItem],
      } as unknown as DataTransfer;

      const res = await extractDroppedDirectoryInfo(mockDataTransfer);
      expect(res).not.toBeNull();
      expect(res?.folderName).toBe("MyFavorites");
      expect(res?.childNames).toEqual(["img1.png", "subfolder"]);
    });
  });

  describe("extractDroppedDirectoriesInfo", () => {
    it("複数フォルダと通常ファイルが混在する場合、すべてのフォルダのみ抽出できること", async () => {
      const createDirItem = (name: string, children: string[]) => {
        let called = false;
        return {
          webkitGetAsEntry: () => ({
            name,
            isDirectory: true,
            createReader: () => ({
              readEntries: (success: (entries: unknown[]) => void) => {
                if (!called) {
                  called = true;
                  success(children.map((c) => ({ name: c })));
                } else {
                  success([]);
                }
              },
            }),
          }),
        };
      };

      const fileItem = {
        webkitGetAsEntry: () => ({
          name: "single.png",
          isDirectory: false,
        }),
      };

      const mockDataTransfer = {
        items: [
          fileItem,
          createDirItem("FolderA", ["a1.jpg"]),
          createDirItem("FolderB", ["b1.png", "b2.png"]),
        ],
        files: [],
      } as unknown as DataTransfer;

      const dirs = await extractDroppedDirectoriesInfo(mockDataTransfer);
      expect(dirs).toEqual([
        { folderName: "FolderA", childNames: ["a1.jpg"] },
        { folderName: "FolderB", childNames: ["b1.png", "b2.png"] },
      ]);
    });

    it("webkitGetAsEntryが無効な場合でもfiles内のディレクトリ候補からフォールバック抽出できること", async () => {
      const mockDataTransfer = {
        items: [{ webkitGetAsEntry: () => null }],
        files: [
          { name: "RefPhotos", type: "", size: 0 },
          { name: "photo.png", type: "image/png", size: 1234 },
          { name: "empty.jpg", type: "", size: 0 },
        ],
      } as unknown as DataTransfer;

      const dirs = await extractDroppedDirectoriesInfo(mockDataTransfer);
      expect(dirs).toEqual([{ folderName: "RefPhotos", childNames: [] }]);
    });

    it("直下ファイルがある場合およびサブフォルダ内ファイルのみの場合で probeRelativePath を設定できること", async () => {
      const createReaderMock = (entries: unknown[]) => {
        let called = false;
        return {
          readEntries: (success: (items: unknown[]) => void) => {
            if (!called) {
              called = true;
              success(entries);
            } else {
              success([]);
            }
          },
        };
      };

      const directCreateReaderSpy = vi.fn(() =>
        createReaderMock([
          { name: "sub", isFile: false, isDirectory: true },
          { name: "first.png", isFile: true, isDirectory: false },
          { name: "second.jpg", isFile: true, isDirectory: false },
        ])
      );

      const nestedProbeFile = new File(["jpg"], "photo.jpg", { type: "image/jpeg" });
      const nestedCreateReaderSpy = vi.fn(() =>
        createReaderMock([
          {
            name: "sub",
            isFile: false,
            isDirectory: true,
            createReader: () =>
              createReaderMock([
                {
                  name: "photo.jpg",
                  isFile: true,
                  isDirectory: false,
                  file: (cb: (f: File) => void) => cb(nestedProbeFile),
                },
              ]),
          },
        ])
      );

      let clearedAfterSync = false;
      const dt = {
        get items() {
          return clearedAfterSync
            ? []
            : [
                {
                  webkitGetAsEntry: () => ({
                    name: "DirectDir",
                    isDirectory: true,
                    createReader: directCreateReaderSpy,
                  }),
                },
                {
                  webkitGetAsEntry: () => ({
                    name: "NestedDir",
                    isDirectory: true,
                    createReader: nestedCreateReaderSpy,
                  }),
                },
              ];
        },
        get files() {
          return [];
        },
      } as unknown as DataTransfer;

      const snapshot = captureDroppedDirectorySnapshot(dt);
      // 同期フレーム終了後に DataTransfer が空になっても、後から安全に抽出できること
      clearedAfterSync = true;

      const dirs = await extractDroppedDirectoriesInfoFromSnapshot(snapshot);
      expect(dirs).toEqual([
        {
          folderName: "DirectDir",
          childNames: ["sub", "first.png", "second.jpg"],
          probeRelativePath: "first.png",
        },
        {
          folderName: "NestedDir",
          childNames: ["sub"],
          probeRelativePath: "sub/photo.jpg",
        },
      ]);
      // ルートフォルダの createReader() は各1回のみ呼ばれ再利用されること
      expect(directCreateReaderSpy).toHaveBeenCalledTimes(1);
      expect(nestedCreateReaderSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("findFirstProbeFileInDirectory", () => {
    /**
     * テスト用のモック FileSystemEntry ツリーを構築するヘルパー
     */
    const createMockFileEntry = (name: string, fileObj: File): FileSystemFileEntry =>
      ({
        name,
        isFile: true,
        isDirectory: false,
        file: (success: (f: File) => void) => success(fileObj),
      } as unknown as FileSystemFileEntry);

    const createMockDirEntry = (
      name: string,
      children: FileSystemEntry[]
    ): FileSystemDirectoryEntry =>
      ({
        name,
        isFile: false,
        isDirectory: true,
        createReader: () => {
          let readOnce = false;
          return {
            readEntries: (success: (entries: FileSystemEntry[]) => void) => {
              if (!readOnce) {
                readOnce = true;
                success(children);
              } else {
                success([]);
              }
            },
          };
        },
      } as unknown as FileSystemDirectoryEntry);

    it("直下にファイルがある場合は parentLevels = 1 と relativePath を即座に返すこと", async () => {
      const directFile = new File(["img"], "cover.png", { type: "image/png" });
      const deepFile = new File(["deep"], "deep.png", { type: "image/png" });
      const rootDir = createMockDirEntry("Root", [
        createMockDirEntry("Sub", [createMockFileEntry("deep.png", deepFile)]),
        createMockFileEntry("cover.png", directFile),
      ]);

      const result = await findFirstProbeFileInDirectory(rootDir);
      expect(result).not.toBeNull();
      expect(result?.file).toBe(directFile);
      expect(result?.parentLevels).toBe(1);
      expect(result?.relativePath).toBe("cover.png");
    });

    it("直下になく 2階層下にある場合は parentLevels = 2 と relativePath を返すこと", async () => {
      const nestedFile = new File(["jpg"], "photo.jpg", { type: "image/jpeg" });
      const rootDir = createMockDirEntry("Root", [
        createMockDirEntry("EmptySub", []),
        createMockDirEntry("sub", [createMockFileEntry("photo.jpg", nestedFile)]),
      ]);

      const result = await findFirstProbeFileInDirectory(rootDir);
      expect(result).not.toBeNull();
      expect(result?.file).toBe(nestedFile);
      expect(result?.parentLevels).toBe(2);
      expect(result?.relativePath).toBe("sub/photo.jpg");
    });

    it("maxDepth を超える階層にしかファイルがない場合は null を返すこと", async () => {
      const tooDeepFile = new File(["deep"], "deep.jpg", { type: "image/jpeg" });
      const rootDir = createMockDirEntry("Root", [
        createMockDirEntry("L1", [
          createMockDirEntry("L2", [
            createMockDirEntry("L3", [
              createMockDirEntry("L4", [createMockFileEntry("deep.jpg", tooDeepFile)]),
            ]),
          ]),
        ]),
      ]);

      const result = await findFirstProbeFileInDirectory(rootDir, 4);
      expect(result).toBeNull();
    });
  });

  describe("resolveDroppedLocalPaths", () => {
    const mockedListen = vi.mocked(listen);

    beforeEach(() => {
      vi.clearAllMocks();
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("null またはローカル項目がない場合は null を返すこと", async () => {
      expect(await resolveDroppedLocalPaths(null)).toBeNull();

      const emptyDt = {
        files: [],
        items: [],
        getData: () => "",
      } as unknown as DataTransfer;
      expect(await resolveDroppedLocalPaths(emptyDt)).toBeNull();
    });

    it("Web URL（http/https）を含むドロップ時は Web画像処理に委譲するため null を返すこと", async () => {
      const postMessageMock = vi.fn();
      vi.stubGlobal("window", {
        chrome: {
          webview: {
            postMessageWithAdditionalObjects: postMessageMock,
          },
        },
      });

      const webFile = new File(["web"], "photo.jpg", { type: "image/jpeg" });
      const dt = {
        files: [webFile],
        items: [
          {
            kind: "file",
            getAsFile: () => webFile,
            webkitGetAsEntry: () => ({ name: "photo.jpg", isFile: true, isDirectory: false }),
          },
        ],
        getData: (format: string) => {
          if (format === "text/html") {
            return '<img src="https://cdn.example.com/photo.jpg" />';
          }
          if (format === "text/uri-list") {
            return "https://cdn.example.com/photo.jpg\r\n";
          }
          return "";
        },
      } as unknown as DataTransfer;

      const res = await resolveDroppedLocalPaths(dt);
      expect(res).toBeNull();
      expect(postMessageMock).not.toHaveBeenCalled();
      expect(mockedListen).not.toHaveBeenCalled();
    });

    it("第1段階: File.path が存在する場合は webkitGetAsEntry の isDirectory と合わせて即座に返すこと", async () => {
      const fileWithPath = Object.assign(new File(["a"], "art.clip", { type: "" }), {
        path: "D:\\Works\\art.clip",
      });
      const dirWithPath = Object.assign(new File([], "Refs", { type: "" }), {
        path: "D:\\Refs",
      });

      const dt = {
        files: [fileWithPath, dirWithPath],
        items: [
          {
            kind: "file",
            getAsFile: () => fileWithPath,
            webkitGetAsEntry: () => ({ name: "art.clip", isFile: true, isDirectory: false }),
          },
          {
            kind: "file",
            getAsFile: () => dirWithPath,
            webkitGetAsEntry: () => ({ name: "Refs", isFile: false, isDirectory: true }),
          },
        ],
        getData: () => "",
      } as unknown as DataTransfer;

      const res = await resolveDroppedLocalPaths(dt);
      expect(res).toEqual([
        { path: "D:\\Works\\art.clip", isDirectory: false },
        { path: "D:\\Refs", isDirectory: true },
      ]);
      expect(mockedListen).not.toHaveBeenCalled();
    });

    it("WebView2 ブリッジが存在しない環境では null を返すこと", async () => {
      vi.stubGlobal("window", {});
      const localFile = new File(["data"], "sketch.png", { type: "image/png" });
      const dt = {
        files: [localFile],
        items: [
          {
            kind: "file",
            getAsFile: () => localFile,
            webkitGetAsEntry: () => ({ name: "sketch.png", isFile: true, isDirectory: false }),
          },
        ],
        getData: () => "",
      } as unknown as DataTransfer;

      expect(await resolveDroppedLocalPaths(dt)).toBeNull();
    });

    it("postMessageWithAdditionalObjects 経由でファイル・直下フォルダ・2階層下フォルダの構築と応答処理ができること", async () => {
      const clipFile = new File(["clip"], "illust.clip", { type: "" });
      const folder1Raw = new File([], "DirectFolder", { type: "" });
      const folder1Probe = new File(["p1"], "img1.png", { type: "image/png" });
      const folder2Raw = new File([], "NestedFolder", { type: "" });
      const folder2Probe = new File(["p2"], "img2.webp", { type: "image/webp" });

      const makeDirEntry = (name: string, children: FileSystemEntry[]) =>
        ({
          name,
          isFile: false,
          isDirectory: true,
          createReader: () => {
            let called = false;
            return {
              readEntries: (cb: (entries: FileSystemEntry[]) => void) => {
                if (!called) {
                  called = true;
                  cb(children);
                } else {
                  cb([]);
                }
              },
            };
          },
        } as unknown as FileSystemDirectoryEntry);

      const makeFileEntry = (name: string, file: File) =>
        ({
          name,
          isFile: true,
          isDirectory: false,
          file: (cb: (f: File) => void) => cb(file),
        } as unknown as FileSystemFileEntry);

      const unlistenSpy = vi.fn();
      let capturedCallback: ((event: { payload: unknown }) => void) | undefined;
      mockedListen.mockImplementation(async (eventName, cb) => {
        expect(eventName).toBe("imv://drop-paths-resolved");
        capturedCallback = cb as (event: { payload: unknown }) => void;
        return unlistenSpy;
      });

      const webviewObj = {
        postMessageWithAdditionalObjects: vi.fn(function (
          this: unknown,
          rawMessage: string,
          objects: unknown[]
        ) {
          // wry v0.57 互換のため第1引数は JSON 文字列で送信され、this が webviewObj に束縛されていること
          expect(this).toBe(webviewObj);
          expect(typeof rawMessage).toBe("string");
          const message = JSON.parse(rawMessage) as {
            kind: string;
            requestId: string;
            entries: unknown[];
          };
          expect(message.kind).toBe("imv_resolve_drop_paths");
          expect(typeof message.requestId).toBe("string");
          expect(objects).toHaveLength(5);

          // 別 requestId のノイズイベントは無視されること
          capturedCallback?.({
            payload: {
              requestId: "unrelated-request-id",
              resolvedItems: [{ itemIndex: 0, path: "Z:\\wrong.png", isDirectory: false }],
            },
          });
          expect(unlistenSpy).not.toHaveBeenCalled();

          // 正規の requestId で応答を返す
          capturedCallback?.({
            payload: {
              requestId: message.requestId,
              resolvedItems: [
                { itemIndex: 0, path: "D:\\Works\\illust.clip", isDirectory: false },
                { itemIndex: 1, path: "D:\\Photos\\DirectFolder", isDirectory: true },
                { itemIndex: 2, path: "E:\\Archive\\NestedFolder", isDirectory: true },
              ],
            },
          });
        }),
      };

      vi.stubGlobal("window", {
        chrome: {
          webview: webviewObj,
        },
      });

      // DataTransfer が最初の await 後に消去されても同期確保したスナップショットで完結できるか検証
      let clearedAfterSync = false;
      const dt = {
        get files() {
          return clearedAfterSync ? [] : [clipFile, folder1Raw, folder2Raw];
        },
        get items() {
          return clearedAfterSync
            ? []
            : [
                {
                  kind: "file",
                  getAsFile: () => clipFile,
                  webkitGetAsEntry: () => ({
                    name: "illust.clip",
                    isFile: true,
                    isDirectory: false,
                  }),
                },
                {
                  kind: "file",
                  getAsFile: () => folder1Raw,
                  webkitGetAsEntry: () =>
                    makeDirEntry("DirectFolder", [makeFileEntry("img1.png", folder1Probe)]),
                },
                {
                  kind: "file",
                  getAsFile: () => folder2Raw,
                  webkitGetAsEntry: () =>
                    makeDirEntry("NestedFolder", [
                      makeDirEntry("Sub", [makeFileEntry("img2.webp", folder2Probe)]),
                    ]),
                },
              ];
        },
        getData: () => "",
      } as unknown as DataTransfer;

      const promise = resolveDroppedLocalPaths(dt);
      // 関数呼び出し直後（最初の await で中断した時点）に DataTransfer を空にする
      clearedAfterSync = true;

      const result = await promise;
      expect(result).toEqual([
        { path: "D:\\Works\\illust.clip", isDirectory: false },
        { path: "D:\\Photos\\DirectFolder", isDirectory: true },
        { path: "E:\\Archive\\NestedFolder", isDirectory: true },
      ]);
      expect(unlistenSpy).toHaveBeenCalledTimes(1);

      const [sentRawMessage, sentObjects] = webviewObj.postMessageWithAdditionalObjects.mock.calls[0];
      expect(typeof sentRawMessage).toBe("string");
      const sentMessage = JSON.parse(sentRawMessage) as {
        kind: string;
        requestId: string;
        entries: unknown[];
      };
      expect(sentObjects).toEqual([clipFile, folder1Raw, folder1Probe, folder2Raw, folder2Probe]);
      expect(sentMessage.entries).toEqual([
        { itemIndex: 0, isDirectory: false, objectIndex: 0, parentLevels: 0 },
        { itemIndex: 1, isDirectory: true, objectIndex: 1, parentLevels: 0 },
        { itemIndex: 1, isDirectory: true, objectIndex: 2, parentLevels: 1 },
        { itemIndex: 2, isDirectory: true, objectIndex: 3, parentLevels: 0 },
        { itemIndex: 2, isDirectory: true, objectIndex: 4, parentLevels: 2 },
      ]);
    });

    it("parentLevels > 0 のプローブ File を含む送信で例外が発生した場合、parentLevels === 0 のみに絞って再試行し解決できること", async () => {
      const folderRaw = new File([], "RefFolder", { type: "" });
      const folderProbe = new File(["probe"], "probe.png", { type: "image/png" });
      const directFile = new File(["clip"], "direct.clip", { type: "" });

      const makeDirEntry = (name: string, children: FileSystemEntry[]) =>
        ({
          name,
          isFile: false,
          isDirectory: true,
          createReader: () => {
            let called = false;
            return {
              readEntries: (cb: (entries: FileSystemEntry[]) => void) => {
                if (!called) {
                  called = true;
                  cb(children);
                } else {
                  cb([]);
                }
              },
            };
          },
        } as unknown as FileSystemDirectoryEntry);

      const makeFileEntry = (name: string, file: File) =>
        ({
          name,
          isFile: true,
          isDirectory: false,
          file: (cb: (f: File) => void) => cb(file),
        } as unknown as FileSystemFileEntry);

      const unlistenSpy = vi.fn();
      let capturedCallback: ((event: { payload: unknown }) => void) | undefined;
      mockedListen.mockImplementation(async (_eventName, cb) => {
        capturedCallback = cb as (event: { payload: unknown }) => void;
        return unlistenSpy;
      });

      let callCount = 0;
      const webviewObj = {
        postMessageWithAdditionalObjects: vi.fn((rawMessage: string, objects: unknown[]) => {
          callCount += 1;
          const parsed = JSON.parse(rawMessage) as {
            kind: string;
            requestId: string;
            entries: Array<{
              itemIndex: number;
              isDirectory: boolean;
              objectIndex: number;
              parentLevels: number;
            }>;
          };
          if (callCount === 1) {
            // 仮想プローブ File を含む初回送信では例外を投げる
            expect(objects).toEqual([folderRaw, folderProbe, directFile]);
            throw new Error("Virtual File cannot be converted to ICoreWebView2File");
          }

          // 再試行では parentLevels === 0 のみに絞られ objectIndex も振り直されること
          expect(objects).toEqual([folderRaw, directFile]);
          expect(parsed.entries).toEqual([
            { itemIndex: 0, isDirectory: true, objectIndex: 0, parentLevels: 0 },
            { itemIndex: 1, isDirectory: false, objectIndex: 1, parentLevels: 0 },
          ]);

          capturedCallback?.({
            payload: {
              requestId: parsed.requestId,
              resolvedItems: [
                { itemIndex: 1, path: "D:\\Works\\direct.clip", isDirectory: false },
              ],
            },
          });
        }),
      };

      vi.stubGlobal("window", {
        chrome: {
          webview: webviewObj,
        },
      });

      const dt = {
        files: [folderRaw, directFile],
        items: [
          {
            kind: "file",
            getAsFile: () => folderRaw,
            webkitGetAsEntry: () =>
              makeDirEntry("RefFolder", [makeFileEntry("probe.png", folderProbe)]),
          },
          {
            kind: "file",
            getAsFile: () => directFile,
            webkitGetAsEntry: () => ({
              name: "direct.clip",
              isFile: true,
              isDirectory: false,
            }),
          },
        ],
        getData: () => "",
      } as unknown as DataTransfer;

      const result = await resolveDroppedLocalPaths(dt);
      expect(webviewObj.postMessageWithAdditionalObjects).toHaveBeenCalledTimes(2);
      expect(unlistenSpy).toHaveBeenCalledTimes(1);
      expect(result).toEqual([{ path: "D:\\Works\\direct.clip", isDirectory: false }]);
    });

    it("600ms 以内にバックエンドからの応答がない場合はタイムアウトして unlisten() し null を返すこと", async () => {
      vi.useFakeTimers();

      const unlistenSpy = vi.fn();
      mockedListen.mockResolvedValue(unlistenSpy);

      const postMessageMock = vi.fn();
      vi.stubGlobal("window", {
        chrome: {
          webview: {
            postMessageWithAdditionalObjects: postMessageMock,
          },
        },
      });

      const localFile = new File(["data"], "sample.png", { type: "image/png" });
      const dt = {
        files: [localFile],
        items: [
          {
            kind: "file",
            getAsFile: () => localFile,
            webkitGetAsEntry: () => ({ name: "sample.png", isFile: true, isDirectory: false }),
          },
        ],
        getData: () => "",
      } as unknown as DataTransfer;

      const promise = resolveDroppedLocalPaths(dt);

      // listen 解決後のタイマー登録を進めるためマイクロタスクを消化して 600ms 進める
      await vi.advanceTimersByTimeAsync(600);

      const res = await promise;
      expect(res).toBeNull();
      expect(postMessageMock).toHaveBeenCalledTimes(1);
      expect(unlistenSpy).toHaveBeenCalledTimes(1);
    });
  });
});
