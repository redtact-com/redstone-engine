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
 * - 開始・置き直しの失敗の戻し (置き直しで戻らなかった時)・trap の後は、どれも `buildWorld` (同じ手を新しい世界へ入れ直す)。
 *   設計図を settled で読む道は無い
 * - 手の列は畳まれる (editor.ts。前と全く同じ状態 (要約が同じ) に戻った区間の手を消す)。だから列は、通った手の全部ではなく、
 *   「この世界を作る、通った手の列」である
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
  /**
   * 編集の世界の状態の要約の値 (engine-js の `stateSummary`。16 桁の 16 進)。開始の入れ直しで、入れ直した世界と比べる (#71)。
   * 保存しない。同じ Engine (状態表と規則が同じ) の世界とだけ比べる。省くか null なら比べない (編集の流れの作り直しは比べない)
   */
  readonly summary?: string | null
  /** 手順で変化したマスの数の和 (手ごとの変化の列の長さの和)。重い手順の開始を見分ける (player.ts)。省けば 0 と見る */
  readonly changeCount?: number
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
 * 手の列の上限 (手の数)。編集の流れは、塊 (1 回の `edit`) の前に `MAX_CHANGES` と一緒に 1 回だけ見る (塊は途中で切らないので、
 * 1 手だけ越えうる)。どちらかに達したら、列を伸ばす編集を受けない (開始はできる。ページを開き直すと最初から)。
 * 入れ直しの時間は手の数でなく変化したマスの数にほぼ比例する (#71 の測り直しで 1 マス 4〜23 µs・1 手 0.005〜4.8 ms) ので、
 * 手の数は、軽い手の長い列の安全網で、重い手の列は `MAX_CHANGES` が止める
 */
export const MAX_MOVES = 20_000

/**
 * 手の列の上限 (手順で変化したマスの数の和。畳んだ手の分は引く)。レッドストーンブロックの置く・壊すは 1 手で 200 マス余りを変え、
 * 手の数だけでは開始が 1 分を超えうる (#71)。100,000 は、上限の手前の開始を、速い PC で約 2 秒・CPU が 4 倍遅い機械で約 7.5 秒に
 * 抑える値で、ユーザが決めた (#71 の問い X)
 */
export const MAX_CHANGES = 100_000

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
 * 設計図が要約 (`summary`) を持てば、手を全部入れて変化を読み切った後の要約の値も比べる (#71)。
 *
 * - 世界を作る前に断る物: 設計図の盤面の鍵の崩れと範囲の外 (board の `cellsToLoad` の RangeError)・引けない名前の place
 *   (`UnknownStatesError`。重ねずに全部集める)
 * - 時計は進めない (`gameTime()` は 0 のまま)。状態コードは、床の読み込みと全部の手の OR
 * - 途中で投げたら、作った世界を捨ててから投げ直す
 * - 違うマス (`differs`) があっても、要約が違っても (`summaryDiffers`) 投げない。どうするか (知らせる・設計図を直す) は呼び手が決める。
 *   世界は呼び手が持ち、捨てる。要約は空気でないマスを全部含むので、盤面が違えば要約も違う
 * - 返す要約 (`summary`) は入れ直した世界の物、`changeCounts` は手ごとの変化の列の長さ (編集の流れが、畳みと和の上限に使う)
 */
export function buildWorld(engine: Engine, design: Design): {
  world: RustWorld
  board: Board
  status: number
  differs: CellDiff[]
  summary: string
  summaryDiffers: boolean
  changeCounts: number[]
} {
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
    const changeCounts: number[] = []
    for (const m of design.moves) {
      const r = applyMove(world, engine.states, m)
      status |= r.status
      changeCounts.push(r.changes.length)
      for (const c of r.changes) changes.push(c)
    }
    const board = applyChanges({ bounds: floor.bounds, blocks: new Map() }, changes)
    // 変化を読み切った後に読む (読むだけの口も、前に作った変化の窓を古くする)
    const summary = world.stateSummary()
    const summaryDiffers = typeof design.summary === 'string' && design.summary !== summary
    return { world, board, status, differs: diffBoards(design.board, board), summary, summaryDiffers, changeCounts }
  } catch (e) {
    world.dispose()
    throw e
  }
}
