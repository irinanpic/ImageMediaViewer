import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useTranslation } from "../../locales";
import { useAppStore } from "../../store";
import { useResponsiveLayout } from "../../hooks/useResponsiveLayout";

export const StatusBar: React.FC = () => {
  const { t } = useTranslation();
  const { isCompact } = useResponsiveLayout();
  const totalImages = useAppStore((state) => state.totalImages);
  const scanProgress = useAppStore((state) => state.scanProgress);
  const thumbProgress = useAppStore((state) => state.thumbProgress);
  const cellSize = useAppStore((state) => state.cellSize);
  const setCellSize = useAppStore((state) => state.setCellSize);
  const isSidebarOpen = useAppStore((state) => state.isSidebarOpen);
  const toggleSidebar = useAppStore((state) => state.toggleSidebar);
  const openLogModal = useAppStore((state) => state.openLogModal);

  const isScanning = scanProgress && scanProgress.phase !== "done";
  const failedCount = thumbProgress?.failed ?? 0;
  const doneCount = thumbProgress?.done ?? 0;
  const totalCount = thumbProgress?.total ?? 0;
  const processedCount = doneCount + failedCount;

  // 生成完了・生成中判定（失敗数も含めて全体の完了を判定）
  const isGeneratingThumbs =
    thumbProgress && totalCount > 0 && processedCount < totalCount;
  const isAllThumbsProcessed =
    thumbProgress && totalCount > 0 && processedCount >= totalCount;

  return (
    <footer
      className="min-h-8 bg-surface border-t border-border px-3 flex items-center justify-between text-xs text-textSecondary select-none z-10 shrink-0"
      style={{
        paddingBottom: "max(0.25rem, var(--sab))",
        paddingLeft: "calc(0.75rem + var(--sal))",
        paddingRight: "calc(0.75rem + var(--sar))",
      }}
    >
      <div className={`flex items-center ${isCompact ? "gap-2" : "gap-3"} min-w-0 flex-1 overflow-hidden`}>
        <button
          onClick={toggleSidebar}
          className="p-1 hover:text-textPrimary transition shrink-0"
          title={isSidebarOpen ? t("statusBar.sidebarClose") : t("statusBar.sidebarOpen")}
        >
          {isSidebarOpen ? (
            <PanelLeftClose className="w-4 h-4" />
          ) : (
            <PanelLeftOpen className="w-4 h-4" />
          )}
        </button>

        <span className="truncate">{t("statusBar.totalImages", { count: totalImages.toLocaleString() })}</span>

        {/* 走査中ステータス */}
        {isScanning && (
          <div className="flex items-center gap-1.5 text-accent animate-pulse min-w-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span className="truncate">
              {scanProgress.phase === "walking"
                ? t("statusBar.scanningWalking")
                : t("statusBar.scanningProcessed", {
                    processed: scanProgress.processed,
                    discovered: scanProgress.discovered,
                  })}
            </span>
          </div>
        )}

        {/* サムネイル生成ステータス */}
        {isGeneratingThumbs ? (
          <div className="flex items-center gap-1.5 text-emerald-400 font-medium min-w-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span className="truncate">
              {isCompact
                ? `${Math.round((processedCount / totalCount) * 100)}%`
                : t("statusBar.generatingThumbs", {
                    done: doneCount.toLocaleString(),
                    total: totalCount.toLocaleString(),
                    failed:
                      failedCount > 0
                        ? t("statusBar.generatingFailedSuffix", { count: failedCount })
                        : "",
                    percent: Math.round((processedCount / totalCount) * 100),
                  })}
            </span>
          </div>
        ) : isAllThumbsProcessed && !isScanning ? (
          failedCount > 0 ? (
            <button
              onClick={openLogModal}
              className="flex items-center gap-1.5 text-amber-400 hover:text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 px-2 py-0.5 rounded transition text-[11px] min-w-0 max-w-full"
              title={t("statusBar.thumbsCompletedWithFailedTooltip")}
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span className="truncate">
                {isCompact
                  ? `${doneCount.toLocaleString()} (${failedCount})`
                  : t("statusBar.thumbsCompletedWithFailed", {
                      done: doneCount.toLocaleString(),
                      failed: failedCount,
                    })}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-1 text-emerald-500/80 text-[11px] min-w-0">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {isCompact
                  ? t("common.done")
                  : t("statusBar.thumbsCompletedAll", { done: doneCount.toLocaleString() })}
              </span>
            </div>
          )
        ) : null}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {/* ログ・診断確認ボタン */}
        <button
          onClick={openLogModal}
          className="flex items-center gap-1 py-1 px-2 rounded hover:bg-surfaceLight transition text-textSecondary hover:text-textPrimary text-[11px] shrink-0"
          title={t("statusBar.logsTooltip")}
        >
          <FileText className="w-3.5 h-3.5" />
          <span>{t("statusBar.logsBtn")}</span>
          {failedCount > 0 && (
            <span className="px-1.5 py-0.5 text-[10px] bg-amber-500/20 text-amber-400 rounded-full font-bold">
              {failedCount}
            </span>
          )}
        </button>

        {isCompact ? (
          <div className="flex items-center gap-0.5 bg-surfaceLight/60 px-1.5 py-0.5 rounded-md border border-border/40 shrink-0">
            <button
              onClick={() => setCellSize(Math.max(64, cellSize - 24))}
              className="p-1 hover:text-textPrimary text-textSecondary transition active:scale-90"
              title={t("statusBar.zoomOutTooltip")}
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="text-[10px] font-mono tabular-nums text-textPrimary px-1">{cellSize}px</span>
            <button
              onClick={() => setCellSize(Math.min(240, cellSize + 24))}
              className="p-1 hover:text-textPrimary text-textSecondary transition active:scale-90"
              title={t("statusBar.zoomInTooltip")}
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <>
            <div className="h-3.5 w-px bg-border" />

            {/* サムネイルサイズスライダー（大画面デスクトップ表示時に表示） */}
            <div
              className="flex items-center gap-1.5 py-0.5 px-2 rounded hover:bg-surfaceLight/50 transition cursor-pointer shrink-0"
              onWheel={(e) => {
                e.preventDefault();
                e.stopPropagation();
                const delta = e.deltaY < 0 ? 10 : -10;
                setCellSize(Math.max(80, Math.min(320, cellSize + delta)));
              }}
              title={t("statusBar.zoomSliderTooltip")}
            >
              <button
                onClick={() => setCellSize(Math.max(80, cellSize - 20))}
                className="p-1 hover:text-textPrimary text-textSecondary transition"
                title={t("statusBar.zoomOutTooltip")}
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <input
                type="range"
                min="80"
                max="320"
                step="10"
                value={cellSize}
                onChange={(e) => setCellSize(Number(e.target.value))}
                className="w-24 h-1.5 bg-surfaceLight rounded-lg appearance-none cursor-pointer accent-accent"
              />
              <button
                onClick={() => setCellSize(Math.min(320, cellSize + 20))}
                className="p-1 hover:text-textPrimary text-textSecondary transition"
                title={t("statusBar.zoomInTooltip")}
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
              <span className="w-10 text-right tabular-nums font-mono text-[11px]">{cellSize}px</span>
            </div>
          </>
        )}
      </div>
    </footer>
  );
};
