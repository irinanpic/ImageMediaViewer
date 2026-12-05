import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronsDown,
  ChevronsUp,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Crop,
  Edit3,
  Eye,
  FlipHorizontal,
  FlipVertical,
  ImagePlus,
  Info,
  Layers,
  Lock,
  Maximize2,
  Minus,
  MoreVertical,
  Plus,
  RotateCcw,
  RotateCw,
  Send,
  StickyNote,
  Trash2,
  Ungroup,
  Unlock,
  X,
} from "lucide-react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { backendApi } from "../../lib/ipc";
import {
  getOriginalImageUrl,
  getThumbnailUrl,
  isMobileEnvironment,
  isTauriEnvironment,
} from "../../lib/thumbUrl";
import {
  copyImageWithToast,
  showCopyToast,
} from "../../plugins/actions/registry";
import { useTranslation } from "../../locales";
import { useAppStore } from "../../store";
import { useResponsiveLayout } from "../../hooks/useResponsiveLayout";
import { alertDialog } from "../../utils/dialog";
import { computeFloatingMenuPosition, readViewportMetrics } from "../../utils/menuPosition";
import type { Board, BoardGroup, BoardItem, BoardNote } from "../../types/board";
import type { ImageDetail } from "../../types/generated/ImageDetail";
import type { PluginActionDefinition } from "../../types/generated/PluginActionDefinition";
import { ImageDetailPanel } from "../Common/ImageDetailPanel";
import {
  buildExportScopeLabel,
  collectGroupExportElements,
  renderMoodboardToPngBytes,
} from "../../utils/moodboardExporter";
import {
  resolveBoardSendAppTargets,
  type BoardSendAppTarget,
} from "../../utils/moodboardAppTargets";
import {
  computeCropUpdateWithPositionCompensation,
  computeResizedItemTransform,
  getEffectiveItemRect,
  getRotatedEffectiveBounds,
  getVisualCropRect,
  isCropActive,
  MIN_CROP_RATIO,
  screenPointToVisualNormalized,
} from "../../utils/boardCrop";
import {
  computeGroupBounds,
  computeGroupMoveUpdates,
  computeGroupRenderZIndex,
  computeGroupZShiftUpdates,
  getGroupColorStyle,
  GROUP_COLOR_LIST,
  GROUP_HEADER_HEIGHT,
  type GroupColorKey,
} from "../../utils/moodboardGroup";
import {
  computeMoodboardAutoLayout,
  type MoodboardLayoutMode,
} from "../../utils/moodboardLayout";
import {
  calculateCenter,
  calculateDistance,
  calculatePinchZoom,
} from "../../utils/gestureMath";
import {
  extractWebDropImageData,
  extractUrlsFromDataTransfer,
  extractDroppedFileCandidates,
  readBlobAsDataUrl,
  resolveDroppedLocalPaths,
} from "../../utils/webDropParser";
import { MoodboardToolbar } from "./MoodboardToolbar";
import { GroupActionBar } from "./GroupActionBar";
import { MoodboardSendMenu, MoodboardSendMenuSections } from "./MoodboardSendMenu";

/**
 * ムードボードの1枚画像出力および外部アプリ送信の対象スコープ定義
 *
 * 変更理由: ボード全体・単一グループ・複数選択範囲の3スコープで同一のエクスポート／送信パイプラインを共有するため。
 */
export type MoodboardExportScope =
  | { kind: "board" }
  | { kind: "group"; groupId: number }
  | { kind: "selection"; itemIds: number[] };

/** 付箋メモのカラーパレット定義 */
const NOTE_COLORS = [
  { key: "yellow", labelJa: "イエロー", labelEn: "Yellow", labelZh: "黄色", bg: "#fef08a", text: "#1c1917", border: "#fde047" },
  { key: "skyBlue", labelJa: "スカイブルー", labelEn: "Sky Blue", labelZh: "天蓝色", bg: "#bae6fd", text: "#0c4a6e", border: "#7dd3fc" },
  { key: "mintGreen", labelJa: "ミントグリーン", labelEn: "Mint Green", labelZh: "薄荷绿", bg: "#bbf7d0", text: "#064e3b", border: "#86efac" },
  { key: "pink", labelJa: "ピンク", labelEn: "Pink", labelZh: "粉色", bg: "#fbcfe8", text: "#831843", border: "#f472b6" },
  { key: "purple", labelJa: "パープル", labelEn: "Purple", labelZh: "紫色", bg: "#e9d5ff", text: "#581c87", border: "#c084fc" },
  { key: "dark", labelJa: "ダーク", labelEn: "Dark", labelZh: "深色", bg: "#27272a", text: "#f4f4f5", border: "#3f3f46" },
];

/**
 * 資料参照用ムードボード／キャンバス画面コンポーネント (PureRefライク)
 *
 * 変更理由: イラストやデザインの参考資料として、選択した画像を自由な位置に配置し、
 * 非破壊で拡大・縮小・回転・クリッピング（トリミング）・複数選択・グループ化して閲覧できるようにするため。
 * また、画像詳細情報の確認やテキストメモ（付箋）の自由配置・編集機能、信頼性の高いIPC・ズーム制御を提供する。
 *
 * @return ムードボードキャンバス画面要素
 */
