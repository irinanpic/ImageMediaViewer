import { isPluginIdEnabled } from "../plugins/actions/registry";
import type { PluginActionDefinition } from "../types/generated/PluginActionDefinition";
import type { AppSettings } from "../types/settings";
import { normalizeExternalAppPath } from "./path";

/**
 * ムードボードの送信先外部アプリ候補を表すインターフェース
 *
 * 変更理由: プラグインアクション（CLIP STUDIO PAINT等）・ユーザー登録カスタムアプリ・OS既定アプリを
 * 同一のデータ構造で扱い、ツールバーや右クリックメニューの「アプリに送る」候補構築を共通化するため。
 */
export interface BoardSendAppTarget {
  /** UIレンダリング用の一意キー */
  key: string;
  /** 送信先種別（プラグイン / カスタムアプリ / OS既定アプリ） */
  kind: "plugin" | "custom" | "default";
  /** バックエンド `open_board_export_in_app` へ渡すターゲット識別子 */
  appTarget: string;
  /** UIおよびトースト通知に表示するラベル */
  label: string;
  /** カスタム外部アプリ起動時に渡す引数テンプレート配列（省略可） */
  customArgs?: string[];
}

/**
 * {@link resolveBoardSendAppTargets} への入力パラメータ
 */
export interface ResolveBoardSendAppTargetsParams {
  /** バックエンドから読み込まれたプラグインアクション定義一覧 */
  pluginActions: PluginActionDefinition[];
  /** アプリケーション設定（有効プラグイン・カスタム外部アプリ一覧を含む） */
  appSettings?: AppSettings | null;
  /** 現在の表示ロケール（例: "ja" | "en" | "zh"） */
  locale: string;
  /** 末尾に追加する OS 既定アプリ項目の表示ラベル */
  defaultAppLabel: string;
}

/**
 * プラグインアクション定義・カスタム外部アプリ設定・OS既定アプリから
 * ムードボード画像／PNGエクスポートの送信先候補一覧を解決する
 *
 * 変更理由: 旧ロジックでは `extensions` に `"png"` が含まれないプラグイン（例: `format.clipstudio` の `extensions: ["clip"]`）が
 * 送信先候補から除外されてしまう不具合があったため、`command` 定義が存在する起動系プラグインも
 * 統合PNGの送信先として抽出できるよう判定条件を一元化・テスト可能にするため。
 *
 * @param params プラグイン定義・アプリ設定・ロケール・既定アプリラベル
 * @return 表示順（有効プラグイン → カスタム外部アプリ → OS既定アプリ）に並んだ送信先候補配列
 */
export function resolveBoardSendAppTargets(
  params: ResolveBoardSendAppTargetsParams
): BoardSendAppTarget[] {
  const { pluginActions, appSettings, locale, defaultAppLabel } = params;
  const enabledList = appSettings?.enabled_plugins ?? ["*", "format.*"];
  const targets: BoardSendAppTarget[] = [];

  // 1. 有効なプラグインアクションを抽出
  for (const def of pluginActions) {
    if (enabledList.includes(`!${def.id}`)) continue;
    if (def.pluginId && enabledList.includes(`!${def.pluginId}`)) continue;

    const isActionOn = isPluginIdEnabled(def.id, enabledList);
    const isParentOn = def.pluginId
      ? isPluginIdEnabled(def.pluginId, enabledList)
      : isPluginIdEnabled("format.*", enabledList);
    if (!isActionOn && !isParentOn) continue;

    const supportsPngOrCommand =
      Boolean(def.command) ||
      !def.extensions ||
      def.extensions.length === 0 ||
      def.extensions.some((e) => e.toLowerCase().trim().replace(/^\./, "") === "png");
    if (!supportsPngOrCommand) continue;

    const englishName = def.nameEn ?? (def as unknown as { name_en?: string | null }).name_en;
    const label = locale !== "ja" && englishName ? englishName : def.name;

    targets.push({
      key: `plugin:${def.id}`,
      kind: "plugin",
      appTarget: `plugin:${def.id}`,
      label,
    });
  }

  // 2. 有効なカスタム外部アプリを抽出
  for (const item of appSettings?.custom_context_menu_items ?? []) {
    if (!item.enabled || !item.appPath || item.appPath.trim().length === 0) {
      continue;
    }
    const normalizedPath = normalizeExternalAppPath(item.appPath);
    if (!normalizedPath) continue;

    const target: BoardSendAppTarget = {
      key: `custom:${item.id}`,
      kind: "custom",
      appTarget: `custom:${normalizedPath}`,
      label: item.name,
    };
    if (item.args) {
      target.customArgs = [item.args];
    }
    targets.push(target);
  }

  // 3. 末尾に OS 既定アプリを追加
  targets.push({
    key: "default",
    kind: "default",
    appTarget: "default",
    label: defaultAppLabel,
  });

  return targets;
}
