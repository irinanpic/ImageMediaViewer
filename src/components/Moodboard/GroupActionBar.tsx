import React, { useEffect, useState } from "react";
import {
  Check,
  ChevronsDown,
  ChevronsUp,
  FolderPlus,
  Layers,
  Lock,
  Pencil,
  Send,
  Trash2,
  Ungroup,
  Unlock,
  X,
} from "lucide-react";
import { useTranslation } from "../../locales";
import type { BoardGroup } from "../../types/board";
import {
  getGroupColorStyle,
  GROUP_COLOR_LIST,
  type GroupColorKey,
} from "../../utils/moodboardGroup";

/**
 * 複数選択・グループ操作用フローティングアクションバーの Props 定義
 *
 * 変更理由: 2枚以上の複数選択時の「グループ化・一括削除・選択解除」UIと、
 * グループ枠選択時の「グループ名編集・低彩度カラー変更・ロック・前面/背面移動・グループ解除」UIを
 * 専用コンポーネントへ切り出し、MoodboardCanvas の肥大化を抑止するため。
 */
export interface GroupActionBarProps {
  /** コンパクト（モバイル）レイアウトかどうか */
  isCompact: boolean;
  /** 現在複数選択中のアイテムID一覧 */
  selectedItemIds: number[];
  /** 選択アイテムの中にロック解除された（削除可能な）ものが1件以上含まれるか */
  hasUnlockedSelectedItem: boolean;
  /** 現在選択中のグループ情報（未選択時は null） */
  selectedGroup: BoardGroup | null;
  /** 選択中グループの所属メンバー数 */
  selectedGroupMemberCount: number;
  /** 選択中アイテムをグループ化するコールバック */
  onGroupSelected: () => void;
  /** 選択中アイテムを一括削除するコールバック */
  onDeleteSelected: () => void;
  /** 複数選択をすべて解除するコールバック */
  onClearSelection: () => void;
  /** グループ名を更新するコールバック */
  onRenameGroup: (groupId: number, name: string) => void;
  /** グループカラーを更新するコールバック */
  onChangeGroupColor: (groupId: number, color: GroupColorKey) => void;
  /** グループのロック状態を切り替えるコールバック */
  onToggleGroupLock: (groupId: number) => void;
  /** グループを最前面へ移動するコールバック */
  onBringGroupToFront: (groupId: number) => void;
  /** グループを最背面へ移動するコールバック */
  onSendGroupToBack: (groupId: number) => void;
  /** グループを解除するコールバック */
  onUngroup: (groupId: number) => void;
  /** エクスポート処理実行中かどうか */
  isExporting?: boolean;
  /** グループ用「アプリに送る」メニューが開いているかどうか */
  isGroupSendMenuOpen?: boolean;
  /** グループ用「アプリに送る」メニュー開閉トグルコールバック */
  onToggleGroupSendMenu?: () => void;
  /** 複数選択用「アプリに送る」メニューが開いているかどうか */
  isSelectionSendMenuOpen?: boolean;
  /** 複数選択用「アプリに送る」メニュー開閉トグルコールバック */
  onToggleSelectionSendMenu?: () => void;
  /** 外部（グループ右クリックメニュー等）からインライングループ名編集を開始するためのトリガーカウンター */
  renameTriggerTick?: number;
}

/**
 * 複数選択時およびグループ枠選択時に画面下部へ表示する専用アクションバー
 *
 * 変更理由: Rules of Hooks 準拠のためすべてのフックを早期 return より前に配置し、
 * グループ名インライン編集や低彩度6色カラー切替などを安全に提供する。
 *
 * @param props {@link GroupActionBarProps}
 * @return 表示対象がない場合は `null`、対象がある場合はフローティングアクションバー
 */
