/**
 * 設計図 (手の列と、そこから出た盤面) と、手を世界へ入れる所 (React を知らない。依存は engine-js と board だけ)。
 *
 * - 編集の世界の定義: 「床を settled で読んだ新しい世界へ、手 (place・break・use) を順に入れた世界」。時計は進めない。
 *   実機の言葉では、tick N と N+1 の間の同じ境界に、区間 A の入力を順に入れた世界 (redstone-sim の 19 §4.1・V01 §2.4)。
 *   予約は「今の時刻 + 遅延」で溜まるだけで、開始の後の step で発火する
 * - 設計図の正は手の列。盤面は、手の列から出た写し (描く・比べるために持つ)。盤面の文字列だけでは世界は決まらない:
 *   予約と予約順は盤面に出ず、給電中の盤面は置く順でも割れる (crates/rse-engine/tests/placement.rs の R2〜R4)
 * - 手をエンジンへ入れるのは `applyMove` の 1 か所だけ。編集の流れ (editor.ts) も `buildWorld` も、これを通す
 *   (書き漏らすと、編集の世界と入れ直した世界が黙ってずれる。apps/web/src/editor.test.ts がソースを読んで見張る)
 * - 開始・置き直しの失敗の戻し・trap の後は、どれも `buildWorld` (同じ手を新しい世界へ入れ直す)。設計図を settled で読む道は無い
 * - UNVERIFIED: 「編集の世界は、実機で時間を凍結した中で手で組むのと同じ」は V01 §4.8 の読解。手元の 26.3 では、凍結した中へ 1 手ずつ
 *   入れた記録 (サーバのタスクと、パケットの受け口の 2 通り) が、凍結せずに同じ境界へ続けて入れた記録と、盤面・予約の列・番号の差まで
 *   一致した (数は PR #52 の本文)。この repo が合否にするのは「同じ境界に手を順に入れてから進める」ことで、これは conformance の
 *   `hand-*` のうち入力が全部 tick 0 の 6 本で 26.3 の合否になった (design.test.ts)。凍結の中で組むことそのものは撮っていないので、
 *   印は残す (redstone-engine#45 のチェックリスト)
 */

import { EngineStoppedError, type Engine, type RustWorld, type StateTable } from '@redstone-engine/engine-js'
import { applyChanges, cellsToLoad, createBoard, type Board, type CellChange, type Pos3 } from '@redstone-engine/board'
import { readChanges, toEngineCells } from './bridge'

/**
 * 編集の 1 手。エンジンの入力 1 件と 1 対 1 (区間はいつも A)。
 * place の `state` は、頼んだ状態の、全部の値を書いた blockstate の文字列 (board の `placeState` が作る「置きたい状態」)。置く入力は、
 * 名前と、プレイヤーの操作で決まる値 (face・facing) のほかを読まない。fixture の `place` の block は 26.3 の記録 (答え) なので、手の列に
 * 写す時は、名前と face・facing だけを取り、残りを既定の値にした状態の文字列に替えてから渡す (省略した名前のままでは引けない)
 */
export type Move =
  | { readonly kind: 'place'; readonly pos: Pos3; readonly state: string }
  | { readonly kind: 'break'; readonly pos: Pos3 }
  | { readonly kind: 'use'; readonly pos: Pos3 }

/** 設計図。正は `moves` で、`board` は `moves` から出た盤面の写し */
export interface Design {
  readonly board: Board
  readonly moves: readonly Move[]
}

/** 設計図の盤面と、入れ直した盤面の違う 1 マス (何も無い側は null) */
export interface CellDiff {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly design: string | null
  readonly built: string | null
}

/**
 * 手の列の上限。編集の流れは、塊 (1 回の `edit`) の前に 1 回だけ見る (塊は途中で切らないので、1 手だけ越えうる)。
 * 手の数の上限で、時間の上限ではない (1 手の時間は盤面で変わる)。出口 (畳み・組み直し) がまだ無いので、普段は当たらない安全網にした。
 * UNVERIFIED: 20,000 は、今の棚の道具で測った入れ直しの時間からの見積もり。常に信号を出す素子の置く・壊すを入れた手で測り直して、
 * 手の数か時間かを決め直す (redstone-engine#45 の PR 14)
 */
export const MAX_MOVES = 20_000

/** 設計図に、状態表で引けない名前の place がある (世界を作る前に断る) */
export class UnknownStatesError extends Error {
  readonly unknown: readonly string[]

  constructor(unknown: readonly string[]) {
    super(`状態表に無いブロックがある: ${unknown.join(', ')}`)
    this.name = 'UnknownStatesError'
    this.unknown = unknown
  }
}

/**
 * 入力は戻ったが、その後の変化を読む所が投げた。**その手が世界に入ったかどうかは分からない** (入っていると見て扱う)。
 * 入力そのもの (place・breakBlock・use) が投げた時は、この型にしない (その手は入っていない)
 */