export const MoodboardCanvas: React.FC = () => {
  const { t, locale } = useTranslation();
  const { isCompact } = useResponsiveLayout();
  const activeBoardId = useAppStore((state) => state.activeBoardId);
  const setCurrentView = useAppStore((state) => state.setCurrentView);
  const boards = useAppStore((state) => state.boards);
  const setBoards = useAppStore((state) => state.setBoards);
  const openContextMenu = useAppStore((state) => state.openContextMenu);
  const closeContextMenu = useAppStore((state) => state.closeContextMenu);
  const openContextMenuSettings = useAppStore((state) => state.openContextMenuSettings);
  const openViewer = useAppStore((state) => state.openViewer);
  const timelineRefreshTick = useAppStore((state) => state.timelineRefreshTick);
  const appSettings = useAppStore((state) => state.appSettings);

  const containerRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportPopoverRef = useRef<HTMLDivElement>(null);
  const actionBarSendPopoverRef = useRef<HTMLDivElement>(null);
  const noteMenuRef = useRef<HTMLDivElement>(null);
  const groupMenuRef = useRef<HTMLDivElement>(null);
  const canvasMenuRef = useRef<HTMLDivElement>(null);
  const exportBackdropTouchStartedRef = useRef(false);
  const actionBarBackdropTouchStartedRef = useRef(false);
  const noteBackdropTouchStartedRef = useRef(false);
  const groupBackdropTouchStartedRef = useRef(false);
  const canvasBackdropTouchStartedRef = useRef(false);
  const isSpacePressedRef = useRef(false);
  const lastPointerClientPosRef = useRef<{ x: number; y: number } | null>(null);
  const [isExternalFileDragOver, setIsExternalFileDragOver] = useState<boolean>(false);

  // 1枚画像エクスポート＆ドローソフト連携用ステート
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [actionBarSendMenuScope, setActionBarSendMenuScope] = useState<"group" | "selection" | null>(null);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportTransparentBg, setExportTransparentBg] = useState<boolean>(false);
  const [exportIncludeGroupFrame, setExportIncludeGroupFrame] = useState<boolean>(true);
  const [exportIncludeGroupNotes, setExportIncludeGroupNotes] = useState<boolean>(true);
  const [pluginActions, setPluginActions] = useState<PluginActionDefinition[]>([]);

  const [board, setBoard] = useState<Board | null>(null);
  const [isRenamingHeaderBoard, setIsRenamingHeaderBoard] = useState<boolean>(false);
  const [headerBoardNameInput, setHeaderBoardNameInput] = useState<string>("");
  const [items, setItems] = useState<BoardItem[]>([]);
  const [notes, setNotes] = useState<BoardNote[]>([]);
  const [groups, setGroups] = useState<BoardGroup[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<number[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<number | null>(null);
  const [selectedNoteId, setSelectedNoteId] = useState<number | null>(null);
  const [isMultiSelectMode, setIsMultiSelectMode] = useState<boolean>(false);
  const [groupRenameTriggerTick, setGroupRenameTriggerTick] = useState<number>(0);
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState<string>("");
  const [noteContextMenu, setNoteContextMenu] = useState<{
    x: number;
    y: number;
    noteId: number;
  } | null>(null);
  const [groupContextMenu, setGroupContextMenu] = useState<{
    x: number;
    y: number;
    groupId: number;
  } | null>(null);
  const [canvasContextMenu, setCanvasContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  // デスクトップ用コンテキストメニュー実寸（クランプ位置の精密計算用）
  const [noteMenuMeasuredSize, setNoteMenuMeasuredSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [groupMenuMeasuredSize, setGroupMenuMeasuredSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [canvasMenuMeasuredSize, setCanvasMenuMeasuredSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const editingNoteIdRef = useRef<number | null>(null);
  const editingTextRef = useRef<string>("");
  const [isCropping, setIsCropping] = useState<boolean>(false);

  // 単一選択時の導出アイテムID（2枚以上選択時や未選択時は null）
  const selectedItemId = selectedItemIds.length === 1 ? selectedItemIds[0] : null;
  const selectedItem =
    selectedItemId !== null ? items.find((it) => it.id === selectedItemId) ?? null : null;
  const selectedImageId = selectedItem?.imageId ?? null;

  // 詳細情報パネル用ステート
  const [showImageDetail, setShowImageDetail] = useState<boolean>(false);
  const [selectedImageDetail, setSelectedImageDetail] = useState<ImageDetail | null>(null);

  // キャンバスのカメラ状態（パン・ズーム）
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [zoom, setZoom] = useState<number>(1);
  const [rotatingDegree, setRotatingDegree] = useState<number | null>(null);

  const panRef = useRef(pan);
  const zoomRef = useRef(zoom);
  const itemsRef = useRef(items);
  const notesRef = useRef(notes);
  const groupsRef = useRef(groups);
  const selectedItemIdsRef = useRef(selectedItemIds);
  const selectedGroupIdRef = useRef(selectedGroupId);
  const selectedNoteIdRef = useRef(selectedNoteId);
  const isBoardLoadedRef = useRef(false);
  const loadedBoardIdRef = useRef<number | null>(null);

  // ラバーバンド矩形選択用ステートとRef
  const [marqueeBox, setMarqueeBox] = useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  const isDraggingMarqueeRef = useRef(false);
  const marqueeStartScreenRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const marqueeBaseSelectionRef = useRef<number[]>([]);

  // グループ枠ドラッグ移動用Ref
  const isDraggingGroupRef = useRef(false);
  const draggingGroupIdRef = useRef<number | null>(null);
  const groupDragStartMembersRef = useRef<BoardItem[]>([]);
  const groupMoveUpdatesRef = useRef<Array<{ id: number; x: number; y: number }>>([]);

  // マウス操作用のRef
  const isDraggingCanvasRef = useRef(false);
  const dragStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDraggingItemRef = useRef(false);
  const isResizingItemRef = useRef(false);
  const isRotatingItemRef = useRef(false);
  const itemStartPosRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
    scale: number;
  }>({ x: 0, y: 0, width: 0, height: 0, scale: 1 });
  const rotateStartRef = useRef<{
    screenCenterX: number;
    screenCenterY: number;
    startAngle: number;
    initialRotation: number;
  }>({ screenCenterX: 0, screenCenterY: 0, startAngle: 0, initialRotation: 0 });
  const resizeStartItemRef = useRef<BoardItem | null>(null);
  const currentResizedTransformRef = useRef<{ x: number; y: number; scale: number } | null>(null);
  const currentRotatedAngleRef = useRef<number | null>(null);

  // メモ用ドラッグ・リサイズRef
  const isDraggingNoteRef = useRef(false);
  const isResizingNoteRef = useRef(false);
  const draggingItemIdRef = useRef<number | null>(null);
  const rotatingItemIdRef = useRef<number | null>(null);
  const currentItemPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const draggingNoteIdRef = useRef<number | null>(null);
  const resizingNoteIdRef = useRef<number | null>(null);
  const currentNotePosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const currentNoteSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const noteStartPosRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
  }>({ x: 0, y: 0, width: 0, height: 0 });

  // ドラッグ矩形クリッピング用ステートとRef
  // 変更理由: stale closure を防ぎ、回転・反転状態でも正確な逆回転座標変換を行うためにコンテキストと矩形をRef保持する
  const [cropBoxDrag, setCropBoxDrag] = useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  const cropBoxDragRef = useRef<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);
  const isDraggingCropRef = useRef(false);
  const cropDragContextRef = useRef<{
    item: BoardItem;
    containerLeft: number;
    containerTop: number;
    pan: { x: number; y: number };
    zoom: number;
  } | null>(null);

  // タッチデバイスでの2本指キャンバスピンチズーム・パン用Ref
  const isCanvasPinchingRef = useRef(false);
  const pinchStartDistRef = useRef(0);
  const pinchStartZoomRef = useRef(1);
  const pinchStartCenterRef = useRef({ x: 0, y: 0 });
  const pinchStartPanRef = useRef({ x: 0, y: 0 });

  // タッチデバイスでの画像アイテム長押しコンテキストメニュー用Ref
  const itemLongPressTimerRef = useRef<number | null>(null);
  const isItemLongPressTriggeredRef = useRef(false);

  // タッチデバイスでのメモ長押しコンテキストメニュー用Ref
  // 変更理由: スマホ等のタッチ環境でも長押し（450ms）でメモ操作メニューを開けるようにするため
  const noteLongPressTimerRef = useRef<number | null>(null);
  const isNoteLongPressTriggeredRef = useRef(false);
  const noteLongPressStartRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  // 右クリックドラッグ・パン判定用Ref（4px以上の移動でパンモードへ昇格しメニューを抑止）
  const rightPanCandidateRef = useRef<{
    startX: number;
    startY: number;
    pointerId: number;
  } | null>(null);
  const suppressNextContextMenuRef = useRef(false);
  const suppressContextMenuTimerRef = useRef<number | null>(null);

  useEffect(() => {
    panRef.current = pan;
  }, [pan]);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  useEffect(() => {
    notesRef.current = notes;
  }, [notes]);
  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);
  useEffect(() => {
    selectedItemIdsRef.current = selectedItemIds;
  }, [selectedItemIds]);
  useEffect(() => {
    selectedGroupIdRef.current = selectedGroupId;
  }, [selectedGroupId]);
  useEffect(() => {
    selectedNoteIdRef.current = selectedNoteId;
  }, [selectedNoteId]);
  useEffect(() => {
    editingNoteIdRef.current = editingNoteId;
  }, [editingNoteId]);
  useEffect(() => {
    editingTextRef.current = editingText;
  }, [editingText]);

  /**
   * ボード上のすべてのコンテキストメニュー・送信メニューを一括で閉じる相互排他ヘルパー
   *
   * 変更理由: 画像アイテムメニュー・メモメニュー・グループ枠メニュー・キャンバス空白メニュー・
   * ツールバー／アクションバー送信メニューが同時に開いて重なるのを確実に防ぐため。
   */
  const closeAllBoardMenus = useCallback(() => {
    setIsExportMenuOpen(false);
    setActionBarSendMenuScope(null);
    setNoteContextMenu(null);
    setGroupContextMenu(null);
    setCanvasContextMenu(null);
    closeContextMenu();
  }, [closeContextMenu]);

  // ボード・アイテム・メモ・グループデータのロード（キャンセル制御・カメラ上書き防止付き）
  useEffect(() => {
    if (!activeBoardId) {
      isBoardLoadedRef.current = false;
      return;
    }

    let cancelled = false;
    const isBoardChanged = loadedBoardIdRef.current !== activeBoardId;
    if (isBoardChanged) {
      isBoardLoadedRef.current = false;
      setSelectedItemIds([]);
      setSelectedGroupId(null);
      setSelectedNoteId(null);
      setIsCropping(false);
      setShowImageDetail(false);
      setIsMultiSelectMode(false);
    }

    setIsRenamingHeaderBoard(false);
    closeAllBoardMenus();

    const runLoad = async () => {
      try {
        const [allBoards, boardItems, boardNotes, boardGroups] = await Promise.all([
          backendApi.getBoards(),
          backendApi.getBoardItems(activeBoardId),
          backendApi.getBoardNotes(activeBoardId),
          backendApi.getBoardGroups(activeBoardId),
        ]);
        if (cancelled) return;

        setBoards(allBoards);
        const current = allBoards.find((b) => b.id === activeBoardId);
        if (current) {
          setBoard(current);
          if (isBoardChanged || !isBoardLoadedRef.current) {
            const nextPan = { x: current.panX, y: current.panY };
            const nextZoom = current.zoom || 1;
            setPan(nextPan);
            setZoom(nextZoom);
            panRef.current = nextPan;
            zoomRef.current = nextZoom;
          }
        }
        itemsRef.current = boardItems;
        setItems(boardItems);
        notesRef.current = boardNotes;
        setNotes(boardNotes);
        groupsRef.current = boardGroups;
        setGroups(boardGroups);
        loadedBoardIdRef.current = activeBoardId;
        isBoardLoadedRef.current = true;
      } catch (err) {
        if (!cancelled) {
          console.error("ボードデータの取得に失敗しました:", err);
        }
      }
    };

    runLoad();

    return () => {
      cancelled = true;
    };
  }, [activeBoardId, timelineRefreshTick, setBoards, closeAllBoardMenus]);

  // サイドバー等でのボード名変更を現在表示中のヘッダーにも即時反映する
  useEffect(() => {
    if (!activeBoardId) return;
    const latest = boards.find((b) => b.id === activeBoardId);
    if (latest) {
      setBoard((prev) => (prev && prev.name !== latest.name ? { ...prev, name: latest.name } : prev));
    }
  }, [boards, activeBoardId]);

  // グループ・選択解除時にアクションバー送信メニューを自動クローズ
  useEffect(() => {
    if (actionBarSendMenuScope === "group" && selectedGroupId === null) {
      setActionBarSendMenuScope(null);
    } else if (actionBarSendMenuScope === "selection" && selectedItemIds.length < 2) {
      setActionBarSendMenuScope(null);
    }
  }, [actionBarSendMenuScope, selectedGroupId, selectedItemIds.length]);

  // メモ右クリックメニューの外部クリック／Esc閉じる監視
  useEffect(() => {
    if (!noteContextMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (noteMenuRef.current?.contains(e.target as Node)) return;
      setNoteContextMenu(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNoteContextMenu(null);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [noteContextMenu]);

  // グループ右クリックメニューの外部クリック／Esc閉じる監視
  useEffect(() => {
    if (!groupContextMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (groupMenuRef.current?.contains(e.target as Node)) return;
      setGroupContextMenu(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setGroupContextMenu(null);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [groupContextMenu]);

  // キャンバス空白右クリックメニューの外部クリック／Esc閉じる監視
  useEffect(() => {
    if (!canvasContextMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (canvasMenuRef.current?.contains(e.target as Node)) return;
      setCanvasContextMenu(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCanvasContextMenu(null);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [canvasContextMenu]);

  // デスクトップ用メモコンテキストメニューの実寸計測（言語切替や画面リサイズ時の位置ずれ防止）
  useLayoutEffect(() => {
    if (!noteContextMenu || isCompact) {
      setNoteMenuMeasuredSize(null);
      return;
    }
    const el = noteMenuRef.current;
    if (!el) return;
    const width = el.offsetWidth || 208;
    const height = el.scrollHeight || 320;
    setNoteMenuMeasuredSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height }
    );
  }, [noteContextMenu, isCompact, locale]);

  // デスクトップ用グループコンテキストメニューの実寸計測
  useLayoutEffect(() => {
    if (!groupContextMenu || isCompact) {
      setGroupMenuMeasuredSize(null);
      return;
    }
    const el = groupMenuRef.current;
    if (!el) return;
    const width = el.offsetWidth || 288;
    const height = el.scrollHeight || 420;
    setGroupMenuMeasuredSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height }
    );
  }, [groupContextMenu, isCompact, locale, pluginActions.length, notes.length]);

  // デスクトップ用キャンバスコンテキストメニューの実寸計測
  useLayoutEffect(() => {
    if (!canvasContextMenu || isCompact) {
      setCanvasMenuMeasuredSize(null);
      return;
    }
    const el = canvasMenuRef.current;
    if (!el) return;
    const width = el.offsetWidth || 288;
    const height = el.scrollHeight || 360;
    setCanvasMenuMeasuredSize((prev) =>
      prev && prev.width === width && prev.height === height ? prev : { width, height }
    );
  }, [canvasContextMenu, isCompact, locale, pluginActions.length, items.length, notes.length]);

  // アンマウント時に長押し検知・右ドラッグ抑止タイマーを確実に解放
  useEffect(() => {
    return () => {
      if (itemLongPressTimerRef.current !== null) {
        window.clearTimeout(itemLongPressTimerRef.current);
        itemLongPressTimerRef.current = null;
      }
      if (noteLongPressTimerRef.current !== null) {
        window.clearTimeout(noteLongPressTimerRef.current);
        noteLongPressTimerRef.current = null;
      }
      if (suppressContextMenuTimerRef.current !== null) {
        window.clearTimeout(suppressContextMenuTimerRef.current);
        suppressContextMenuTimerRef.current = null;
      }
    };
  }, []);

  /**
   * ヘッダーバー上のボード名編集を確定保存する
   */
  const handleCommitHeaderRename = useCallback(async () => {
    setIsRenamingHeaderBoard(false);
    if (!board) return;
    const trimmed = headerBoardNameInput.trim();
    if (!trimmed || trimmed === board.name) return;
    try {
      await backendApi.updateBoard(board.id, { name: trimmed });
      setBoard((prev) => (prev ? { ...prev, name: trimmed } : prev));
      setBoards(
        useAppStore.getState().boards.map((b) =>
          b.id === board.id ? { ...b, name: trimmed } : b
        )
      );
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await alertDialog(t("sidebar.renameBoardFailed", { error: errMsg }));
    }
  }, [board, headerBoardNameInput, setBoards, t]);

  // プラグインアクション一覧のロード（1枚画像エクスポートの「ドローソフトで開く」メニュー用）
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    backendApi
      .getPluginActions()
      .then((defs) => setPluginActions(defs || []))
      .catch(() => {});
  }, [isExportMenuOpen, actionBarSendMenuScope, groupContextMenu, canvasContextMenu]);

  // ツールバーエクスポートメニュー外クリック・Escキーでポップオーバーを閉じる
  useEffect(() => {
    if (!isExportMenuOpen) return;
    const handlePointerDownOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      const inTrigger = exportMenuRef.current?.contains(target);
      const inPopover = exportPopoverRef.current?.contains(target);
      if (!inTrigger && !inPopover) {
        setIsExportMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsExportMenuOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDownOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [isExportMenuOpen]);

  // GroupActionBar送信メニュー外クリック・Escキーでポップオーバーを閉じる
  useEffect(() => {
    if (!actionBarSendMenuScope) return;
    const handlePointerDownOutside = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-send-menu-trigger='true']")) return;
      if (actionBarSendPopoverRef.current?.contains(target)) return;
      setActionBarSendMenuScope(null);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActionBarSendMenuScope(null);
    };
    window.addEventListener("pointerdown", handlePointerDownOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDownOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [actionBarSendMenuScope]);

  // 選択画像アイテムの詳細情報を自動取得（ドラッグ中60fps連打を防ぐため imageId のみに依存）
  useEffect(() => {
    if (selectedImageId === null) {
      setSelectedImageDetail(null);
      setShowImageDetail(false);
      return;
    }

    let cancelled = false;
    backendApi
      .getImageDetail(selectedImageId)
      .then((d) => {
        if (!cancelled) {
          setSelectedImageDetail(d);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          console.error("画像詳細取得失敗:", err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedImageId]);

  // カメラ状態の自動保存（デバウンス500msおよびアンマウント時即時フラッシュ）
  const saveCameraTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSaveCamera = useCallback(
    (newPan: { x: number; y: number }, newZoom: number) => {
      if (!activeBoardId || !isBoardLoadedRef.current) return;
      panRef.current = newPan;
      zoomRef.current = newZoom;
      if (saveCameraTimerRef.current) clearTimeout(saveCameraTimerRef.current);
      saveCameraTimerRef.current = setTimeout(() => {
        if (!isBoardLoadedRef.current) return;
        backendApi.updateBoard(activeBoardId, {
          panX: newPan.x,
          panY: newPan.y,
          zoom: newZoom,
        }).catch((err) => console.error("カメラ位置の保存に失敗:", err));
      }, 500);
    },
    [activeBoardId]
  );

  // アンマウント時に未保存のカメラ位置を即時フラッシュ保存（ロード完了前の {0,0,1} 上書きを抑止）
  useEffect(() => {
    return () => {
      if (saveCameraTimerRef.current) {
        clearTimeout(saveCameraTimerRef.current);
        saveCameraTimerRef.current = null;
      }
      if (activeBoardId && isBoardLoadedRef.current && loadedBoardIdRef.current === activeBoardId) {
        backendApi.updateBoard(activeBoardId, {
          panX: panRef.current.x,
          panY: panRef.current.y,
          zoom: zoomRef.current,
        }).catch((err) => console.error("アンマウント時カメラ位置の保存に失敗:", err));
      }
      if (editingNoteIdRef.current !== null) {
        backendApi
          .updateBoardNote(editingNoteIdRef.current, { text: editingTextRef.current })
          .catch((err) => console.error("アンマウント時メモテキストの保存に失敗:", err));
      }
    };
  }, [activeBoardId]);

  /**
   * メモのテキスト保存（改行を含む複数行に対応）
   *
   * 変更理由: 改行を含む複数行テキストを確実にDB永続化し、画面ステートおよびRefを即時同期するため。
   *
   * @param noteId 対象メモID
   * @param text 保存するテキスト内容（改行コード含む）
   */
  const handleSaveNoteText = useCallback((noteId: number, text: string) => {
    setNotes((prev) => {
      const next = prev.map((n) => (n.id === noteId ? { ...n, text } : n));
      notesRef.current = next;
      return next;
    });
    setEditingNoteId(null);
    backendApi.updateBoardNote(noteId, { text }).catch((err) =>
      console.error("メモテキストの保存に失敗:", err)
    );
  }, []);

  /**
   * 現在編集中のメモがあればテキストを即座に確定・保存する
   *
   * 変更理由: 余白クリックや他要素選択、モード切替時に編集中の複数行テキストが破棄されず
   * 確実に保存されるようにするため。
   */
  const flushSaveEditingNote = useCallback(() => {
    const currentId = editingNoteIdRef.current;
    if (currentId !== null) {
      handleSaveNoteText(currentId, editingTextRef.current);
    }
  }, [handleSaveNoteText]);

  // マウスホイールによるズーム（カーソル中心・passive:false＋Ref直接参照で高頻度入力を滑らかに追従）
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleNativeWheel = (e: WheelEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest("[data-allow-scroll='true']")) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      const curZoom = zoomRef.current || 1;
      const curPan = panRef.current;
      const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
      const newZoom = Math.max(0.08, Math.min(6.0, curZoom * zoomFactor));

      const rect = el.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      // マウス位置を中心に拡縮するパン調整
      const newPanX = mouseX - (mouseX - curPan.x) * (newZoom / curZoom);
      const newPanY = mouseY - (mouseY - curPan.y) * (newZoom / curZoom);
      const nextPan = { x: newPanX, y: newPanY };

      zoomRef.current = newZoom;
      panRef.current = nextPan;
      setZoom(newZoom);
      setPan(nextPan);
      scheduleSaveCamera(nextPan, newZoom);
    };

    el.addEventListener("wheel", handleNativeWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleNativeWheel);
    };
  }, [scheduleSaveCamera]);

  /**
   * キャンバス視点移動（パン）を開始する共通ヘルパー
   * @param clientX ポインターのクライアントX座標
   * @param clientY ポインターのクライアントY座標
   * @param pointerId キャプチャ対象のポインターID
   */
  const startCanvasPan = useCallback(
    (clientX: number, clientY: number, pointerId?: number) => {
      if (pointerId !== undefined) {
        try {
          containerRef.current?.setPointerCapture(pointerId);
        } catch {
          // フォールバック
        }
      }
      isDraggingCanvasRef.current = true;
      setIsPanning(true);
      dragStartRef.current = { x: clientX - panRef.current.x, y: clientY - panRef.current.y };
      closeAllBoardMenus();
    },
    [closeAllBoardMenus]
  );

  /**
   * 右クリック押下時のパン候補状態を登録する（4px以上移動で視点移動へ移行）
   */
  const beginRightPanCandidate = useCallback((e: React.PointerEvent) => {
    suppressNextContextMenuRef.current = false;
    if (suppressContextMenuTimerRef.current !== null) {
      window.clearTimeout(suppressContextMenuTimerRef.current);
      suppressContextMenuTimerRef.current = null;
    }
    rightPanCandidateRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      pointerId: e.pointerId,
    };
  }, []);

  /**
   * 全アイテムとメモ・グループ枠が画面内に収まるようにズーム・パンを自動調整する（Fit All）
   *
   * 変更理由: クリッピング・回転適用後の実効バウンディングボックスおよびグループ枠を基準にフィットさせるため。
   */
  const handleFitAll = useCallback(() => {
    const boxes: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [
      ...itemsRef.current.map((it) => getRotatedEffectiveBounds(it)),
      ...notesRef.current.map((n) => ({
        minX: n.x,
        minY: n.y,
        maxX: n.x + n.width * n.scale,
        maxY: n.y + n.height * n.scale,
      })),
    ];
    for (const g of groupsRef.current) {
      const members = itemsRef.current.filter((it) => it.groupId === g.id);
      const gb = computeGroupBounds(g, members);
      if (gb) {
        boxes.push({ minX: gb.minX, minY: gb.minY, maxX: gb.maxX, maxY: gb.maxY });
      }
    }
    if (boxes.length === 0) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      scheduleSaveCamera({ x: 0, y: 0 }, 1);
      return;
    }
    const minX = Math.min(...boxes.map((b) => b.minX));
    const minY = Math.min(...boxes.map((b) => b.minY));
    const maxX = Math.max(...boxes.map((b) => b.maxX));
    const maxY = Math.max(...boxes.map((b) => b.maxY));
    const rect = containerRef.current?.getBoundingClientRect();
    const viewW = rect?.width || window.innerWidth;
    const viewH = rect?.height || window.innerHeight;
    const padding = isCompact ? 48 : 96;
    const contentW = Math.max(1, maxX - minX);
    const contentH = Math.max(1, maxY - minY);
    const fitZoom = Math.max(
      0.08,
      Math.min(2.0, Math.min((viewW - padding * 2) / contentW, (viewH - padding * 2) / contentH))
    );
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const nextPan = {
      x: viewW / 2 - centerX * fitZoom,
      y: viewH / 2 - centerY * fitZoom,
    };
    setZoom(fitZoom);
    setPan(nextPan);
    scheduleSaveCamera(nextPan, fitZoom);
  }, [isCompact, scheduleSaveCamera]);

  // キャンバス全体のドラッグ（パン）またはラバーバンド矩形選択開始
  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // 2本指ピンチ中は単一ポインターのキャンバスパンをスキップ
      if (isCanvasPinchingRef.current) return;
      closeAllBoardMenus();

      // 右クリックは4px以上のドラッグで視点移動、静止クリックはメニュー用として温存
      if (e.button === 2) {
        beginRightPanCandidate(e);
        return;
      }

      // 中ボタン、またはSpace+ドラッグは余白・画像上を問わず視点移動を開始
      if (e.button === 1 || (e.button === 0 && isSpacePressedRef.current)) {
        e.preventDefault();
        startCanvasPan(e.clientX, e.clientY, e.pointerId);
        return;
      }

      // 余白の左クリックドラッグ：Shift押下または複数選択モード時はラバーバンド選択、通常時はパン開始
      if (e.button === 0) {
        if (e.target === containerRef.current || (e.target as HTMLElement).dataset.canvasBg) {
          flushSaveEditingNote();
          setIsCropping(false);
          setShowImageDetail(false);
          setSelectedGroupId(null);
          setSelectedNoteId(null);

          if (e.shiftKey || isMultiSelectMode) {
            const rect = containerRef.current?.getBoundingClientRect();
            const sx = e.clientX - (rect?.left ?? 0);
            const sy = e.clientY - (rect?.top ?? 0);
            try {
              containerRef.current?.setPointerCapture(e.pointerId);
            } catch {
              // フォールバック
            }
            isDraggingMarqueeRef.current = true;
            marqueeStartScreenRef.current = { x: sx, y: sy };
            marqueeBaseSelectionRef.current = e.shiftKey ? [...selectedItemIdsRef.current] : [];
            if (!e.shiftKey) {
              setSelectedItemIds([]);
            }
            setMarqueeBox({ startX: sx, startY: sy, currentX: sx, currentY: sy });
          } else {
            startCanvasPan(e.clientX, e.clientY, e.pointerId);
            setSelectedItemIds([]);
          }
        }
      }
    },
    [beginRightPanCandidate, startCanvasPan, flushSaveEditingNote, isMultiSelectMode, closeAllBoardMenus]
  );

  /**
   * ボードのアイテム・グループ一覧をバックエンドと同期する内部ヘルパー
   *
   * 変更理由: グループ移動・削除・メンバー追加時に空になったグループの自動削除結果を
   * フロントエンド状態へ即座に反映させるため。
   *
   * @param boardId 対象ボードID
   */
  const syncBoardItemsAndGroups = useCallback(async (boardId: number) => {
    const [freshItems, freshGroups] = await Promise.all([
      backendApi.getBoardItems(boardId),
      backendApi.getBoardGroups(boardId),
    ]);
    itemsRef.current = freshItems;
    setItems(freshItems);
    groupsRef.current = freshGroups;
    setGroups(freshGroups);
    return { freshItems, freshGroups };
  }, []);

  /**
   * 指定されたアイテムID群から新規グループを作成する
   *
   * @param explicitItemIds 明示指定するアイテムID配列（省略時は現在複数選択中のアイテムID群）
   */
  const handleCreateGroup = useCallback(
    async (explicitItemIds?: number[]) => {
      if (!activeBoardId) return;
      const targetIds = Array.from(
        new Set(explicitItemIds ?? selectedItemIdsRef.current)
      ).filter((id) => itemsRef.current.some((it) => it.id === id));
      if (targetIds.length === 0) return;

      const defaultName = t("moodboard.defaultGroupName");
      const groupName = `${defaultName} ${groupsRef.current.length + 1}`;
      const colorKey =
        GROUP_COLOR_LIST[groupsRef.current.length % GROUP_COLOR_LIST.length].key;

      try {
        const created = await backendApi.createBoardGroup(activeBoardId, {
          boardId: activeBoardId,
          name: groupName,
          color: colorKey,
          itemIds: targetIds,
        });
        await syncBoardItemsAndGroups(activeBoardId);
        setSelectedItemIds([]);
        setSelectedNoteId(null);
        setSelectedGroupId(created.id);
        setIsMultiSelectMode(false);
        setIsCropping(false);
        setShowImageDetail(false);
      } catch (err) {
        console.error("グループ作成に失敗しました:", err);
      }
    },
    [activeBoardId, syncBoardItemsAndGroups, t]
  );

  /**
   * 指定グループを解除し、所属していたアイテムを単独アイテムへ戻す
   *
   * @param groupId 解除対象のグループID
   */
  const handleUngroup = useCallback(async (groupId: number) => {
    const targetGroup = groupsRef.current.find((g) => g.id === groupId);
    if (!targetGroup || targetGroup.isLocked) return;

    try {
      await backendApi.deleteBoardGroup(groupId);
      const nextGroups = groupsRef.current.filter((g) => g.id !== groupId);
      const nextItems = itemsRef.current.map((it) =>
        it.groupId === groupId ? { ...it, groupId: null } : it
      );
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      itemsRef.current = nextItems;
      setItems(nextItems);
      setSelectedGroupId((curr) => (curr === groupId ? null : curr));
    } catch (err) {
      console.error("グループ解除に失敗しました:", err);
    }
  }, []);

  /**
   * グループ名を変更する
   *
   * @param groupId 対象グループID
   * @param name 新しいグループ名
   */
  const handleRenameGroup = useCallback((groupId: number, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setGroups((prev) => {
      const next = prev.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g));
      groupsRef.current = next;
      return next;
    });
    backendApi.updateBoardGroup(groupId, { name: trimmed }).catch((err) =>
      console.error("グループ名の保存に失敗しました:", err)
    );
  }, []);

  /**
   * グループの枠カラーを変更する
   *
   * @param groupId 対象グループID
   * @param color 低彩度カラーパレット識別キー
   */
  const handleChangeGroupColor = useCallback((groupId: number, color: GroupColorKey) => {
    setGroups((prev) => {
      const next = prev.map((g) => (g.id === groupId ? { ...g, color } : g));
      groupsRef.current = next;
      return next;
    });
    backendApi.updateBoardGroup(groupId, { color }).catch((err) =>
      console.error("グループカラーの保存に失敗しました:", err)
    );
  }, []);

  /**
   * グループのロック状態を切り替える
   *
   * @param groupId 対象グループID
   */
  const handleToggleGroupLock = useCallback((groupId: number) => {
    const target = groupsRef.current.find((g) => g.id === groupId);
    if (!target) return;
    const nextLocked = !target.isLocked;
    setGroups((prev) => {
      const next = prev.map((g) => (g.id === groupId ? { ...g, isLocked: nextLocked } : g));
      groupsRef.current = next;
      return next;
    });
    backendApi.updateBoardGroup(groupId, { isLocked: nextLocked }).catch((err) =>
      console.error("グループロックの保存に失敗しました:", err)
    );
  }, []);

  /**
   * グループ全体（枠＋所属メンバー）を最前面または最背面へ移動する
   *
   * @param groupId 対象グループID
   * @param direction 移動方向 (`"front"` | `"back"`)
   */
  const handleShiftGroupZ = useCallback(
    (groupId: number, direction: "front" | "back") => {
      const group = groupsRef.current.find((g) => g.id === groupId);
      if (!group) return;
      const members = itemsRef.current.filter((it) => it.groupId === groupId);
      const { groupUpdate, itemUpdates } = computeGroupZShiftUpdates(
        group,
        members,
        itemsRef.current,
        notesRef.current,
        groupsRef.current,
        direction
      );

      const itemZMap = new Map(itemUpdates.map((u) => [u.id, u.zIndex]));
      const nextGroups = groupsRef.current.map((g) =>
        g.id === groupUpdate.id ? { ...g, zIndex: groupUpdate.zIndex } : g
      );
      const nextItems = itemsRef.current.map((it) => {
        const z = itemZMap.get(it.id);
        return z !== undefined ? { ...it, zIndex: z } : it;
      });
      groupsRef.current = nextGroups;
      setGroups(nextGroups);
      itemsRef.current = nextItems;
      setItems(nextItems);

      backendApi
        .batchUpdateBoardLayout({
          items: itemUpdates,
          notes: [],
          groups: [groupUpdate],
        })
        .catch((err) => console.error("グループ重なり順の保存に失敗しました:", err));
    },
    []
  );

  /**
   * 選択中アイテム（単一または複数、ロック済み除く）をボードから一括削除する
   */
  const handleDeleteSelectedItems = useCallback(async () => {
    const deletableIds = selectedItemIdsRef.current.filter((id) => {
      const target = itemsRef.current.find((it) => it.id === id);
      return target && !target.isLocked;
    });
    if (deletableIds.length === 0) return;

    try {
      await Promise.all(deletableIds.map((id) => backendApi.deleteBoardItem(id)));
      setSelectedItemIds((curr) => curr.filter((id) => !deletableIds.includes(id)));
      setIsCropping(false);
      setShowImageDetail(false);
      if (activeBoardId) {
        await syncBoardItemsAndGroups(activeBoardId);
      } else {
        const deletedSet = new Set(deletableIds);
        setItems((prev) => {
          const next = prev.filter((it) => !deletedSet.has(it.id));
          itemsRef.current = next;
          return next;
        });
      }
      backendApi.getBoards().then(setBoards).catch(() => {});
    } catch (err) {
      console.error("アイテム削除に失敗しました:", err);
    }
  }, [activeBoardId, syncBoardItemsAndGroups, setBoards]);

  /**
   * 指定アイテムのクリッピングを位置補正付きでリセットする内部共通ヘルパー
   *
   * 変更理由: 回転・反転状態のままクリッピングを全体表示に戻しても、
   * 切り抜かれていた領域が画面上の同じピクセル位置に留まるように x, y を自動補正するため。
   *
   * @param targetItemId リセット対象のボードアイテムID
   */
  const resetCropForItem = useCallback((targetItemId: number) => {
    const target = itemsRef.current.find((it) => it.id === targetItemId);
    if (!target || target.isLocked) return;

    const updated = computeCropUpdateWithPositionCompensation(target, {
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });

    const nextItems = itemsRef.current.map((it) =>
      it.id === targetItemId ? { ...it, ...updated } : it
    );
    itemsRef.current = nextItems;
    setItems(nextItems);
    backendApi.updateBoardItem(targetItemId, updated).catch((err) =>
      console.error("クリッピングリセットの保存に失敗:", err)
    );
  }, []);

  /**
   * ボード上の画像アイテム右クリック時に共通コンテキストメニュー（＋ボード固有操作）を表示する
   *
   * 変更理由: タイムラインやビューアと同様に、ムードボード上の画像に対しても
   * 外部連携（CLIP STUDIO PAINT等）・フォルダ表示・パスコピー・別ボードへの追加・ゴミ箱移動、
   * およびムードボード固有の配置操作・グループ操作・クロップ／反転情報を連携するため。
   *
   * @param e マウスイベントまたは座標情報
   * @param item 対象ボードアイテム
   */
  const handleItemContextMenu = useCallback(
    (e: React.MouseEvent | { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, item: BoardItem) => {
      e.preventDefault?.();
      e.stopPropagation?.();

      flushSaveEditingNote();
      closeAllBoardMenus();
      setSelectedItemIds([item.id]);
      setSelectedGroupId(null);
      setSelectedNoteId(null);

      const eff = getEffectiveItemRect(item);

      openContextMenu({
        x: e.clientX,
        y: e.clientY,
        record: {
          id: item.imageId,
          takenAt: item.rev,
          width: item.width,
          height: item.height,
          rev: item.rev,
        },
        boardItemContext: {
          boardItemId: item.id,
          isLocked: item.isLocked,
          crop: isCropActive(eff.crop) ? eff.crop : null,
          flipH: item.flipH,
          flipV: item.flipV,
          rotation: item.rotation,
          groupId: item.groupId ?? null,
          availableGroups: groupsRef.current.map((g) => ({
            id: g.id,
            name: g.name,
            color: g.color,
          })),
          onAddToGroup: (targetGroupId: number) => {
            if (!activeBoardId) return;
            backendApi
              .setBoardItemsGroup([item.id], targetGroupId)
              .then(() => syncBoardItemsAndGroups(activeBoardId))
              .catch(console.error);
          },
          onCreateGroupFromItem: () => {
            handleCreateGroup([item.id]);
          },
          onRemoveFromGroup: () => {
            if (!activeBoardId) return;
            backendApi
              .setBoardItemsGroup([item.id], null)
              .then(() => syncBoardItemsAndGroups(activeBoardId))
              .catch(console.error);
          },
          onStartCrop: () => {
            if (item.isLocked) return;
            setSelectedItemIds([item.id]);
            setSelectedGroupId(null);
            setSelectedNoteId(null);
            setIsCropping(true);
          },
          onResetCrop: () => {
            resetCropForItem(item.id);
          },
          onViewImage: () => {
            openViewer(item.imageId, null);
          },
          onBringToFront: () => {
            const allZ = [
              ...itemsRef.current.map((it) => it.zIndex),
              ...notesRef.current.map((n) => n.zIndex),
              ...groupsRef.current.map((g) => g.zIndex),
            ];
            const maxZ = allZ.length > 0 ? Math.max(0, ...allZ) : 0;
            const nextZ = maxZ + 1;
            setItems((prev) => {
              const next = prev.map((it) => (it.id === item.id ? { ...it, zIndex: nextZ } : it));
              itemsRef.current = next;
              return next;
            });
            backendApi.updateBoardItem(item.id, { zIndex: nextZ }).catch(console.error);
          },
          onSendToBack: () => {
            const allZ = [
              ...itemsRef.current.map((it) => it.zIndex),
              ...notesRef.current.map((n) => n.zIndex),
              ...groupsRef.current.map((g) => g.zIndex),
            ];
            const minZ = allZ.length > 0 ? Math.min(0, ...allZ) : 0;
            const nextZ = minZ - 1;
            setItems((prev) => {
              const next = prev.map((it) => (it.id === item.id ? { ...it, zIndex: nextZ } : it));
              itemsRef.current = next;
              return next;
            });
            backendApi.updateBoardItem(item.id, { zIndex: nextZ }).catch(console.error);
          },
          onToggleFlipH: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current || current.isLocked) return;
            const nextFlipH = !current.flipH;
            setItems((prev) => {
              const next = prev.map((it) => (it.id === item.id ? { ...it, flipH: nextFlipH } : it));
              itemsRef.current = next;
              return next;
            });
            backendApi.updateBoardItem(item.id, { flipH: nextFlipH }).catch(console.error);
          },
          onToggleFlipV: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current || current.isLocked) return;
            const nextFlipV = !current.flipV;
            setItems((prev) => {
              const next = prev.map((it) => (it.id === item.id ? { ...it, flipV: nextFlipV } : it));
              itemsRef.current = next;
              return next;
            });
            backendApi.updateBoardItem(item.id, { flipV: nextFlipV }).catch(console.error);
          },
          onToggleLock: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current) return;
            const nextLocked = !current.isLocked;
            setItems((prev) => {
              const next = prev.map((it) => (it.id === item.id ? { ...it, isLocked: nextLocked } : it));
              itemsRef.current = next;
              return next;
            });
            backendApi.updateBoardItem(item.id, { isLocked: nextLocked }).catch(console.error);
          },
          onRemoveFromBoard: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current || current.isLocked) return;
            backendApi
              .deleteBoardItem(item.id)
              .then(async () => {
                setSelectedItemIds((curr) => curr.filter((id) => id !== item.id));
                setIsCropping(false);
                if (activeBoardId) {
                  await syncBoardItemsAndGroups(activeBoardId);
                } else {
                  setItems((prev) => prev.filter((it) => it.id !== item.id));
                }
                backendApi.getBoards().then(setBoards).catch(() => {});
              })
              .catch(console.error);
          },
          sourceUrl: item.sourceUrl,
        },
      });
    },
    [
      activeBoardId,
      closeAllBoardMenus,
      flushSaveEditingNote,
      handleCreateGroup,
      openContextMenu,
      openViewer,
      resetCropForItem,
      setBoards,
      syncBoardItemsAndGroups,
    ]
  );

  // グループ枠の選択・ドラッグ移動開始
  const handleGroupPointerDown = useCallback(
    (e: React.PointerEvent, group: BoardGroup) => {
      if (isCanvasPinchingRef.current) return;

      if (e.button === 1 || (e.button === 0 && isSpacePressedRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        startCanvasPan(e.clientX, e.clientY, e.pointerId);
        return;
      }

      if (e.button === 2) {
        e.stopPropagation();
        beginRightPanCandidate(e);
        return;
      }

      if (e.button !== 0 || isCropping) return;
      e.stopPropagation();

      closeAllBoardMenus();
      flushSaveEditingNote();
      setShowImageDetail(false);
      setSelectedGroupId(group.id);
      setSelectedItemIds([]);
      setSelectedNoteId(null);

      const members = itemsRef.current.filter((it) => it.groupId === group.id);
      if (group.isLocked || members.some((m) => m.isLocked) || members.length === 0) {
        return;
      }

      e.preventDefault();
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isDraggingGroupRef.current = true;
      draggingGroupIdRef.current = group.id;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      groupDragStartMembersRef.current = members.map((m) => ({ ...m }));
      groupMoveUpdatesRef.current = [];
    },
    [isCropping, flushSaveEditingNote, startCanvasPan, beginRightPanCandidate, closeAllBoardMenus]
  );

  // アイテムの選択・ドラッグ移動開始
  const handleItemPointerDown = useCallback(
    (e: React.PointerEvent, item: BoardItem) => {
      if (isCanvasPinchingRef.current) return;

      // 中ボタンまたはSpace+左ドラッグ時は画像上でも即座にキャンバス視点移動を開始
      if (e.button === 1 || (e.button === 0 && isSpacePressedRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        startCanvasPan(e.clientX, e.clientY, e.pointerId);
        return;
      }

      // 右クリックは4px以上のドラッグで視点移動へ移行、静止ならコンテキストメニューを開く
      if (e.button === 2) {
        e.stopPropagation();
        beginRightPanCandidate(e);
        return;
      }

      if (e.button !== 0 || isCropping) return;
      e.stopPropagation();

      closeAllBoardMenus();
      flushSaveEditingNote();

      // Shift+クリック / Ctrl(Cmd)+クリック / 複数選択モード時はトグル選択
      if (e.shiftKey || e.ctrlKey || e.metaKey || isMultiSelectMode) {
        setSelectedGroupId(null);
        setSelectedNoteId(null);
        setShowImageDetail(false);
        setSelectedItemIds((prev) =>
          prev.includes(item.id) ? prev.filter((id) => id !== item.id) : [...prev, item.id]
        );
        return;
      }

      setSelectedItemIds([item.id]);
      setSelectedGroupId(null);
      setSelectedNoteId(null);
      if (item.isLocked) return;

      if (itemLongPressTimerRef.current) {
        window.clearTimeout(itemLongPressTimerRef.current);
        itemLongPressTimerRef.current = null;
      }
      isItemLongPressTriggeredRef.current = false;

      // タッチ操作時の長押し検知 (450ms)
      if (e.pointerType === "touch") {
        const clientX = e.clientX;
        const clientY = e.clientY;
        itemLongPressTimerRef.current = window.setTimeout(() => {
          isItemLongPressTriggeredRef.current = true;
          isDraggingItemRef.current = false;
          draggingItemIdRef.current = null;
          if (typeof navigator !== "undefined" && navigator.vibrate) {
            try {
              navigator.vibrate(40);
            } catch {}
          }
          handleItemContextMenu({ clientX, clientY }, item);
        }, 450);
      }

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isDraggingItemRef.current = true;
      draggingItemIdRef.current = item.id;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      itemStartPosRef.current = {
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        scale: item.scale,
      };
      currentItemPosRef.current = { x: item.x, y: item.y };
    },
    [isCropping, isMultiSelectMode, flushSaveEditingNote, handleItemContextMenu, startCanvasPan, beginRightPanCandidate, closeAllBoardMenus]
  );

  /**
   * アイテムのリサイズ（角ハンドル）開始
   *
   * 変更理由: 回転・クロップ済みアイテムを拡縮した際に左上アンカーが動かないよう、
   * 開始時の BoardItem スナップショットを Ref 保持して変換計算を行うため。
   *
   * @param e ポインターイベント
   * @param item 対象ボードアイテム
   */
  const handleResizeHandlePointerDown = useCallback(
    (e: React.PointerEvent, item: BoardItem) => {
      if (e.button !== 0 || item.isLocked || isCropping) return;
      e.stopPropagation();
      e.preventDefault();

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isResizingItemRef.current = true;
      draggingItemIdRef.current = item.id;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      resizeStartItemRef.current = { ...item };
      currentResizedTransformRef.current = {
        x: item.x,
        y: item.y,
        scale: item.scale,
      };
    },
    [isCropping]
  );

  /**
   * メモのドラッグ移動開始およびタッチ長押しメニュー検知
   *
   * 変更理由: スマホ等のタッチデバイスでも画像アイテムと同様に 450ms 長押しで
   * メモ専用コンテキストメニューを開けるようにするため。
   */
  const handleNotePointerDown = useCallback(
    (e: React.PointerEvent, note: BoardNote) => {
      // 早期 return パスを通る場合でも既存の長押しタイマーを必ずクリアして誤発火を防ぐ
      if (noteLongPressTimerRef.current !== null) {
        window.clearTimeout(noteLongPressTimerRef.current);
        noteLongPressTimerRef.current = null;
      }
      isNoteLongPressTriggeredRef.current = false;

      if (isCanvasPinchingRef.current) return;

      // 中ボタンまたはSpace+左ドラッグ時はメモ上でも即座にキャンバス視点移動を開始
      if (e.button === 1 || (e.button === 0 && isSpacePressedRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        startCanvasPan(e.clientX, e.clientY, e.pointerId);
        return;
      }

      // 右クリックは4px以上のドラッグで視点移動へ移行、静止ならメモコンテキストメニューを開く
      if (e.button === 2) {
        e.stopPropagation();
        beginRightPanCandidate(e);
        return;
      }

      if (e.button !== 0) return;
      e.stopPropagation();

      closeAllBoardMenus();
      if (editingNoteId !== null && editingNoteId !== note.id) {
        flushSaveEditingNote();
      }

      setSelectedNoteId(note.id);
      setSelectedItemIds([]);
      setSelectedGroupId(null);
      setShowImageDetail(false);

      // 編集中の場合はテキストエリアの入力・OS標準長押しメニューを優先し、ドラッグやメニューを開始しない
      if (editingNoteId === note.id) {
        return;
      }

      // タッチ操作時の長押し検知 (450ms) — ロック中メモでも長押しでメニュー（ロック解除等）を開けるようにする
      if (e.pointerType === "touch") {
        const clientX = e.clientX;
        const clientY = e.clientY;
        noteLongPressStartRef.current = { x: clientX, y: clientY };
        noteLongPressTimerRef.current = window.setTimeout(() => {
          noteLongPressTimerRef.current = null;
          isNoteLongPressTriggeredRef.current = true;
          isDraggingNoteRef.current = false;
          draggingNoteIdRef.current = null;
          if (typeof navigator !== "undefined" && navigator.vibrate) {
            try {
              navigator.vibrate(40);
            } catch {}
          }
          if (editingNoteIdRef.current !== null && editingNoteIdRef.current !== note.id) {
            flushSaveEditingNote();
          }
          closeAllBoardMenus();
          setSelectedNoteId(note.id);
          setSelectedItemIds([]);
          setSelectedGroupId(null);
          setShowImageDetail(false);
          setNoteContextMenu({
            x: clientX,
            y: clientY,
            noteId: note.id,
          });
        }, 450);
      }

      if (note.isLocked) return;

      // ブラウザ標準の要素ドラッグ・テキスト選択の競合を抑止
      e.preventDefault();

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isDraggingNoteRef.current = true;
      draggingNoteIdRef.current = note.id;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      noteStartPosRef.current = {
        x: note.x,
        y: note.y,
        width: note.width,
        height: note.height,
      };
      currentNotePosRef.current = { x: note.x, y: note.y };
    },
    [editingNoteId, flushSaveEditingNote, startCanvasPan, beginRightPanCandidate, closeAllBoardMenus]
  );

  /**
   * メモのリサイズ開始
   */
  const handleNoteResizePointerDown = useCallback(
    (e: React.PointerEvent, note: BoardNote) => {
      if (e.button !== 0 || note.isLocked) return;
      e.stopPropagation();
      e.preventDefault();

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isResizingNoteRef.current = true;
      resizingNoteIdRef.current = note.id;
      dragStartRef.current = { x: e.clientX, y: e.clientY };
      noteStartPosRef.current = {
        x: note.x,
        y: note.y,
        width: note.width,
        height: note.height,
      };
      currentNoteSizeRef.current = { width: note.width, height: note.height };
    },
    []
  );

  /**
   * 新規メモ作成（指定クライアント座標、または省略時はキャンバス中央に配置）
   *
   * @param clientPos 配置基準となるクライアント座標（省略可）
   */
  const handleCreateNote = useCallback(
    async (clientPos?: { x: number; y: number } | null) => {
      if (!activeBoardId) return;
      flushSaveEditingNote();

      const container = containerRef.current;
      const rect = container?.getBoundingClientRect();
      const curPan = panRef.current;
      const curZoom = zoomRef.current || 1;

      let noteX: number;
      let noteY: number;
      if (clientPos && rect) {
        noteX = (clientPos.x - rect.left - curPan.x) / curZoom;
        noteY = (clientPos.y - rect.top - curPan.y) / curZoom;
      } else {
        const containerWidth = container ? container.clientWidth : 800;
        const containerHeight = container ? container.clientHeight : 600;
        noteX = -curPan.x / curZoom + containerWidth / 2 / curZoom - 120;
        noteY = -curPan.y / curZoom + containerHeight / 2 / curZoom - 80;
      }

      try {
        const initialText = t("moodboard.defaultNoteText");
        const newNote = await backendApi.createBoardNote({
          boardId: activeBoardId,
          text: initialText,
          x: Math.round(noteX),
          y: Math.round(noteY),
          width: 240,
          height: 160,
          color: "#fef08a",
          fontSize: 14,
        });
        setNotes((prev) => {
          const next = [...prev, newNote];
          notesRef.current = next;
          return next;
        });
        setSelectedItemIds([]);
        setSelectedGroupId(null);
        setSelectedNoteId(newNote.id);
        setEditingNoteId(newNote.id);
        setEditingText(initialText);
        editingTextRef.current = initialText;
      } catch (err) {
        console.error("メモ作成失敗:", err);
      }
    },
    [activeBoardId, flushSaveEditingNote, t]
  );


  /**
   * アイテムのドラッグ回転開始
   *
   * 変更理由: ユーザー要求に基づき、アイテムをクリック選択後にハンドルをドラッグして
   * 直感的に0〜360度の任意角度へ無段階回転（Shiftキーで15度スナップ）できるようにするため。
   * また、クロップ適用後の実効中心座標（eff.centerX, eff.centerY）を回転中心として一貫性を保つため。
   *
   * @param e ポインターイベント
   * @param item 対象ボードアイテム
   */
  const handleRotateHandlePointerDown = useCallback(
    (e: React.PointerEvent, item: BoardItem) => {
      if (e.button !== 0 || item.isLocked || isCropping) return;
      e.stopPropagation();
      e.preventDefault();

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      isRotatingItemRef.current = true;
      rotatingItemIdRef.current = item.id;
      setSelectedItemIds([item.id]);
      setSelectedGroupId(null);

      // クロップ後の実効中心座標（ワールド座標）を回転軸として使用
      const eff = getEffectiveItemRect(item);
      const containerRect = containerRef.current?.getBoundingClientRect();
      const curZoom = zoomRef.current || 1;
      const originX = (containerRect?.left ?? 0) + eff.centerX * curZoom + panRef.current.x;
      const originY = (containerRect?.top ?? 0) + eff.centerY * curZoom + panRef.current.y;

      const mouseAngleRad = Math.atan2(e.clientY - originY, e.clientX - originX);
      const mouseAngleDeg = (mouseAngleRad * 180) / Math.PI;

      rotateStartRef.current = {
        screenCenterX: originX,
        screenCenterY: originY,
        startAngle: mouseAngleDeg,
        initialRotation: item.rotation,
      };
      currentRotatedAngleRef.current = item.rotation;

      setRotatingDegree(Math.round(item.rotation));
    },
    [isCropping]
  );

  /**
   * クリッピングモード中の画像上ドラッグ開始
   *
   * 変更理由: 回転・反転・ズーム適用中のアイテムでも歪みのない正確な矩形切り取りを行うため、
   * 開始時のアイテム・コンテナ・カメラ状態をRefに保持し screenPointToVisualNormalized で座標変換する。
   *
   * @param e ポインターイベント
   * @param item クリッピング対象のボードアイテム
   */
  const handleCropPointerDown = useCallback(
    (e: React.PointerEvent, item: BoardItem) => {
      if (e.button === 1 || (e.button === 0 && isSpacePressedRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        startCanvasPan(e.clientX, e.clientY, e.pointerId);
        return;
      }
      if (e.button === 2) {
        e.stopPropagation();
        beginRightPanCandidate(e);
        return;
      }
      if (e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }

      const containerRect = containerRef.current?.getBoundingClientRect();
      const ctx = {
        item: { ...item },
        containerLeft: containerRect?.left ?? 0,
        containerTop: containerRect?.top ?? 0,
        pan: { ...panRef.current },
        zoom: zoomRef.current,
      };
      cropDragContextRef.current = ctx;
      isDraggingCropRef.current = true;

      const pt = screenPointToVisualNormalized({
        clientX: e.clientX,
        clientY: e.clientY,
        containerLeft: ctx.containerLeft,
        containerTop: ctx.containerTop,
        pan: ctx.pan,
        zoom: ctx.zoom,
        item: ctx.item,
      });

      const initialBox = {
        startX: pt.x,
        startY: pt.y,
        currentX: pt.x,
        currentY: pt.y,
      };
      cropBoxDragRef.current = initialBox;
      setCropBoxDrag(initialBox);
    },
    [startCanvasPan, beginRightPanCandidate]
  );

  // ポインター・マウス移動（ドラッグ処理）
  const handlePointerMove = useCallback(
    (e: React.PointerEvent | React.MouseEvent) => {
      lastPointerClientPosRef.current = { x: e.clientX, y: e.clientY };

      // タッチ長押し中に10px以上動いたら長押しメニューをキャンセル
      if (itemLongPressTimerRef.current) {
        const dist = Math.hypot(e.clientX - dragStartRef.current.x, e.clientY - dragStartRef.current.y);
        if (dist > 10) {
          window.clearTimeout(itemLongPressTimerRef.current);
          itemLongPressTimerRef.current = null;
        }
      }
      if (noteLongPressTimerRef.current) {
        const dist = Math.hypot(
          e.clientX - noteLongPressStartRef.current.x,
          e.clientY - noteLongPressStartRef.current.y
        );
        if (dist > 10) {
          window.clearTimeout(noteLongPressTimerRef.current);
          noteLongPressTimerRef.current = null;
        }
      }

      // 0. クリッピング矩形ドラッグ中（逆回転変換により回転状態でも追従）
      if (isDraggingCropRef.current && cropDragContextRef.current) {
        const ctx = cropDragContextRef.current;
        const pt = screenPointToVisualNormalized({
          clientX: e.clientX,
          clientY: e.clientY,
          containerLeft: ctx.containerLeft,
          containerTop: ctx.containerTop,
          pan: ctx.pan,
          zoom: ctx.zoom,
          item: ctx.item,
        });
        const nextBox = cropBoxDragRef.current
          ? { ...cropBoxDragRef.current, currentX: pt.x, currentY: pt.y }
          : null;
        cropBoxDragRef.current = nextBox;
        setCropBoxDrag(nextBox);
        return;
      }

      // 0-B. 右クリックドラッグのパン昇格判定（4px以上の移動で視点移動へ移行し離した時のメニューを抑止）
      if (rightPanCandidateRef.current && !isDraggingCanvasRef.current) {
        const cand = rightPanCandidateRef.current;
        const dist = Math.hypot(e.clientX - cand.startX, e.clientY - cand.startY);
        if (dist > 4) {
          suppressNextContextMenuRef.current = true;
          const pid = "pointerId" in e ? e.pointerId : cand.pointerId;
          startCanvasPan(cand.startX, cand.startY, pid);
          rightPanCandidateRef.current = null;
        }
      }

      // 0-C. ラバーバンド複数選択ドラッグ中
      if (isDraggingMarqueeRef.current) {
        const rect = containerRef.current?.getBoundingClientRect();
        const sx = e.clientX - (rect?.left ?? 0);
        const sy = e.clientY - (rect?.top ?? 0);
        const nextBox = {
          startX: marqueeStartScreenRef.current.x,
          startY: marqueeStartScreenRef.current.y,
          currentX: sx,
          currentY: sy,
        };
        setMarqueeBox(nextBox);

        const curPan = panRef.current;
        const curZoom = zoomRef.current || 1;
        const wMinX = (Math.min(nextBox.startX, nextBox.currentX) - curPan.x) / curZoom;
        const wMaxX = (Math.max(nextBox.startX, nextBox.currentX) - curPan.x) / curZoom;
        const wMinY = (Math.min(nextBox.startY, nextBox.currentY) - curPan.y) / curZoom;
        const wMaxY = (Math.max(nextBox.startY, nextBox.currentY) - curPan.y) / curZoom;

        const hitIds = itemsRef.current
          .filter((it) => {
            const b = getRotatedEffectiveBounds(it);
            return !(b.maxX < wMinX || b.minX > wMaxX || b.maxY < wMinY || b.minY > wMaxY);
          })
          .map((it) => it.id);

        const mergedIds = Array.from(
          new Set([...marqueeBaseSelectionRef.current, ...hitIds])
        );
        setSelectedItemIds(mergedIds);
        return;
      }

      // 1. キャンバスのパン
      if (isDraggingCanvasRef.current) {
        const nextPan = {
          x: e.clientX - dragStartRef.current.x,
          y: e.clientY - dragStartRef.current.y,
        };
        setPan(nextPan);
        scheduleSaveCamera(nextPan, zoomRef.current);
        return;
      }

      const curZoom = zoomRef.current || 1;

      // 1-B. グループ枠ドラッグ移動（全所属メンバーを均一平行移動）
      if (isDraggingGroupRef.current && draggingGroupIdRef.current !== null) {
        const dx = Math.round((e.clientX - dragStartRef.current.x) / curZoom);
        const dy = Math.round((e.clientY - dragStartRef.current.y) / curZoom);
        const updates = computeGroupMoveUpdates(groupDragStartMembersRef.current, dx, dy);
        groupMoveUpdatesRef.current = updates;
        const updateMap = new Map(updates.map((u) => [u.id, u]));
        const nextItems = itemsRef.current.map((it) => {
          const u = updateMap.get(it.id);
          return u ? { ...it, x: u.x, y: u.y } : it;
        });
        itemsRef.current = nextItems;
        setItems(nextItems);
        return;
      }

      // 2. アイテムの任意角度回転ドラッグ
      // 変更理由: stale closureを排除し、ドラッグ開始時に指定された対象IDのみを確実に回転させる
      if (isRotatingItemRef.current && rotatingItemIdRef.current !== null) {
        const targetId = rotatingItemIdRef.current;
        const { screenCenterX, screenCenterY, startAngle, initialRotation } = rotateStartRef.current;
        const currentAngleRad = Math.atan2(e.clientY - screenCenterY, e.clientX - screenCenterX);
        const currentAngleDeg = (currentAngleRad * 180) / Math.PI;
        const deltaAngle = currentAngleDeg - startAngle;

        let nextRot = (initialRotation + deltaAngle) % 360;
        if (nextRot < 0) nextRot += 360;

        // Shiftキー押下時は 15度 刻みでスナップ
        if (e.shiftKey) {
          nextRot = Math.round(nextRot / 15) * 15;
          if (nextRot >= 360) nextRot = 0;
        }

        const normalizedRot = Math.round(nextRot * 10) / 10;
        currentRotatedAngleRef.current = normalizedRot;
        const nextItems = itemsRef.current.map((it) =>
          it.id === targetId ? { ...it, rotation: normalizedRot } : it
        );
        itemsRef.current = nextItems;
        setItems(nextItems);
        setRotatingDegree(Math.round(normalizedRot));
        return;
      }

      // 3. アイテムの移動（通常ドラッグ時は位置 (x, y) のみ更新し暗黙的なグループ編入は行わない）
      if (isDraggingItemRef.current && draggingItemIdRef.current !== null) {
        const itemId = draggingItemIdRef.current;
        const dx = (e.clientX - dragStartRef.current.x) / curZoom;
        const dy = (e.clientY - dragStartRef.current.y) / curZoom;
        const newX = Math.round(itemStartPosRef.current.x + dx);
        const newY = Math.round(itemStartPosRef.current.y + dy);

        currentItemPosRef.current = { x: newX, y: newY };
        const nextItems = itemsRef.current.map((it) =>
          it.id === itemId ? { ...it, x: newX, y: newY } : it
        );
        itemsRef.current = nextItems;
        setItems(nextItems);
        return;
      }

      // 4. アイテムの拡縮（リサイズ：クロップ左上角アンカー固定）
      if (
        isResizingItemRef.current &&
        draggingItemIdRef.current !== null &&
        resizeStartItemRef.current
      ) {
        const itemId = draggingItemIdRef.current;
        const worldDx = (e.clientX - dragStartRef.current.x) / curZoom;
        const worldDy = (e.clientY - dragStartRef.current.y) / curZoom;
        const nextTransform = computeResizedItemTransform(
          resizeStartItemRef.current,
          worldDx,
          worldDy
        );
        currentResizedTransformRef.current = nextTransform;

        const nextItems = itemsRef.current.map((it) =>
          it.id === itemId ? { ...it, ...nextTransform } : it
        );
        itemsRef.current = nextItems;
        setItems(nextItems);
        return;
      }

      // 5. メモの移動
      if (isDraggingNoteRef.current && draggingNoteIdRef.current !== null) {
        const noteId = draggingNoteIdRef.current;
        const dx = (e.clientX - dragStartRef.current.x) / curZoom;
        const dy = (e.clientY - dragStartRef.current.y) / curZoom;
        const newX = Math.round(noteStartPosRef.current.x + dx);
        const newY = Math.round(noteStartPosRef.current.y + dy);

        currentNotePosRef.current = { x: newX, y: newY };
        setNotes((prev) => {
          const next = prev.map((n) => (n.id === noteId ? { ...n, x: newX, y: newY } : n));
          notesRef.current = next;
          return next;
        });
        return;
      }

      // 6. メモの拡縮（リサイズ）
      if (isResizingNoteRef.current && resizingNoteIdRef.current !== null) {
        const noteId = resizingNoteIdRef.current;
        const dx = (e.clientX - dragStartRef.current.x) / curZoom;
        const dy = (e.clientY - dragStartRef.current.y) / curZoom;
        const nextW = Math.max(120, Math.round(noteStartPosRef.current.width + dx));
        const nextH = Math.max(80, Math.round(noteStartPosRef.current.height + dy));

        currentNoteSizeRef.current = { width: nextW, height: nextH };
        setNotes((prev) => {
          const next = prev.map((n) => (n.id === noteId ? { ...n, width: nextW, height: nextH } : n));
          notesRef.current = next;
          return next;
        });
      }
    },
    [scheduleSaveCamera, startCanvasPan]
  );

  // ポインター・マウスアップ（変更確定）
  const handlePointerUp = useCallback((e?: React.PointerEvent | React.MouseEvent) => {
    rightPanCandidateRef.current = null;
    if (itemLongPressTimerRef.current) {
      window.clearTimeout(itemLongPressTimerRef.current);
      itemLongPressTimerRef.current = null;
    }
    if (noteLongPressTimerRef.current) {
      window.clearTimeout(noteLongPressTimerRef.current);
      noteLongPressTimerRef.current = null;
    }

    if (isItemLongPressTriggeredRef.current) {
      isItemLongPressTriggeredRef.current = false;
      isDraggingItemRef.current = false;
      draggingItemIdRef.current = null;
      return;
    }
    if (isNoteLongPressTriggeredRef.current) {
      isNoteLongPressTriggeredRef.current = false;
      isDraggingNoteRef.current = false;
      draggingNoteIdRef.current = null;
      return;
    }

    if (e && "pointerId" in e) {
      try {
        (e.currentTarget as HTMLElement)?.releasePointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }
      try {
        containerRef.current?.releasePointerCapture(e.pointerId);
      } catch {
        // フォールバック
      }
    }

    if (isDraggingCanvasRef.current) {
      isDraggingCanvasRef.current = false;
      setIsPanning(false);
    }

    if (isDraggingMarqueeRef.current) {
      isDraggingMarqueeRef.current = false;
      setMarqueeBox(null);
    }

    if (isDraggingGroupRef.current) {
      isDraggingGroupRef.current = false;
      draggingGroupIdRef.current = null;
      const updates = groupMoveUpdatesRef.current;
      groupMoveUpdatesRef.current = [];
      groupDragStartMembersRef.current = [];
      if (updates.length > 0) {
        backendApi
          .batchUpdateBoardLayout({ items: updates, notes: [], groups: [] })
          .catch((err) => console.error("グループ移動の保存に失敗:", err));
      }
    }

    // ドラッグ後にcontextmenuイベントが抑止されなかった場合の安全リセット
    if (suppressNextContextMenuRef.current) {
      if (suppressContextMenuTimerRef.current !== null) {
        window.clearTimeout(suppressContextMenuTimerRef.current);
      }
      suppressContextMenuTimerRef.current = window.setTimeout(() => {
        suppressNextContextMenuRef.current = false;
        suppressContextMenuTimerRef.current = null;
      }, 120);
    }

    if (isRotatingItemRef.current) {
      isRotatingItemRef.current = false;
      setRotatingDegree(null);
      const targetId = rotatingItemIdRef.current;
      rotatingItemIdRef.current = null;
      const finalRot = currentRotatedAngleRef.current;
      currentRotatedAngleRef.current = null;
      if (targetId !== null && finalRot !== null) {
        backendApi.updateBoardItem(targetId, {
          rotation: finalRot,
        }).catch((err) => console.error("アイテム回転の保存に失敗:", err));
      }
    }

    if (isDraggingItemRef.current) {
      isDraggingItemRef.current = false;
      const itemId = draggingItemIdRef.current;
      draggingItemIdRef.current = null;
      if (itemId !== null) {
        const { x, y } = currentItemPosRef.current;
        backendApi.updateBoardItem(itemId, { x, y }).catch((err) =>
          console.error("アイテム移動の保存に失敗:", err)
        );
      }
    }

    if (isResizingItemRef.current) {
      isResizingItemRef.current = false;
      const itemId = draggingItemIdRef.current;
      draggingItemIdRef.current = null;
      const finalTransform = currentResizedTransformRef.current;
      resizeStartItemRef.current = null;
      currentResizedTransformRef.current = null;
      if (itemId !== null && finalTransform) {
        backendApi.updateBoardItem(itemId, {
          x: finalTransform.x,
          y: finalTransform.y,
          scale: finalTransform.scale,
        }).catch((err) => console.error("アイテム拡縮の保存に失敗:", err));
      }
    }

    // メモ移動の確定保存（RefのIDと最新座標を使って確実に保存）
    if (isDraggingNoteRef.current) {
      isDraggingNoteRef.current = false;
      const noteId = draggingNoteIdRef.current;
      draggingNoteIdRef.current = null;
      if (noteId !== null) {
        const { x, y } = currentNotePosRef.current;
        backendApi.updateBoardNote(noteId, { x, y }).catch((err) =>
          console.error("メモ移動の保存に失敗:", err)
        );
      }
    }

    // メモリサイズの確定保存
    if (isResizingNoteRef.current) {
      isResizingNoteRef.current = false;
      const noteId = resizingNoteIdRef.current;
      resizingNoteIdRef.current = null;
      if (noteId !== null) {
        const { width, height } = currentNoteSizeRef.current;
        backendApi.updateBoardNote(noteId, { width, height }).catch((err) =>
          console.error("メモ拡縮の保存に失敗:", err)
        );
      }
    }

    // クリッピング矩形ドラッグ確定（位置補正と未反転元座標への逆変換を実施）
    if (isDraggingCropRef.current) {
      isDraggingCropRef.current = false;
      const dragBox = cropBoxDragRef.current;
      const dragCtx = cropDragContextRef.current;
      cropBoxDragRef.current = null;
      cropDragContextRef.current = null;
      setCropBoxDrag(null);

      if (dragBox && dragCtx) {
        const minX = Math.min(dragBox.startX, dragBox.currentX);
        const maxX = Math.max(dragBox.startX, dragBox.currentX);
        const minY = Math.min(dragBox.startY, dragBox.currentY);
        const maxY = Math.max(dragBox.startY, dragBox.currentY);
        const w = maxX - minX;
        const h = maxY - minY;

        // MIN_CROP_RATIO (3%) 以上の有意なサイズがドラッグされた場合のみクリップ枠を適用
        if (w >= MIN_CROP_RATIO && h >= MIN_CROP_RATIO) {
          const clampedX = Math.max(0, Math.min(1 - MIN_CROP_RATIO, minX));
          const clampedY = Math.max(0, Math.min(1 - MIN_CROP_RATIO, minY));
          const clampedW = Math.max(MIN_CROP_RATIO, Math.min(1.0 - clampedX, w));
          const clampedH = Math.max(MIN_CROP_RATIO, Math.min(1.0 - clampedY, h));

          const latestItem =
            itemsRef.current.find((it) => it.id === dragCtx.item.id) ?? dragCtx.item;
          const updated = computeCropUpdateWithPositionCompensation(latestItem, {
            x: clampedX,
            y: clampedY,
            w: clampedW,
            h: clampedH,
          });

          const nextItems = itemsRef.current.map((it) =>
            it.id === latestItem.id ? { ...it, ...updated } : it
          );
          itemsRef.current = nextItems;
          setItems(nextItems);
          backendApi.updateBoardItem(latestItem.id, updated).catch((err) =>
            console.error("クリッピング保存失敗:", err)
          );
        }
      }
    }
  }, []);

  // タッチデバイスでの2本指キャンバスピンチズーム＆パン操作
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        if (itemLongPressTimerRef.current !== null) {
          window.clearTimeout(itemLongPressTimerRef.current);
          itemLongPressTimerRef.current = null;
        }
        if (noteLongPressTimerRef.current !== null) {
          window.clearTimeout(noteLongPressTimerRef.current);
          noteLongPressTimerRef.current = null;
        }
        isCanvasPinchingRef.current = true;
        isDraggingCanvasRef.current = false;
        isDraggingMarqueeRef.current = false;
        isDraggingGroupRef.current = false;
        draggingGroupIdRef.current = null;
        groupDragStartMembersRef.current = [];
        groupMoveUpdatesRef.current = [];
        setMarqueeBox(null);
        isDraggingItemRef.current = false;
        isResizingItemRef.current = false;
        isRotatingItemRef.current = false;
        isDraggingNoteRef.current = false;
        isResizingNoteRef.current = false;
        isDraggingCropRef.current = false;
        resizeStartItemRef.current = null;
        currentResizedTransformRef.current = null;
        currentRotatedAngleRef.current = null;
        cropBoxDragRef.current = null;
        cropDragContextRef.current = null;
        setCropBoxDrag(null);

        const t1 = e.touches[0];
        const t2 = e.touches[1];
        pinchStartDistRef.current = calculateDistance(t1.clientX, t1.clientY, t2.clientX, t2.clientY);
        pinchStartZoomRef.current = zoomRef.current;
        pinchStartCenterRef.current = calculateCenter(t1.clientX, t1.clientY, t2.clientX, t2.clientY);
        pinchStartPanRef.current = { ...panRef.current };
      }
    };

    const handleTouchMove = (e: TouchEvent) => {
      if (!isCanvasPinchingRef.current || e.touches.length < 2) return;
      e.preventDefault(); // モバイルブラウザ標準の拡大やスクロールを阻止

      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const currentDist = calculateDistance(t1.clientX, t1.clientY, t2.clientX, t2.clientY);
      const newZoom = calculatePinchZoom(
        pinchStartDistRef.current,
        currentDist,
        pinchStartZoomRef.current,
        0.08,
        6.0
      );

      const currentCenter = calculateCenter(t1.clientX, t1.clientY, t2.clientX, t2.clientY);
      const centerDiffX = currentCenter.x - pinchStartCenterRef.current.x;
      const centerDiffY = currentCenter.y - pinchStartCenterRef.current.y;

      const rect = el.getBoundingClientRect();
      const focusX = pinchStartCenterRef.current.x - rect.left;
      const focusY = pinchStartCenterRef.current.y - rect.top;

      const newPanX =
        focusX -
        (focusX - pinchStartPanRef.current.x) * (newZoom / pinchStartZoomRef.current) +
        centerDiffX;
      const newPanY =
        focusY -
        (focusY - pinchStartPanRef.current.y) * (newZoom / pinchStartZoomRef.current) +
        centerDiffY;

      setZoom(newZoom);
      setPan({ x: newPanX, y: newPanY });
      scheduleSaveCamera({ x: newPanX, y: newPanY }, newZoom);
    };

    const handleTouchEnd = (e: TouchEvent) => {
      if (isCanvasPinchingRef.current && e.touches.length < 2) {
        isCanvasPinchingRef.current = false;
      }
    };

    el.addEventListener("touchstart", handleTouchStart, { passive: false });
    window.addEventListener("touchmove", handleTouchMove, { passive: false });
    window.addEventListener("touchend", handleTouchEnd, { passive: false });
    window.addEventListener("touchcancel", handleTouchEnd, { passive: false });

    return () => {
      el.removeEventListener("touchstart", handleTouchStart);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleTouchEnd);
      window.removeEventListener("touchcancel", handleTouchEnd);
    };
  }, [scheduleSaveCamera]);

  /**
   * 選択アイテムを最前面へ移動
   *
   * 変更理由: メモやグループ枠も含めたボード全体の最大 Z インデックスより上に配置するため。
   */
  const handleBringToFront = useCallback(() => {
    if (selectedItemId === null) return;
    const currentItems = itemsRef.current;
    const target = currentItems.find((it) => it.id === selectedItemId);
    if (!target) return;

    const allZ = [
      ...currentItems.map((it) => it.zIndex),
      ...notesRef.current.map((n) => n.zIndex),
      ...groupsRef.current.map((g) => g.zIndex),
    ];
    const maxZ = allZ.length > 0 ? Math.max(0, ...allZ) : 0;
    const nextZ = maxZ + 1;

    setItems((prev) => {
      const next = prev.map((it) => (it.id === target.id ? { ...it, zIndex: nextZ } : it));
      itemsRef.current = next;
      return next;
    });
    backendApi.updateBoardItem(target.id, { zIndex: nextZ }).catch((err) =>
      console.error("最前面移動の保存に失敗:", err)
    );
  }, [selectedItemId]);

  /**
   * 選択アイテムを最背面へ移動
   */
  const handleSendToBack = useCallback(() => {
    if (selectedItemId === null) return;
    const currentItems = itemsRef.current;
    const target = currentItems.find((it) => it.id === selectedItemId);
    if (!target) return;

    const allZ = [
      ...currentItems.map((it) => it.zIndex),
      ...notesRef.current.map((n) => n.zIndex),
      ...groupsRef.current.map((g) => g.zIndex),
    ];
    const minZ = allZ.length > 0 ? Math.min(0, ...allZ) : 0;
    const nextZ = minZ - 1;

    setItems((prev) => {
      const next = prev.map((it) => (it.id === target.id ? { ...it, zIndex: nextZ } : it));
      itemsRef.current = next;
      return next;
    });
    backendApi.updateBoardItem(target.id, { zIndex: nextZ }).catch((err) =>
      console.error("最背面移動の保存に失敗:", err)
    );
  }, [selectedItemId]);

  /**
   * 選択アイテムを前面へ移動（1段階手前へ、メモ・グループを含む重なり順で計算）
   */
  const handleBringForward = useCallback(() => {
    if (selectedItemId === null) return;
    type LayerRef =
      | { kind: "item"; id: number; zIndex: number }
      | { kind: "note"; id: number; zIndex: number };

    const layers: LayerRef[] = [
      ...itemsRef.current.map((it) => ({ kind: "item" as const, id: it.id, zIndex: it.zIndex })),
      ...notesRef.current.map((n) => ({ kind: "note" as const, id: n.id, zIndex: n.zIndex })),
    ].sort((a, b) => (a.zIndex !== b.zIndex ? a.zIndex - b.zIndex : a.id - b.id));

    const targetIdx = layers.findIndex((l) => l.kind === "item" && l.id === selectedItemId);
    if (targetIdx === -1) return;
    if (targetIdx === layers.length - 1) {
      handleBringToFront();
      return;
    }

    const target = layers[targetIdx];
    const above = layers[targetIdx + 1];

    let newTargetZ = above.zIndex;
    const newAboveZ = target.zIndex;
    if (newTargetZ <= newAboveZ) {
      newTargetZ = newAboveZ + 1;
    }

    const itemUpdates: Array<{ id: number; zIndex: number }> = [
      { id: target.id, zIndex: newTargetZ },
    ];
    const noteUpdates: Array<{ id: number; zIndex: number }> = [];

    if (above.kind === "item") {
      itemUpdates.push({ id: above.id, zIndex: newAboveZ });
    } else {
      noteUpdates.push({ id: above.id, zIndex: newAboveZ });
    }

    const itemZMap = new Map(itemUpdates.map((u) => [u.id, u.zIndex]));
    const noteZMap = new Map(noteUpdates.map((u) => [u.id, u.zIndex]));

    setItems((prev) => {
      const next = prev.map((it) => {
        const z = itemZMap.get(it.id);
        return z !== undefined ? { ...it, zIndex: z } : it;
      });
      itemsRef.current = next;
      return next;
    });
    if (noteUpdates.length > 0) {
      setNotes((prev) => {
        const next = prev.map((n) => {
          const z = noteZMap.get(n.id);
          return z !== undefined ? { ...n, zIndex: z } : n;
        });
        notesRef.current = next;
        return next;
      });
    }

    backendApi
      .batchUpdateBoardLayout({ items: itemUpdates, notes: noteUpdates, groups: [] })
      .catch(console.error);
  }, [selectedItemId, handleBringToFront]);

  /**
   * 選択アイテムを背面へ移動（1段階奥へ、負の zIndex も許容）
   */
  const handleSendBackward = useCallback(() => {
    if (selectedItemId === null) return;
    type LayerRef =
      | { kind: "item"; id: number; zIndex: number }
      | { kind: "note"; id: number; zIndex: number };

    const layers: LayerRef[] = [
      ...itemsRef.current.map((it) => ({ kind: "item" as const, id: it.id, zIndex: it.zIndex })),
      ...notesRef.current.map((n) => ({ kind: "note" as const, id: n.id, zIndex: n.zIndex })),
    ].sort((a, b) => (a.zIndex !== b.zIndex ? a.zIndex - b.zIndex : a.id - b.id));

    const targetIdx = layers.findIndex((l) => l.kind === "item" && l.id === selectedItemId);
    if (targetIdx === -1) return;
    if (targetIdx === 0) {
      handleSendToBack();
      return;
    }

    const target = layers[targetIdx];
    const below = layers[targetIdx - 1];

    let newTargetZ = below.zIndex;
    const newBelowZ = target.zIndex;
    if (newTargetZ >= newBelowZ) {
      newTargetZ = newBelowZ - 1;
    }

    const itemUpdates: Array<{ id: number; zIndex: number }> = [
      { id: target.id, zIndex: newTargetZ },
    ];
    const noteUpdates: Array<{ id: number; zIndex: number }> = [];

    if (below.kind === "item") {
      itemUpdates.push({ id: below.id, zIndex: newBelowZ });
    } else {
      noteUpdates.push({ id: below.id, zIndex: newBelowZ });
    }

    const itemZMap = new Map(itemUpdates.map((u) => [u.id, u.zIndex]));
    const noteZMap = new Map(noteUpdates.map((u) => [u.id, u.zIndex]));

    setItems((prev) => {
      const next = prev.map((it) => {
        const z = itemZMap.get(it.id);
        return z !== undefined ? { ...it, zIndex: z } : it;
      });
      itemsRef.current = next;
      return next;
    });
    if (noteUpdates.length > 0) {
      setNotes((prev) => {
        const next = prev.map((n) => {
          const z = noteZMap.get(n.id);
          return z !== undefined ? { ...n, zIndex: z } : n;
        });
        notesRef.current = next;
        return next;
      });
    }

    backendApi
      .batchUpdateBoardLayout({ items: itemUpdates, notes: noteUpdates, groups: [] })
      .catch(console.error);
  }, [selectedItemId, handleSendToBack]);

  /**
   * 選択アイテムの左右反転（水平反転）
   *
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像を左右反転できるようにするため（ロック中は抑止）。
   */
  const handleToggleFlipH = useCallback(() => {
    if (selectedItemId === null) return;
    const target = itemsRef.current.find((it) => it.id === selectedItemId);
    if (!target || target.isLocked) return;
    const nextFlipH = !target.flipH;
    setItems((prev) => {
      const next = prev.map((it) => (it.id === target.id ? { ...it, flipH: nextFlipH } : it));
      itemsRef.current = next;
      return next;
    });
    backendApi.updateBoardItem(target.id, { flipH: nextFlipH }).catch(console.error);
  }, [selectedItemId]);

  /**
   * 選択アイテムの上下反転（垂直反転）
   *
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像を上下反転できるようにするため（ロック中は抑止）。
   */
  const handleToggleFlipV = useCallback(() => {
    if (selectedItemId === null) return;
    const target = itemsRef.current.find((it) => it.id === selectedItemId);
    if (!target || target.isLocked) return;
    const nextFlipV = !target.flipV;
    setItems((prev) => {
      const next = prev.map((it) => (it.id === target.id ? { ...it, flipV: nextFlipV } : it));
      itemsRef.current = next;
      return next;
    });
    backendApi.updateBoardItem(target.id, { flipV: nextFlipV }).catch(console.error);
  }, [selectedItemId]);

  /**
   * 選択アイテムのクリッピングを位置補正付きでリセット（画像全体表示に戻す）
   *
   * 変更理由: 再クリッピング状態・反転・回転状態から全体表示に戻す際も、
   * 画面上のピクセル位置が不変になるよう共通ヘルパー resetCropForItem を呼び出すため。
   */
  const handleResetCrop = useCallback(() => {
    if (selectedItemId === null) return;
    resetCropForItem(selectedItemId);
  }, [selectedItemId, resetCropForItem]);

  // -------------------------------------------------------------
  // メモ（付箋）操作ハンドラ群
  // -------------------------------------------------------------

  /**
   * メモのカラー変更
   */
  const handleChangeNoteColor = useCallback((noteId: number, color: string) => {
    setNotes((prev) =>
      prev.map((n) => (n.id === noteId ? { ...n, color } : n))
    );
    backendApi.updateBoardNote(noteId, { color }).catch((err) =>
      console.error("メモカラーの保存に失敗:", err)
    );
  }, []);

  /**
   * メモのロック状態切替
   */
  const handleToggleNoteLock = useCallback((noteId: number) => {
    const target = notesRef.current.find((n) => n.id === noteId);
    if (!target) return;
    const nextLocked = !target.isLocked;
    setNotes((prev) =>
      prev.map((n) => (n.id === noteId ? { ...n, isLocked: nextLocked } : n))
    );
    backendApi.updateBoardNote(noteId, { isLocked: nextLocked }).catch((err) =>
      console.error("メモロックの保存に失敗:", err)
    );
  }, []);

  /**
   * メモの削除
   */
  const handleDeleteNote = useCallback((noteId: number) => {
    const target = notesRef.current.find((n) => n.id === noteId);
    if (!target || target.isLocked) return;
    backendApi.deleteBoardNote(noteId).then(() => {
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
      if (selectedNoteId === noteId) {
        setSelectedNoteId(null);
        setEditingNoteId(null);
      }
    }).catch((err) => console.error("メモ削除に失敗:", err));
  }, [selectedNoteId]);

  /**
   * メモの文字サイズ変更（10px〜36px）
   * @param noteId 対象メモID
   * @param fontSize 設定するフォントサイズ(px)
   */
  const handleChangeNoteFontSize = useCallback((noteId: number, fontSize: number) => {
    const clamped = Math.max(10, Math.min(36, Math.round(fontSize)));
    setNotes((prev) => {
      const next = prev.map((n) => (n.id === noteId ? { ...n, fontSize: clamped } : n));
      notesRef.current = next;
      return next;
    });
    backendApi.updateBoardNote(noteId, { fontSize: clamped }).catch((err) =>
      console.error("メモ文字サイズの保存に失敗:", err)
    );
  }, []);

  /**
   * メモの右クリックコンテキストメニュー表示
   * @param e マウスイベント
   * @param note 対象メモ
   */
  const handleNoteContextMenu = useCallback(
    (e: React.MouseEvent, note: BoardNote) => {
      e.preventDefault();
      e.stopPropagation();
      if (suppressNextContextMenuRef.current) return;
      if (noteLongPressTimerRef.current !== null) {
        window.clearTimeout(noteLongPressTimerRef.current);
        noteLongPressTimerRef.current = null;
      }
      if (editingNoteIdRef.current !== null && editingNoteIdRef.current !== note.id) {
        flushSaveEditingNote();
      }
      closeAllBoardMenus();
      setSelectedNoteId(note.id);
      setSelectedItemIds([]);
      setSelectedGroupId(null);
      setShowImageDetail(false);
      setNoteContextMenu({
        x: e.clientX,
        y: e.clientY,
        noteId: note.id,
      });
    },
    [flushSaveEditingNote, closeAllBoardMenus]
  );

  /**
   * グループ枠の静止右クリックコンテキストメニュー表示
   *
   * 変更理由: 右ドラッグ視点移動（4px以上移動）と競合しないよう `suppressNextContextMenuRef` 制御下で
   * 対象グループを選択状態にし、送信・出力・グループ操作メニューを開くため。
   *
   * @param e マウスイベント
   * @param group 対象グループ
   */
  const handleGroupContextMenu = useCallback(
    (e: React.MouseEvent, group: BoardGroup) => {
      e.preventDefault();
      e.stopPropagation();
      if (suppressNextContextMenuRef.current) return;

      flushSaveEditingNote();
      closeAllBoardMenus();
      setSelectedGroupId(group.id);
      setSelectedItemIds([]);
      setSelectedNoteId(null);
      setShowImageDetail(false);
      setGroupContextMenu({
        x: e.clientX,
        y: e.clientY,
        groupId: group.id,
      });
    },
    [flushSaveEditingNote, closeAllBoardMenus]
  );

  /**
   * キャンバス空白領域の静止右クリックコンテキストメニュー表示
   *
   * 変更理由: 要素のない余白での右クリック時にボード全体送信・出力・貼り付け・メモ追加・全体表示を
   * 素早く呼び出せるようにするため（右ドラッグパン直後や非キャンバス要素上では抑止する）。
   *
   * @param e マウスイベント
   */
  const handleCanvasContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      if (suppressNextContextMenuRef.current) return;
      if (e.target !== containerRef.current && !(e.target as HTMLElement).dataset.canvasBg) {
        return;
      }

      flushSaveEditingNote();
      closeAllBoardMenus();
      setCanvasContextMenu({
        x: e.clientX,
        y: e.clientY,
      });
    },
    [flushSaveEditingNote, closeAllBoardMenus]
  );

  /**
   * メモを最前面へ移動（グループ枠も含めた全要素の最大Z超え）
   */
  const handleBringNoteToFront = useCallback(
    (noteIdOverride?: number) => {
      const targetId = typeof noteIdOverride === "number" ? noteIdOverride : selectedNoteId;
      if (targetId === null) return;
      const target = notesRef.current.find((n) => n.id === targetId);
      if (!target) return;

      const allZ = [
        ...itemsRef.current.map((it) => it.zIndex),
        ...notesRef.current.map((n) => n.zIndex),
        ...groupsRef.current.map((g) => g.zIndex),
      ];
      const maxZ = allZ.length > 0 ? Math.max(0, ...allZ) : 0;
      const nextZ = maxZ + 1;

      setNotes((prev) => {
        const next = prev.map((n) => (n.id === target.id ? { ...n, zIndex: nextZ } : n));
        notesRef.current = next;
        return next;
      });
      backendApi.updateBoardNote(target.id, { zIndex: nextZ }).catch(console.error);
    },
    [selectedNoteId]
  );

  /**
   * メモを最背面へ移動（グループ枠も含めた全要素の最小Z未満へ）
   */
  const handleSendNoteToBack = useCallback(
    (noteIdOverride?: number) => {
      const targetId = typeof noteIdOverride === "number" ? noteIdOverride : selectedNoteId;
      if (targetId === null) return;
      const target = notesRef.current.find((n) => n.id === targetId);
      if (!target) return;

      const allZ = [
        ...itemsRef.current.map((it) => it.zIndex),
        ...notesRef.current.map((n) => n.zIndex),
        ...groupsRef.current.map((g) => g.zIndex),
      ];
      const minZ = allZ.length > 0 ? Math.min(0, ...allZ) : 0;
      const nextZ = minZ - 1;

      setNotes((prev) => {
        const next = prev.map((n) => (n.id === target.id ? { ...n, zIndex: nextZ } : n));
        notesRef.current = next;
        return next;
      });
      backendApi.updateBoardNote(target.id, { zIndex: nextZ }).catch(console.error);
    },
    [selectedNoteId]
  );

  /**
   * 画像詳細情報パネルの表示切替
   */
  const handleToggleImageDetail = useCallback(() => {
    if (selectedItemId === null) return;
    setShowImageDetail((prev) => !prev);
  }, [selectedItemId]);

  /**
   * ボード上の全要素（画像アイテム・テキストメモ・グループ枠）の統合自動並び替え
   *
   * 変更理由: `preserveSize` と `uniformWidth`（中央値横幅揃え）の2モードを提供し、
   * ロック済み要素の保護およびグループ単位の構造維持を実現した上で `batchUpdateBoardLayout` で一括永続化するため。
   *
   * @param mode 自動並べ替えモード
   */
  const handleAutoArrange = useCallback(
    async (mode: MoodboardLayoutMode = "preserveSize") => {
      const currentItems = itemsRef.current;
      const currentNotes = notesRef.current;
      const currentGroups = groupsRef.current;
      if (currentItems.length === 0 && currentNotes.length === 0) return;

      const { itemUpdates, noteUpdates, overallBounds } = computeMoodboardAutoLayout({
        items: currentItems,
        notes: currentNotes,
        groups: currentGroups,
        mode,
      });

      const itemUpdateMap = new Map(itemUpdates.map((u) => [u.id, u]));
      const noteUpdateMap = new Map(noteUpdates.map((u) => [u.id, u]));

      const nextItems = currentItems.map((it) => {
        const u = itemUpdateMap.get(it.id);
        return u ? { ...it, ...u } : it;
      });
      const nextNotes = currentNotes.map((n) => {
        const u = noteUpdateMap.get(n.id);
        return u ? { ...n, ...u } : n;
      });

      setItems(nextItems);
      itemsRef.current = nextItems;
      setNotes(nextNotes);
      notesRef.current = nextNotes;

      // カメラを配置後の全要素バウンディングボックス中央へ自動フィット
      const container = containerRef.current;
      if (container && overallBounds) {
        const containerW = container.clientWidth || 1000;
        const containerH = container.clientHeight || 700;
        const padding = isCompact ? 48 : 80;
        const contentW = Math.max(1, overallBounds.width);
        const contentH = Math.max(1, overallBounds.height);

        const fitZoom = Math.min(
          1.0,
          Math.max(
            0.12,
            Math.min(
              (containerW - padding * 2) / contentW,
              (containerH - padding * 2) / contentH
            )
          )
        );

        const centerX = (overallBounds.minX + overallBounds.maxX) / 2;
        const centerY = (overallBounds.minY + overallBounds.maxY) / 2;
        const newPanX = Math.round(containerW / 2 - centerX * fitZoom);
        const newPanY = Math.round(containerH / 2 - centerY * fitZoom);

        setZoom(fitZoom);
        setPan({ x: newPanX, y: newPanY });
        scheduleSaveCamera({ x: newPanX, y: newPanY }, fitZoom);
      }

      if (itemUpdates.length === 0 && noteUpdates.length === 0) {
        return;
      }

      try {
        await backendApi.batchUpdateBoardLayout({
          items: itemUpdates,
          notes: noteUpdates,
          groups: [],
        });
      } catch (err) {
        console.error("自動並び替えの保存に失敗しました:", err);
      }
    },
    [isCompact, scheduleSaveCamera]
  );

  /**
   * クライアント座標（省略時はキャンバス中央）をムードボード上のワールド座標へ変換する
   */
  const clientToWorldPos = useCallback(
    (clientPos?: { x: number; y: number } | null): { x: number; y: number } => {
      const container = containerRef.current;
      const rect = container?.getBoundingClientRect();
      const curPan = panRef.current;
      const curZoom = zoomRef.current || 1;

      if (
        clientPos &&
        rect &&
        clientPos.x >= rect.left &&
        clientPos.x <= rect.right &&
        clientPos.y >= rect.top &&
        clientPos.y <= rect.bottom
      ) {
        return {
          x: Math.round((clientPos.x - rect.left - curPan.x) / curZoom),
          y: Math.round((clientPos.y - rect.top - curPan.y) / curZoom),
        };
      }

      const w = rect?.width || container?.clientWidth || 800;
      const h = rect?.height || container?.clientHeight || 600;
      return {
        x: Math.round((w / 2 - curPan.x) / curZoom),
        y: Math.round((h / 2 - curPan.y) / curZoom),
      };
    },
    []
  );

  /**
   * ボードアイテム追加後のステート更新および新規アイテム選択
   */
  const applyBoardItemsUpdate = useCallback(
    (updatedItems: BoardItem[]) => {
      const prevIds = new Set(itemsRef.current.map((it) => it.id));
      const added = updatedItems.filter((it) => !prevIds.has(it.id));
      setItems(updatedItems);
      itemsRef.current = updatedItems;
      if (added.length > 0) {
        const lastAdded = added[added.length - 1];
        setSelectedItemIds([lastAdded.id]);
        setSelectedGroupId(null);
        setSelectedNoteId(null);
      }
      backendApi.getBoards().then(setBoards).catch(() => {});
    },
    [setBoards]
  );

  /**
   * 外部からドロップされた画像ファイルパス群をボードへ登録・配置する
   */
  const handleDropFilePaths = useCallback(
    async (paths: string[], clientPos?: { x: number; y: number } | null) => {
      if (!activeBoardId || paths.length === 0) return;
      const worldPos = clientToWorldPos(clientPos);
      try {
        const updatedItems = await backendApi.addDroppedFilesToBoard(
          activeBoardId,
          paths,
          worldPos.x,
          worldPos.y
        );
        applyBoardItemsUpdate(updatedItems);
      } catch (err: any) {
        await alertDialog(t("moodboard.dropFailed", { error: err?.message || String(err) }));
      }
    },
    [activeBoardId, clientToWorldPos, applyBoardItemsUpdate, t]
  );

  /**
   * クリップボードまたはブラウザFileオブジェクトの画像Blobをボードへ保存・配置する
   * 変更理由: Base64 Data URL による高効率・省メモリ転送に対応し、
   * ブラウザから「画像をコピー」して貼り付けた場合も出典URL（sourceUrl）を保持可能にする。
   */
  const handlePasteImageBlob = useCallback(
    async (
      blob: Blob,
      clientPos?: { x: number; y: number } | null,
      sourceUrl?: string
    ) => {
      if (!activeBoardId) return;
      const worldPos = clientToWorldPos(clientPos ?? lastPointerClientPosRef.current);
      try {
        const dataUrl = await readBlobAsDataUrl(blob);
        const mime = (blob.type || "").toLowerCase();
        let ext = "png";
        if (mime.includes("jpeg") || mime.includes("jpg")) ext = "jpg";
        else if (mime.includes("webp")) ext = "webp";
        else if (mime.includes("gif")) ext = "gif";
        else if (mime.includes("bmp")) ext = "bmp";

        const updatedItems = sourceUrl
          ? await backendApi.addWebImageToBoard(activeBoardId, {
              imageData: dataUrl,
              extension: ext,
              sourceUrl,
              x: worldPos.x,
              y: worldPos.y,
            })
          : await backendApi.addClipboardImageToBoard(activeBoardId, {
              imageData: dataUrl,
              extension: ext,
              x: worldPos.x,
              y: worldPos.y,
            });
        applyBoardItemsUpdate(updatedItems);
      } catch (err: any) {
        await alertDialog(t("moodboard.pasteFailed", { error: err?.message || String(err) }));
      }
    },
    [activeBoardId, clientToWorldPos, applyBoardItemsUpdate, t]
  );

  /**
   * クリップボードから画像を読み取って配置する（ツールバー・キャンバス右クリック共通）
   *
   * @param clientPos 配置基準となるクライアント座標（省略時は現在カーソルまたはキャンバス中央）
   */
  const handleToolbarPasteClick = useCallback(
    async (clientPos?: { x: number; y: number } | null) => {
      if (!navigator.clipboard || !navigator.clipboard.read) {
        await alertDialog(t("moodboard.pasteEmpty"));
        return;
      }
      try {
        const clipboardItems = await navigator.clipboard.read();
        for (const item of clipboardItems) {
          const imgType = item.types.find((type) => type.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            await handlePasteImageBlob(blob, clientPos ?? null);
            return;
          }
        }
        await alertDialog(t("moodboard.pasteEmpty"));
      } catch (err: any) {
        await alertDialog(t("moodboard.pasteFailed", { error: err?.message || String(err) }));
      }
    },
    [handlePasteImageBlob, t]
  );

  // 送信先候補一覧（有効なプラグインアクション・カスタム外部アプリ・OS既定アプリ）
  const boardSendAppTargets = useMemo(
    () =>
      resolveBoardSendAppTargets({
        pluginActions,
        appSettings,
        locale,
        defaultAppLabel: t("moodboard.exportOpenDefaultApp"),
      }),
    [pluginActions, appSettings, locale, t]
  );

  /**
   * 指定された出力スコープ（ボード全体 / グループ / 複数選択）に対応する描画対象要素と表示ラベルを解決する
   *
   * 変更理由: PNG生成・クリップボードコピー・PNG保存・外部アプリ起動の間でスコープ解釈とラベル生成が
   * 食い違わないように単一ヘルパーへ集約するため。
   *
   * @param scope 出力対象スコープ
   * @return 対象アイテム・メモ・グループ配列、ファイル名用スコープ名、およびトースト表示用ラベル
   */
  const resolveExportScopeData = useCallback(
    (scope: MoodboardExportScope) => {
      if (scope.kind === "group") {
        const group = groupsRef.current.find((g) => g.id === scope.groupId);
        if (!group) {
          return {
            items: [] as BoardItem[],
            notes: [] as BoardNote[],
            groups: [] as BoardGroup[],
            scopeName: null as string | null,
            toastScopeLabel: t("moodboard.defaultGroupName"),
          };
        }
        const collected = collectGroupExportElements({
          group,
          items: itemsRef.current,
          notes: notesRef.current,
          includeGroupFrame: exportIncludeGroupFrame,
          includeOverlappingNotes: exportIncludeGroupNotes,
        });
        const groupTitle = group.name || t("moodboard.defaultGroupName");
        return {
          items: collected.items,
          notes: collected.notes,
          groups: collected.groups,
          scopeName: groupTitle,
          toastScopeLabel: t("moodboard.sendScopeGroupHeader", { name: groupTitle }),
        };
      }

      if (scope.kind === "selection") {
        const idSet = new Set(scope.itemIds);
        const selectedItems = itemsRef.current.filter((it) => idSet.has(it.id));
        const selectionLabel = t("moodboard.sendScopeSelectionHeader", {
          count: selectedItems.length,
        });
        return {
          items: selectedItems,
          notes: [] as BoardNote[],
          groups: [] as BoardGroup[],
          scopeName: selectionLabel,
          toastScopeLabel: selectionLabel,
        };
      }

      return {
        items: itemsRef.current,
        notes: notesRef.current,
        groups: groupsRef.current,
        scopeName: null as string | null,
        toastScopeLabel: t("moodboard.sendScopeBoardHeader"),
      };
    },
    [exportIncludeGroupFrame, exportIncludeGroupNotes, t]
  );

  /**
   * 指定スコープの要素を1枚のPNG画像バイト列としてレンダリングする共通ヘルパー
   *
   * @param scope 出力対象スコープ（省略時はボード全体）
   * @return 生成されたPNGバイト列（対象要素が存在しない場合は `null`）
   */
  const buildScopedExportPngBytes = useCallback(
    async (scope: MoodboardExportScope = { kind: "board" }): Promise<Uint8Array | null> => {
      if (!board) return null;
      flushSaveEditingNote();
      const scoped = resolveExportScopeData(scope);
      if (scoped.items.length === 0 && scoped.notes.length === 0) {
        return null;
      }
      return await renderMoodboardToPngBytes({
        board,
        items: scoped.items,
        notes: scoped.notes,
        groups: scoped.groups,
        transparentBg: exportTransparentBg,
      });
    },
    [board, exportTransparentBg, flushSaveEditingNote, resolveExportScopeData]
  );

  /**
   * 1. 指定スコープを1枚の画像としてOSクリップボードにコピーする
   *
   * 変更理由: ボード全体・単一グループ・複数選択範囲のいずれも同一のクリップボード転送処理と
   * Web Clipboard フォールバックを共有するため。
   *
   * @param scope 出力対象スコープ（省略時はボード全体）
   */
  const handleExportCopyClipboard = useCallback(
    async (scope: MoodboardExportScope = { kind: "board" }) => {
      if (isExporting || !board) return;
      closeAllBoardMenus();
      setIsExporting(true);
      showCopyToast(t("moodboard.exportRendering"), 1500);
      try {
        const scoped = resolveExportScopeData(scope);
        const pngBytes = await buildScopedExportPngBytes(scope);
        if (!pngBytes) return;

        let copied = false;
        try {
          await backendApi.copyPngBytesToClipboard(pngBytes);
          copied = true;
        } catch {
          // Web/モバイル環境向けのブラウザClipboard APIフォールバック
          if (
            typeof navigator !== "undefined" &&
            navigator.clipboard &&
            typeof navigator.clipboard.write === "function" &&
            typeof ClipboardItem !== "undefined"
          ) {
            const blob = new Blob([pngBytes.buffer as ArrayBuffer], { type: "image/png" });
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            copied = true;
          }
        }

        if (copied) {
          showCopyToast(
            scope.kind === "board"
              ? t("moodboard.exportCopiedToast")
              : t("moodboard.exportScopeCopiedToast", { scope: scoped.toastScopeLabel }),
            3000
          );
        } else {
          throw new Error("Clipboard API unavailable");
        }
      } catch (err: any) {
        await alertDialog(t("moodboard.exportFailed", { error: err?.message || String(err) }));
      } finally {
        setIsExporting(false);
      }
    },
    [isExporting, board, closeAllBoardMenus, resolveExportScopeData, buildScopedExportPngBytes, t]
  );

  /**
   * 2. 指定スコープを1枚のPNGファイルとして保存する
   *
   * @param scope 出力対象スコープ（省略時はボード全体）
   */
  const handleExportSavePng = useCallback(
    async (scope: MoodboardExportScope = { kind: "board" }) => {
      if (isExporting || !board) return;
      closeAllBoardMenus();
      setIsExporting(true);
      try {
        const scoped = resolveExportScopeData(scope);
        const baseName = buildExportScopeLabel(board.name || "moodboard", scoped.scopeName);
        const defaultFileName = `${baseName}.png`;
        let targetPath: string | null = null;

        if (!isMobileEnvironment() && isTauriEnvironment()) {
          const selected = await saveDialog({
            defaultPath: defaultFileName,
            filters: [{ name: "PNG Image", extensions: ["png"] }],
          });
          if (!selected) {
            setIsExporting(false);
            return;
          }
          targetPath = typeof selected === "string" ? selected : null;
        }

        showCopyToast(t("moodboard.exportRendering"), 1500);
        const pngBytes = await buildScopedExportPngBytes(scope);
        if (!pngBytes) return;

        const savedPath = await backendApi.saveBoardExportPng({
          pngBytes,
          targetPath,
          defaultFileName,
        });
        showCopyToast(t("moodboard.exportSavedToast", { path: savedPath }), 3500);
      } catch (err: any) {
        await alertDialog(t("moodboard.exportFailed", { error: err?.message || String(err) }));
      } finally {
        setIsExporting(false);
      }
    },
    [isExporting, board, closeAllBoardMenus, resolveExportScopeData, buildScopedExportPngBytes, t]
  );

  /**
   * 3. 指定スコープを1枚の画像として一時出力し、指定されたドローソフトや外部アプリで直接開く
   *
   * @param target 送信先外部アプリ候補
   * @param scope 出力対象スコープ（省略時はボード全体）
   */
  const handleExportOpenInApp = useCallback(
    async (target: BoardSendAppTarget, scope: MoodboardExportScope = { kind: "board" }) => {
      if (isExporting || !board) return;
      closeAllBoardMenus();
      setIsExporting(true);
      showCopyToast(t("moodboard.exportRendering"), 1500);
      try {
        const scoped = resolveExportScopeData(scope);
        const pngBytes = await buildScopedExportPngBytes(scope);
        if (!pngBytes) return;

        const boardNameWithScope = buildExportScopeLabel(
          board.name || "moodboard",
          scoped.scopeName
        );
        await backendApi.openBoardExportInApp({
          pngBytes,
          boardName: boardNameWithScope,
          appTarget: target.appTarget,
          customArgs: target.customArgs,
        });
        showCopyToast(
          scope.kind === "board"
            ? t("moodboard.exportOpenedInAppToast", { app: target.label })
            : t("moodboard.exportScopeOpenedInAppToast", {
                app: target.label,
                scope: scoped.toastScopeLabel,
              }),
          3000
        );
      } catch (err: any) {
        await alertDialog(t("moodboard.exportFailed", { error: err?.message || String(err) }));
      } finally {
        setIsExporting(false);
      }
    },
    [isExporting, board, closeAllBoardMenus, resolveExportScopeData, buildScopedExportPngBytes, t]
  );

  /**
   * モバイルバックドロップのタップ貫通防止イベントハンドラ群を生成する
   *
   * 変更理由: onPointerDown 内で即座にメニューを閉じて DOM を破棄すると、指を離した後の
   * click イベントが背後のツールバーボタンやキャンバス要素へ貫通する恐れがあるため、
   * onPointerDown では伝播抑止のみ行い、onTouchEnd / onClick（いずれも target === currentTarget）で閉じる。
   *
   * @param touchStartedRef バックドロップ上でタッチ開始されたかどうかの状態Ref
   * @param onClose クローズ確定時に実行するコールバック
   * @return バックドロップ要素へ付与するイベントハンドラ群
   */
  const createBackdropHandlers = useCallback(
    (touchStartedRef: React.MutableRefObject<boolean>, onClose: () => void) => ({
      onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        e.stopPropagation();
      },
      onTouchStart: (e: React.TouchEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) return;
        touchStartedRef.current = true;
        e.stopPropagation();
      },
      onTouchEnd: (e: React.TouchEvent<HTMLDivElement>) => {
        const started = touchStartedRef.current;
        touchStartedRef.current = false;
        if (e.target !== e.currentTarget || !started) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      },
      onTouchCancel: () => {
        touchStartedRef.current = false;
      },
      onClick: (e: React.MouseEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      },
    }),
    []
  );

  // Tauri Webview ドラッグ＆ドロップイベント監視（外部画像ファイルの直接配置・キャンセルガード付き）
  useEffect(() => {
    if (!isTauriEnvironment() || !activeBoardId) return;

    let cancelled = false;
    let unlistenFn: (() => void) | null = null;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => {
        if (cancelled) return;
        getCurrentWebview()
          .onDragDropEvent((event) => {
            if (cancelled) return;
            if (useAppStore.getState().currentView !== "board" || useAppStore.getState().isViewerOpen) {
              setIsExternalFileDragOver(false);
              return;
            }
            const payload = event.payload;
            if (payload.type === "enter" || payload.type === "over") {
              setIsExternalFileDragOver(true);
            } else if (payload.type === "leave") {
              setIsExternalFileDragOver(false);
            } else if (payload.type === "drop") {
              setIsExternalFileDragOver(false);
              const paths = payload.paths;
              if (paths && paths.length > 0) {
                const dpr = window.devicePixelRatio || 1;
                const clientPos = payload.position
                  ? { x: payload.position.x / dpr, y: payload.position.y / dpr }
                  : lastPointerClientPosRef.current;
                handleDropFilePaths(paths, clientPos);
              }
            }
          })
          .then((unlisten) => {
            if (cancelled) {
              unlisten();
            } else {
              unlistenFn = unlisten;
            }
          })
          .catch(console.error);
      })
      .catch(console.error);

    return () => {
      cancelled = true;
      if (unlistenFn) unlistenFn();
    };
  }, [activeBoardId, handleDropFilePaths]);

  // クリップボード貼り付け (Ctrl+V / Paste イベント) の監視
  useEffect(() => {
    const handleWindowPaste = (e: ClipboardEvent) => {
      if (useAppStore.getState().currentView !== "board" || useAppStore.getState().isViewerOpen) {
        return;
      }
      if (editingNoteIdRef.current !== null) return;
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (["INPUT", "TEXTAREA"].includes(activeEl.tagName) || activeEl.isContentEditable)
      ) {
        return;
      }

      const clipboardData = e.clipboardData;
      const itemsList = clipboardData?.items;
      if (!itemsList) return;

      // ブラウザ上で「画像をコピー」された場合、text/html 内の元URLも同期抽出する
      const { sourceUrl } = clipboardData
        ? extractUrlsFromDataTransfer(clipboardData)
        : { sourceUrl: undefined };

      for (let i = 0; i < itemsList.length; i++) {
        const item = itemsList[i];
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            handlePasteImageBlob(blob, lastPointerClientPosRef.current, sourceUrl);
            return;
          }
        }
      }
    };

    window.addEventListener("paste", handleWindowPaste);
    return () => {
      window.removeEventListener("paste", handleWindowPaste);
    };
  }, [handlePasteImageBlob]);

  // キーボードショートカット（PureRef互換・macOS Cmd対応・修飾キー誤爆防止）
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 単一画像ビューアモーダル表示中は裏のムードボード操作を無効化する
      if (useAppStore.getState().isViewerOpen) return;
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl &&
        (["INPUT", "TEXTAREA"].includes(targetEl.tagName) || targetEl.isContentEditable)
      ) {
        return;
      }

      const hasNoModifiers = !e.ctrlKey && !e.metaKey && !e.altKey;

      // Esc でクリッピング終了または選択解除
      if (e.key === "Escape") {
        if (isCropping) {
          e.preventDefault();
          setIsCropping(false);
          return;
        }
        if (
          selectedItemIds.length > 0 ||
          selectedGroupId !== null ||
          selectedNoteId !== null ||
          showImageDetail ||
          isMultiSelectMode
        ) {
          e.preventDefault();
          setSelectedItemIds([]);
          setSelectedGroupId(null);
          setSelectedNoteId(null);
          setShowImageDetail(false);
          setIsMultiSelectMode(false);
        }
        return;
      }

      // Ctrl(Cmd)+G でグループ作成、Ctrl(Cmd)+Shift+G でグループ解除
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "g" || e.key === "G")) {
        e.preventDefault();
        if (e.shiftKey) {
          if (selectedGroupId !== null) {
            handleUngroup(selectedGroupId);
          } else if (selectedItemId !== null) {
            const targetItem = itemsRef.current.find((it) => it.id === selectedItemId);
            if (targetItem?.groupId != null) {
              handleUngroup(targetItem.groupId);
            }
          }
        } else if (selectedItemIds.length >= 2) {
          handleCreateGroup();
        }
        return;
      }

      // 削除（複数選択・単一選択アイテム、およびメモ）
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedItemIds.length > 0 && !isCropping) {
          e.preventDefault();
          handleDeleteSelectedItems();
          return;
        }
        if (selectedNoteId !== null && editingNoteId === null) {
          e.preventDefault();
          handleDeleteNote(selectedNoteId);
          return;
        }
      }

      // 詳細情報トグル (単体 Iキー)
      if ((e.key === "i" || e.key === "I") && hasNoModifiers) {
        if (selectedItemId !== null) {
          e.preventDefault();
          handleToggleImageDetail();
        }
        return;
      }

      // Ctrl + C / Cmd + C で選択中アイテムの画像本体（クロップ・反転・回転反映）をシステムクリップボードへコピー
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "c" || e.key === "C")) {
        if (selectedItemId !== null) {
          const target = itemsRef.current.find((it) => it.id === selectedItemId);
          if (target) {
            e.preventDefault();
            const eff = getEffectiveItemRect(target);
            copyImageWithToast({
              imageId: target.imageId,
              rev: target.rev,
              crop: isCropActive(eff.crop) ? eff.crop : undefined,
              flipH: target.flipH,
              flipV: target.flipV,
              rotation: target.rotation,
            });
          }
        }
        return;
      }

      // クリッピングモード切替 (単体 Cキー、ロック中は無効)
      if ((e.key === "c" || e.key === "C") && hasNoModifiers) {
        if (selectedItemId !== null) {
          const target = itemsRef.current.find((it) => it.id === selectedItemId);
          if (target && !target.isLocked) {
            e.preventDefault();
            setIsCropping((prev) => !prev);
          }
        }
        return;
      }

      // Enterでクリッピング確定
      if (e.key === "Enter" && isCropping) {
        e.preventDefault();
        setIsCropping(false);
        return;
      }

      // グループ選択時の重なり順ショートカット (PageUp / PageDown)
      if (selectedGroupId !== null && !isCropping) {
        if (e.key === "PageUp") {
          e.preventDefault();
          handleShiftGroupZ(selectedGroupId, "front");
          return;
        }
        if (e.key === "PageDown") {
          e.preventDefault();
          handleShiftGroupZ(selectedGroupId, "back");
          return;
        }
      }

      // 単一アイテム選択時の重なり順・反転ショートカット
      if (selectedItemId !== null && !isCropping) {
        if (e.key === "PageUp" || ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "]")) {
          e.preventDefault();
          if (e.shiftKey) {
            handleBringToFront();
          } else {
            handleBringForward();
          }
        } else if (e.key === "PageDown" || ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === "[")) {
          e.preventDefault();
          if (e.shiftKey) {
            handleSendToBack();
          } else {
            handleSendBackward();
          }
        } else if (e.key === "]" && hasNoModifiers) {
          e.preventDefault();
          handleBringForward();
        } else if (e.key === "[" && hasNoModifiers) {
          e.preventDefault();
          handleSendBackward();
        }

        // 画像反転ショートカット: Hキー（左右反転）、Vキー（上下反転）※ Ctrl+V 等を誤爆させない
        if ((e.key === "h" || e.key === "H") && hasNoModifiers) {
          e.preventDefault();
          handleToggleFlipH();
        } else if ((e.key === "v" || e.key === "V") && hasNoModifiers) {
          e.preventDefault();
          handleToggleFlipV();
        }
      }

      // クリッピング中のリセット (単体 Rキー)
      if (isCropping && (e.key === "r" || e.key === "R") && hasNoModifiers) {
        e.preventDefault();
        handleResetCrop();
      }

      // Spaceキーによるキャンバスパン準備
      if (e.code === "Space") {
        isSpacePressedRef.current = true;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        isSpacePressedRef.current = false;
      }
    };

    const handleWindowBlur = () => {
      isSpacePressedRef.current = false;
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleWindowBlur);
    };
  }, [
    selectedItemId,
    selectedItemIds,
    selectedGroupId,
    selectedNoteId,
    editingNoteId,
    isCropping,
    showImageDetail,
    isMultiSelectMode,
    handleCreateGroup,
    handleUngroup,
    handleDeleteSelectedItems,
    handleDeleteNote,
    handleToggleImageDetail,
    handleShiftGroupZ,
    handleBringToFront,
    handleBringForward,
    handleSendBackward,
    handleSendToBack,
    handleToggleFlipH,
    handleToggleFlipV,
    handleResetCrop,
  ]);

  /**
   * グローバルなポインターアップ・安全ガードリスナー
   *
   * 変更理由: マウスや指をコンテナ外で離したり、他UI要素上で離した場合でも
   * 確実にドラッグ状態を終了し位置を保存するため。
   */
  useEffect(() => {
    const handleGlobalPointerUp = () => {
      if (
        rightPanCandidateRef.current ||
        isDraggingCanvasRef.current ||
        isDraggingMarqueeRef.current ||
        isDraggingGroupRef.current ||
        isDraggingItemRef.current ||
        isResizingItemRef.current ||
        isRotatingItemRef.current ||
        isDraggingNoteRef.current ||
        isResizingNoteRef.current ||
        isDraggingCropRef.current
      ) {
        handlePointerUp();
      }
    };

    window.addEventListener("pointerup", handleGlobalPointerUp);
    window.addEventListener("pointercancel", handleGlobalPointerUp);
    window.addEventListener("mouseup", handleGlobalPointerUp);
    return () => {
      window.removeEventListener("pointerup", handleGlobalPointerUp);
      window.removeEventListener("pointercancel", handleGlobalPointerUp);
      window.removeEventListener("mouseup", handleGlobalPointerUp);
    };
  }, [handlePointerUp]);

  const selectedNote = notes.find((n) => n.id === selectedNoteId) ?? null;
  const selectedGroup = groups.find((g) => g.id === selectedGroupId) ?? null;
  const selectedGroupMemberCount = selectedGroup
    ? items.filter((it) => it.groupId === selectedGroup.id).length
    : 0;
  const hasUnlockedSelectedItem = selectedItemIds.some((id) => {
    const it = items.find((item) => item.id === id);
    return Boolean(it && !it.isLocked);
  });

  const maxZIndex = items.reduce(
    (max, it) => Math.max(max, it.zIndex),
    notes.reduce(
      (max, n) => Math.max(max, n.zIndex),
      groups.reduce((max, g) => Math.max(max, g.zIndex), 0)
    )
  );

  /**
   * ボード上の右クリック／長押しメニュー（メモ・グループ・キャンバス）の共通シェル描画ヘルパー
   *
   * 変更理由: モバイル時のタップ貫通防止バックドロップ＋ボトムシート枠と、デスクトップ時の
   * `computeFloatingMenuPosition` 画面端クランプ枠を単一ヘルパーへ統合して重複を排除するため。
   */
  const renderBoardMenuShell = (params: {
    anchor: { x: number; y: number };
    menuRef: React.RefObject<HTMLDivElement>;
    measuredSize: { width: number; height: number } | null;
    defaultWidth: number;
    defaultHeight: number;
    desktopWidthClass: string;
    backdropTouchRef: React.MutableRefObject<boolean>;
    onClose: () => void;
    headerIcon: React.ReactNode;
    headerTitle: string;
    body: React.ReactNode;
  }) => {
    if (isCompact) {
      return (
        <div
          {...createBackdropHandlers(params.backdropTouchRef, params.onClose)}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-[1px] flex items-end justify-center"
        >
          <div
            ref={params.menuRef}
            data-allow-scroll="true"
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              paddingBottom: "max(0.75rem, var(--sab))",
              touchAction: "pan-y",
            }}
            className="w-full max-w-lg bg-surface border-t border-border rounded-t-2xl shadow-2xl max-h-[75dvh] overflow-y-auto overscroll-contain text-sm text-textPrimary select-none animate-in fade-in duration-100"
          >
            <div className="sticky top-0 z-10 bg-surface border-b border-border/50 pt-2 pb-1.5 px-4">
              <div className="w-10 h-1 rounded-full bg-border mx-auto mb-2" />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-textSecondary min-w-0">
                  {params.headerIcon}
                  <span className="truncate">{params.headerTitle}</span>
                </div>
                <button
                  type="button"
                  onClick={params.onClose}
                  title={t("common.close")}
                  className="p-2 -mr-2 rounded-full text-textSecondary hover:text-textPrimary hover:bg-surfaceLight/60 transition cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="py-1.5">{params.body}</div>
          </div>
        </div>
      );
    }

    const metrics = readViewportMetrics();
    const pos = computeFloatingMenuPosition({
      anchorX: params.anchor.x,
      anchorY: params.anchor.y,
      menuWidth: params.measuredSize?.width ?? params.defaultWidth,
      menuHeight: params.measuredSize?.height ?? params.defaultHeight,
      viewportWidth: metrics.viewportWidth,
      viewportHeight: metrics.viewportHeight,
      safeArea: metrics.safeArea,
      isCompact: false,
    });

    return (
      <div
        ref={params.menuRef}
        data-allow-scroll="true"
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          position: "fixed",
          left: pos.x,
          top: pos.y,
          maxWidth: pos.maxWidth,
          maxHeight: pos.maxHeight,
          zIndex: 9999,
        }}
        className={`${params.desktopWidthClass} bg-surface border border-border rounded-xl shadow-2xl py-1.5 text-xs text-textPrimary select-none animate-in fade-in duration-100 overflow-y-auto`}
      >
        <div className="px-3 py-1 text-[10px] font-semibold text-textSecondary border-b border-border/50 flex items-center gap-1.5 mb-1">
          {params.headerIcon}
          <span className="truncate">{params.headerTitle}</span>
        </div>
        {params.body}
      </div>
    );
  };

  // 上部ツールバー用（ボード全体）送信・出力メニュー要素
  const toolbarSendMenu = (
    <MoodboardSendMenu
      isOpen={isExportMenuOpen}
      isCompact={isCompact}
      isExporting={isExporting}
      title={t("moodboard.sendScopeBoardHeader")}
      appTargets={boardSendAppTargets}
      transparentBg={exportTransparentBg}
      onChangeTransparentBg={setExportTransparentBg}
      onSendToApp={(target) => handleExportOpenInApp(target, { kind: "board" })}
      onCopyClipboard={() => handleExportCopyClipboard({ kind: "board" })}
      onSavePng={() => handleExportSavePng({ kind: "board" })}
      onOpenAppSettings={openContextMenuSettings}
      onClose={() => setIsExportMenuOpen(false)}
      placement="bottom-right"
      menuRef={exportPopoverRef}
      backdropHandlers={createBackdropHandlers(exportBackdropTouchStartedRef, () =>
        setIsExportMenuOpen(false)
      )}
    />
  );

  // GroupActionBar用（グループ / 複数選択）送信・出力メニュー要素
  const renderActionBarSendMenu = () => {
    if (actionBarSendMenuScope === "group" && selectedGroup) {
      const groupScope: MoodboardExportScope = { kind: "group", groupId: selectedGroup.id };
      const groupTitle = selectedGroup.name || t("moodboard.defaultGroupName");
      const overlappingNotes = collectGroupExportElements({
        group: selectedGroup,
        items,
        notes,
      }).overlappingNoteCount;
      return (
        <MoodboardSendMenu
          isOpen
          isCompact={isCompact}
          isExporting={isExporting}
          title={t("moodboard.sendScopeGroupHeader", { name: groupTitle })}
          appTargets={boardSendAppTargets}
          transparentBg={exportTransparentBg}
          onChangeTransparentBg={setExportTransparentBg}
          showGroupFrameOption
          includeGroupFrame={exportIncludeGroupFrame}
          onChangeIncludeGroupFrame={setExportIncludeGroupFrame}
          groupNotesCount={overlappingNotes}
          includeGroupNotes={exportIncludeGroupNotes}
          onChangeIncludeGroupNotes={setExportIncludeGroupNotes}
          onSendToApp={(target) => handleExportOpenInApp(target, groupScope)}
          onCopyClipboard={() => handleExportCopyClipboard(groupScope)}
          onSavePng={() => handleExportSavePng(groupScope)}
          onOpenAppSettings={openContextMenuSettings}
          onClose={() => setActionBarSendMenuScope(null)}
          placement="top-center"
          menuRef={actionBarSendPopoverRef}
          backdropHandlers={createBackdropHandlers(actionBarBackdropTouchStartedRef, () =>
            setActionBarSendMenuScope(null)
          )}
        />
      );
    }

    if (actionBarSendMenuScope === "selection" && selectedItemIds.length >= 2) {
      const selectionScope: MoodboardExportScope = {
        kind: "selection",
        itemIds: selectedItemIds,
      };
      return (
        <MoodboardSendMenu
          isOpen
          isCompact={isCompact}
          isExporting={isExporting}
          title={t("moodboard.sendScopeSelectionHeader", {
            count: selectedItemIds.length,
          })}
          appTargets={boardSendAppTargets}
          transparentBg={exportTransparentBg}
          onChangeTransparentBg={setExportTransparentBg}
          onSendToApp={(target) => handleExportOpenInApp(target, selectionScope)}
          onCopyClipboard={() => handleExportCopyClipboard(selectionScope)}
          onSavePng={() => handleExportSavePng(selectionScope)}
          onOpenAppSettings={openContextMenuSettings}
          onClose={() => setActionBarSendMenuScope(null)}
          placement="top-center"
          menuRef={actionBarSendPopoverRef}
          backdropHandlers={createBackdropHandlers(actionBarBackdropTouchStartedRef, () =>
            setActionBarSendMenuScope(null)
          )}
        />
      );
    }

    return null;
  };

  return (
    <div
      ref={containerRef}
      onPointerDown={handleCanvasPointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onContextMenuCapture={(e) => {
        if (suppressNextContextMenuRef.current) {
          e.preventDefault();
          e.stopPropagation();
          suppressNextContextMenuRef.current = false;
          if (suppressContextMenuTimerRef.current !== null) {
            window.clearTimeout(suppressContextMenuTimerRef.current);
            suppressContextMenuTimerRef.current = null;
          }
        }
      }}
      onContextMenu={handleCanvasContextMenu}
      onDragOver={(e) => {
        // ファイルまたはURL、HTML等のドラッグを受け入れ
        if (
          e.dataTransfer?.types?.includes("Files") ||
          e.dataTransfer?.types?.includes("text/uri-list") ||
          e.dataTransfer?.types?.includes("text/html") ||
          e.dataTransfer?.types?.includes("text/plain")
        ) {
          e.preventDefault();
          setIsExternalFileDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsExternalFileDragOver(false);
        }
      }}
      onDrop={async (e) => {
        e.preventDefault();
        setIsExternalFileDragOver(false);
        if (!activeBoardId) return;

        const clientPos = { x: e.clientX, y: e.clientY };
        const worldPos = clientToWorldPos(clientPos);

        // ★ 重要: DataTransfer のデータは非同期 await 後にブラウザにより消去されるため、
        // 最初の await より前にすべて同期的に読み取る
        const dt = e.dataTransfer;
        const resolvedLocalPromise = resolveDroppedLocalPaths(dt);
        const files = Array.from(dt?.files || []);
        const localPaths = files
          .map((f) => (f as File & { path?: string }).path)
          .filter((p): p is string => Boolean(p));
        const webUrls = dt ? extractUrlsFromDataTransfer(dt) : {};
        const htmlData = dt?.getData("text/html") || "";
        const isWebDrop =
          localPaths.length === 0 &&
          Boolean(webUrls.imageUrl || webUrls.sourceUrl || htmlData.trim());

        // 1. ローカルファイルのドラッグ（file.path が存在する場合：エクスプローラ等）
        if (localPaths.length > 0) {
          handleDropFilePaths(localPaths, clientPos);
          return;
        }

        // 1.5. Windows WebView2 AdditionalObjects によるローカルファイル（.clip 等含む）の絶対パス解決
        // 変更理由: dragDropEnabled: false 環境でもローカル画像の重複コピーを防ぎ、独自形式(.clip)を配置するため
        if (!isWebDrop) {
          const resolvedLocal = await resolvedLocalPromise;
          if (resolvedLocal && resolvedLocal.length > 0) {
            const filePaths = resolvedLocal
              .filter((item) => !item.isDirectory && item.path)
              .map((item) => item.path);
            if (filePaths.length > 0) {
              await handleDropFilePaths(filePaths, clientPos);
              return;
            }
          }
        }

        // 2. Webブラウザ（Chrome/Firefox等）からの画像D&D解析
        // 変更理由: Chrome等では files に仮想ファイルが入るため、ローカルファイル逆引きより先に
        // Webドロップ判定を行わないと source_url が失われてクリップボード画像扱いになる問題を防ぐ。
        if (isWebDrop) {
          try {
            const webDrop = await extractWebDropImageData(dt);
            if (
              webDrop &&
              (webDrop.imageData || webDrop.imageBytes || webDrop.imageUrl || webDrop.sourceUrl)
            ) {
              const updatedItems = await backendApi.addWebImageToBoard(activeBoardId, {
                imageData: webDrop.imageData,
                imageBytes: webDrop.imageBytes,
                imageUrl: webDrop.imageUrl,
                sourceUrl: webDrop.sourceUrl,
                extension: webDrop.extension,
                x: worldPos.x,
                y: worldPos.y,
              });
              applyBoardItemsUpdate(updatedItems);
              return;
            }
          } catch (err: any) {
            await alertDialog(t("moodboard.dropFailed", { error: err?.message || String(err) }));
            return;
          }
        }

        // 3. dragDropEnabled: false により file.path が取れないローカルファイルの逆引き解決
        if (files.length > 0) {
          try {
            const candidates = extractDroppedFileCandidates(files);
            const res = await backendApi.resolveDroppedFilesToBoard(
              activeBoardId,
              candidates,
              worldPos.x,
              worldPos.y
            );
            if (res && res.items) {
              applyBoardItemsUpdate(res.items);
            }
            const unresolved = res.unresolvedIndices ?? res.unresolved_indices ?? [];
            if (unresolved.length === 0) {
              return;
            }
            // 未解決のファイルのみフォールバックで処理
            for (const idx of unresolved) {
              const f = files[idx];
              if (f && f.type.startsWith("image/")) {
                const offsetPos = {
                  x: clientPos.x + idx * 36,
                  y: clientPos.y + idx * 36,
                };
                await handlePasteImageBlob(f, offsetPos);
              }
            }
            return;
          } catch {
            // resolve 失敗時はフォールバックへ進む
          }
        }

        // 4. ブラウザFileオブジェクトからの最終フォールバック（画像Blob）
        for (let idx = 0; idx < files.length; idx++) {
          const f = files[idx];
          if (f.type.startsWith("image/")) {
            const offsetPos = {
              x: clientPos.x + idx * 36,
              y: clientPos.y + idx * 36,
            };
            await handlePasteImageBlob(f, offsetPos);
          }
        }
      }}
      data-canvas-bg="true"
      style={{
        backgroundColor: board?.backgroundColor || "#1a1a20",
        cursor: isPanning ? "grabbing" : isMultiSelectMode ? "crosshair" : "grab",
      }}
      className="relative w-full h-full overflow-hidden select-none"
    >
      {/* キャンバス背景タッチパン専用レイヤー（親の touchAction を none にせずオーバーレイのスクロール操作を妨げないため分離） */}
      <div
        data-canvas-bg="true"
        style={{ touchAction: "none" }}
        className="absolute inset-0 z-0"
      />
      {/* ラバーバンド複数選択矩形オーバーレイ */}
      {marqueeBox && (
        <div
          style={{
            left: Math.min(marqueeBox.startX, marqueeBox.currentX),
            top: Math.min(marqueeBox.startY, marqueeBox.currentY),
            width: Math.abs(marqueeBox.currentX - marqueeBox.startX),
            height: Math.abs(marqueeBox.currentY - marqueeBox.startY),
          }}
          className="absolute z-40 pointer-events-none border border-accent bg-accent/15 rounded-sm"
        />
      )}
      {/* 外部画像ファイルドラッグ中のドロップガイドオーバーレイ */}
      {isExternalFileDragOver && (
        <div className="absolute inset-3 z-50 pointer-events-none rounded-2xl border-2 border-dashed border-accent bg-accent/10 backdrop-blur-[2px] flex flex-col items-center justify-center gap-2 text-center p-6 animate-in fade-in duration-100">
          <ImagePlus className="w-10 h-10 text-accent animate-bounce" />
          <p className="text-sm font-semibold text-textPrimary">
            {t("moodboard.dropFilesOverlayTitle")}
          </p>
          <p className="text-xs text-textSecondary">
            {t("moodboard.dropFilesOverlayDesc")}
          </p>
        </div>
      )}

      {/* 上部ツールバー（デスクトップ・モバイル共通化） */}
      <MoodboardToolbar
        isCompact={isCompact}
        boardName={board?.name || ""}
        itemsCount={items.length}
        notesCount={notes.length}
        isRenamingBoard={isRenamingHeaderBoard}
        boardNameInput={headerBoardNameInput}
        onStartRenameBoard={() => {
          setHeaderBoardNameInput(board?.name || "");
          setIsRenamingHeaderBoard(true);
        }}
        onChangeBoardNameInput={setHeaderBoardNameInput}
        onCommitRenameBoard={handleCommitHeaderRename}
        onCancelRenameBoard={() => setIsRenamingHeaderBoard(false)}
        onBackToTimeline={() => setCurrentView("timeline")}
        onPasteClick={() => handleToolbarPasteClick()}
        onCreateNote={() => handleCreateNote()}
        isMultiSelectMode={isMultiSelectMode}
        onToggleMultiSelectMode={() => setIsMultiSelectMode((prev) => !prev)}
        onAutoArrange={handleAutoArrange}
        isExportMenuOpen={isExportMenuOpen}
        isExporting={isExporting}
        exportMenuRef={exportMenuRef}
        onToggleExportMenu={() => {
          setIsExportMenuOpen((prev) => {
            const next = !prev;
            if (next) {
              setActionBarSendMenuScope(null);
              setNoteContextMenu(null);
              setGroupContextMenu(null);
              setCanvasContextMenu(null);
              closeContextMenu();
            }
            return next;
          });
        }}
        exportPopoverContent={!isCompact ? toolbarSendMenu : undefined}
        zoom={zoom}
        onZoomOut={() => {
          const nextZoom = Math.max(0.1, zoom * 0.85);
          zoomRef.current = nextZoom;
          setZoom(nextZoom);
          scheduleSaveCamera(panRef.current, nextZoom);
        }}
        onZoomIn={() => {
          const nextZoom = Math.min(5.0, zoom * 1.15);
          zoomRef.current = nextZoom;
          setZoom(nextZoom);
          scheduleSaveCamera(panRef.current, nextZoom);
        }}
        onFitAll={handleFitAll}
        onZoomReset={() => {
          zoomRef.current = 1;
          panRef.current = { x: 0, y: 0 };
          setZoom(1);
          setPan({ x: 0, y: 0 });
          scheduleSaveCamera({ x: 0, y: 0 }, 1);
        }}
      />

      {/* モバイル時エクスポートメニュー（上部ツールバーの backdrop-blur による fixed 座標基準ズレを防ぐため外側に描画） */}
      {isCompact && toolbarSendMenu}

      {/* 3-A. 単一選択画像アイテム用アクションバー（画面下中央） */}
      {selectedItem && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute z-50 flex items-center bg-surface/95 backdrop-blur-md rounded-xl border border-border/60 shadow-2xl max-w-[calc(100vw-1rem-var(--sal)-var(--sar))] overflow-x-auto ${
            isCompact ? "gap-1.5 px-2.5 py-1.5" : "gap-3 px-4 py-2"
          }`}
          style={{
            bottom: "calc(1.5rem + var(--sab))",
            left: "50%",
            transform: "translateX(-50%)",
            touchAction: "pan-x",
          }}
        >
          <button
            disabled={selectedItem.isLocked}
            onClick={() => {
              if (selectedItem.isLocked) return;
              setIsCropping((c) => !c);
            }}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition disabled:opacity-40 ${
              isCropping
                ? "bg-accent text-white shadow-md shadow-accent/30"
                : "bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textPrimary"
            }`}
          >
            <Crop className="w-4 h-4 shrink-0" />
            <span className="whitespace-nowrap">
              {isCropping ? t("moodboard.cropBtnActive") : t("moodboard.cropBtnInactive")}
            </span>
          </button>

          <div className="shrink-0 flex items-center gap-1 bg-surfaceLight/30 px-2 py-1 rounded">
            <span
              className="shrink-0 whitespace-nowrap text-[11px] font-mono text-textSecondary w-10 text-center"
              title={t("moodboard.currentRotationTooltip", { degree: Math.round(selectedItem.rotation) })}
            >
              {Math.round(selectedItem.rotation)}°
            </span>
            <button
              disabled={selectedItem.isLocked}
              onClick={() => {
                if (selectedItem.isLocked) return;
                const nextRot = (selectedItem.rotation + 90) % 360;
                setItems((prev) => {
                  const next = prev.map((it) =>
                    it.id === selectedItem.id ? { ...it, rotation: nextRot } : it
                  );
                  itemsRef.current = next;
                  return next;
                });
                backendApi.updateBoardItem(selectedItem.id, { rotation: nextRot }).catch(console.error);
              }}
              title={t("moodboard.rotate90Tooltip")}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary disabled:opacity-40 transition"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>
            {selectedItem.rotation !== 0 && (
              <button
                disabled={selectedItem.isLocked}
                onClick={() => {
                  if (selectedItem.isLocked) return;
                  setItems((prev) => {
                    const next = prev.map((it) =>
                      it.id === selectedItem.id ? { ...it, rotation: 0 } : it
                    );
                    itemsRef.current = next;
                    return next;
                  });
                  backendApi.updateBoardItem(selectedItem.id, { rotation: 0 }).catch(console.error);
                }}
                title={t("moodboard.rotationResetTooltip")}
                className="shrink-0 whitespace-nowrap text-[10px] text-accent hover:underline disabled:opacity-40 px-1"
              >
                0°
              </button>
            )}
          </div>

          {/* 画像反転コントロール（左右反転・上下反転） */}
          <div
            className="shrink-0 flex items-center gap-0.5 bg-surfaceLight/30 px-1 py-0.5 rounded border border-border/40"
            title={t("moodboard.flipGroupTooltip")}
          >
            <button
              disabled={selectedItem.isLocked}
              onClick={handleToggleFlipH}
              className={`shrink-0 p-1 rounded transition cursor-pointer disabled:opacity-40 ${
                selectedItem.flipH
                  ? "bg-accent text-white shadow-xs"
                  : "hover:bg-surfaceLight/50 text-textSecondary hover:text-textPrimary"
              }`}
              title={t("moodboard.flipHTooltip")}
            >
              <FlipHorizontal className="w-3.5 h-3.5" />
            </button>
            <button
              disabled={selectedItem.isLocked}
              onClick={handleToggleFlipV}
              className={`shrink-0 p-1 rounded transition cursor-pointer disabled:opacity-40 ${
                selectedItem.flipV
                  ? "bg-accent text-white shadow-xs"
                  : "hover:bg-surfaceLight/50 text-textSecondary hover:text-textPrimary"
              }`}
              title={t("moodboard.flipVTooltip")}
            >
              <FlipVertical className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* 画像単体表示ボタン */}
          <button
            onClick={() => openViewer(selectedItem.imageId, null)}
            className="shrink-0 whitespace-nowrap flex items-center gap-1 px-2.5 py-1 rounded text-xs transition cursor-pointer bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary"
            title={t("moodboard.viewImageMenu")}
          >
            <Eye className="w-3.5 h-3.5 text-accent shrink-0" />
            <span className="whitespace-nowrap">{t("moodboard.viewImageMenu")}</span>
          </button>

          {/* 詳細情報表示ボタン (I) */}
          <button
            onClick={handleToggleImageDetail}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1 px-2.5 py-1 rounded text-xs transition cursor-pointer ${
              showImageDetail
                ? "bg-accent text-white shadow-xs"
                : "bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary"
            }`}
            title={t("moodboard.imageDetailsTooltip")}
          >
            <Info className="w-3.5 h-3.5 shrink-0" />
            <span className="whitespace-nowrap">{t("moodboard.imageDetailsBtn")}</span>
          </button>

          {/* クリッピング中専用: リセットボタン */}
          {isCropping && (
            <button
              disabled={selectedItem.isLocked}
              onClick={handleResetCrop}
              className="shrink-0 whitespace-nowrap flex items-center gap-1 bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary disabled:opacity-40 px-2.5 py-1 rounded text-xs transition border border-border/40"
              title={t("moodboard.resetCropTooltip")}
            >
              <RotateCcw className="w-3 h-3 shrink-0" />
              <span className="whitespace-nowrap">{t("moodboard.resetCropBtn")}</span>
            </button>
          )}

          <button
            onClick={() => {
              const nextLocked = !selectedItem.isLocked;
              setItems((prev) => {
                const next = prev.map((it) =>
                  it.id === selectedItem.id ? { ...it, isLocked: nextLocked } : it
                );
                itemsRef.current = next;
                return next;
              });
              if (nextLocked) {
                setIsCropping(false);
              }
              backendApi.updateBoardItem(selectedItem.id, { isLocked: nextLocked }).catch(console.error);
            }}
            title={selectedItem.isLocked ? t("moodboard.unlockTooltip") : t("moodboard.lockTooltip")}
            className="shrink-0 p-1.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition"
          >
            {selectedItem.isLocked ? <Lock className="w-4 h-4 text-accent" /> : <Unlock className="w-4 h-4" />}
          </button>

          <div className="shrink-0 h-4 w-px bg-border/40" />

          {/* 上下関係（重なり順 / Z-Index）変更コントロール */}
          <div
            className="shrink-0 flex items-center gap-0.5 bg-surfaceLight/30 px-1 py-0.5 rounded border border-border/40"
            title={t("moodboard.layerOrderGroupTooltip")}
          >
            <button
              onClick={handleSendToBack}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.sendToBackTooltip")}
            >
              <ChevronsDown className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={handleSendBackward}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.sendBackwardTooltip")}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
            <div
              className="shrink-0 whitespace-nowrap text-[10px] text-textSecondary font-mono px-1.5 select-none flex items-center gap-1"
              title={t("moodboard.layerBadgeTooltip", { layer: selectedItem.zIndex })}
            >
              <Layers className="w-3 h-3 text-accent shrink-0" />
              <span>{selectedItem.zIndex}</span>
            </div>
            <button
              onClick={handleBringForward}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.bringForwardTooltip")}
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={handleBringToFront}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.bringToFrontTooltip")}
            >
              <ChevronsUp className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="shrink-0 h-4 w-px bg-border/40" />

          {/* その他メニュー（⋮） */}
          <button
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              handleItemContextMenu(
                {
                  clientX: Math.max(16, rect.left - 120),
                  clientY: rect.top - 8,
                },
                selectedItem
              );
            }}
            title={t("viewer.moreActionsTooltip") || "メニュー"}
            className="shrink-0 p-1.5 hover:bg-surfaceLight/50 text-textSecondary hover:text-textPrimary rounded transition cursor-pointer"
          >
            <MoreVertical className="w-4 h-4" />
          </button>

          <button
            disabled={selectedItem.isLocked}
            onClick={() => {
              if (selectedItem.isLocked) return;
              backendApi
                .deleteBoardItem(selectedItem.id)
                .then(async () => {
                  setSelectedItemIds([]);
                  setIsCropping(false);
                  if (activeBoardId) {
                    await syncBoardItemsAndGroups(activeBoardId);
                  } else {
                    setItems((prev) => prev.filter((it) => it.id !== selectedItem.id));
                  }
                  backendApi.getBoards().then(setBoards).catch(() => {});
                })
                .catch(console.error);
            }}
            title={t("moodboard.deleteItemTooltip")}
            className="shrink-0 p-1.5 hover:bg-red-500/20 text-textSecondary hover:text-red-400 disabled:opacity-40 rounded transition"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 3-A2. 複数選択・グループ枠選択時アクションバー（画面下中央） */}
      <GroupActionBar
        isCompact={isCompact}
        selectedItemIds={selectedItemIds}
        hasUnlockedSelectedItem={hasUnlockedSelectedItem}
        selectedGroup={selectedGroup}
        selectedGroupMemberCount={selectedGroupMemberCount}
        onGroupSelected={() => handleCreateGroup()}
        onDeleteSelected={handleDeleteSelectedItems}
        onClearSelection={() => {
          setSelectedItemIds([]);
          setIsMultiSelectMode(false);
        }}
        onRenameGroup={handleRenameGroup}
        onChangeGroupColor={handleChangeGroupColor}
        onToggleGroupLock={handleToggleGroupLock}
        onBringGroupToFront={(gid) => handleShiftGroupZ(gid, "front")}
        onSendGroupToBack={(gid) => handleShiftGroupZ(gid, "back")}
        onUngroup={handleUngroup}
        isExporting={isExporting}
        isGroupSendMenuOpen={actionBarSendMenuScope === "group"}
        onToggleGroupSendMenu={() => {
          setActionBarSendMenuScope((prev) => {
            const next = prev === "group" ? null : "group";
            if (next) {
              setIsExportMenuOpen(false);
              setNoteContextMenu(null);
              setGroupContextMenu(null);
              setCanvasContextMenu(null);
              closeContextMenu();
            }
            return next;
          });
        }}
        isSelectionSendMenuOpen={actionBarSendMenuScope === "selection"}
        onToggleSelectionSendMenu={() => {
          setActionBarSendMenuScope((prev) => {
            const next = prev === "selection" ? null : "selection";
            if (next) {
              setIsExportMenuOpen(false);
              setNoteContextMenu(null);
              setGroupContextMenu(null);
              setCanvasContextMenu(null);
              closeContextMenu();
            }
            return next;
          });
        }}
        renameTriggerTick={groupRenameTriggerTick}
      />

      {/* GroupActionBar用送信メニュー（backdrop-blur / overflow-x-auto 外側で描画しクリップや位置ズレを防止） */}
      {renderActionBarSendMenu()}

      {/* 3-B. 選択メモ用アクションバー（画面下中央） */}
      {selectedNote && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute z-50 flex items-center bg-surface/95 backdrop-blur-md rounded-xl border border-border/60 shadow-2xl max-w-[calc(100vw-1rem-var(--sal)-var(--sar))] overflow-x-auto ${
            isCompact ? "gap-1.5 px-2.5 py-1.5" : "gap-3 px-4 py-2"
          }`}
          style={{
            bottom: "calc(1.5rem + var(--sab))",
            left: "50%",
            transform: "translateX(-50%)",
            touchAction: "pan-x",
          }}
        >
          {/* テキスト編集トグル */}
          <button
            onMouseDown={(e) => {
              // onBlurが先行発火して編集状態がリセットされるレースコンディションを抑止
              e.preventDefault();
            }}
            onClick={() => {
              if (editingNoteId === selectedNote.id) {
                handleSaveNoteText(selectedNote.id, editingTextRef.current);
              } else {
                setEditingNoteId(selectedNote.id);
                setEditingText(selectedNote.text);
                editingTextRef.current = selectedNote.text;
              }
            }}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium transition cursor-pointer ${
              editingNoteId === selectedNote.id
                ? "bg-accent text-white shadow-xs"
                : "bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textPrimary"
            }`}
            title={editingNoteId === selectedNote.id ? t("moodboard.editNoteDoneTooltip") : t("moodboard.editNoteStartTooltip")}
          >
            <Edit3 className="w-3.5 h-3.5 shrink-0" />
            <span className="whitespace-nowrap">
              {editingNoteId === selectedNote.id ? t("moodboard.editNoteDone") : t("moodboard.editNoteStart")}
            </span>
          </button>

          {/* カラーパレット */}
          <div className="shrink-0 flex items-center gap-1.5 bg-surfaceLight/30 px-2 py-1 rounded border border-border/40" title={t("moodboard.noteColorTooltip")}>
            {NOTE_COLORS.map((c) => (
              <button
                key={c.bg}
                onClick={() => handleChangeNoteColor(selectedNote.id, c.bg)}
                style={{ backgroundColor: c.bg }}
                className={`shrink-0 w-4 h-4 rounded-full border transition hover:scale-125 cursor-pointer ${
                  selectedNote.color.toLowerCase() === c.bg.toLowerCase()
                    ? "ring-2 ring-accent ring-offset-1 ring-offset-surface scale-115 border-white/60"
                    : "border-black/20"
                }`}
                title={locale === "zh" ? c.labelZh : locale === "ja" ? c.labelJa : c.labelEn}
              />
            ))}
          </div>

          {/* 文字サイズ調整 */}
          <div
            className="shrink-0 flex items-center gap-0.5 bg-surfaceLight/30 px-1 py-0.5 rounded border border-border/40"
            title={t("moodboard.noteFontSizeTooltip", { size: selectedNote.fontSize || 14 })}
          >
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleChangeNoteFontSize(selectedNote.id, (selectedNote.fontSize || 14) - 2)}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.noteFontSizeDecreaseTooltip")}
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <span className="shrink-0 whitespace-nowrap text-[11px] font-mono text-textSecondary px-1 min-w-[34px] text-center select-none">
              {selectedNote.fontSize || 14}px
            </span>
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleChangeNoteFontSize(selectedNote.id, (selectedNote.fontSize || 14) + 2)}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.noteFontSizeIncreaseTooltip")}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* ロック切替 */}
          <button
            onClick={() => handleToggleNoteLock(selectedNote.id)}
            title={selectedNote.isLocked ? t("moodboard.unlockTooltip") : t("moodboard.lockTooltip")}
            className="shrink-0 p-1.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
          >
            {selectedNote.isLocked ? <Lock className="w-4 h-4 text-accent" /> : <Unlock className="w-4 h-4" />}
          </button>

          <div className="shrink-0 h-4 w-px bg-border/40" />

          {/* 重なり順変更 */}
          <div
            className="shrink-0 flex items-center gap-0.5 bg-surfaceLight/30 px-1 py-0.5 rounded border border-border/40"
            title={t("moodboard.noteLayerOrderGroupTooltip")}
          >
            <button
              onClick={() => handleSendNoteToBack()}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.sendNoteToBackTooltip")}
            >
              <ChevronsDown className="w-3.5 h-3.5" />
            </button>
            <div
              className="shrink-0 whitespace-nowrap text-[10px] text-textSecondary font-mono px-1.5 select-none flex items-center gap-1"
              title={t("moodboard.layerBadgeTooltip", { layer: selectedNote.zIndex })}
            >
              <Layers className="w-3 h-3 text-accent shrink-0" />
              <span>{selectedNote.zIndex}</span>
            </div>
            <button
              onClick={() => handleBringNoteToFront()}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition cursor-pointer"
              title={t("moodboard.bringNoteToFrontTooltip")}
            >
              <ChevronsUp className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="shrink-0 h-4 w-px bg-border/40" />

          {/* 削除ボタン */}
          <button
            onClick={() => handleDeleteNote(selectedNote.id)}
            title={t("moodboard.deleteNoteTooltip")}
            className="shrink-0 p-1.5 hover:bg-red-500/20 text-textSecondary hover:text-red-400 rounded transition cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 4. キャンバスワールド（グループ枠・アイテム群・メモのトランスフォームコンテナ） */}
      <div
        data-canvas-bg="true"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: "0 0",
        }}
        className="absolute inset-0 z-10 pointer-events-none"
      >
        {/* グループ枠一覧の描画（低彩度背景・枠線・左上ヘッダバー） */}
        {groups.map((group) => {
          const members = items.filter((it) => it.groupId === group.id);
          const bounds = computeGroupBounds(group, members);
          if (!bounds) return null;

          const colorStyle = getGroupColorStyle(group.color);
          const renderZ = computeGroupRenderZIndex(group, members);
          const isGroupSelected = selectedGroupId === group.id;
          const isGroupMoveLocked = group.isLocked || members.some((m) => m.isLocked);

          return (
            <div
              key={`group-${group.id}`}
              onPointerDown={(e) => handleGroupPointerDown(e, group)}
              onContextMenu={(e) => handleGroupContextMenu(e, group)}
              style={{
                position: "absolute",
                left: bounds.x,
                top: bounds.y,
                width: bounds.width,
                height: bounds.height,
                zIndex: renderZ,
                backgroundColor: colorStyle.fill,
                borderColor: isGroupSelected ? undefined : colorStyle.border,
                borderWidth: isGroupSelected ? 2 : 1.5,
                borderStyle: "solid",
                touchAction: "none",
                cursor: isGroupMoveLocked ? "default" : "grab",
              }}
              className={`pointer-events-auto rounded-xl select-none overflow-hidden transition-shadow ${
                isGroupSelected
                  ? "border-accent ring-2 ring-accent/60 shadow-2xl shadow-accent/15"
                  : "hover:brightness-110 shadow-sm"
              }`}
            >
              {/* 左上ヘッダバー */}
              <div
                style={{
                  height: GROUP_HEADER_HEIGHT,
                  backgroundColor: colorStyle.headerBg,
                  color: colorStyle.headerText,
                  borderBottom: `1px solid ${colorStyle.border}`,
                }}
                className="flex items-center justify-between gap-2 px-3 text-xs font-semibold truncate"
              >
                <div className="flex items-center gap-1.5 min-w-0 truncate">
                  {group.isLocked && <Lock className="w-3 h-3 shrink-0 opacity-80" />}
                  <span className="truncate">{group.name}</span>
                  <span className="text-[10px] opacity-65 font-normal shrink-0">
                    ({members.length})
                  </span>
                </div>
              </div>
            </div>
          );
        })}

        {items.map((item) => {
          const isSelected = selectedItemIds.includes(item.id);
          const isSingleSelected = selectedItemId === item.id;
          const isCroppingThis = isCropping && isSingleSelected;
          const eff = getEffectiveItemRect(item);
          const visualCrop = getVisualCropRect(eff.crop, item.flipH, item.flipV);

          // LOD (Level of Detail) 最適化:
          // 単一選択中、クロップ中、またはキャンバスズーム・実効表示サイズが大きい場合は高精細な元画像（rawSrc）をロード。
          // 多数の画像を俯瞰配置している通常時は高速・軽量なサムネイル（thumbUrl）を表示し、メモリ枯渇と描画遅延を防止。
          const shouldLoadFullRes =
            isSingleSelected ||
            isCroppingThis ||
            zoom * item.scale >= 1.2 ||
            eff.fullWidth * zoom >= 512;
          const imgSrc = shouldLoadFullRes
            ? getOriginalImageUrl(item.imageId, item.rev)
            : getThumbnailUrl(item.imageId, item.rev);

          const frameLeft = isCroppingThis ? eff.x - visualCrop.x * eff.fullWidth : eff.x;
          const frameTop = isCroppingThis ? eff.y - visualCrop.y * eff.fullHeight : eff.y;
          const frameWidth = isCroppingThis ? eff.fullWidth : eff.width;
          const frameHeight = isCroppingThis ? eff.fullHeight : eff.height;
          const frameTransformOrigin = isCroppingThis
            ? `${(visualCrop.x + visualCrop.w / 2) * 100}% ${(visualCrop.y + visualCrop.h / 2) * 100}%`
            : "center center";
          const frameZIndex = isCroppingThis
            ? Math.max(item.zIndex, maxZIndex + 10)
            : item.zIndex;

          return (
            <div
              key={item.id}
              onPointerDown={(e) => handleItemPointerDown(e, item)}
              onContextMenu={(e) => handleItemContextMenu(e, item)}
              onDoubleClick={() => {
                if (item.isLocked) return;
                setSelectedItemIds([item.id]);
                setSelectedGroupId(null);
                setSelectedNoteId(null);
                setIsCropping(true);
              }}
              style={{
                position: "absolute",
                left: frameLeft,
                top: frameTop,
                width: frameWidth,
                height: frameHeight,
                zIndex: frameZIndex,
                transform: `rotate(${item.rotation}deg)`,
                transformOrigin: frameTransformOrigin,
                opacity: item.opacity,
                cursor: item.isLocked ? "default" : "move",
                touchAction: "none",
              }}
              className={`pointer-events-auto group select-none transition-shadow ${
                isSelected
                  ? "ring-2 ring-accent shadow-2xl shadow-accent/20"
                  : "hover:ring-1 hover:ring-border/80 shadow-md"
              }`}
            >
              {/* 画像描画コンテナ（ファイル保存なし CSS ビューポート切り抜き＋可視領域その場反転） */}
              <div className="overflow-hidden bg-surface rounded relative w-full h-full">
                <div
                  style={{
                    transform: `scale(${item.flipH ? -1 : 1}, ${item.flipV ? -1 : 1})`,
                  }}
                  className="w-full h-full relative"
                >
                  <div
                    style={{
                      position: "absolute",
                      left: isCroppingThis ? 0 : -(eff.crop.x * eff.fullWidth),
                      top: isCroppingThis ? 0 : -(eff.crop.y * eff.fullHeight),
                      width: eff.fullWidth,
                      height: eff.fullHeight,
                    }}
                  >
                    <img
                      src={imgSrc}
                      alt=""
                      draggable={false}
                      decoding="async"
                      style={{
                        maxWidth: "none",
                        maxHeight: "none",
                        opacity: isCroppingThis ? 0.45 : 1,
                        imageRendering: "auto",
                      }}
                      className="w-full h-full object-cover pointer-events-none transition-opacity"
                    />
                  </div>
                </div>
              </div>

              {/* クリッピング編集モード時のドラッグ矩形選択オーバーレイ */}
              {isCroppingThis && (
                <div
                  onPointerDown={(e) => handleCropPointerDown(e, item)}
                  style={{ touchAction: "none" }}
                  className="absolute inset-0 pointer-events-auto cursor-crosshair bg-black/30"
                  title={t("moodboard.cropAreaTooltip")}
                >
                  {/* ヘッダーガイドバッジ */}
                  <div className="absolute -top-7 left-0 bg-accent text-[11px] text-white px-2 py-0.5 rounded font-medium shadow flex items-center gap-1.5 whitespace-nowrap">
                    <Crop className="w-3 h-3" />
                    <span>{t("moodboard.cropGuideText")}</span>
                  </div>

                  {/* 確定済みの既存クリッピング枠（ドラッグ中でないときに visualCrop で表示） */}
                  {!cropBoxDrag && isCropActive(eff.crop) && (
                    <div
                      style={{
                        left: `${visualCrop.x * 100}%`,
                        top: `${visualCrop.y * 100}%`,
                        width: `${visualCrop.w * 100}%`,
                        height: `${visualCrop.h * 100}%`,
                      }}
                      className="absolute border-2 border-accent bg-accent/15 shadow-sm pointer-events-none"
                    >
                      <div className="absolute top-1 left-1 bg-accent/90 text-[9px] text-white px-1 py-0.5 rounded font-mono">
                        {t("moodboard.cropCurrentBounds")}
                      </div>
                    </div>
                  )}

                  {/* マウスドラッグ中のリアルタイム選択矩形 */}
                  {cropBoxDrag && (
                    <div
                      style={{
                        left: `${Math.min(cropBoxDrag.startX, cropBoxDrag.currentX) * 100}%`,
                        top: `${Math.min(cropBoxDrag.startY, cropBoxDrag.currentY) * 100}%`,
                        width: `${Math.abs(cropBoxDrag.currentX - cropBoxDrag.startX) * 100}%`,
                        height: `${Math.abs(cropBoxDrag.currentY - cropBoxDrag.startY) * 100}%`,
                      }}
                      className="absolute border-2 border-dashed border-white bg-accent/30 shadow-2xl pointer-events-none"
                    >
                      {/* コーナーハンドル装飾 */}
                      <div className="absolute -top-1 -left-1 w-2.5 h-2.5 bg-accent border border-white" />
                      <div className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-accent border border-white" />
                      <div className="absolute -bottom-1 -left-1 w-2.5 h-2.5 bg-accent border border-white" />
                      <div className="absolute -bottom-1 -right-1 w-2.5 h-2.5 bg-accent border border-white" />
                    </div>
                  )}
                </div>
              )}

              {/* 回転ハンドル（単一選択時・上辺中央の上部に配置） */}
              {isSingleSelected && !item.isLocked && !isCropping && (
                <div
                  className="absolute -top-7 left-1/2 -translate-x-1/2 flex flex-col items-center pointer-events-auto select-none z-20"
                  title={t("moodboard.rotateHandleTooltip")}
                >
                  {/* 回転中の角度ツールチップ */}
                  {rotatingDegree !== null && isRotatingItemRef.current && (
                    <div className="absolute -top-6 bg-black/90 text-white font-mono text-[10px] px-1.5 py-0.5 rounded shadow whitespace-nowrap">
                      {rotatingDegree}°
                    </div>
                  )}
                  {/* 回転ハンドルボタン（視覚サイズを維持しつつ擬似要素でタッチ用ヒット領域を拡大） */}
                  <div
                    onPointerDown={(e) => handleRotateHandlePointerDown(e, item)}
                    style={{ touchAction: "none" }}
                    className="relative w-5 h-5 bg-white text-accent hover:bg-accent hover:text-white border-2 border-accent rounded-full shadow-md flex items-center justify-center cursor-grab active:cursor-grabbing hover:scale-110 transition-transform after:absolute after:-inset-3 after:content-['']"
                  >
                    <RotateCw className="w-3 h-3" />
                  </div>
                  {/* ハンドルとアイテム上辺を繋ぐバー */}
                  <div className="w-0.5 h-2 bg-accent" />
                </div>
              )}

              {/* リサイズハンドル（単一選択時・右下：視覚サイズを維持しつつ擬似要素でタッチ用ヒット領域を拡大） */}
              {isSingleSelected && !item.isLocked && !isCropping && (
                <div
                  onPointerDown={(e) => handleResizeHandlePointerDown(e, item)}
                  style={{ touchAction: "none" }}
                  className="absolute -bottom-2 -right-2 z-20 w-4 h-4 bg-accent border-2 border-white rounded-full cursor-se-resize shadow-md hover:scale-125 transition-transform after:absolute after:-inset-3 after:content-['']"
                />
              )}
            </div>
          );
        })}

        {/* メモ（付箋）一覧の描画 */}
        {notes.map((note) => {
          const isSelected = selectedNoteId === note.id;
          const isEditing = editingNoteId === note.id;
          const displayWidth = note.width * note.scale;
          const displayHeight = note.height * note.scale;

          const colorDef = NOTE_COLORS.find(
            (c) => c.bg.toLowerCase() === note.color.toLowerCase()
          ) || { bg: note.color, text: "#1c1917", border: "#e4e4e7" };

          return (
            <div
              key={`note-${note.id}`}
              onPointerDown={(e) => handleNotePointerDown(e, note)}
              onContextMenu={(e) => handleNoteContextMenu(e, note)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                if (editingNoteId !== null && editingNoteId !== note.id) {
                  flushSaveEditingNote();
                }
                setSelectedNoteId(note.id);
                setSelectedItemIds([]);
                setSelectedGroupId(null);
                setEditingNoteId(note.id);
                setEditingText(note.text);
                editingTextRef.current = note.text;
              }}
              style={{
                position: "absolute",
                left: note.x,
                top: note.y,
                width: displayWidth,
                height: displayHeight,
                zIndex: note.zIndex,
                transform: `rotate(${note.rotation}deg)`,
                backgroundColor: note.color,
                color: colorDef.text,
                touchAction: "none",
                cursor: note.isLocked
                  ? "default"
                  : isEditing
                  ? "default"
                  : isDraggingNoteRef.current && draggingNoteIdRef.current === note.id
                  ? "grabbing"
                  : "grab",
              }}
              className={`pointer-events-auto select-none rounded-xl p-3 shadow-lg transition-shadow flex flex-col border relative ${
                isSelected
                  ? "ring-2 ring-accent shadow-2xl shadow-accent/25 border-transparent"
                  : "hover:ring-1 hover:ring-border/80 border-black/10"
              }`}
            >
              {/* ロック状態インジケータ（冗長な表題バーは廃止し右上に最小表示） */}
              {note.isLocked && (
                <div className="absolute top-1.5 right-1.5 pointer-events-none opacity-80">
                  <Lock className="w-3 h-3 text-accent" />
                </div>
              )}

              {/* メモ本文または編集textarea（文字サイズ設定を適用） */}
              <div
                className="flex-1 min-h-0 w-full overflow-hidden"
                style={{ fontSize: `${note.fontSize || 14}px`, lineHeight: 1.45 }}
              >
                {isEditing ? (
                  <div className="w-full h-full flex flex-col">
                    <textarea
                      autoFocus
                      data-allow-scroll="true"
                      value={editingText}
                      onMouseDown={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        setEditingText(e.target.value);
                        editingTextRef.current = e.target.value;
                      }}
                      onBlur={() => {
                        if (editingNoteIdRef.current === note.id) {
                          handleSaveNoteText(note.id, editingTextRef.current);
                        }
                      }}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                          e.preventDefault();
                          handleSaveNoteText(note.id, editingTextRef.current);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          // 変更を保存せず編集終了
                          setEditingNoteId(null);
                        }
                        e.stopPropagation();
                      }}
                      style={{
                        color: colorDef.text,
                        fontSize: `${note.fontSize || 14}px`,
                        lineHeight: 1.45,
                      }}
                      className="w-full flex-1 min-h-0 bg-transparent resize-none outline-none font-sans cursor-text"
                      placeholder={t("moodboard.noteInputPlaceholder")}
                    />
                    <div className="text-[9px] opacity-40 select-none pt-0.5 text-right font-mono tracking-tight shrink-0">
                      {t("moodboard.noteHintSaveEsc")}
                    </div>
                  </div>
                ) : (
                  <div
                    data-allow-scroll="true"
                    className="w-full h-full whitespace-pre-wrap break-words select-none overflow-y-auto"
                  >
                    {note.text || <span className="opacity-40 italic">{t("moodboard.noteEmptyPlaceholder")}</span>}
                  </div>
                )}
              </div>

              {/* リサイズハンドル（右下：視覚サイズを維持しつつ擬似要素でタッチ用ヒット領域を拡大） */}
              {isSelected && !note.isLocked && (
                <div
                  onPointerDown={(e) => handleNoteResizePointerDown(e, note)}
                  style={{ touchAction: "none" }}
                  className="absolute -bottom-2 -right-2 z-20 w-4 h-4 bg-accent border-2 border-white rounded-full cursor-se-resize shadow-md hover:scale-125 transition-transform after:absolute after:-inset-3 after:content-['']"
                />
              )}
            </div>
          );
        })}
      </div>

      {/* 5. 画像詳細情報パネル (タイムラインと共通) */}
      {showImageDetail && selectedImageDetail && (
        <div
          data-allow-scroll="true"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            right: "calc(1rem + var(--sar))",
            bottom: "calc(5.5rem + var(--sab))",
            touchAction: "pan-y",
          }}
          className="absolute z-50 max-w-[calc(100vw-2rem-var(--sal)-var(--sar))]"
        >
          <ImageDetailPanel
            detail={selectedImageDetail}
            onClose={() => setShowImageDetail(false)}
            className="w-80 sm:w-96 max-w-full max-h-[70dvh] sm:max-h-[80vh] overflow-y-auto"
          />
        </div>
      )}

      {/* 6. メモ専用右クリック／長押しコンテキストメニュー */}
      {noteContextMenu && (() => {
        const targetNote = notes.find((n) => n.id === noteContextMenu.noteId);
        if (!targetNote) return null;
        const currentSize = targetNote.fontSize || 14;
        const fontSizePresets = [
          { size: 12, label: "12px", titleKey: "moodboard.noteFontSizeSmall" as const },
          { size: 14, label: "14px", titleKey: "moodboard.noteFontSizeMedium" as const },
          { size: 18, label: "18px", titleKey: "moodboard.noteFontSizeLarge" as const },
          { size: 24, label: "24px", titleKey: "moodboard.noteFontSizeXLarge" as const },
        ];

        const actionBtnClass = isCompact
          ? "w-full min-h-[44px] px-4 py-2.5 text-left flex items-center gap-3 hover:bg-accent hover:text-white transition cursor-pointer"
          : "w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-accent hover:text-white transition cursor-pointer";
        const iconClass = isCompact ? "w-4 h-4 shrink-0" : "w-3.5 h-3.5 shrink-0";

        const renderMenuBody = () => (
          <>
            <button
              onClick={() => {
                setEditingNoteId(targetNote.id);
                setEditingText(targetNote.text);
                editingTextRef.current = targetNote.text;
                setNoteContextMenu(null);
              }}
              className={actionBtnClass}
            >
              <Edit3 className={iconClass} />
              <span>{t("moodboard.noteEditAction")}</span>
            </button>

            <div className="my-1 border-t border-border/50" />
            <div
              className={`${
                isCompact ? "px-4 py-1.5 text-xs" : "px-3 py-1 text-[10px]"
              } text-textSecondary font-medium`}
            >
              {t("moodboard.noteFontSizeTooltip", { size: currentSize })}
            </div>
            <div className={`${isCompact ? "px-4 pb-2 gap-2" : "px-2 pb-1 gap-1"} grid grid-cols-4`}>
              {fontSizePresets.map((preset) => (
                <button
                  key={preset.size}
                  onClick={() => {
                    handleChangeNoteFontSize(targetNote.id, preset.size);
                    setNoteContextMenu(null);
                  }}
                  title={t(preset.titleKey)}
                  className={`${
                    isCompact ? "min-h-[44px] text-xs" : "px-1.5 py-1 text-[11px]"
                  } rounded font-mono border transition cursor-pointer ${
                    currentSize === preset.size
                      ? "bg-accent text-white border-accent font-semibold"
                      : "bg-surfaceLight/50 text-textSecondary hover:text-textPrimary border-border/60"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="my-1 border-t border-border/50" />
            <button
              onClick={() => {
                handleBringNoteToFront(targetNote.id);
                setNoteContextMenu(null);
              }}
              className={actionBtnClass}
            >
              <ChevronsUp className={iconClass} />
              <span>{t("moodboard.bringNoteToFrontTooltip")}</span>
            </button>
            <button
              onClick={() => {
                handleSendNoteToBack(targetNote.id);
                setNoteContextMenu(null);
              }}
              className={actionBtnClass}
            >
              <ChevronsDown className={iconClass} />
              <span>{t("moodboard.sendNoteToBackTooltip")}</span>
            </button>
            <button
              onClick={() => {
                handleToggleNoteLock(targetNote.id);
                setNoteContextMenu(null);
              }}
              className={actionBtnClass}
            >
              {targetNote.isLocked ? (
                <Unlock className={iconClass} />
              ) : (
                <Lock className={iconClass} />
              )}
              <span>{targetNote.isLocked ? t("moodboard.unlockTooltip") : t("moodboard.lockTooltip")}</span>
            </button>
            <div className="my-1 border-t border-border/50" />
            <button
              disabled={targetNote.isLocked}
              onClick={() => {
                handleDeleteNote(targetNote.id);
                setNoteContextMenu(null);
              }}
              className={`${
                isCompact
                  ? "w-full min-h-[44px] px-4 py-2.5 text-left flex items-center gap-3"
                  : "w-full px-3 py-1.5 text-left flex items-center gap-2"
              } text-rose-400 hover:bg-rose-500/20 disabled:opacity-40 transition cursor-pointer`}
            >
              <Trash2 className={iconClass} />
              <span>{t("moodboard.deleteNoteTooltip")}</span>
            </button>
          </>
        );

        return renderBoardMenuShell({
          anchor: { x: noteContextMenu.x, y: noteContextMenu.y },
          menuRef: noteMenuRef,
          measuredSize: noteMenuMeasuredSize,
          defaultWidth: 208,
          defaultHeight: 320,
          desktopWidthClass: "w-52",
          backdropTouchRef: noteBackdropTouchStartedRef,
          onClose: () => setNoteContextMenu(null),
          headerIcon: <StickyNote className={`${isCompact ? "w-3.5 h-3.5" : "w-3 h-3"} text-accent shrink-0`} />,
          headerTitle: t("moodboard.noteContextMenuHeader"),
          body: renderMenuBody(),
        });
      })()}

      {/* 7. グループ枠右クリックコンテキストメニュー */}
      {groupContextMenu && (() => {
        const targetGroup = groups.find((g) => g.id === groupContextMenu.groupId);
        if (!targetGroup) return null;

        const groupScope: MoodboardExportScope = { kind: "group", groupId: targetGroup.id };
        const groupTitle = targetGroup.name || t("moodboard.defaultGroupName");
        const overlappingNotes = collectGroupExportElements({
          group: targetGroup,
          items,
          notes,
        }).overlappingNoteCount;

        const actionBtnClass = isCompact
          ? "w-full min-h-[44px] px-4 py-2.5 text-left flex items-center gap-3 hover:bg-accent hover:text-white transition cursor-pointer"
          : "w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-accent hover:text-white transition cursor-pointer";
        const iconClass = isCompact ? "w-4 h-4 shrink-0" : "w-3.5 h-3.5 shrink-0";

        return renderBoardMenuShell({
          anchor: { x: groupContextMenu.x, y: groupContextMenu.y },
          menuRef: groupMenuRef,
          measuredSize: groupMenuMeasuredSize,
          defaultWidth: 288,
          defaultHeight: 420,
          desktopWidthClass: "w-72",
          backdropTouchRef: groupBackdropTouchStartedRef,
          onClose: () => setGroupContextMenu(null),
          headerIcon: <Layers className={`${isCompact ? "w-3.5 h-3.5" : "w-3 h-3"} text-accent shrink-0`} />,
          headerTitle: t("moodboard.sendScopeGroupHeader", { name: groupTitle }),
          body: (
            <>
              <MoodboardSendMenuSections
                isCompact={isCompact}
                isExporting={isExporting}
                appTargets={boardSendAppTargets}
                transparentBg={exportTransparentBg}
                onChangeTransparentBg={setExportTransparentBg}
                showGroupFrameOption
                includeGroupFrame={exportIncludeGroupFrame}
                onChangeIncludeGroupFrame={setExportIncludeGroupFrame}
                groupNotesCount={overlappingNotes}
                includeGroupNotes={exportIncludeGroupNotes}
                onChangeIncludeGroupNotes={setExportIncludeGroupNotes}
                onSendToApp={(target) => handleExportOpenInApp(target, groupScope)}
                onCopyClipboard={() => handleExportCopyClipboard(groupScope)}
                onSavePng={() => handleExportSavePng(groupScope)}
                onOpenAppSettings={openContextMenuSettings}
                onClose={() => setGroupContextMenu(null)}
              />
              <div className="my-1 border-t border-border/50" />
              <button
                type="button"
                onClick={() => {
                  setGroupContextMenu(null);
                  setSelectedGroupId(targetGroup.id);
                  setGroupRenameTriggerTick((n) => n + 1);
                }}
                className={actionBtnClass}
              >
                <Edit3 className={iconClass} />
                <span>{t("moodboard.groupMenuRename")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  handleToggleGroupLock(targetGroup.id);
                  setGroupContextMenu(null);
                }}
                className={actionBtnClass}
              >
                {targetGroup.isLocked ? (
                  <Unlock className={iconClass} />
                ) : (
                  <Lock className={iconClass} />
                )}
                <span>
                  {targetGroup.isLocked
                    ? t("moodboard.unlockTooltip")
                    : t("moodboard.lockTooltip")}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  handleShiftGroupZ(targetGroup.id, "front");
                  setGroupContextMenu(null);
                }}
                className={actionBtnClass}
              >
                <ChevronsUp className={iconClass} />
                <span>{t("moodboard.bringGroupToFrontTooltip")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  handleShiftGroupZ(targetGroup.id, "back");
                  setGroupContextMenu(null);
                }}
                className={actionBtnClass}
              >
                <ChevronsDown className={iconClass} />
                <span>{t("moodboard.sendGroupToBackTooltip")}</span>
              </button>
              <div className="my-1 border-t border-border/50" />
              <button
                type="button"
                disabled={targetGroup.isLocked}
                onClick={() => {
                  handleUngroup(targetGroup.id);
                  setGroupContextMenu(null);
                }}
                className={`${
                  isCompact
                    ? "w-full min-h-[44px] px-4 py-2.5 text-left flex items-center gap-3"
                    : "w-full px-3 py-1.5 text-left flex items-center gap-2"
                } text-rose-400 hover:bg-rose-500/20 disabled:opacity-40 transition cursor-pointer`}
              >
                <Ungroup className={iconClass} />
                <span>{t("moodboard.ungroupBtn")}</span>
              </button>
            </>
          ),
        });
      })()}

      {/* 8. キャンバス空白領域右クリックコンテキストメニュー */}
      {canvasContextMenu && (() => {
        const hasElements = items.length > 0 || notes.length > 0;
        const actionBtnClass = isCompact
          ? "w-full min-h-[44px] px-4 py-2.5 text-left flex items-center gap-3 hover:bg-accent hover:text-white transition cursor-pointer"
          : "w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-accent hover:text-white transition cursor-pointer";
        const iconClass = isCompact ? "w-4 h-4 shrink-0 text-accent" : "w-3.5 h-3.5 shrink-0 text-accent";

        return renderBoardMenuShell({
          anchor: { x: canvasContextMenu.x, y: canvasContextMenu.y },
          menuRef: canvasMenuRef,
          measuredSize: canvasMenuMeasuredSize,
          defaultWidth: 288,
          defaultHeight: hasElements ? 420 : 180,
          desktopWidthClass: "w-72",
          backdropTouchRef: canvasBackdropTouchStartedRef,
          onClose: () => setCanvasContextMenu(null),
          headerIcon: <Send className={`${isCompact ? "w-3.5 h-3.5" : "w-3 h-3"} text-accent shrink-0`} />,
          headerTitle: t("moodboard.canvasMenuHeader"),
          body: (
            <>
              {hasElements && (
                <>
                  <MoodboardSendMenuSections
                    isCompact={isCompact}
                    isExporting={isExporting}
                    appTargets={boardSendAppTargets}
                    transparentBg={exportTransparentBg}
                    onChangeTransparentBg={setExportTransparentBg}
                    onSendToApp={(target) => handleExportOpenInApp(target, { kind: "board" })}
                    onCopyClipboard={() => handleExportCopyClipboard({ kind: "board" })}
                    onSavePng={() => handleExportSavePng({ kind: "board" })}
                    onOpenAppSettings={openContextMenuSettings}
                    onClose={() => setCanvasContextMenu(null)}
                    appHeaderLabel={`${t("moodboard.sendScopeBoardHeader")} — ${t("moodboard.exportOpenInAppHeader")}`}
                  />
                  <div className="my-1 border-t border-border/50" />
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  const pos = { x: canvasContextMenu.x, y: canvasContextMenu.y };
                  setCanvasContextMenu(null);
                  handleToolbarPasteClick(pos);
                }}
                className={actionBtnClass}
              >
                <ClipboardPaste className={iconClass} />
                <span>{t("moodboard.pasteBtn")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const pos = { x: canvasContextMenu.x, y: canvasContextMenu.y };
                  setCanvasContextMenu(null);
                  handleCreateNote(pos);
                }}
                className={actionBtnClass}
              >
                <StickyNote className={iconClass} />
                <span>{t("moodboard.addNoteBtn")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setCanvasContextMenu(null);
                  handleFitAll();
                }}
                className={actionBtnClass}
              >
                <Maximize2 className={iconClass} />
                <span>{t("moodboard.fitAllLabel")}</span>
              </button>
            </>
          ),
        });
      })()}
    </div>
  );
};

