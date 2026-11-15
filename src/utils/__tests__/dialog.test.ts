import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockConfirm, mockMessage } = vi.hoisted(() => ({
  mockConfirm: vi.fn(),
  mockMessage: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  confirm: mockConfirm,
  message: mockMessage,
}));

import { alertDialog, confirmDialog } from "../dialog";

describe("dialog utility (Tauri / ブラウザ両環境ダイアログ抽象化)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("confirmDialog", () => {
    it("非Tauri環境では window.confirm を呼び出し、その戻り値を boolean として返すこと", async () => {
      const windowConfirm = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
      vi.stubGlobal("window", { confirm: windowConfirm });

      const okResult = await confirmDialog("削除しますか？");
      expect(okResult).toBe(true);
      expect(windowConfirm).toHaveBeenNthCalledWith(1, "削除しますか？");

      const cancelResult = await confirmDialog("解除しますか？");
      expect(cancelResult).toBe(false);
      expect(windowConfirm).toHaveBeenNthCalledWith(2, "解除しますか？");
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it("window が存在しない環境では安全に false を返すこと", async () => {
      vi.stubGlobal("window", undefined);

      const result = await confirmDialog("確認");
      expect(result).toBe(false);
      expect(mockConfirm).not.toHaveBeenCalled();
    });

    it("Tauri環境では @tauri-apps/plugin-dialog の confirm() を呼び出して結果を返すこと", async () => {
      const brokenWindowConfirm = vi.fn();
      vi.stubGlobal("window", {
        __TAURI_INTERNALS__: {},
        confirm: brokenWindowConfirm,
      });

      mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      const first = await confirmDialog("フォルダを解除しますか？");
      expect(first).toBe(true);
      expect(mockConfirm).toHaveBeenNthCalledWith(1, "フォルダを解除しますか？", {
        title: "Image Media Viewer",
        kind: "warning",
      });

      const second = await confirmDialog("削除しますか？", "カスタムタイトル");
      expect(second).toBe(false);
      expect(mockConfirm).toHaveBeenNthCalledWith(2, "削除しますか？", {
        title: "カスタムタイトル",
        kind: "warning",
      });

      expect(brokenWindowConfirm).not.toHaveBeenCalled();
    });

    it("Tauri環境で plugin-dialog の confirm() が例外を送出した場合、window.confirm を呼ばず安全に false を返すこと", async () => {
      const brokenWindowConfirm = vi.fn().mockReturnValue(true);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubGlobal("window", {
        __TAURI_INTERNALS__: {},
        confirm: brokenWindowConfirm,
      });

      mockConfirm.mockRejectedValueOnce(new Error("permission denied"));

      const result = await confirmDialog("フォルダを解除しますか？");
      expect(result).toBe(false);
      expect(brokenWindowConfirm).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("alertDialog", () => {
    it("非Tauri環境では window.alert を呼び出すこと", async () => {
      const windowAlert = vi.fn();
      vi.stubGlobal("window", { alert: windowAlert });

      await alertDialog("エラーが発生しました");
      expect(windowAlert).toHaveBeenCalledWith("エラーが発生しました");
      expect(mockMessage).not.toHaveBeenCalled();
    });

    it("window が存在しない環境でも例外を送出せずに完了すること", async () => {
      vi.stubGlobal("window", undefined);

      await expect(alertDialog("通知メッセージ")).resolves.toBeUndefined();
      expect(mockMessage).not.toHaveBeenCalled();
    });

    it("Tauri環境では @tauri-apps/plugin-dialog の message() を呼び出すこと", async () => {
      const windowAlert = vi.fn();
      vi.stubGlobal("window", {
        __TAURI_INTERNALS__: {},
        alert: windowAlert,
      });
      mockMessage.mockResolvedValue(undefined);

      await alertDialog("保存に失敗しました");
      expect(mockMessage).toHaveBeenNthCalledWith(1, "保存に失敗しました", {
        title: "Image Media Viewer",
        kind: "info",
      });

      await alertDialog("完了", "通知タイトル");
      expect(mockMessage).toHaveBeenNthCalledWith(2, "完了", {
        title: "通知タイトル",
        kind: "info",
      });

      expect(windowAlert).not.toHaveBeenCalled();
    });

    it("Tauri環境で plugin-dialog の message() が例外を送出しても安全に処理し、window.alert へフォールバックしないこと", async () => {
      const windowAlert = vi.fn();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubGlobal("window", {
        __TAURI_INTERNALS__: {},
        alert: windowAlert,
      });
      mockMessage.mockRejectedValueOnce(new Error("dialog error"));

      await expect(alertDialog("エラー通知")).resolves.toBeUndefined();
      expect(windowAlert).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });
});
