import { confirm, message } from "@tauri-apps/plugin-dialog";
import { isTauriEnvironment } from "../lib/thumbUrl";

/** ネイティブダイアログの既定タイトル */
const DEFAULT_DIALOG_TITLE = "Image Media Viewer";

/**
 * 確認ダイアログ（OK / キャンセル）を表示する
 *
 * 変更理由: Tauri v2 の `tauri-plugin-dialog` 初期化スクリプトが `window.confirm` を
 * 存在しないコマンドを呼び出す非同期スタブで上書きしてしまうため、Tauri環境では
 * `@tauri-apps/plugin-dialog` の `confirm()` を直接呼び出して確実に確認操作を成立させる。
 *
 * @param messageText ダイアログに表示する本文テキスト
 * @param title ダイアログタイトル（省略時は既定のアプリ名）
 * @returns ユーザーが承認（OK）した場合は `true`、キャンセルまたはエラー時は `false`
 */
export async function confirmDialog(
  messageText: string,
  title?: string
): Promise<boolean> {
  if (isTauriEnvironment()) {
    try {
      return await confirm(messageText, {
        title: title ?? DEFAULT_DIALOG_TITLE,
        kind: "warning",
      });
    } catch (err) {
      // Tauri環境では window.confirm が壊れたスタブに置き換わっているためフォールバックしない
      console.error("確認ダイアログの表示に失敗しました:", err);
      return false;
    }
  }

  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    return Boolean(window.confirm(messageText));
  }
  return false;
}

/**
 * 通知（情報）ダイアログを表示する
 *
 * 変更理由: Tauri環境で `window.alert` を使うと WebView 既定のモーダル外観・ブロック挙動となり
 * プラットフォーム間の一貫性や非同期制御が損なわれるため、ネイティブ `message()` API に統一する。
 *
 * @param messageText ダイアログに表示するメッセージ本文
 * @param title ダイアログタイトル（省略時は既定のアプリ名）
 * @returns ダイアログが閉じられた後に解決される Promise
 */
export async function alertDialog(
  messageText: string,
  title?: string
): Promise<void> {
  if (isTauriEnvironment()) {
    try {
      await message(messageText, {
        title: title ?? DEFAULT_DIALOG_TITLE,
        kind: "info",
      });
    } catch (err) {
      console.error("通知ダイアログの表示に失敗しました:", err);
    }
    return;
  }

  if (typeof window !== "undefined" && typeof window.alert === "function") {
    window.alert(messageText);
  }
}
