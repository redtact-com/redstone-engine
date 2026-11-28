/**
 * e2e が読むテスト用の窓口 (`window.__rseTest`。#19)。main.tsx が、編集の流れ・再生器・描く側の口を作った後に常に付ける
 * (本番の束にも入る。redstone-sim の `__editorTest` と同じ形)。
 *
 * - 口は読む関数 4 つだけ: 描く側の画面の点 (`blockToClient`)・設計図 (`designAt`)・動かす盤面の写し (`runAt`)・
 *   描く側の盤面 (`drawnAt`)。置く・壊す・数える口は足さない (置くのも押すのも、e2e は本物のマウスで行う)
 * - DOM で読める物 (data-mode・data-player・data-engine-state ほか、tick-counter ほかの data-testid) は DOM で読む。
 *   ここから読むのは、座標と盤面の文字列だけ
 * - 時計 (`gameTime`) を呼ばない (apps/web/src/player.test.ts の「画面は時計を読まない」が、このファイルも見る)。
 *   `import.meta.env` ほかの Vite に依る書き方も使わない (tools/browser-typecheck.test.ts が見る)
 * - 型はここ 1 か所に置き、e2e は `import type` で読む (spec で `declare global` をし直さない。redstone-sim#205)
 */

import { cellKey, type Pos3 } from '@redstone-engine/board'
import type { IsometricViewHandle } from '@redstone-engine/view-3d'
import type { Editor } from './editor'
import type { Player } from './player'

/** 窓口の口 (座標は世界の座標。盤面の鍵と同じ) */
export interface RseTest {
  /** ブロックの中心が描かれている画面の点 (clientX/Y)。描く側の `blockToClient`。描画の準備の前・カメラの後ろは null */
  blockToClient(x: number, y: number, z: number): { x: number; y: number } | null
  /** 設計図 (編集の盤面) のマスの blockstate の文字列 (`StateTable.name` の形)。何も無いマスは null */
  designAt(x: number, y: number, z: number): string | null
  /** 動かす盤面の写し (再生器の `board`) のマスの文字列。何も無いマスと、動かしていない時は null */
  runAt(x: number, y: number, z: number): string | null
  /** 描く側が今描いているマスの文字列 (描く側の `stateAt`。正規化した形)。何も無いマス・範囲の外・描く側が無い時は null */
  drawnAt(x: number, y: number, z: number): string | null
}

declare global {
  interface Window {
    /** e2e が読むテスト用の窓口 (apps/web/src/testHook.ts) */
    __rseTest?: RseTest
  }
}

/** 窓口が読む物 (main.tsx が作った物をそのまま渡す) */
export interface TestHookSources {
  readonly editor: Editor
  readonly player: Player
  readonly viewRef: { readonly current: IsometricViewHandle | null }
}

/** 窓口を作る。読むたびに今の物を引く (覚えない) */
export function createTestHook({ editor, player, viewRef }: TestHookSources): RseTest {
  const at = (x: number, y: number, z: number): Pos3 => [x, y, z]
  return Object.freeze({
    blockToClient: (x: number, y: number, z: number) => viewRef.current?.blockToClient(at(x, y, z)) ?? null,
    designAt: (x: number, y: number, z: number) => editor.board.blocks.get(cellKey(x, y, z)) ?? null,
    runAt: (x: number, y: number, z: number) => player.getSnapshot().board?.blocks.get(cellKey(x, y, z)) ?? null,
    drawnAt: (x: number, y: number, z: number) => viewRef.current?.stateAt(at(x, y, z)) ?? null,
  })
}

/** 窓口を `target` (ブラウザでは window) に付ける */
export function attachTestHook(target: { __rseTest?: RseTest }, sources: TestHookSources): void {
  target.__rseTest = createTestHook(sources)
}
