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