export const GroupActionBar: React.FC<GroupActionBarProps> = ({
  isCompact,
  selectedItemIds,
  hasUnlockedSelectedItem,
  selectedGroup,
  selectedGroupMemberCount,
  onGroupSelected,
  onDeleteSelected,
  onClearSelection,
  onRenameGroup,
  onChangeGroupColor,
  onToggleGroupLock,
  onBringGroupToFront,
  onSendGroupToBack,
  onUngroup,
  isExporting = false,
  isGroupSendMenuOpen = false,
  onToggleGroupSendMenu,
  isSelectionSendMenuOpen = false,
  onToggleSelectionSendMenu,
  renameTriggerTick,
}) => {
  const { t } = useTranslation();
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameInput, setNameInput] = useState("");

  useEffect(() => {
    setIsEditingName(false);
    setNameInput(selectedGroup?.name ?? "");
  }, [selectedGroup?.id, selectedGroup?.name]);

  useEffect(() => {
    if (renameTriggerTick && selectedGroup) {
      setNameInput(selectedGroup.name);
      setIsEditingName(true);
    }
  }, [renameTriggerTick, selectedGroup]);

  // グループ未選択かつ2枚未満選択時は表示しない（全フック評価後に早期リターン）
  if (!selectedGroup && selectedItemIds.length < 2) {
    return null;
  }

  const barClassName = `absolute z-50 flex items-center bg-surface/95 backdrop-blur-md rounded-xl border border-border/60 shadow-2xl max-w-[calc(100vw-1rem-var(--sal)-var(--sar))] overflow-x-auto ${
    isCompact ? "gap-1.5 px-2.5 py-1.5" : "gap-3 px-4 py-2"
  }`;

  const barStyle: React.CSSProperties = {
    bottom: "calc(1.5rem + var(--sab))",
    left: "50%",
    transform: "translateX(-50%)",
    touchAction: "pan-x",
  };

  // 1. グループ枠選択時アクションバー
  if (selectedGroup) {
    const activeColor = getGroupColorStyle(selectedGroup.color);

    const commitRename = () => {
      setIsEditingName(false);
      const trimmed = nameInput.trim();
      if (trimmed && trimmed !== selectedGroup.name) {
        onRenameGroup(selectedGroup.id, trimmed);
      } else {
        setNameInput(selectedGroup.name);
      }
    };

    const cancelRename = () => {
      setIsEditingName(false);
      setNameInput(selectedGroup.name);
    };

    return (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className={barClassName}
        style={barStyle}
      >
        {/* グループ名インライン編集 */}
        <div className="shrink-0 flex items-center gap-1.5">
          {isEditingName ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                autoFocus
                value={nameInput}
                placeholder={t("moodboard.groupNamePlaceholder")}
                onChange={(e) => setNameInput(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    cancelRename();
                  }
                  e.stopPropagation();
                }}
                className="w-36 bg-background border border-accent rounded px-2 py-0.5 text-xs font-semibold text-textPrimary focus:outline-none"
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={commitRename}
                className="p-1 text-accent hover:bg-accent/15 rounded transition cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setNameInput(selectedGroup.name);
                setIsEditingName(true);
              }}
              className="group flex items-center gap-1.5 px-2 py-1 rounded bg-surfaceLight/40 hover:bg-surfaceLight/80 text-xs font-semibold text-textPrimary transition cursor-pointer whitespace-nowrap"
              title={t("moodboard.groupNamePlaceholder")}
            >
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0 border border-white/20"
                style={{ backgroundColor: activeColor.swatch }}
              />
              <span className="max-w-[140px] truncate">{selectedGroup.name}</span>
              <span className="text-[10px] text-textSecondary font-normal">
                ({selectedGroupMemberCount})
              </span>
              <Pencil className="w-3 h-3 opacity-50 group-hover:opacity-100 shrink-0" />
            </button>
          )}
        </div>

        <div className="shrink-0 h-4 w-px bg-border/40" />

        {/* 低彩度6色カラー切替パレット */}
        <div
          className="shrink-0 flex items-center gap-1.5 bg-surfaceLight/30 px-2 py-1 rounded border border-border/40"
          title={t("moodboard.groupColorTooltip")}
        >
          {GROUP_COLOR_LIST.map((c) => {
            const isActive = activeColor.key === c.key;
            return (
              <button
                key={c.key}
                type="button"
                onClick={() => onChangeGroupColor(selectedGroup.id, c.key)}
                style={{ backgroundColor: c.swatch }}
                className={`shrink-0 w-4 h-4 rounded-full border transition hover:scale-125 cursor-pointer ${
                  isActive
                    ? "ring-2 ring-accent ring-offset-1 ring-offset-surface scale-110 border-white/70"
                    : "border-black/25 opacity-85 hover:opacity-100"
                }`}
                title={t("moodboard.groupColorTooltip")}
              />
            );
          })}
        </div>

        {/* グループロック切替 */}
        <button
          type="button"
          onClick={() => onToggleGroupLock(selectedGroup.id)}
          title={
            selectedGroup.isLocked
              ? t("moodboard.unlockTooltip")
              : t("moodboard.lockTooltip")
          }
          className="shrink-0 p-1.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
        >
          {selectedGroup.isLocked ? (
            <Lock className="w-4 h-4 text-accent" />
          ) : (
            <Unlock className="w-4 h-4" />
          )}
        </button>

        <div className="shrink-0 h-4 w-px bg-border/40" />

        {/* グループ全体の前面・背面移動 */}
        <div
          className="shrink-0 flex items-center gap-0.5 bg-surfaceLight/30 px-1 py-0.5 rounded border border-border/40"
          title={t("moodboard.groupLayerOrderTooltip")}
        >
          <button
            type="button"
            onClick={() => onSendGroupToBack(selectedGroup.id)}
            className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
            title={t("moodboard.sendGroupToBackTooltip")}
          >
            <ChevronsDown className="w-3.5 h-3.5" />
          </button>
          <div
            className="shrink-0 whitespace-nowrap text-[10px] text-textSecondary font-mono px-1.5 select-none flex items-center gap-1"
            title={t("moodboard.layerBadgeTooltip", { layer: selectedGroup.zIndex })}
          >
            <Layers className="w-3 h-3 text-accent shrink-0" />
            <span>{selectedGroup.zIndex}</span>
          </div>
          <button
            type="button"
            onClick={() => onBringGroupToFront(selectedGroup.id)}
            className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
            title={t("moodboard.bringGroupToFrontTooltip")}
          >
            <ChevronsUp className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="shrink-0 h-4 w-px bg-border/40" />

        {/* グループをアプリに送る / 出力ボタン */}
        {onToggleGroupSendMenu && (
          <button
            type="button"
            data-send-menu-trigger="true"
            disabled={isExporting}
            onClick={onToggleGroupSendMenu}
            title={t("moodboard.sendToAppTooltip")}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium border transition active:scale-95 cursor-pointer disabled:opacity-50 ${
              isGroupSendMenuOpen
                ? "bg-accent text-white border-accent shadow-md shadow-accent/25"
                : "bg-surfaceLight/50 hover:bg-surfaceLight/80 text-textPrimary border-border/60 hover:border-accent"
            }`}
          >
            <Send
              className={`w-3.5 h-3.5 shrink-0 ${
                isGroupSendMenuOpen ? "text-white" : "text-accent"
              }`}
            />
            <span>{t("moodboard.sendToAppBtn")}</span>
          </button>
        )}

        {/* グループ解除ボタン */}
        <button
          type="button"
          disabled={selectedGroup.isLocked}
          onClick={() => onUngroup(selectedGroup.id)}
          title={t("moodboard.ungroupTooltip")}
          className="shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium bg-surfaceLight/50 hover:bg-rose-500/20 text-textPrimary hover:text-rose-300 disabled:opacity-40 transition cursor-pointer"
        >
          <Ungroup className="w-3.5 h-3.5 shrink-0" />
          <span>{t("moodboard.ungroupBtn")}</span>
        </button>
      </div>
    );
  }

  // 2. 複数アイテム選択時アクションバー（2枚以上選択中）
  return (
    <div
      onPointerDown={(e) => e.stopPropagation()}
      className={barClassName}
      style={barStyle}
    >
      <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-accent px-1.5">
        {t("moodboard.selectedItemsCount", { count: selectedItemIds.length })}
      </span>

      <div className="shrink-0 h-4 w-px bg-border/40" />

      <button
        type="button"
        onClick={onGroupSelected}
        title={t("moodboard.groupItemsTooltip")}
        className="shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium bg-accent hover:bg-accent/90 text-white shadow-md shadow-accent/25 transition active:scale-95 cursor-pointer"
      >
        <FolderPlus className="w-3.5 h-3.5 shrink-0" />
        <span>{t("moodboard.groupItemsBtn")}</span>
      </button>

      {onToggleSelectionSendMenu && (
        <button
          type="button"
          data-send-menu-trigger="true"
          disabled={isExporting}
          onClick={onToggleSelectionSendMenu}
          title={t("moodboard.sendToAppTooltip")}
          className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium border transition active:scale-95 cursor-pointer disabled:opacity-50 ${
            isSelectionSendMenuOpen
              ? "bg-accent text-white border-accent shadow-md shadow-accent/25"
              : "bg-surfaceLight/50 hover:bg-surfaceLight/80 text-textPrimary border-border/60 hover:border-accent"
          }`}
        >
          <Send
            className={`w-3.5 h-3.5 shrink-0 ${
              isSelectionSendMenuOpen ? "text-white" : "text-accent"
            }`}
          />
          <span>{t("moodboard.sendToAppBtn")}</span>
        </button>
      )}

      <button
        type="button"
        disabled={!hasUnlockedSelectedItem}
        onClick={onDeleteSelected}
        title={t("moodboard.deleteSelectedItemsTooltip")}
        className="shrink-0 p-1.5 hover:bg-red-500/20 text-textSecondary hover:text-red-400 disabled:opacity-40 rounded transition cursor-pointer"
      >
        <Trash2 className="w-4 h-4" />
      </button>

      <button
        type="button"
        onClick={onClearSelection}
        className="shrink-0 whitespace-nowrap flex items-center gap-1 px-2.5 py-1.5 rounded text-xs text-textSecondary hover:text-textPrimary bg-surfaceLight/40 hover:bg-surfaceLight/80 transition cursor-pointer"
      >
        <X className="w-3.5 h-3.5 shrink-0" />
        <span>{t("moodboard.clearSelectionBtn")}</span>
      </button>
    </div>
  );
};
