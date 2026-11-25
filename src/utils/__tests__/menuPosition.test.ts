import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeFloatingMenuPosition,
  computeSubmenuPosition,
  readViewportMetrics,
} from "../menuPosition";

describe("menuPosition (フローティングメニュー配置計算ユーティリティ)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("computeFloatingMenuPosition", () => {
    it("縦スマホ (360x640, 390x844) で画面内に正しく収まること", () => {
      // 360x640 の右下付近をタップした場合
      const res360 = computeFloatingMenuPosition({
        anchorX: 310,
        anchorY: 590,
        menuWidth: 240,
        menuHeight: 320,
        viewportWidth: 360,
        viewportHeight: 640,
      });
      // 利用可能領域: [12, 348] x [12, 628], maxWidth = 336, maxHeight = 616
      expect(res360.maxWidth).toBe(336);
      expect(res360.maxHeight).toBe(616);
      expect(res360.x).toBe(348 - 240); // 108
      expect(res360.y).toBe(628 - 320); // 308
      expect(res360.needsScroll).toBe(false);

      // 390x844 でメニュー幅が利用可能幅より広い場合、maxWidth でクランプされること
      const res390Wide = computeFloatingMenuPosition({
        anchorX: 200,
        anchorY: 100,
        menuWidth: 420,
        menuHeight: 300,
        viewportWidth: 390,
        viewportHeight: 844,
      });
      expect(res390Wide.maxWidth).toBe(366);
      expect(res390Wide.x).toBe(12); // availRight(378) - effW(366) = 12
      expect(res390Wide.y).toBe(100);
      expect(res390Wide.needsScroll).toBe(false);
    });

    it("横スマホ (844x390) で高さ制約とスクロール判定が正しく動作すること", () => {
      const res = computeFloatingMenuPosition({
        anchorX: 200,
        anchorY: 250,
        menuWidth: 260,
        menuHeight: 420,
        viewportWidth: 844,
        viewportHeight: 390,
      });
      // availTop=12, availBottom=378 => maxHeight=366
      expect(res.maxWidth).toBe(820);
      expect(res.maxHeight).toBe(366);
      expect(res.needsScroll).toBe(true);
      // effH=366 => y は availTop=12 にクランプ
      expect(res.y).toBe(12);
      expect(res.x).toBe(200);
    });

    it("長大メニュー (高さ800px) で needsScroll=true となり、maxHeight 以内に収まること", () => {
      const res = computeFloatingMenuPosition({
        anchorX: 120,
        anchorY: 400,
        menuWidth: 250,
        menuHeight: 800,
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availTop=12, availBottom=708 => maxHeight=696
      expect(res.maxHeight).toBe(696);
      expect(res.needsScroll).toBe(true);
      expect(res.y).toBe(12);
      expect(res.x).toBe(120);
    });

    it("四隅アンカー（左上・右上・左下・右下および画面外座標）がすべて利用可能領域内へクランプされること", () => {
      const base = {
        menuWidth: 220,
        menuHeight: 300,
        viewportWidth: 1000,
        viewportHeight: 800,
      };

      // 左上（画面外負座標）
      const topLeft = computeFloatingMenuPosition({ ...base, anchorX: -50, anchorY: -20 });
      expect(topLeft.x).toBe(12);
      expect(topLeft.y).toBe(12);

      // 右上
      const topRight = computeFloatingMenuPosition({ ...base, anchorX: 995, anchorY: 5 });
      expect(topRight.x).toBe(1000 - 12 - 220); // 768
      expect(topRight.y).toBe(12);

      // 左下
      const bottomLeft = computeFloatingMenuPosition({ ...base, anchorX: 0, anchorY: 790 });
      expect(bottomLeft.x).toBe(12);
      expect(bottomLeft.y).toBe(800 - 12 - 300); // 488

      // 右下（画面外超過座標）
      const bottomRight = computeFloatingMenuPosition({ ...base, anchorX: 1200, anchorY: 950 });
      expect(bottomRight.x).toBe(768);
      expect(bottomRight.y).toBe(488);
    });

    it("セーフエリアあり（ノッチ・ナビゲーションバー）の場合、セーフエリア＋paddingの内側にクランプされること", () => {
      const res = computeFloatingMenuPosition({
        anchorX: 10,
        anchorY: 10,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 390,
        viewportHeight: 844,
        safeArea: { top: 44, right: 16, bottom: 34, left: 16 },
        padding: 12,
      });
      // availLeft = 28, availTop = 56, availRight = 390 - 16 - 12 = 362, availBottom = 844 - 34 - 12 = 798
      expect(res.x).toBe(28);
      expect(res.y).toBe(56);
      expect(res.maxWidth).toBe(334);
      expect(res.maxHeight).toBe(742);

      // 右下へ寄せた場合
      const resBottomRight = computeFloatingMenuPosition({
        anchorX: 380,
        anchorY: 840,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 390,
        viewportHeight: 844,
        safeArea: { top: 44, right: 16, bottom: 34, left: 16 },
        padding: 12,
      });
      expect(resBottomRight.x).toBe(362 - 240); // 122
      expect(resBottomRight.y).toBe(798 - 300); // 498
    });

    it("デスクトップで左右余白に応じてサブメニュー展開方向が right / left / inline に切り替わること", () => {
      // 右側に十分な余白がある -> right
      const rightCase = computeFloatingMenuPosition({
        anchorX: 100,
        anchorY: 100,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 1280,
        viewportHeight: 720,
        submenuWidth: 200,
        isCompact: false,
      });
      expect(rightCase.submenuPlacement).toBe("right");

      // 右端付近で右には収まらないが左に十分な余白がある -> left
      const leftCase = computeFloatingMenuPosition({
        anchorX: 1100,
        anchorY: 100,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 1280,
        viewportHeight: 720,
        submenuWidth: 200,
        isCompact: false,
      });
      expect(leftCase.x).toBe(1280 - 12 - 240); // 1028
      expect(leftCase.submenuPlacement).toBe("left");

      // 左右どちらにも submenuWidth(200) + 8 = 208px の空間が無い狭いデスクトップウィンドウ -> inline
      const inlineNarrowDesktop = computeFloatingMenuPosition({
        anchorX: 150,
        anchorY: 100,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 500,
        viewportHeight: 720,
        submenuWidth: 200,
        isCompact: false,
      });
      // availLeft=12, availRight=488, x=150, right=390 -> 右余白=98(<208), 左余白=138(<208)
      expect(inlineNarrowDesktop.submenuPlacement).toBe("inline");

      // isCompact=true の場合は十分な幅があっても常に inline
      const compactCase = computeFloatingMenuPosition({
        anchorX: 100,
        anchorY: 100,
        menuWidth: 240,
        menuHeight: 300,
        viewportWidth: 1280,
        viewportHeight: 720,
        submenuWidth: 200,
        isCompact: true,
      });
      expect(compactCase.submenuPlacement).toBe("inline");
    });

    it("極端に小さいビューポートでも maxWidth >= 160・maxHeight >= 120 の下限と安全な座標を保つこと", () => {
      const tiny = computeFloatingMenuPosition({
        anchorX: 50,
        anchorY: 50,
        menuWidth: 220,
        menuHeight: 300,
        viewportWidth: 120,
        viewportHeight: 100,
      });
      expect(tiny.maxWidth).toBe(160);
      expect(tiny.maxHeight).toBe(120);
      expect(tiny.x).toBe(12);
      expect(tiny.y).toBe(12);
      expect(tiny.needsScroll).toBe(true);
    });
  });

  describe("computeSubmenuPosition", () => {
    it("右展開 (preferredPlacement='right') で右側に十分余白がある場合、anchorRect.right + gap へ配置されること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 100, right: 320, top: 150, bottom: 182 },
        submenuWidth: 200,
        submenuHeight: 180,
        preferredPlacement: "right",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availLeft=12, availRight=1268, gap=4 -> 320 + 4 = 324
      expect(res.placement).toBe("right");
      expect(res.x).toBe(324);
      expect(res.y).toBe(150);
      expect(res.maxWidth).toBe(1256);
      expect(res.maxHeight).toBe(696);
      expect(res.needsScroll).toBe(false);
    });

    it("左展開 (preferredPlacement='left') で左側に十分余白がある場合、anchorRect.left - gap - effW へ配置されること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 900, right: 1120, top: 200, bottom: 232 },
        submenuWidth: 210,
        submenuHeight: 160,
        preferredPlacement: "left",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // 900 - 4 - 210 = 686
      expect(res.placement).toBe("left");
      expect(res.x).toBe(686);
      expect(res.y).toBe(200);
      expect(res.needsScroll).toBe(false);
    });

    it("右端付近で preferredPlacement='right' でも右余白が不足し左側に収まる場合、自動で 'left' に反転すること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 920, right: 1140, top: 180, bottom: 212 },
        submenuWidth: 200,
        submenuHeight: 180,
        preferredPlacement: "right",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availRight=1268, rightSpace=128 < 204; availLeft=12, leftSpace=908 >= 204
      expect(res.placement).toBe("left");
      expect(res.x).toBe(920 - 4 - 200); // 716
      expect(res.y).toBe(180);
    });

    it("左端付近で preferredPlacement='left' でも左余白が不足し右側に収まる場合、自動で 'right' に反転すること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 100, right: 320, top: 180, bottom: 212 },
        submenuWidth: 200,
        submenuHeight: 180,
        preferredPlacement: "left",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availLeft=12, leftSpace=88 < 204; availRight=1268, rightSpace=948 >= 204
      expect(res.placement).toBe("right");
      expect(res.x).toBe(324);
      expect(res.y).toBe(180);
    });

    it("左右どちらも余白が不足する場合は利用可能幅が広い側を選び画面内にクランプされること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 120, right: 340, top: 100, bottom: 132 },
        submenuWidth: 220,
        submenuHeight: 180,
        preferredPlacement: "left",
        viewportWidth: 500,
        viewportHeight: 720,
      });
      // availLeft=12, availRight=488 -> leftSpace=108, rightSpace=148 -> right側を選択し 340+4=344 を maxAllowedX(488-220=268) にクランプ
      expect(res.placement).toBe("right");
      expect(res.x).toBe(268);
      expect(res.y).toBe(100);
    });

    it("画面下端付近ではサブメニューが availBottom - effH へ上方向クランプされること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 100, right: 320, top: 620, bottom: 652 },
        submenuWidth: 200,
        submenuHeight: 240,
        preferredPlacement: "right",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availBottom = 708 -> 708 - 240 = 468
      expect(res.placement).toBe("right");
      expect(res.x).toBe(324);
      expect(res.y).toBe(468);
      expect(res.needsScroll).toBe(false);
    });

    it("長大サブメニューでは needsScroll=true となり maxHeight 以内にクランプされること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 100, right: 320, top: 300, bottom: 332 },
        submenuWidth: 200,
        submenuHeight: 900,
        preferredPlacement: "right",
        viewportWidth: 1280,
        viewportHeight: 720,
      });
      // availTop=12, availBottom=708 -> maxHeight=696
      expect(res.maxHeight).toBe(696);
      expect(res.needsScroll).toBe(true);
      expect(res.y).toBe(12);
    });

    it("セーフエリア指定時に safeArea + padding の内側へ配置・クランプされること", () => {
      const res = computeSubmenuPosition({
        anchorRect: { left: 200, right: 420, top: 20, bottom: 52 },
        submenuWidth: 200,
        submenuHeight: 160,
        preferredPlacement: "right",
        viewportWidth: 800,
        viewportHeight: 600,
        safeArea: { top: 44, right: 20, bottom: 34, left: 16 },
        padding: 12,
        gap: 6,
      });
      // availLeft=28, availTop=56, availRight=768, availBottom=554
      // maxWidth=740, maxHeight=498, x=420+6=426, y=max(56, 20)=56
      expect(res.placement).toBe("right");
      expect(res.x).toBe(426);
      expect(res.y).toBe(56);
      expect(res.maxWidth).toBe(740);
      expect(res.maxHeight).toBe(498);
      expect(res.needsScroll).toBe(false);
    });

    it("極小ビューポートでも下限サイズ (160x120) と安全な座標を保つこと", () => {
      const tiny = computeSubmenuPosition({
        anchorRect: { left: 30, right: 90, top: 40, bottom: 72 },
        submenuWidth: 200,
        submenuHeight: 240,
        preferredPlacement: "right",
        viewportWidth: 120,
        viewportHeight: 100,
      });
      expect(tiny.maxWidth).toBe(160);
      expect(tiny.maxHeight).toBe(120);
      expect(tiny.x).toBe(12);
      expect(tiny.y).toBe(12);
      expect(tiny.needsScroll).toBe(true);
    });
  });

  describe("readViewportMetrics", () => {
    it("window.visualViewport と CSSセーフエリア変数 (--sat/--sar/--sab/--sal) を優先して読み取ること", () => {
      vi.stubGlobal("window", {
        innerWidth: 400,
        innerHeight: 800,
        visualViewport: { width: 390, height: 740 },
      });
      vi.stubGlobal("document", {
        documentElement: {},
      });
      vi.stubGlobal("getComputedStyle", () => ({
        getPropertyValue: (name: string) => {
          const map: Record<string, string> = {
            "--sat": "44px",
            "--sar": "8px",
            "--sab": "34px",
            "--sal": "8px",
          };
          return map[name] ?? "";
        },
      }));

      const metrics = readViewportMetrics();
      expect(metrics).toEqual({
        viewportWidth: 390,
        viewportHeight: 740,
        safeArea: { top: 44, right: 8, bottom: 34, left: 8 },
      });
    });

    it("visualViewport が無い環境では window.innerWidth / innerHeight へフォールバックし、無効なCSS変数は 0 になること", () => {
      vi.stubGlobal("window", {
        innerWidth: 1280,
        innerHeight: 720,
      });
      vi.stubGlobal("document", {
        documentElement: {},
      });
      vi.stubGlobal("getComputedStyle", () => ({
        getPropertyValue: () => "invalid",
      }));

      const metrics = readViewportMetrics();
      expect(metrics).toEqual({
        viewportWidth: 1280,
        viewportHeight: 720,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      });
    });

    it("SSR・window未定義環境でも例外を投げずデフォルト値を返すこと", () => {
      vi.stubGlobal("window", undefined);
      vi.stubGlobal("document", undefined);

      const metrics = readViewportMetrics();
      expect(metrics).toEqual({
        viewportWidth: 1024,
        viewportHeight: 768,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      });
    });
  });
});
