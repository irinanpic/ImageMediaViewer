import { useEffect, useRef } from "react";
import { backendApi } from "../lib/ipc";
import { isTauriEnvironment } from "../lib/thumbUrl";
import type { WindowState } from "../types/generated/WindowState";

/**
 * 独立ウィンドウのサイズ・位置・最大化状態を監視し、バックエンドへ永続化するフック
 *
 * 変更理由: Tauri環境では Rust 側で正確な物理ピクセル（HiDPI 対応・最大化前の復元サイズ保護）を
 * 保存しているため、JS 側から論理ピクセルで上書き保存（HiDPI 縮小および Android 環境での誤呼出）
 * しないように抑止する。非 Tauri フォールバック環境でのみ従来どおり保存を行う。
 *
 * @return なし
 */
export function useWindowState() {
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    // Tauri環境では Rust 側の物理ピクセル保存に委譲し、論理px上書きとAndroid誤呼出を防止
    if (isTauriEnvironment()) {
      return;
    }

    // 状態を収集してバックエンドに保存する関数
    const persistWindowState = () => {
      // 最小化中や非表示中は保存しない
      if (typeof window === "undefined" || window.outerWidth <= 100 || window.outerHeight <= 100) {
        return;
      }

      // 最大化判定: 利用可能画面領域とほぼ同等かチェック
      const isMaximized =
        Math.abs(window.outerWidth - window.screen.availWidth) <= 16 &&
        Math.abs(window.outerHeight - window.screen.availHeight) <= 16;

      const state: WindowState = {
        width: Math.round(window.outerWidth),
        height: Math.round(window.outerHeight),
        x: Math.round(window.screenX),
        y: Math.round(window.screenY),
        isMaximized,
      };

      backendApi.saveWindowState(state).catch((err) => {
        console.warn("ウィンドウ状態の保存に失敗:", err);
      });
    };

    // リサイズ時のデバウンス保存ハンドラ
    const handleResize = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(persistWindowState, 350);
    };

    // 初期マウント時の保存（初期サイズを記録）
    const initialTimer = window.setTimeout(persistWindowState, 1000);

    // ウィンドウ状態の保存（アンロード時）
    // 変更理由: サーバ常駐化仕様に基づき、クライアント画面が閉じたりOSがスリープに入っても
    // サーバを勝手に終了させないよう、ウィンドウ状態の保存のみを行う
    const handleUnload = () => {
      persistWindowState();
    };

    window.addEventListener("resize", handleResize);
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);

    return () => {
      window.clearTimeout(initialTimer);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
    };
  }, []);
}
