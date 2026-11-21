import React from "react";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { StatusBar } from "./components/StatusBar/StatusBar";
import { TimelineToolbar } from "./components/TimelineGrid/TimelineToolbar";
import { VirtualTimeline } from "./components/TimelineGrid/VirtualTimeline";
import { ImageViewerModal } from "./components/Viewer/ImageViewerModal";
import { MoodboardCanvas } from "./components/Moodboard/MoodboardCanvas";
import { AddToBoardModal } from "./components/Moodboard/AddToBoardModal";
import { TagEditModal } from "./components/Common/TagEditModal";
import { LogViewerModal } from "./components/Common/LogViewerModal";
import { ContextMenu } from "./components/ContextMenu/ContextMenu";
import { ContextMenuSettingsModal } from "./components/ContextMenu/ContextMenuSettingsModal";
import { useBackendEvents } from "./hooks/useBackendEvents";
import { useWindowState } from "./hooks/useWindowState";
import { useBackNavigation } from "./hooks/useBackNavigation";
import { useAppStore } from "./store";

export const App: React.FC = () => {
  // バックエンドイベント購読の有効化
  useBackendEvents();
  // ウィンドウ状態（サイズ・位置・最大化）の自動保存
  useWindowState();
  // Android戻るボタン・スワイプジェスチャーの階層的ハンドリング
  useBackNavigation();

  const currentView = useAppStore((state) => state.currentView);
  const loadAppSettings = useAppStore((state) => state.loadAppSettings);

  // 起動時にアプリケーション設定（プラグイン・カスタムメニュー等）をロード
  React.useEffect(() => {
    loadAppSettings();
  }, [loadAppSettings]);

  return (
    <div
      onContextMenu={(e) => {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (["INPUT", "TEXTAREA"].includes(target.tagName) || target.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
      }}
      className="flex flex-col h-screen !h-[100dvh] w-screen overflow-hidden bg-background text-textPrimary"
    >
      {/* メインレイアウト（サイドバー + タイムラインまたはムードボードキャンバス） */}
      <div className="flex flex-1 overflow-hidden relative">
        <Sidebar />
        <div className="flex flex-col flex-1 overflow-hidden relative">
          {/* タイムライン画面（ボード表示中もDOMとスクロール位置を保持） */}
          <div className={`flex flex-col flex-1 overflow-hidden relative ${currentView === "timeline" ? "" : "hidden"}`}>
            <TimelineToolbar />
            <VirtualTimeline />
          </div>

          {/* ムードボードキャンバス */}
          {currentView === "board" && <MoodboardCanvas />}
        </div>
      </div>

      {/* 下部ステータスバー */}
      <StatusBar />

      {/* 単一画像詳細・全画面ビューアモーダル */}
      <ImageViewerModal />

      {/* ムードボード追加ダイアログ */}
      <AddToBoardModal />

      {/* タグ編集・新規作成モーダル */}
      <TagEditModal />

      {/* システムログ & エラー診断モーダル */}
      <LogViewerModal />

      {/* フローティング右クリックコンテキストメニュー */}
      <ContextMenu />

      {/* カスタムコンテキストメニュー設定モーダル */}
      <ContextMenuSettingsModal />
    </div>
  );
};

export default App;
