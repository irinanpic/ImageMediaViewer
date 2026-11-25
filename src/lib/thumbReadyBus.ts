/**
 * サムネイル生成完了通知の軽量イベントバス
 *
 * 変更理由: バックエンドの `"thumb-ready"` イベントを受信した際、全セルへ一律の再レンダリングを
 * 伝播させることなく、生成が完了した該当 `imageId` を表示中の `GridCell` だけにピンポイントで通知して
 * 即座に画像を再読み込みさせるため。
 */

/** サムネイル完了リスナーマップ（imageId -> コールバック集合） */
const thumbReadyListeners = new Map<number, Set<() => void>>();

/**
 * 指定した画像IDのサムネイル生成完了イベントを購読する
 *
 * 変更理由: 各セルが表示中の画像IDのみを購読し、アンマウント時に確実に登録解除することで
 * メモリリークや他セルへの不要な通知を防ぐため。
 *
 * @param imageId 監視対象の画像ID
 * @param cb サムネイル生成完了時に実行されるコールバック関数
 * @return 購読を解除するクリーンアップ関数
 */
export function subscribeThumbReady(imageId: number, cb: () => void): () => void {
  let listeners = thumbReadyListeners.get(imageId);
  if (!listeners) {
    listeners = new Set();
    thumbReadyListeners.set(imageId, listeners);
  }
  listeners.add(cb);

  return () => {
    const current = thumbReadyListeners.get(imageId);
    if (!current) return;
    current.delete(cb);
    if (current.size === 0) {
      thumbReadyListeners.delete(imageId);
    }
  };
}

/**
 * 生成が完了した画像ID群のリスナーを一括発火する
 *
 * 変更理由: バックエンドが 40ms バッチで送信する `thumb-ready` ペイロードを受け取り、
 * 重複を排除した上で該当画像を表示しているセルの再読込を即座にトリガーするため。
 *
 * @param imageIds 生成完了した画像IDの配列
 * @return なし
 */
export function emitThumbReadyBatch(imageIds: number[]): void {
  if (!Array.isArray(imageIds) || imageIds.length === 0) return;
  const uniqueIds = new Set(imageIds);
  for (const imageId of uniqueIds) {
    const listeners = thumbReadyListeners.get(imageId);
    if (!listeners || listeners.size === 0) continue;
    // コールバック内での購読解除に対して安全なようスナップショットを走査
    for (const cb of Array.from(listeners)) {
      try {
        cb();
      } catch (err) {
        console.warn("thumb-ready リスナー実行中にエラーが発生しました:", err);
      }
    }
  }
}
