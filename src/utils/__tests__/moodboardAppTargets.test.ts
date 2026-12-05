import { describe, expect, it } from "vitest";
import type { PluginActionDefinition } from "../../types/generated/PluginActionDefinition";
import type { AppSettings } from "../../types/settings";
import { resolveBoardSendAppTargets } from "../moodboardAppTargets";

/**
 * テスト用の PluginActionDefinition ダミー生成ヘルパー
 */
function createPluginAction(
  overrides: Partial<PluginActionDefinition> = {}
): PluginActionDefinition {
  return {
    id: "action.open_clip_studio",
    pluginId: "format.clipstudio",
    name: "CLIP STUDIO PAINTで開く",
    nameEn: "Open with CLIP STUDIO PAINT",
    icon: "Palette",
    order: 20,
    extensions: ["clip"],
    command: {
      windows: ["C:\\Program Files\\CELSYS\\CLIPStudioPaint.exe"],
      default: "CLIPStudioPaint",
      args: ["{path}"],
    },
    ...overrides,
  };
}

describe("moodboardAppTargets", () => {
  it("extensions=['clip'] かつ command ありのプラグイン（format.clipstudio 等）が送信先候補に含まれること", () => {
    const clipAction = createPluginAction();
    const settings: AppSettings = {
      stay_in_tray: false,
      locale: "ja",
      enabled_plugins: ["*", "format.*"],
      custom_context_menu_items: [],
    };

    const targetsJa = resolveBoardSendAppTargets({
      pluginActions: [clipAction],
      appSettings: settings,
      locale: "ja",
      defaultAppLabel: "既定のアプリで開く",
    });

    expect(targetsJa).toEqual([
      {
        key: "plugin:action.open_clip_studio",
        kind: "plugin",
        appTarget: "plugin:action.open_clip_studio",
        label: "CLIP STUDIO PAINTで開く",
      },
      {
        key: "default",
        kind: "default",
        appTarget: "default",
        label: "既定のアプリで開く",
      },
    ]);

    const targetsEn = resolveBoardSendAppTargets({
      pluginActions: [clipAction],
      appSettings: settings,
      locale: "en",
      defaultAppLabel: "Open with Default App",
    });
    expect(targetsEn[0].label).toBe("Open with CLIP STUDIO PAINT");
  });

  it("否定パターン (!def.id / !def.pluginId) や未有効化・commandなし非pngプラグインが除外されること", () => {
    const pluginActions: PluginActionDefinition[] = [
      createPluginAction({
        id: "action.open_clip_studio",
        pluginId: "format.clipstudio",
      }),
      createPluginAction({
        id: "action.disabled_by_action",
        pluginId: "format.other",
        name: "Disabled Action",
      }),
      createPluginAction({
        id: "action.psd_extractor_only",
        pluginId: "format.psd",
        name: "PSD Only",
        extensions: ["psd"],
        command: null,
      }),
      createPluginAction({
        id: "action.png_without_command",
        pluginId: "format.pngtool",
        name: "PNG Tool",
        extensions: [".PNG"],
        command: null,
      }),
      createPluginAction({
        id: "action.all_ext_without_command",
        pluginId: "format.universal",
        name: "Universal Tool",
        extensions: [],
        command: null,
      }),
    ];

    const settings: AppSettings = {
      stay_in_tray: false,
      locale: "ja",
      enabled_plugins: ["*", "!format.clipstudio", "!action.disabled_by_action"],
      custom_context_menu_items: [],
    };

    const targets = resolveBoardSendAppTargets({
      pluginActions,
      appSettings: settings,
      locale: "ja",
      defaultAppLabel: "Default",
    });

    expect(targets.map((t) => t.key)).toEqual([
      "plugin:action.png_without_command",
      "plugin:action.all_ext_without_command",
      "default",
    ]);
  });

  it("カスタム外部アプリ（引用符正規化・args引き継ぎ・無効/空パス除外）と末尾既定アプリを正しく構築すること", () => {
    const settings: AppSettings = {
      stay_in_tray: false,
      locale: "ja",
      enabled_plugins: ["*"],
      custom_context_menu_items: [
        {
          id: "sai",
          name: "SAI2",
          appPath: '"C:\\Tools\\sai2.exe"',
          args: "{path}",
          targetExtensions: ["png"],
          enabled: true,
        },
        {
          id: "krita",
          name: "Krita",
          appPath: "/usr/bin/krita",
          targetExtensions: [],
          enabled: true,
        },
        {
          id: "disabled",
          name: "Disabled App",
          appPath: "/usr/bin/disabled",
          enabled: false,
        },
        {
          id: "blank",
          name: "Blank App",
          appPath: "   ",
          enabled: true,
        },
      ],
    };

    const targets = resolveBoardSendAppTargets({
      pluginActions: [],
      appSettings: settings,
      locale: "en",
      defaultAppLabel: "Open with Default App",
    });

    expect(targets).toEqual([
      {
        key: "custom:sai",
        kind: "custom",
        appTarget: "custom:C:\\Tools\\sai2.exe",
        label: "SAI2",
        customArgs: ["{path}"],
      },
      {
        key: "custom:krita",
        kind: "custom",
        appTarget: "custom:/usr/bin/krita",
        label: "Krita",
      },
      {
        key: "default",
        kind: "default",
        appTarget: "default",
        label: "Open with Default App",
      },
    ]);
  });

  it("appSettings が null の場合でもデフォルトプラグイン有効ルールで動作すること", () => {
    const targets = resolveBoardSendAppTargets({
      pluginActions: [createPluginAction()],
      appSettings: null,
      locale: "ja",
      defaultAppLabel: "既定のアプリで開く",
    });

    expect(targets.map((t) => t.appTarget)).toEqual([
      "plugin:action.open_clip_studio",
      "default",
    ]);
  });
});
