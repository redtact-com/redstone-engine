/**
 * エンジン (engine-js) と盤面 (board) の橋渡し。編集の流れ (editor.ts) と再生器 (player.ts) が使う。React を知らない。
 *
 * - 盤面の文字列 → StateId は `StateTable.id` で引く。盤面の文字列はエンジンの変化の列から作るので、いつも `StateTable.name` の形
 * - 変化の窓は、入力の直後に読み切って `CellChange` の配列にする (窓は次に窓口を呼ぶと使えない。docs/wasm-abi.md §4)
 * - 押せる物は状態表の振る舞いで決める (`Lever` だけ)。ダストの use (十字 ⇔ 点。V06 §4.16) はわざと外す
 */

import { STATUS_TEXT, statusNames, type Cell, type Engine, type RustWorld, type StateTable, type StatusName } from '@redstone-engine/engine-js'
import type { CellChange, PickRoleFn } from '@redstone-engine/board'
import { pickRoleFrom } from '@redstone-engine/view-3d'

/**
 * Engine の出どころ。ブラウザは engine.ts (Vite の `?url` で取る)、試験は engine-js の `loadEngineFromFiles` で作る。
 * - `get`: 今の Engine。何度呼んでも、読み込みは 1 回 (同じ Promise を返す)
 * - `reload`: trap の後に、新しいインスタンスを読む (止まった Engine は使い直せない。docs/wasm-abi.md §4)
 */
export interface EngineSource {
  get(): Promise<Engine>
  reload(): Promise<Engine>
}

/**
 * 盤面に出るブロックの名前 (描く側の資源を、エンジンを待たずに先に作る。view-3d の `preloadNames`)。
 * 状態表の blocks から air を除いた物と同じ (試験が見る)。族を足したら、ここも足す
 */
export const PRELOAD_NAMES: readonly string[] = Object.freeze(['lever', 'redstone_lamp', 'redstone_wire', 'stone'])

/** 変化の窓を読み切る。窓口をほかに呼ぶ前に、ここで全部を文字列のマスにする */
export function readChanges(world: RustWorld, states: StateTable): CellChange[] {
  const w = world.changes()
  const out: CellChange[] = []
  for (let i = 0; i < w.count; i++) out.push({ x: w.x(i), y: w.y(i), z: w.z(i), state: states.name(w.state(i)) })
  return out
}

/**
 * 盤面のマスを、エンジンへ読み込むマスにする。状態表で引けない名前は、重ねずに `unknown` へ集める
 * (黙って落とさない。PR #2 の「19 §11 の扱い」の 5)
 */
export function toEngineCells(states: StateTable, cells: readonly CellChange[]): { cells: Cell[]; unknown: string[] } {
  const out: Cell[] = []
  const unknown: string[] = []
  for (const c of cells) {
    const state = states.id(c.state)
    if (state !== undefined) out.push({ x: c.x, y: c.y, z: c.z, state })
    else if (!unknown.includes(c.state)) unknown.push(c.state)
  }
  return { cells: out, unknown }
}

/** 状態コードの文 (名前と、engine-js の表の文)。0 なら空 */
export function statusMessage(code: number): string {
  return statusNames(code)
    .map(name => (Object.hasOwn(STATUS_TEXT, name) ? `${name} (${STATUS_TEXT[name as StatusName]})` : name))
    .join('・')
}

/** 押せる物 (動かす時の 3D)。状態表の振る舞いが `Lever` の状態だけを target にし、残りは素通りの一覧で分ける */
export function pickRoleOf(states: StateTable): PickRoleFn {
  return pickRoleFrom(state => {
    const id = states.id(state)
    return id !== undefined && states.block(id).behavior === 'Lever'
  })
}
