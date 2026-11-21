import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronsDown,
  ChevronsUp,
  ChevronUp,
  Clipboard,
  ClipboardPaste,
  Crop,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FlipHorizontal,
  FlipVertical,
  ImagePlus,
  Info,
  Layers,
  LayoutGrid,
  Lock,
  Maximize2,
  Minus,
  MoreVertical,
  Palette,
  Pencil,
  Plus,
  RotateCcw,
  RotateCw,
  Share,
  StickyNote,
  Trash2,
  Unlock,
  X,
  ZoomIn,
  ZoomOut,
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
  isPluginIdEnabled,
  showCopyToast,
} from "../../plugins/actions/registry";
import { useTranslation } from "../../locales";
import { useAppStore } from "../../store";
import { useResponsiveLayout } from "../../hooks/useResponsiveLayout";
import { alertDialog } from "../../utils/dialog";
import { computeFloatingMenuPosition, readViewportMetrics } from "../../utils/menuPosition";
import type { Board, BoardItem, BoardNote } from "../../types/board";
import type { ImageDetail } from "../../types/generated/ImageDetail";
import type { PluginActionDefinition } from "../../types/generated/PluginActionDefinition";
import { ImageDetailPanel } from "../Common/ImageDetailPanel";
import { renderMoodboardToPngBytes } from "../../utils/moodboardExporter";
import {
  type EffectiveItemRect,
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
 * 非破壊で拡大・縮小・回転・クリッピング（トリミング）して閲覧できるようにするため。
 * また、画像詳細情報の確認やテキストメモ（付箋）の自由配置・編集機能を提供する。
 */
export const MoodboardCanvas: React.FC = () => {
  const { t, locale } = useTranslation();
  const { isCompact } = useResponsiveLayout();
  const activeBoardId = useAppStore((state) => state.activeBoardId);
  const setCurrentView = useAppStore((state) => state.setCurrentView);
  const boards = useAppStore((state) => state.boards);
  const setBoards = useAppStore((state) => state.setBoards);
  const openContextMenu = useAppStore((state) => state.openContextMenu);
  const openViewer = useAppStore((state) => state.openViewer);
  const timelineRefreshTick = useAppStore((state) => state.timelineRefreshTick);
  const appSettings = useAppStore((state) => state.appSettings);

  const containerRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportPopoverRef = useRef<HTMLDivElement>(null);
  const noteMenuRef = useRef<HTMLDivElement>(null);
  const exportBackdropTouchStartedRef = useRef(false);
  const noteBackdropTouchStartedRef = useRef(false);
  const isSpacePressedRef = useRef(false);
  const lastPointerClientPosRef = useRef<{ x: number; y: number } | null>(null);
  const [isExternalFileDragOver, setIsExternalFileDragOver] = useState<boolean>(false);

  // 1枚画像エクスポート＆ドローソフト連携用ステート
  const [isExportMenuOpen, setIsExportMenuOpen] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportTransparentBg, setExportTransparentBg] = useState<boolean>(false);
  const [pluginActions, setPluginActions] = useState<PluginActionDefinition[]>([]);

  const [board, setBoard] = useState<Board | null>(null);
  const [isRenamingHeaderBoard, setIsRenamingHeaderBoard] = useState<boolean>(false);
  const [headerBoardNameInput, setHeaderBoardNameInput] = useState<string>("");
  const [items, setItems] = useState<BoardItem[]>([]);
  const [notes, setNotes] = useState<BoardNote[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<number | null>(null);
  const [selectedNoteId, setSelectedNoteId] = useState<number | null>(null);
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [editingText, setEditingText] = useState<string>("");
  const [noteContextMenu, setNoteContextMenu] = useState<{
    x: number;
    y: number;
    noteId: number;
  } | null>(null);
  // デスクトップ用メモメニュー実寸（クランプ位置の精密計算用）
  const [noteMenuMeasuredSize, setNoteMenuMeasuredSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const editingNoteIdRef = useRef<number | null>(null);
  const editingTextRef = useRef<string>("");
  const [isCropping, setIsCropping] = useState<boolean>(false);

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
    editingNoteIdRef.current = editingNoteId;
  }, [editingNoteId]);
  useEffect(() => {
    editingTextRef.current = editingText;
  }, [editingText]);


  // ボードおよびアイテムデータのロード
  const loadBoardData = useCallback(async () => {
    if (!activeBoardId) return;
    try {
      const allBoards = await backendApi.getBoards();
      setBoards(allBoards);
      const current = allBoards.find((b) => b.id === activeBoardId);
      if (current) {
        setBoard(current);
        setPan({ x: current.panX, y: current.panY });
        setZoom(current.zoom || 1);
        panRef.current = { x: current.panX, y: current.panY };
        zoomRef.current = current.zoom || 1;
      }
      const [boardItems, boardNotes] = await Promise.all([
        backendApi.getBoardItems(activeBoardId),
        backendApi.getBoardNotes(activeBoardId),
      ]);
      setItems(boardItems);
      itemsRef.current = boardItems;
      setNotes(boardNotes);
      notesRef.current = boardNotes;
    } catch (err) {
      console.error("ボードデータの取得に失敗しました:", err);
    }
  }, [activeBoardId, setBoards]);

  useEffect(() => {
    loadBoardData();
    setIsRenamingHeaderBoard(false);
    setNoteContextMenu(null);
  }, [loadBoardData, timelineRefreshTick]);

  // サイドバー等でのボード名変更を現在表示中のヘッダーにも即時反映する
  useEffect(() => {
    if (!activeBoardId) return;
    const latest = boards.find((b) => b.id === activeBoardId);
    if (latest) {
      setBoard((prev) => (prev && prev.name !== latest.name ? { ...prev, name: latest.name } : prev));
    }
  }, [boards, activeBoardId]);

  // メモ右クリックメニューの外部クリック／Esc閉じる監視
  useEffect(() => {
    if (!noteContextMenu) return;
    const closeMenu = () => setNoteContextMenu(null);
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNoteContextMenu(null);
    };
    window.addEventListener("pointerdown", closeMenu);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", closeMenu);
      window.removeEventListener("keydown", handleKey);
    };
  }, [noteContextMenu]);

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

  // アンマウント時に長押し検知タイマーを確実に解放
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
  }, [isExportMenuOpen]);

  // エクスポートメニュー外クリックでポップオーバーを閉じる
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
    window.addEventListener("pointerdown", handlePointerDownOutside);
    return () => window.removeEventListener("pointerdown", handlePointerDownOutside);
  }, [isExportMenuOpen]);

  // 選択画像アイテムの詳細情報を自動取得
  useEffect(() => {
    if (selectedItemId !== null) {
      const item = items.find((it) => it.id === selectedItemId);
      if (item) {
        backendApi
          .getImageDetail(item.imageId)
          .then((d) => setSelectedImageDetail(d))
          .catch((err) => console.error("画像詳細取得失敗:", err));
      } else {
        setSelectedImageDetail(null);
      }
    } else {
      setSelectedImageDetail(null);
      setShowImageDetail(false);
    }
  }, [selectedItemId, items]);

  // カメラ状態の自動保存（デバウンス500msおよびアンマウント時即時フラッシュ）
  const saveCameraTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSaveCamera = useCallback(
    (newPan: { x: number; y: number }, newZoom: number) => {
      if (!activeBoardId) return;
      panRef.current = newPan;
      zoomRef.current = newZoom;
      if (saveCameraTimerRef.current) clearTimeout(saveCameraTimerRef.current);
      saveCameraTimerRef.current = setTimeout(() => {
        backendApi.updateBoard(activeBoardId, {
          panX: newPan.x,
          panY: newPan.y,
          zoom: newZoom,
        }).catch((err) => console.error("カメラ位置の保存に失敗:", err));
      }, 500);
    },
    [activeBoardId]
  );

  // アンマウント時に未保存のカメラ位置を即時フラッシュ保存
  useEffect(() => {
    return () => {
      if (saveCameraTimerRef.current) {
        clearTimeout(saveCameraTimerRef.current);
      }
      if (activeBoardId) {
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

  // マウスホイールによるズーム（カーソル中心）
  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const zoomFactor = e.deltaY < 0 ? 1.15 : 0.87;
      const newZoom = Math.max(0.08, Math.min(6.0, zoom * zoomFactor));

      if (!containerRef.current) return;
      const rect = containerRef.current.getBoundingClientRect();
      const mouseX = e.clientX - rect.left;
      const mouseY = e.clientY - rect.top;

      // マウス位置を中心に拡縮するパン調整
      const newPanX = mouseX - (mouseX - pan.x) * (newZoom / zoom);
      const newPanY = mouseY - (mouseY - pan.y) * (newZoom / zoom);

      setZoom(newZoom);
      setPan({ x: newPanX, y: newPanY });
      scheduleSaveCamera({ x: newPanX, y: newPanY }, newZoom);
    },
    [pan, zoom, scheduleSaveCamera]
  );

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
      setNoteContextMenu(null);
    },
    []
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
   * 全アイテムとメモが画面内に収まるようにズーム・パンを自動調整する（Fit All）
   *
   * 変更理由: クリッピングおよび回転適用後の実効バウンディングボックスを基準にフィットさせるため。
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

  // キャンバス全体のドラッグ（パン）開始
  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // 2本指ピンチ中は単一ポインターのキャンバスパンをスキップ
      if (isCanvasPinchingRef.current) return;
      setNoteContextMenu(null);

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

      // 余白の左クリックドラッグでパン開始（選択解除＋メモ編集確定）
      if (e.button === 0) {
        if (e.target === containerRef.current || (e.target as HTMLElement).dataset.canvasBg) {
          startCanvasPan(e.clientX, e.clientY, e.pointerId);
          setSelectedItemId(null);
          setSelectedNoteId(null);
          flushSaveEditingNote();
          setIsCropping(false);
          setShowImageDetail(false);
        }
      }
    },
    [beginRightPanCandidate, startCanvasPan, flushSaveEditingNote]
  );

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
    if (!target) return;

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
   * およびムードボード固有の配置操作・クロップ／反転情報を連携するため。
   *
   * @param e マウスイベントまたは座標情報
   * @param item 対象ボードアイテム
   */
  const handleItemContextMenu = useCallback(
    (e: React.MouseEvent | { clientX: number; clientY: number; preventDefault?: () => void; stopPropagation?: () => void }, item: BoardItem) => {
      e.preventDefault?.();
      e.stopPropagation?.();

      flushSaveEditingNote();
      setSelectedItemId(item.id);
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
          onStartCrop: () => {
            setSelectedItemId(item.id);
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
            const currentItems = itemsRef.current;
            const maxZ = currentItems.reduce((max, it) => Math.max(max, it.zIndex), 0);
            const nextZ = maxZ + 1;
            setItems((prev) =>
              prev.map((it) => (it.id === item.id ? { ...it, zIndex: nextZ } : it))
            );
            backendApi.updateBoardItem(item.id, { zIndex: nextZ }).catch(console.error);
          },
          onSendToBack: () => {
            const currentItems = itemsRef.current;
            const minZ = currentItems.reduce((min, it) => Math.min(min, it.zIndex), 0);
            const nextZ = Math.min(0, minZ - 1);
            setItems((prev) =>
              prev.map((it) => (it.id === item.id ? { ...it, zIndex: nextZ } : it))
            );
            backendApi.updateBoardItem(item.id, { zIndex: nextZ }).catch(console.error);
          },
          onToggleFlipH: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current) return;
            const nextFlipH = !current.flipH;
            setItems((prev) =>
              prev.map((it) => (it.id === item.id ? { ...it, flipH: nextFlipH } : it))
            );
            backendApi.updateBoardItem(item.id, { flipH: nextFlipH }).catch(console.error);
          },
          onToggleFlipV: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current) return;
            const nextFlipV = !current.flipV;
            setItems((prev) =>
              prev.map((it) => (it.id === item.id ? { ...it, flipV: nextFlipV } : it))
            );
            backendApi.updateBoardItem(item.id, { flipV: nextFlipV }).catch(console.error);
          },
          onToggleLock: () => {
            const current = itemsRef.current.find((it) => it.id === item.id);
            if (!current) return;
            const nextLocked = !current.isLocked;
            setItems((prev) =>
              prev.map((it) => (it.id === item.id ? { ...it, isLocked: nextLocked } : it))
            );
            backendApi.updateBoardItem(item.id, { isLocked: nextLocked }).catch(console.error);
          },
          onRemoveFromBoard: () => {
            backendApi
              .deleteBoardItem(item.id)
              .then(() => {
                setItems((prev) => prev.filter((it) => it.id !== item.id));
                setSelectedItemId((curr) => (curr === item.id ? null : curr));
                setIsCropping(false);
                backendApi.getBoards().then(setBoards).catch(() => {});
              })
              .catch(console.error);
          },
          sourceUrl: item.sourceUrl,
        },
      });
    },
    [flushSaveEditingNote, openContextMenu, openViewer, resetCropForItem, setBoards]
  );

  // アイテムのドラッグ移動開始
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

      setNoteContextMenu(null);
      flushSaveEditingNote();
      setSelectedItemId(item.id);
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
    [isCropping, flushSaveEditingNote, handleItemContextMenu, startCanvasPan, beginRightPanCandidate]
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

      setNoteContextMenu(null);
      if (editingNoteId !== null && editingNoteId !== note.id) {
        flushSaveEditingNote();
      }

      setSelectedNoteId(note.id);
      setSelectedItemId(null);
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
          setSelectedNoteId(note.id);
          setSelectedItemId(null);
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
    [editingNoteId, flushSaveEditingNote, startCanvasPan, beginRightPanCandidate]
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
   * 新規メモ作成（キャンバス中央に配置）
   */
  const handleCreateNote = useCallback(async () => {
    if (!activeBoardId) return;
    flushSaveEditingNote();

    const container = containerRef.current;
    const containerWidth = container ? container.clientWidth : 800;
    const containerHeight = container ? container.clientHeight : 600;

    // 現在のカメラ中央に配置
    const centerX = -pan.x / zoom + (containerWidth / 2) / zoom - 120;
    const centerY = -pan.y / zoom + (containerHeight / 2) / zoom - 80;

    try {
      const initialText = t("moodboard.defaultNoteText");
      const newNote = await backendApi.createBoardNote({
        boardId: activeBoardId,
        text: initialText,
        x: Math.round(centerX),
        y: Math.round(centerY),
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
      setSelectedItemId(null);
      setSelectedNoteId(newNote.id);
      setEditingNoteId(newNote.id);
      setEditingText(initialText);
      editingTextRef.current = initialText;
    } catch (err) {
      console.error("メモ作成失敗:", err);
    }
  }, [activeBoardId, pan, zoom, flushSaveEditingNote, t]);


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
      setSelectedItemId(item.id);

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

      const curZoom = zoomRef.current || 1;

      // 3. アイテムの移動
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
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像の重なり順（上下関係）を自由に変更可能にするため。
   */
  const handleBringToFront = useCallback(() => {
    if (selectedItemId === null) return;
    const currentItems = itemsRef.current;
    const target = currentItems.find((it) => it.id === selectedItemId);
    if (!target) return;

    const maxZ = currentItems.reduce((max, it) => Math.max(max, it.zIndex), 0);
    const nextZ = maxZ + 1;

    setItems((prev) =>
      prev.map((it) => (it.id === target.id ? { ...it, zIndex: nextZ } : it))
    );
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

    const minZ = currentItems.reduce((min, it) => Math.min(min, it.zIndex), 0);
    const nextZ = Math.min(0, minZ - 1);

    setItems((prev) =>
      prev.map((it) => (it.id === target.id ? { ...it, zIndex: nextZ } : it))
    );
    backendApi.updateBoardItem(target.id, { zIndex: nextZ }).catch((err) =>
      console.error("最背面移動の保存に失敗:", err)
    );
  }, [selectedItemId]);

  /**
   * 選択アイテムを前面へ移動（1段階手前へ）
   */
  const handleBringForward = useCallback(() => {
    if (selectedItemId === null) return;
    const currentItems = [...itemsRef.current].sort((a, b) => a.zIndex - b.zIndex);
    const targetIdx = currentItems.findIndex((it) => it.id === selectedItemId);
    if (targetIdx === -1) return;
    if (targetIdx === currentItems.length - 1) {
      handleBringToFront();
      return;
    }

    const target = currentItems[targetIdx];
    const above = currentItems[targetIdx + 1];

    let newTargetZ = above.zIndex;
    let newAboveZ = target.zIndex;
    if (newTargetZ <= newAboveZ) {
      newTargetZ = newAboveZ + 1;
    }

    setItems((prev) =>
      prev.map((it) => {
        if (it.id === target.id) return { ...it, zIndex: newTargetZ };
        if (it.id === above.id) return { ...it, zIndex: newAboveZ };
        return it;
      })
    );
    backendApi.updateBoardItem(target.id, { zIndex: newTargetZ }).catch(console.error);
    backendApi.updateBoardItem(above.id, { zIndex: newAboveZ }).catch(console.error);
  }, [selectedItemId, handleBringToFront]);

  /**
   * 選択アイテムを背面へ移動（1段階奥へ）
   */
  const handleSendBackward = useCallback(() => {
    if (selectedItemId === null) return;
    const currentItems = [...itemsRef.current].sort((a, b) => a.zIndex - b.zIndex);
    const targetIdx = currentItems.findIndex((it) => it.id === selectedItemId);
    if (targetIdx === -1) return;
    if (targetIdx === 0) {
      handleSendToBack();
      return;
    }

    const target = currentItems[targetIdx];
    const below = currentItems[targetIdx - 1];

    let newTargetZ = below.zIndex;
    let newBelowZ = target.zIndex;
    if (newTargetZ >= newBelowZ) {
      newTargetZ = Math.max(0, newBelowZ - 1);
    }

    setItems((prev) =>
      prev.map((it) => {
        if (it.id === target.id) return { ...it, zIndex: newTargetZ };
        if (it.id === below.id) return { ...it, zIndex: newBelowZ };
        return it;
      })
    );
    backendApi.updateBoardItem(target.id, { zIndex: newTargetZ }).catch(console.error);
    backendApi.updateBoardItem(below.id, { zIndex: newBelowZ }).catch(console.error);
  }, [selectedItemId, handleSendToBack]);

  /**
   * 選択アイテムの左右反転（水平反転）
   *
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像を左右反転できるようにするため。
   */
  const handleToggleFlipH = useCallback(() => {
    if (selectedItemId === null) return;
    const target = itemsRef.current.find((it) => it.id === selectedItemId);
    if (!target) return;
    const nextFlipH = !target.flipH;
    setItems((prev) =>
      prev.map((it) => (it.id === target.id ? { ...it, flipH: nextFlipH } : it))
    );
    backendApi.updateBoardItem(target.id, { flipH: nextFlipH }).catch(console.error);
  }, [selectedItemId]);

  /**
   * 選択アイテムの上下反転（垂直反転）
   *
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像を上下反転できるようにするため。
   */
  const handleToggleFlipV = useCallback(() => {
    if (selectedItemId === null) return;
    const target = itemsRef.current.find((it) => it.id === selectedItemId);
    if (!target) return;
    const nextFlipV = !target.flipV;
    setItems((prev) =>
      prev.map((it) => (it.id === target.id ? { ...it, flipV: nextFlipV } : it))
    );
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
      if (noteLongPressTimerRef.current !== null) {
        window.clearTimeout(noteLongPressTimerRef.current);
        noteLongPressTimerRef.current = null;
      }
      if (editingNoteIdRef.current !== null && editingNoteIdRef.current !== note.id) {
        flushSaveEditingNote();
      }
      setSelectedNoteId(note.id);
      setSelectedItemId(null);
      setShowImageDetail(false);
      setNoteContextMenu({
        x: e.clientX,
        y: e.clientY,
        noteId: note.id,
      });
    },
    [flushSaveEditingNote]
  );

  /**
   * メモを最前面へ移動
   */
  const handleBringNoteToFront = useCallback(
    (noteIdOverride?: number) => {
      const targetId = typeof noteIdOverride === "number" ? noteIdOverride : selectedNoteId;
      if (targetId === null) return;
      const target = notesRef.current.find((n) => n.id === targetId);
      if (!target) return;

      const maxItemZ = itemsRef.current.reduce((max, it) => Math.max(max, it.zIndex), 0);
      const maxNoteZ = notesRef.current.reduce((max, n) => Math.max(max, n.zIndex), 0);
      const nextZ = Math.max(maxItemZ, maxNoteZ) + 1;

      setNotes((prev) =>
        prev.map((n) => (n.id === target.id ? { ...n, zIndex: nextZ } : n))
      );
      backendApi.updateBoardNote(target.id, { zIndex: nextZ }).catch(console.error);
    },
    [selectedNoteId]
  );

  /**
   * メモを最背面へ移動
   */
  const handleSendNoteToBack = useCallback(
    (noteIdOverride?: number) => {
      const targetId = typeof noteIdOverride === "number" ? noteIdOverride : selectedNoteId;
      if (targetId === null) return;
      const target = notesRef.current.find((n) => n.id === targetId);
      if (!target) return;

      const minItemZ = itemsRef.current.reduce((min, it) => Math.min(min, it.zIndex), 0);
      const minNoteZ = notesRef.current.reduce((min, n) => Math.min(min, n.zIndex), 0);
      const nextZ = Math.min(0, Math.min(minItemZ, minNoteZ) - 1);

      setNotes((prev) =>
        prev.map((n) => (n.id === target.id ? { ...n, zIndex: nextZ } : n))
      );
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
   * ボード上の全要素（画像アイテムおよびテキストメモ）の自動並び替え
   *
   * 変更理由: ユーザー要求に基づき、ムードボード上の画像やメモが互いに被らないよう、
   * 手動操作で一括して自動整列（行ベースのパッキング配置）し、画面中央にフィットさせるため。
   */
  const handleAutoArrange = useCallback(async () => {
    const currentItems = itemsRef.current;
    const currentNotes = notesRef.current;
    if (currentItems.length === 0 && currentNotes.length === 0) return;

    // 全要素を統合し、z_index 順（昇順）に並べる
    // 変更理由: クロップ後の実効幅・高さでパッキングし、クロップ枠左上が配置グリッドへ揃うようにする
    type SortableElement =
      | {
          type: "item";
          raw: BoardItem;
          eff: EffectiveItemRect;
          width: number;
          height: number;
          zIndex: number;
        }
      | { type: "note"; raw: BoardNote; width: number; height: number; zIndex: number };

    const elements: SortableElement[] = [
      ...currentItems.map((it) => {
        const eff = getEffectiveItemRect(it);
        return {
          type: "item" as const,
          raw: it,
          eff,
          width: Math.max(1, Math.round(eff.width)),
          height: Math.max(1, Math.round(eff.height)),
          zIndex: it.zIndex,
        };
      }),
      ...currentNotes.map((n) => ({
        type: "note" as const,
        raw: n,
        width: Math.round(n.width * n.scale),
        height: Math.round(n.height * n.scale),
        zIndex: n.zIndex,
      })),
    ];

    // z_index 昇順でソート（追加順・レイヤー順の自然な並び）
    elements.sort((a, b) => a.zIndex - b.zIndex);

    const GAP = 28;
    const totalCount = elements.length;

    // 列数の動的決定（アイテム数に応じて 2〜6 列）
    const targetCols = Math.max(2, Math.min(6, Math.ceil(Math.sqrt(totalCount * 1.3))));
    const avgWidth = elements.reduce((sum, el) => sum + el.width, 0) / totalCount;
    const maxRowWidth = Math.max(800, targetCols * (avgWidth + GAP));

    let curX = 0;
    let curY = 0;
    let rowMaxHeight = 0;
    let maxOverallWidth = 0;

    const itemUpdates: { id: number; x: number; y: number }[] = [];
    const noteUpdates: { id: number; x: number; y: number }[] = [];

    for (const el of elements) {
      // 最初の要素でなく、行幅を超える場合は改行
      if (curX > 0 && curX + el.width > maxRowWidth) {
        maxOverallWidth = Math.max(maxOverallWidth, curX - GAP);
        curX = 0;
        curY += rowMaxHeight + GAP;
        rowMaxHeight = 0;
      }

      if (el.type === "item") {
        itemUpdates.push({
          id: el.raw.id,
          x: Math.round(curX - el.eff.crop.x * el.eff.fullWidth),
          y: Math.round(curY - el.eff.crop.y * el.eff.fullHeight),
        });
      } else {
        noteUpdates.push({ id: el.raw.id, x: curX, y: curY });
      }

      curX += el.width + GAP;
      rowMaxHeight = Math.max(rowMaxHeight, el.height);
    }

    maxOverallWidth = Math.max(maxOverallWidth, curX - GAP);
    const maxOverallHeight = curY + rowMaxHeight;

    // ステートとRefを即座に更新（rotationも0°にリセットして重なりを排除）
    const newItemPosMap = new Map(itemUpdates.map((u) => [u.id, u]));
    const newNotePosMap = new Map(noteUpdates.map((u) => [u.id, u]));

    const nextItems = currentItems.map((it) => {
      const pos = newItemPosMap.get(it.id);
      return pos ? { ...it, x: pos.x, y: pos.y, rotation: 0 } : it;
    });
    const nextNotes = currentNotes.map((n) => {
      const pos = newNotePosMap.get(n.id);
      return pos ? { ...n, x: pos.x, y: pos.y, rotation: 0 } : n;
    });

    setItems(nextItems);
    itemsRef.current = nextItems;
    setNotes(nextNotes);
    notesRef.current = nextNotes;

    // カメラを全要素の中央に自動フィット
    const container = containerRef.current;
    if (container) {
      const containerW = container.clientWidth || 1000;
      const containerH = container.clientHeight || 700;
      const padding = 80;

      const fitZoom = Math.min(
        1.0,
        Math.max(
          0.12,
          Math.min(
            (containerW - padding * 2) / Math.max(1, maxOverallWidth),
            (containerH - padding * 2) / Math.max(1, maxOverallHeight)
          )
        )
      );

      const newPanX = Math.round((containerW - maxOverallWidth * fitZoom) / 2);
      const newPanY = Math.round((containerH - maxOverallHeight * fitZoom) / 2);

      setZoom(fitZoom);
      setPan({ x: newPanX, y: newPanY });
      scheduleSaveCamera({ x: newPanX, y: newPanY }, fitZoom);
    }

    // SQLite DB へ非同期一括永続化
    try {
      const itemPromises = itemUpdates.map((u) =>
        backendApi.updateBoardItem(u.id, { x: u.x, y: u.y, rotation: 0 })
      );
      const notePromises = noteUpdates.map((u) =>
        backendApi.updateBoardNote(u.id, { x: u.x, y: u.y, rotation: 0 })
      );
      await Promise.all([...itemPromises, ...notePromises]);
    } catch (err) {
      console.error("自動並び替えの保存に失敗しました:", err);
    }
  }, [scheduleSaveCamera]);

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
        setSelectedItemId(lastAdded.id);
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
   * ツールバーの「貼り付け」ボタン押下時にクリップボードから画像を読み取って配置する
   */
  const handleToolbarPasteClick = useCallback(async () => {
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
          await handlePasteImageBlob(blob, null);
          return;
        }
      }
      await alertDialog(t("moodboard.pasteEmpty"));
    } catch (err: any) {
      await alertDialog(t("moodboard.pasteFailed", { error: err?.message || String(err) }));
    }
  }, [handlePasteImageBlob, t]);

  /**
   * ボード全体を1枚のPNG画像バイト列としてレンダリングする共通ヘルパー
   */
  const buildBoardExportPngBytes = useCallback(async (): Promise<Uint8Array | null> => {
    if (!board) return null;
    flushSaveEditingNote();
    return await renderMoodboardToPngBytes({
      board,
      items: itemsRef.current,
      notes: notesRef.current,
      transparentBg: exportTransparentBg,
    });
  }, [board, exportTransparentBg, flushSaveEditingNote]);

  /**
   * 1. ボード全体を1枚の画像としてOSクリップボードにコピーする
   *
   * 変更理由: 仕様書§3.4.1に基づき、ムードボードの配置・クロップ・回転・メモを1枚の画像へ統合して
   * ペイントソフトやブラウザへ直接貼り付けられるようにするため。
   */
  const handleExportCopyClipboard = useCallback(async () => {
    if (isExporting || !board) return;
    setIsExportMenuOpen(false);
    setIsExporting(true);
    showCopyToast(t("moodboard.exportRendering"), 1500);
    try {
      const pngBytes = await buildBoardExportPngBytes();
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
        showCopyToast(t("moodboard.exportCopiedToast"), 3000);
      } else {
        throw new Error("Clipboard API unavailable");
      }
    } catch (err: any) {
      await alertDialog(t("moodboard.exportFailed", { error: err?.message || String(err) }));
    } finally {
      setIsExporting(false);
    }
  }, [isExporting, board, buildBoardExportPngBytes, t]);

  /**
   * 2. ボード全体を1枚のPNGファイルとして保存する
   *
   * 変更理由: 仕様書§3.4.2に基づき、PCでは保存ダイアログで選択したパスへ、
   * モバイルでは端末のPicturesフォルダ等へ高解像度PNGとして保存できるようにするため。
   */
  const handleExportSavePng = useCallback(async () => {
    if (isExporting || !board) return;
    setIsExportMenuOpen(false);
    setIsExporting(true);
    try {
      const defaultFileName = `${board.name || "moodboard"}.png`;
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
      const pngBytes = await buildBoardExportPngBytes();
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
  }, [isExporting, board, buildBoardExportPngBytes, t]);

  /**
   * 3. ボード全体を1枚の画像として一時出力し、指定されたドローソフトや外部アプリで直接開く
   *
   * 変更理由: 仕様書§3.4.3に基づき、CLIP STUDIO PAINT等の連携プラグインや登録済み外部アプリ、
   * またはOS既定アプリへ統合画像を直接渡して起動できるようにするため。
   */
  const handleExportOpenInApp = useCallback(
    async (appTarget: string, appLabel: string, customArgs?: string[]) => {
      if (isExporting || !board) return;
      setIsExportMenuOpen(false);
      setIsExporting(true);
      showCopyToast(t("moodboard.exportRendering"), 1500);
      try {
        const pngBytes = await buildBoardExportPngBytes();
        if (!pngBytes) return;

        await backendApi.openBoardExportInApp({
          pngBytes,
          boardName: board.name || "moodboard",
          appTarget,
          customArgs,
        });
        showCopyToast(t("moodboard.exportOpenedInAppToast", { app: appLabel }), 3000);
      } catch (err: any) {
        await alertDialog(t("moodboard.exportFailed", { error: err?.message || String(err) }));
      } finally {
        setIsExporting(false);
      }
    },
    [isExporting, board, buildBoardExportPngBytes, t]
  );

  // ドローソフト連携メニューに表示する有効なプラグインアクション＆カスタム外部アプリ一覧の算出
  const enabledPluginTargets = React.useMemo(() => {
    const enabledList = appSettings?.enabled_plugins ?? ["*", "format.*"];
    return pluginActions.filter((def) => {
      if (enabledList.includes(`!${def.id}`)) return false;
      if (def.pluginId && enabledList.includes(`!${def.pluginId}`)) return false;
      const isActionOn = isPluginIdEnabled(def.id, enabledList);
      const isParentOn = def.pluginId
        ? isPluginIdEnabled(def.pluginId, enabledList)
        : isPluginIdEnabled("format.*", enabledList);
      if (!isActionOn && !isParentOn) return false;
      if (!def.extensions || def.extensions.length === 0) return true;
      return def.extensions
        .map((e) => e.toLowerCase().trim().replace(/^\./, ""))
        .includes("png");
    });
  }, [pluginActions, appSettings]);

  const enabledCustomAppTargets = React.useMemo(() => {
    return (appSettings?.custom_context_menu_items ?? []).filter(
      (item) => item.enabled && item.appPath && item.appPath.trim().length > 0
    );
  }, [appSettings]);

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

  /**
   * 1枚画像エクスポートのポップオーバーメニュー描画ヘルパー
   *
   * 変更理由: モバイル（isCompact）時は背景バックドロップ付きの全幅近いスクロール可能パネルとして
   * 画面はみ出しを防止し、デスクトップ時も最大高さと縦スクロールを保証するため。
   */
  const renderExportPopoverMenu = () => {
    if (!isExportMenuOpen) return null;

    const primaryBtnClass = isCompact
      ? "w-full px-3.5 py-2.5 min-h-[44px] text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50"
      : "w-full px-3 py-2 text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50";

    const secondaryBtnClass = isCompact
      ? "w-full px-3.5 py-2.5 min-h-[44px] text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50"
      : "w-full px-3 py-1.5 text-left flex items-center gap-2.5 hover:bg-accent hover:text-white transition-colors cursor-pointer disabled:opacity-50";

    const menuItems = (
      <>
        {/* 1. クリップボードに1枚画像としてコピー */}
        <button
          onClick={handleExportCopyClipboard}
          disabled={isExporting}
          className={primaryBtnClass}
        >
          <Clipboard className="w-4 h-4 shrink-0 text-accent group-hover:text-white" />
          <span className="truncate font-medium">{t("moodboard.exportCopyClipboard")}</span>
        </button>

        {/* 2. PNGファイルとして保存 */}
        <button
          onClick={handleExportSavePng}
          disabled={isExporting}
          className={primaryBtnClass}
        >
          <Download className="w-4 h-4 shrink-0 text-accent" />
          <span className="truncate font-medium">{t("moodboard.exportSavePng")}</span>
        </button>

        {/* 3. ドローソフト・外部アプリで開くセクション */}
        <div className="my-1 border-t border-border/50" />
        <div className="px-3 py-1 text-[10px] font-semibold text-textSecondary flex items-center gap-1">
          <Palette className="w-3 h-3 text-accent" />
          <span>{t("moodboard.exportOpenInAppHeader")}</span>
        </div>

        {enabledPluginTargets.map((def) => {
          const englishName =
            def.nameEn ?? (def as unknown as { name_en?: string | null }).name_en;
          const label = locale !== "ja" && englishName ? englishName : def.name;
          return (
            <button
              key={`export-plugin-${def.id}`}
              onClick={() => handleExportOpenInApp(`plugin:${def.id}`, label)}
              disabled={isExporting}
              className={secondaryBtnClass}
            >
              <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-80" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}

        {enabledCustomAppTargets.map((item) => (
          <button
            key={`export-custom-${item.id}`}
            onClick={() =>
              handleExportOpenInApp(
                `custom:${item.appPath}`,
                item.name,
                item.args ? [item.args] : undefined
              )
            }
            disabled={isExporting}
            className={secondaryBtnClass}
          >
            <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-80" />
            <span className="truncate">{item.name}</span>
          </button>
        ))}

        <button
          onClick={() =>
            handleExportOpenInApp("default", t("moodboard.exportOpenDefaultApp"))
          }
          disabled={isExporting}
          className={secondaryBtnClass}
        >
          <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-80" />
          <span className="truncate">{t("moodboard.exportOpenDefaultApp")}</span>
        </button>

        {/* 4. 背景透過オプションチェックボックス */}
        <div className="my-1 border-t border-border/50" />
        <label
          className={`px-3 flex items-center gap-2 text-textSecondary hover:text-textPrimary cursor-pointer ${
            isCompact ? "min-h-[44px] py-2.5 text-xs" : "py-1.5 text-[11px]"
          }`}
        >
          <input
            type="checkbox"
            checked={exportTransparentBg}
            onChange={(e) => setExportTransparentBg(e.target.checked)}
            className="rounded border-border text-accent focus:ring-accent cursor-pointer"
          />
          <span>{t("moodboard.exportTransparentBg")}</span>
        </label>
      </>
    );

    if (isCompact) {
      return (
        <>
          {/* 背景バックドロップ（touchEnd / click で閉じてタップ貫通を防止） */}
          <div
            {...createBackdropHandlers(exportBackdropTouchStartedRef, () =>
              setIsExportMenuOpen(false)
            )}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px]"
          />
          <div
            ref={exportPopoverRef}
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              top: "calc(3.75rem + var(--sat))",
              touchAction: "pan-y",
            }}
            className="fixed inset-x-3 z-[51] max-w-md mx-auto bg-surface border border-border rounded-xl shadow-2xl py-1.5 text-sm text-textPrimary select-none animate-in fade-in duration-100 max-h-[70dvh] overflow-y-auto overscroll-contain"
          >
            {menuItems}
          </div>
        </>
      );
    }

    return (
      <div
        ref={exportPopoverRef}
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute top-full right-0 mt-1.5 w-72 bg-surface border border-border rounded-xl shadow-2xl py-1.5 z-50 text-xs text-textPrimary select-none animate-in fade-in duration-100 max-h-[70vh] overflow-y-auto"
      >
        {menuItems}
      </div>
    );
  };

  // Tauri Webview ドラッグ＆ドロップイベント監視（外部画像ファイルの直接配置）
  useEffect(() => {
    if (!isTauriEnvironment() || !activeBoardId) return;

    let unlistenFn: (() => void) | null = null;
    import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => {
        getCurrentWebview()
          .onDragDropEvent((event) => {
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
            unlistenFn = unlisten;
          })
          .catch(console.error);
      })
      .catch(console.error);

    return () => {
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

  // キーボードショートカット（PureRef互換）
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 単一画像ビューアモーダル表示中は裏のムードボード操作を無効化する
      if (useAppStore.getState().isViewerOpen) return;
      if (["INPUT", "TEXTAREA"].includes((e.target as HTMLElement).tagName)) return;

      // 削除
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedItemId !== null && !isCropping) {
          e.preventDefault();
          const target = itemsRef.current.find((it) => it.id === selectedItemId);
          if (target && !target.isLocked) {
            backendApi.deleteBoardItem(selectedItemId).then(() => {
              setItems((prev) => prev.filter((it) => it.id !== selectedItemId));
              setSelectedItemId(null);
              backendApi.getBoards().then(setBoards).catch(() => {});
            });
          }
        } else if (selectedNoteId !== null && editingNoteId === null) {
          e.preventDefault();
          handleDeleteNote(selectedNoteId);
        }
      }

      // 詳細情報トグル (Iキー)
      if (e.key === "i" || e.key === "I") {
        if (selectedItemId !== null) {
          e.preventDefault();
          handleToggleImageDetail();
        }
      }

      // Ctrl + C / Cmd + C で選択中アイテムの画像本体（クロップ・反転反映）をシステムクリップボードへコピー
      if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C")) {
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
            });
          }
        }
        return;
      }

      // クリッピングモード切替 (単体Cキー)
      if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey) {
        if (selectedItemId !== null) {
          e.preventDefault();
          setIsCropping((prev) => !prev);
        }
      }

      // Enterでクリッピング確定
      if (e.key === "Enter" && isCropping) {
        e.preventDefault();
        setIsCropping(false);
      }

      // 重なり順（上下関係）ショートカット: PageUp/PageDown, ]/[, Ctrl+]/Ctrl+[
      if (selectedItemId !== null && !isCropping) {
        if (e.key === "PageUp" || (e.ctrlKey && e.key === "]")) {
          e.preventDefault();
          if (e.shiftKey) {
            handleBringToFront();
          } else {
            handleBringForward();
          }
        } else if (e.key === "PageDown" || (e.ctrlKey && e.key === "[")) {
          e.preventDefault();
          if (e.shiftKey) {
            handleSendToBack();
          } else {
            handleSendBackward();
          }
        } else if (e.key === "]") {
          e.preventDefault();
          handleBringForward();
        } else if (e.key === "[") {
          e.preventDefault();
          handleSendBackward();
        }

        // 画像反転ショートカット: Hキー（左右反転）、Vキー（上下反転）
        if (e.key === "h" || e.key === "H") {
          e.preventDefault();
          handleToggleFlipH();
        } else if (e.key === "v" || e.key === "V") {
          e.preventDefault();
          handleToggleFlipV();
        }
      }

      // クリッピング中のリセット (Rキー)
      if (isCropping && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        handleResetCrop();
      }

      // Spaceキーによるキャンバスパン準備
      if (e.code === "Space" && !["INPUT", "TEXTAREA"].includes((e.target as HTMLElement).tagName)) {
        isSpacePressedRef.current = true;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        isSpacePressedRef.current = false;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [
    selectedItemId,
    isCropping,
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

  const selectedItem = items.find((it) => it.id === selectedItemId);
  const selectedNote = notes.find((n) => n.id === selectedNoteId);
  const maxZIndex = items.reduce(
    (max, it) => Math.max(max, it.zIndex),
    notes.reduce((max, n) => Math.max(max, n.zIndex), 0)
  );

  return (
    <div
      ref={containerRef}
      onWheel={handleWheel}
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
      onContextMenu={(e) => e.preventDefault()}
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
        cursor: isPanning ? "grabbing" : "grab",
      }}
      className="relative w-full h-full overflow-hidden select-none"
    >
      {/* キャンバス背景タッチパン専用レイヤー（親の touchAction を none にせずオーバーレイのスクロール操作を妨げないため分離） */}
      <div
        data-canvas-bg="true"
        style={{ touchAction: "none" }}
        className="absolute inset-0 z-0"
      />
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

      {/* 上部ツールバー: モバイル時はスリム一体型、大画面時は独立デュアル配置 */}
      {isCompact ? (
        <div
          className="absolute z-50 flex items-center justify-between gap-2 bg-surface/95 backdrop-blur-md px-3 py-1.5 rounded-xl border border-border/50 shadow-xl text-xs"
          style={{
            top: "calc(0.5rem + var(--sat))",
            left: "calc(0.5rem + var(--sal))",
            right: "calc(0.5rem + var(--sar))",
          }}
        >
          {/* 左側: タイムラインに戻る & ボード名 */}
          <div className="flex items-center gap-2 min-w-0 truncate">
            <button
              onClick={() => setCurrentView("timeline")}
              className="flex items-center gap-1 text-xs text-textSecondary hover:text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight px-2 py-1 rounded transition shrink-0 active:scale-95"
              title={t("moodboard.backToTimeline")}
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            {isRenamingHeaderBoard ? (
              <input
                type="text"
                autoFocus
                value={headerBoardNameInput}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => setHeaderBoardNameInput(e.target.value)}
                onBlur={handleCommitHeaderRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleCommitHeaderRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setIsRenamingHeaderBoard(false);
                  }
                  e.stopPropagation();
                }}
                className="min-w-0 w-32 bg-background border border-accent rounded px-1.5 py-0.5 text-xs font-semibold text-textPrimary focus:outline-none"
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setHeaderBoardNameInput(board?.name || "");
                  setIsRenamingHeaderBoard(true);
                }}
                title={t("moodboard.renameBoardTooltip")}
                className="flex items-center gap-1 font-semibold text-xs text-textPrimary hover:text-accent truncate transition cursor-pointer"
              >
                <span className="truncate">{board?.name || t("moodboard.defaultBoardName")}</span>
                <Pencil className="w-3 h-3 opacity-60 shrink-0" />
              </button>
            )}
            <span className="text-[10px] text-textSecondary shrink-0">
              ({items.length})
            </span>
          </div>

          {/* 右側: 貼り付け、メモ追加、自動整列、ズーム倍率＆リセット */}
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={handleToolbarPasteClick}
              className="flex items-center gap-1 text-xs text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border border-border/60 px-2 py-1 rounded transition active:scale-95 shrink-0"
              title={t("moodboard.pasteTooltip")}
            >
              <ClipboardPaste className="w-3.5 h-3.5 text-accent" />
              <span className="hidden sm:inline">{t("moodboard.pasteBtn")}</span>
            </button>

            <button
              onClick={handleCreateNote}
              className="flex items-center gap-1 text-xs text-white bg-accent hover:bg-accent/90 px-2 py-1 rounded shadow-sm transition active:scale-95 font-medium shrink-0"
              title={t("moodboard.addNoteTooltip")}
            >
              <StickyNote className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t("moodboard.addNoteBtn")}</span>
            </button>

            {(items.length > 0 || notes.length > 0) && (
              <>
                <button
                  onClick={handleAutoArrange}
                  className="p-1.5 text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border border-border/60 rounded transition active:scale-95 shrink-0"
                  title={t("moodboard.autoArrangeTooltip")}
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-accent" />
                </button>

                {/* 1枚画像にまとめる（エクスポート＆ドローソフト連携）メニュー（モバイル時は backdrop-blur-md ツールバー外に描画） */}
                <div ref={exportMenuRef} className="relative shrink-0">
                  <button
                    onClick={() => setIsExportMenuOpen((prev) => !prev)}
                    disabled={isExporting}
                    className={`flex items-center gap-1 p-1.5 text-textPrimary bg-surfaceLight/60 hover:bg-surfaceLight border rounded transition active:scale-95 shrink-0 ${
                      isExportMenuOpen ? "border-accent bg-surfaceLight" : "border-border/60"
                    }`}
                    title={t("moodboard.exportTooltip")}
                  >
                    <Share className="w-3.5 h-3.5 text-accent" />
                    <span className="hidden md:inline text-xs">{t("moodboard.exportBtn")}</span>
                    <ChevronDown className="w-3 h-3 opacity-70" />
                  </button>
                </div>
              </>
            )}

            {/* ズーム倍率ボタン（タップで100%・中央へリセット） */}
            <button
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
                scheduleSaveCamera({ x: 0, y: 0 }, 1);
              }}
              title={t("moodboard.zoomResetTooltip")}
              className="flex items-center gap-1 px-2 py-1 bg-surfaceLight/60 hover:bg-surfaceLight rounded text-textSecondary hover:text-textPrimary font-mono text-[11px] transition active:scale-95 shrink-0 border border-border/40"
            >
              <span>{Math.round(zoom * 100)}%</span>
              <span className="text-[9px] text-textSecondary/70 font-sans">{t("moodboard.zoomResetBtn")}</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* 1. デスクトップ用上部コントロールバー */}
          <div
            className="absolute z-50 flex items-center gap-3 bg-surface/90 backdrop-blur-md px-4 py-2 rounded-lg border border-border/40 shadow-xl"
            style={{
              top: "calc(1rem + var(--sat))",
              left: "calc(1rem + var(--sal))",
            }}
          >
            <button
              onClick={() => setCurrentView("timeline")}
              className="flex items-center gap-1.5 text-xs text-textSecondary hover:text-textPrimary bg-surfaceLight/30 hover:bg-surfaceLight/60 px-3 py-1.5 rounded transition"
            >
              <ArrowLeft className="w-4 h-4" />
              {t("moodboard.backToTimeline")}
            </button>

            <div className="h-4 w-px bg-border/40" />

            <div className="flex items-center gap-2">
              {isRenamingHeaderBoard ? (
                <div
                  className="flex items-center gap-1"
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  <input
                    type="text"
                    autoFocus
                    value={headerBoardNameInput}
                    onChange={(e) => setHeaderBoardNameInput(e.target.value)}
                    onBlur={handleCommitHeaderRename}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleCommitHeaderRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setIsRenamingHeaderBoard(false);
                      }
                      e.stopPropagation();
                    }}
                    className="w-44 bg-background border border-accent rounded px-2 py-0.5 text-sm font-semibold text-textPrimary focus:outline-none"
                  />
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleCommitHeaderRename}
                    className="p-1 text-accent hover:bg-accent/15 rounded transition"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setHeaderBoardNameInput(board?.name || "");
                    setIsRenamingHeaderBoard(true);
                  }}
                  title={t("moodboard.renameBoardTooltip")}
                  className="group flex items-center gap-1.5 font-semibold text-sm text-textPrimary hover:text-accent transition cursor-pointer"
                >
                  <span>{board?.name || t("moodboard.defaultBoardName")}</span>
                  <Pencil className="w-3.5 h-3.5 opacity-40 group-hover:opacity-100 transition-opacity" />
                </button>
              )}
              <span className="text-xs text-textSecondary">
                {t("moodboard.itemCountSummary", {
                  images: items.length,
                  notes: notes.length > 0 ? t("moodboard.notesCountSuffix", { count: notes.length }) : "",
                })}
              </span>
            </div>

            <div className="h-4 w-px bg-border/40" />

            {/* クリップボード貼り付けボタン */}
            <button
              onClick={handleToolbarPasteClick}
              className="flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border border-border/60 hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium"
              title={t("moodboard.pasteTooltip")}
            >
              <ClipboardPaste className="w-3.5 h-3.5 text-accent" />
              {t("moodboard.pasteBtn")}
            </button>

            {/* メモ追加ボタン */}
            <button
              onClick={handleCreateNote}
              className="flex items-center gap-1.5 text-xs text-white bg-accent hover:bg-accent/90 px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium"
              title={t("moodboard.addNoteTooltip")}
            >
              <StickyNote className="w-3.5 h-3.5" />
              {t("moodboard.addNoteBtn")}
            </button>

            {/* 自動並び替えボタン（被り解消・タイル整列）＆ 1枚画像エクスポート */}
            {(items.length > 0 || notes.length > 0) && (
              <>
                <button
                  onClick={handleAutoArrange}
                  className="flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border border-border/60 hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium"
                  title={t("moodboard.autoArrangeTooltip")}
                >
                  <LayoutGrid className="w-3.5 h-3.5 text-accent" />
                  {t("moodboard.autoArrangeBtn")}
                </button>

                {/* 1枚画像にまとめる（エクスポート＆ドローソフト連携）ボタン */}
                <div ref={exportMenuRef} className="relative">
                  <button
                    onClick={() => setIsExportMenuOpen((prev) => !prev)}
                    disabled={isExporting}
                    className={`flex items-center gap-1.5 text-xs text-textPrimary bg-surfaceLight/50 hover:bg-surfaceLight/80 border hover:border-accent px-3 py-1.5 rounded shadow-sm transition active:scale-95 cursor-pointer font-medium ${
                      isExportMenuOpen ? "border-accent bg-surfaceLight/80" : "border-border/60"
                    }`}
                    title={t("moodboard.exportTooltip")}
                  >
                    <Share className="w-3.5 h-3.5 text-accent" />
                    <span>{t("moodboard.exportBtn")}</span>
                    <ChevronDown className="w-3.5 h-3.5 opacity-70" />
                  </button>
                  {renderExportPopoverMenu()}
                </div>
              </>
            )}
          </div>

          {/* 2. デスクトップ用ズーム & ツールバー（右上） */}
          <div
            className="absolute z-50 flex items-center gap-2 bg-surface/90 backdrop-blur-md px-3 py-1.5 rounded-lg border border-border/40 shadow-xl text-xs"
            style={{
              top: "calc(1rem + var(--sat))",
              right: "calc(1rem + var(--sar))",
            }}
          >
            <button
              onClick={() => {
                const nextZoom = Math.max(0.1, zoom * 0.85);
                setZoom(nextZoom);
                scheduleSaveCamera(pan, nextZoom);
              }}
              title={t("moodboard.zoomOutTooltip")}
              className="p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <span className="w-12 text-center text-textSecondary font-mono">
              {Math.round(zoom * 100)}%
            </span>
            <button
              onClick={() => {
                const nextZoom = Math.min(5.0, zoom * 1.15);
                setZoom(nextZoom);
                scheduleSaveCamera(pan, nextZoom);
              }}
              title={t("moodboard.zoomInTooltip")}
              className="p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              onClick={handleFitAll}
              title={t("moodboard.fitAllTooltip")}
              className="flex items-center gap-1 px-2 py-0.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span>{t("moodboard.fitAllLabel")}</span>
            </button>
            <button
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
                scheduleSaveCamera({ x: 0, y: 0 }, 1);
              }}
              title={t("moodboard.zoomResetTooltip")}
              className="px-2 py-0.5 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition ml-1"
            >
              {t("moodboard.zoomResetBtn")}
            </button>
          </div>
        </>
      )}

      {/* モバイル時エクスポートメニュー（上部ツールバーの backdrop-blur による fixed 座標基準ズレを防ぐため外側に描画） */}
      {isCompact && renderExportPopoverMenu()}

      {/* 3-A. 選択画像アイテム用アクションバー（画面下中央） */}
      {selectedItem && (
        <div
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
            onClick={() => setIsCropping((c) => !c)}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium transition ${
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
              onClick={() => {
                const nextRot = (selectedItem.rotation + 90) % 360;
                setItems((prev) =>
                  prev.map((it) => (it.id === selectedItem.id ? { ...it, rotation: nextRot } : it))
                );
                backendApi.updateBoardItem(selectedItem.id, { rotation: nextRot });
              }}
              title={t("moodboard.rotate90Tooltip")}
              className="shrink-0 p-1 hover:bg-surfaceLight/50 rounded text-textSecondary hover:text-textPrimary transition"
            >
              <RotateCw className="w-3.5 h-3.5" />
            </button>
            {selectedItem.rotation !== 0 && (
              <button
                onClick={() => {
                  setItems((prev) =>
                    prev.map((it) => (it.id === selectedItem.id ? { ...it, rotation: 0 } : it))
                  );
                  backendApi.updateBoardItem(selectedItem.id, { rotation: 0 });
                }}
                title={t("moodboard.rotationResetTooltip")}
                className="shrink-0 whitespace-nowrap text-[10px] text-accent hover:underline px-1"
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
              onClick={handleToggleFlipH}
              className={`shrink-0 p-1 rounded transition cursor-pointer ${
                selectedItem.flipH
                  ? "bg-accent text-white shadow-xs"
                  : "hover:bg-surfaceLight/50 text-textSecondary hover:text-textPrimary"
              }`}
              title={t("moodboard.flipHTooltip")}
            >
              <FlipHorizontal className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={handleToggleFlipV}
              className={`shrink-0 p-1 rounded transition cursor-pointer ${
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
              onClick={handleResetCrop}
              className="shrink-0 whitespace-nowrap flex items-center gap-1 bg-surfaceLight/40 hover:bg-surfaceLight/80 text-textSecondary hover:text-textPrimary px-2.5 py-1 rounded text-xs transition border border-border/40"
              title={t("moodboard.resetCropTooltip")}
            >
              <RotateCcw className="w-3 h-3 shrink-0" />
              <span className="whitespace-nowrap">{t("moodboard.resetCropBtn")}</span>
            </button>
          )}

          <button
            onClick={() => {
              const nextLocked = !selectedItem.isLocked;
              setItems((prev) =>
                prev.map((it) => (it.id === selectedItem.id ? { ...it, isLocked: nextLocked } : it))
              );
              backendApi.updateBoardItem(selectedItem.id, { isLocked: nextLocked });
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
            onClick={() => {
              backendApi.deleteBoardItem(selectedItem.id).then(() => {
                setItems((prev) => prev.filter((it) => it.id !== selectedItem.id));
                setSelectedItemId(null);
                setIsCropping(false);
              });
            }}
            title={t("moodboard.deleteItemTooltip")}
            className="shrink-0 p-1.5 hover:bg-red-500/20 text-textSecondary hover:text-red-400 rounded transition"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 3-B. 選択メモ用アクションバー（画面下中央） */}
      {selectedNote && (
        <div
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

      {/* 4. キャンバスワールド（アイテム群のトランスフォームコンテナ） */}
      <div
        data-canvas-bg="true"
        style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: "0 0",
        }}
        className="absolute inset-0 z-10 pointer-events-none"
      >
        {items.map((item) => {
          const isSelected = selectedItemId === item.id;
          const isCroppingThis = isCropping && isSelected;
          const eff = getEffectiveItemRect(item);
          const visualCrop = getVisualCropRect(eff.crop, item.flipH, item.flipV);

          // LOD (Level of Detail) 最適化:
          // 選択中、クロップ中、またはキャンバスズーム・実効表示サイズが大きい場合は高精細な元画像（rawSrc）をロード。
          // 多数の画像を俯瞰配置している通常時は高速・軽量なサムネイル（thumbUrl）を表示し、メモリ枯渇と描画遅延を防止。
          const shouldLoadFullRes =
            isSelected ||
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
                setSelectedItemId(item.id);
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

              {/* 回転ハンドル（上辺中央の上部に配置） */}
              {isSelected && !item.isLocked && !isCropping && (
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

              {/* リサイズハンドル（右下：視覚サイズを維持しつつ擬似要素でタッチ用ヒット領域を拡大） */}
              {isSelected && !item.isLocked && !isCropping && (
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
                setSelectedItemId(null);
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
                  <div className="w-full h-full whitespace-pre-wrap break-words select-none overflow-y-auto">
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

        // モバイル時は画面下端のボトムシートで表示（touchEnd / click で閉じてイベント貫通を抑止）
        if (isCompact) {
          return (
            <div
              {...createBackdropHandlers(noteBackdropTouchStartedRef, () =>
                setNoteContextMenu(null)
              )}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              className="fixed inset-0 z-[9999] bg-black/50 backdrop-blur-[1px] flex items-end justify-center"
            >
              <div
                onPointerDown={(e) => e.stopPropagation()}
                onTouchStart={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                style={{
                  paddingBottom: "max(0.75rem, var(--sab))",
                  touchAction: "pan-y",
                }}
                className="w-full max-w-lg bg-surface border-t border-border rounded-t-2xl shadow-2xl max-h-[70dvh] overflow-y-auto overscroll-contain text-sm text-textPrimary select-none animate-in fade-in duration-100"
              >
                {/* ドラッグハンドル装飾・固定ヘッダー */}
                <div className="sticky top-0 z-10 bg-surface border-b border-border/50 pt-2 pb-1.5 px-4">
                  <div className="w-10 h-1 rounded-full bg-border mx-auto mb-2" />
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-textSecondary">
                      <StickyNote className="w-3.5 h-3.5 text-accent" />
                      <span>{t("moodboard.noteContextMenuHeader")}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setNoteContextMenu(null)}
                      title={t("common.close")}
                      className="p-2 -mr-2 rounded-full text-textSecondary hover:text-textPrimary hover:bg-surfaceLight/60 transition cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <div className="py-1.5">{renderMenuBody()}</div>
              </div>
            </div>
          );
        }

        // デスクトップ時はビューポート・セーフエリア制約を用いて安全に画面内クランプ
        const metrics = readViewportMetrics();
        const pos = computeFloatingMenuPosition({
          anchorX: noteContextMenu.x,
          anchorY: noteContextMenu.y,
          menuWidth: noteMenuMeasuredSize?.width ?? 208,
          menuHeight: noteMenuMeasuredSize?.height ?? 320,
          viewportWidth: metrics.viewportWidth,
          viewportHeight: metrics.viewportHeight,
          safeArea: metrics.safeArea,
          isCompact: false,
        });

        return (
          <div
            ref={noteMenuRef}
            onPointerDown={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              left: pos.x,
              top: pos.y,
              maxWidth: pos.maxWidth,
              maxHeight: pos.maxHeight,
              zIndex: 9999,
            }}
            className="w-52 bg-surface border border-border rounded-xl shadow-2xl py-1.5 text-xs text-textPrimary select-none animate-in fade-in duration-100 overflow-y-auto"
          >
            <div className="px-3 py-1 text-[10px] font-semibold text-textSecondary border-b border-border/50 flex items-center gap-1.5 mb-1">
              <StickyNote className="w-3 h-3 text-accent" />
              <span>{t("moodboard.noteContextMenuHeader")}</span>
            </div>
            {renderMenuBody()}
          </div>
        );
      })()}
    </div>
  );
};

