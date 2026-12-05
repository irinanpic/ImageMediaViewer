/**
 * パス操作関連のユーティリティ関数
 */

/**
 * ファイルパスからファイル名（または末尾フォルダ名）を安全に抽出する（WindowsおよびUnix/POSIX両対応）
 *
 * 変更理由: Windowsのバックスラッシュ（\）およびUnix/macOS/Android等のスラッシュ（/）の
 * 双方に対応しつつ、パス末尾に区切り文字（/ や \）が付与されている場合でも空文字にならず
 * 末尾要素名を正しく抽出できるようにするため。
 *
 * @param filePath 対象のファイルまたはフォルダパス
 * @return 抽出されたファイル名（空文字や区切り文字のみの場合は空文字を返す）
 */
export function getFileName(filePath?: string | null): string {
  if (!filePath) return "";
  const trimmed = filePath.replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  return trimmed.split(/[\\/]/).pop() || "";
}

/**
 * 外部アプリのパス設定文字列を正規化する（前後空白と全体囲み引用符の除去）
 *
 * 変更理由: Windows エクスプローラーの「パスのコピー」等で付与される前後の
 * ダブルクォート・シングルクォートを自動除去し、OS のプロセス起動 API へ
 * そのまま渡せる実パスへ整形するため。
 * 引用符の後ろにコマンドライン引数が続く入力（例: `"C:\app.exe" --flag`）は
 * バックエンド側のコマンドパーサへ委ねるため無加工で保持する。
 *
 * @param rawPath ユーザー入力された実行ファイルパスまたはコマンド文字列
 * @return 正規化済み文字列
 */
export function normalizeExternalAppPath(rawPath?: string | null): string {
  if (!rawPath) return "";
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = trimmed.slice(1, -1);
      if (!inner.includes(first)) {
        return inner.trim();
      }
    }
  }
  return trimmed;
}