export class ChangesUnreadError extends Error {
  constructor(cause: unknown) {
    super(`入力の後の変化を読めなかった: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'ChangesUnreadError'
  }
}

/** 手の文 (試験と状態の行)。`place redstone_wire (1, 1, 2)` */
export function moveLabel(m: Move): string {
  return `${m.kind}${m.kind === 'place' ? ` ${m.state}` : ''} (${m.pos.join(', ')})`
}

/**
 * 手を 1 つ、世界へ入れる (ここだけが、編集の手をエンジンへ入れる)。変化の窓は、入力の直後に読み切って返す。
 *
 * - 通った手 (列に足す手) は、呼び手が「変化の列が空でなかった」で決める。変化の列は正味の差分で、この決まりは
 *   「変化の空だった手は、世界のほかの物 (予約・予約順のカウンター・族の状態) も動かさない」に依る (placement.rs の R1 が見る)。
 *   断られても副作用の残る素子 (V04 §4.15)・状態を変えずに予約か BE だけを動かす use・置いた連鎖の中で消える素子を入れる時に、
 *   決め直す
 * - 引けない名前の place は、入れる前に投げる (入っていない)。入力が投げた時は、そのまま投げる (入っていない)
 * - 入力が戻った後の、変化を読む所が投げた時は `ChangesUnreadError` (入ったか分からない)。trap (`EngineStoppedError`) は、
 *   どこで起きてもそのまま投げる (その Engine はもう使えないので、入ったかどうかを問わない)
 */
export function applyMove(world: RustWorld, states: StateTable, move: Move): { status: number; changes: CellChange[] } {
  const [x, y, z] = move.pos
  let status: number
  if (move.kind === 'place') {
    const id = states.id(move.state)
    if (id === undefined) throw new UnknownStatesError([move.state])
    status = world.place(x, y, z, id)
  } else if (move.kind === 'break') {
    status = world.breakBlock(x, y, z)
  } else {
    status = world.use(x, y, z)
  }
  try {
    return { status, changes: readChanges(world, states) }
  } catch (e) {
    if (e instanceof EngineStoppedError) throw e
    throw new ChangesUnreadError(e)
  }
}

/** 2 つの盤面の違うマス (何も無いマスは、どちらの表にも無い)。並びは y・z・x の小さい順 */
export function diffBoards(design: Board, built: Board): CellDiff[] {
  const out: CellDiff[] = []
  for (const key of new Set([...design.blocks.keys(), ...built.blocks.keys()])) {
    const [a, b] = [design.blocks.get(key) ?? null, built.blocks.get(key) ?? null]
    if (a === b) continue
    const [x, y, z] = key.split(',').map(Number)
    out.push({ x, y, z, design: a, built: b })
  }
  return out.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x)
}

/** 違うマスの知らせの文 (「設計図と 2 マス違った (最初は (3, 1, 0))」) */
export function differsLabel(differs: readonly CellDiff[]): string {
  const [d] = differs
  return `設計図と ${differs.length} マス違った (最初は (${d.x}, ${d.y}, ${d.z}))`
}

/**
 * 新しい世界へ床を settled で読み、手を順に入れる。入れ直した盤面を、設計図の盤面と全マス・文字列まで比べる。
 *
 * - 世界を作る前に断る物: 設計図の盤面の鍵の崩れと範囲の外 (board の `cellsToLoad` の RangeError)・引けない名前の place
 *   (`UnknownStatesError`。重ねずに全部集める)
 * - 時計は進めない (`gameTime()` は 0 のまま)。状態コードは、床の読み込みと全部の手の OR
 * - 途中で投げたら、作った世界を捨ててから投げ直す
 * - 違うマス (`differs`) があっても投げない。どうするか (知らせる・設計図を直す) は呼び手が決める。世界は呼び手が持ち、捨てる
 * - 比べるのは盤面だけ (予約の列と要約を読む口は窓口の版 3 にあるが、Design に席が無い。比べを広げるかは #45 の PR 14 で決める。
 *   予約のずれは、毎 tick の変化を比べる試験と placement.rs の R1 が受け持つ)
 */
export function buildWorld(engine: Engine, design: Design): { world: RustWorld; board: Board; status: number; differs: CellDiff[] } {
  cellsToLoad(design.board)
  const unknown: string[] = []
  for (const m of design.moves) {
    if (m.kind === 'place' && engine.states.id(m.state) === undefined && !unknown.includes(m.state)) unknown.push(m.state)
  }
  if (unknown.length > 0) throw new UnknownStatesError(unknown)

  const floor = createBoard()
  const world = engine.createWorld()
  try {
    let status = world.load(toEngineCells(engine.states, cellsToLoad(floor)).cells, 'settled')
    const changes = readChanges(world, engine.states)
    for (const m of design.moves) {
      const r = applyMove(world, engine.states, m)
      status |= r.status
      for (const c of r.changes) changes.push(c)
    }
    const board = applyChanges({ bounds: floor.bounds, blocks: new Map() }, changes)
    return { world, board, status, differs: diffBoards(design.board, board) }
  } catch (e) {
    world.dispose()
    throw e
  }
}
