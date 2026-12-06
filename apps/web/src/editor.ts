/**
 * 編集の流れ (React を知らない)。置く・消すのたびにエンジンの編集の世界へ手を入れ、設計図の盤面 (Board) は返った変化の列だけで直す。
 *
 * - 設計図は「手の列 + そこから出た盤面」(design.ts の `Design`)。編集の世界は「床を読んだ世界へ、手を順に入れた世界」で、
 *   step はしない (時計は 0 のまま)。置いた順が世界を決める (docs/architecture.md §1 の対応表)
 * - 手をエンジンへ入れるのは design.ts の `applyMove` だけ。このファイルは、世界の place・breakBlock・use・input・load・step を
 *   直に呼ばない (呼ぶのは dispose だけ。editor.test.ts がソースを読んで見張る)。書き漏らすと、編集の世界と、開始で入れ直す世界が
 *   黙ってずれる
 * - **通った手** (変化の列が空でなかった手) だけを列に足す。断られた place は足さない (何も変えていない)。1 回の `edit` は
 *   1〜2 手の塊で、盤面と列は塊の最後に一緒に直す
 * - **手の列の畳み** (#71): 列の各長さの後の状態の要約 (engine-js の `stateSummary`) を覚え、塊の後の要約が、前のどこかの長さの
 *   要約と同じなら、列をそこまで切る (編集の世界はそのまま。要約が同じなので)。だから列は、通った手の全部ではなく、
 *   「この世界を作る、通った手の列」である。畳めるのは、前と全く同じ状態に戻る手だけで、予約を積む素子 (リピーター・点いたランプ) に
 *   届く盤面では、予約順のカウンターが進むので畳めない。要約に入らない物 (格子の覆う範囲・読み出しの側に残る物・乱数) は、
 *   16 × 16 × 2 段の盤面で変化を毎手読み切る編集の世界では差にならない。残るのは 64 ビットの値の衝突だけ (docs/architecture.md §1)。
 *   要約は、編集の世界が変わって終わる出口の全部 (普通の終わり・入力が投げてそれまでの分を残す・置き直しの戻し・作り直し) で読み直す
 * - 状態の行: 手を入れた後の文の後ろに、編集の世界に残っている予約の数を足す (「予約 1 件は、開始の後に動く …」)。
 *   レッドストーンブロックを置くと、隣のダストとランプはその場で変わるが、リピーターは予約が溜まるだけで、点いたランプの電源を消しても
 *   消灯の予約が残るだけで、どちらも開始の後に動く (V01 §4.8・V07 §4.13・V11 §4.1)
 * - 置く: 空のマスは place。違う置き方 (ブロックか向き) のマスは break → place の 2 手で替える (実機の操作と同じ)。
 *   同じ置き方 (board の `isSamePlacement`) なら呼ばない。消しゴムは break
 * - 「使う」を入れるのはリピーターだけで、レバーとボタンには入れない (#28 の決め事 4)。リピーターの道具で、同じ置き方のリピーターを
 *   押すと、use を 1 回入れて遅延を回す (1 → 2 → 3 → 4 → 1。V07 §4.14)。入れるのは、押し始め (呼び手の `start`) の時だけ。
 *   描く側 (view-3d) は、2D で押したまま動かすと pointermove のたびに、同じマスでも呼ぶので、そのままでは手ぶれだけで遅延が
 *   何回も回る。だから 1 回の押しで使うのは押し始めのマスの 1 回だけで、なぞって通ったマスと、同じ押しの中で置いたマスには使わない
 * - 向きだけ違う置き直し (同じブロック) は、断られたら全部戻る。新しい向きに置けなければ、塊の手を列に足さずに、**元の状態を
 *   置き直し、要約が塊の前と同じなら、そのまま終わる** (#71。編集の流れはレバーとボタンに「使う」を入れないので、多くは戻る)。
 *   戻らない時 (予約を持つリピーターか、電源を失って点いたままのランプが近隣更新の届く所にあり、予約順のカウンターが進む) と、
 *   置き直しが trap でない例外を投げた時は、**列から編集の世界を作り直す** (design.ts の `buildWorld`)。置き直しの手は列に足さない。
 *   設計図は同じ参照のまま。入力が投げた時と、変化を読めなかった時は、置き換えと同じ扱い (それまでに入った分が残る)
 * - 失敗の覚え: 置けなかった (マス, 置きたい状態) を、結果・文・状態コードごと覚え、**手の列が変わるか、入れ直した盤面で設計図を
 *   直すまで**、同じ組はエンジンへ入れずに同じ答えを返す (世界は手の列だけで決まるので、列が同じなら同じ理由で断られる)。描く側は 2D で押したまま動かすと
 *   同じマスも押し直すので、覚えが無いと、置けない向きでなぞるだけで世界を何十回も作り直す
 * - 手の列の上限 (design.ts の `MAX_MOVES` と `MAX_CHANGES`。手の数と、手順で変化したマスの数の和) は、塊の前で 1 回見る。
 *   どちらかに達したら、列を伸ばす編集を受けない (開始はできる。ページを開き直すと最初から)
 * - 押したマスのほかで消えた物 (支えを消すか置き換えて落ちた壁付きのレバーとボタン) も、状態の行に出す
 * - 向きのある道具 (レバー・ボタン・リピーター) は、呼び手 (画面の棚) が選んだ向きを要求に書く。支えがあるかはエンジンが確かめ、
 *   支えの無い向きは置かれない (V09 §4.1)。その時は、選んだ向きの支えの側を状態の行に出す
 * - ダストの形と点灯、リピーターの遅延とロックを TS で書かない。置いた時の状態はエンジンの置く入力 (V04 §4.13・V06 §4.4・V07 §4.13)
 *   が、使った後の遅延はエンジンの使う入力 (V07 §4.14) が決める
 * - 範囲の外と準備の前は断り、状態の行 (`message`) に出す。盤面 (床) は準備を待たずに描ける (`board` はいつもある)
 * - trap の後は Engine を読み直し、手の列から編集の世界を作り直す (`buildWorld`)。trap を起こした塊は列に入っていない。
 *   読み直した Engine でも作れなければ、もう自分からは読み直さずに failed で止まる (「読み直す」で戻れる)
 * - 入れ直した盤面が設計図と違った時 (書き漏らしか、決定的でない動き) は、設計図の盤面を入れ直した盤面に直し、状態の行で知らせる
 *   (世界と設計図をずらさない)
 * - 19 §6.3 の「編集画面は wasm を待たない」から外れる (置く・消すは準備を待つ)。理由はダストの形をエンジンが決めるため (#13)。
 *   docs/architecture.md §1 に書いた
 * - React へは `subscribe` と `getSnapshot` で見せる (useSyncExternalStore)。中身が変わらなければ同じ snapshot のままで、知らせない
 */

import { EngineStoppedError, type Engine, type RustWorld, type StateTable } from '@redstone-engine/engine-js'
import {
  ORIENTATIONS,
  TOOLS,
  applyChanges,
  cellKey,
  createBoard,
  defaultOrientation,
  delayOf,
  isEditable,
  isSameBlock,
  isSamePlacement,
  outputSideOf,
  placeState,
  supportSideOf,
  type Board,
  type CellChange,
  type Facing,
  type Orientation,
  type Pos3,
  type Tool,
} from '@redstone-engine/board'
import { statusMessage, type EngineSource } from './bridge'
import { ChangesUnreadError, MAX_CHANGES, MAX_MOVES, applyMove, buildWorld, differsLabel, type Design, type Move } from './design'

/** エンジンの準備 (状態の行と data 属性に出す) */
export type EngineState = 'loading' | 'ready' | 'failed'

/** 編集の流れの見え方。中身が変わった時だけ新しい物になる (全部の欄が同じなら同じ物) */
export interface EditorSnapshot {
  readonly engine: EngineState
  /** 設計図 (編集の盤面)。変わらなければ同じ参照 */
  readonly board: Board
  /** 状態表 (準備の後)。押せる物の判定に使う */
  readonly states: StateTable | null
  /** 最後の入力・読み込みで立ったエンジンの状態コード */
  readonly status: number
  /** 状態の行 */
  readonly message: string
}

/**
 * 置く・消す・使う (リピーターの遅延を回す) の結果。
 * - changed: 設計図が変わった。途中で入力が trap でない例外を投げた時も、それまでに通った手で変わったなら changed
 *   (世界は生きていて、入った分はもう世界にあるので、設計図にも列にも入れる。理由は状態の行)
 *   違うブロックへの置き換えで、壊したが置けなかった (支えの無い向き) 時も changed (壊した分は世界にある。理由は状態の行)
 * - unchanged: 入力したが、何も変わらなかった (置けない所。支えの無い向きほか)。向きだけ違う置き直しが置けず、
 *   元の状態を置き直して戻した時と、列から編集の世界を作り直した時もこれ (設計図は同じ参照のまま)。失敗の覚えで、
 *   エンジンへ入れずに答えた時も同じ
 * - same: 同じ置き方 (ブロックと向き) なので、エンジンを呼ばずに済んだ (リピーターは、押し始めでない時だけ。押し始めなら使う)
 * - refused: 断った・入れられなかった。設計図は変わらない (範囲の外・準備の前・手の列の上限・trap。trap では塊ごと捨てて、
 *   列から作り直す)。変化を読めなかった後の作り直しが失敗した時も refused だが、その手は列に入っていて、読み直しの後に設計図へ出る
 */
export type EditResult = 'changed' | 'unchanged' | 'same' | 'refused'

/** 道具の名前 (画面の道具の棚と状態の行で使う。ここ 1 か所だけに置く) */
export const TOOL_LABELS: Readonly<Record<Tool, string>> = Object.freeze({
  lever: 'レバー', button: 'ボタン', dust: 'ダスト', repeater: 'リピーター', redstone_block: 'レッドストーンブロック', lamp: 'ランプ', stone: '石',
  eraser: '消しゴム',
})

/** 水平の向きの名前 */
export const FACING_LABELS: Readonly<Record<Facing, string>> = Object.freeze({ north: '北', east: '東', south: '南', west: '西' })

/**
 * 向きの名前 (棚と状態の行)。「床置き」「壁付き・北向き」(壁付きの facing は支えから離れる向き。V09 §3.1)。
 * リピーターは**信号の流れる向き** (出力側) で「東向き」。blockstate の facing は入力側で、その逆 (V07 §2.1・§3.1・§7.1)
 */
export function orientationLabel(o: Orientation): string {
  if (o.face === undefined) return `${FACING_LABELS[outputSideOf(o)]}向き`
  return o.face === 'floor' ? '床置き' : `壁付き・${FACING_LABELS[o.facing]}向き`
}

/**
 * 向きの矢印の向き (棚。真上の 2D で、壁付きの素子が向く側か、リピーターの信号の流れる側)。床置きは水平の向きを持たないので null。
 * リピーターは facing の逆 (出力側) であることを、名前と同じ所で決める
 */
export function arrowSideOf(o: Orientation): Facing | null {
  if (o.face === undefined) return outputSideOf(o)
  return o.face === 'wall' ? o.facing : null
}

/** 状態の行に出す、道具と向き (「壁付き・北向きのレバー」)。向きの無い道具は道具の名前だけ */
function brushLabel(tool: Tool, o: Orientation | null): string {
  return o === null ? TOOL_LABELS[tool] : `${orientationLabel(o)}の${TOOL_LABELS[tool]}`
}

/** 支えのある側の名前と、隣のマスへのずれ */
const SIDES: Readonly<Record<'down' | Facing, { readonly label: string; readonly d: readonly [number, number, number] }>> = Object.freeze({
  down: { label: '真下', d: [0, -1, 0] },
  north: { label: '北の隣', d: [0, 0, -1] },
  east: { label: '東の隣', d: [1, 0, 0] },
  south: { label: '南の隣', d: [0, 0, 1] },
  west: { label: '西の隣', d: [-1, 0, 0] },
})

/** 支えの無い向きを選んだ時の理由 (「: 支えにする南の隣 (3, 1, 5) に、こちらを向いた頑丈な面が無い」)。確かめはエンジンがした */
function supportHint(o: Orientation, x: number, y: number, z: number): string {
  const { label, d } = SIDES[supportSideOf(o)]
  return `: 支えにする${label} (${x + d[0]}, ${y + d[1]}, ${z + d[2]}) に、こちらを向いた頑丈な面が無い`
}

/** 盤面の状態の名前 (状態の行)。置く道具の置き方 (向きまで) に合えば「壁付き・北向きのレバー」の形、合わなければブロックの名前 */
function stateLabel(state: string): string {
  for (const tool of TOOLS) {
    if (tool === 'eraser') continue
    const list = ORIENTATIONS[tool]
    for (const o of list.length === 0 ? [null] : list) {
      if (isSamePlacement(state, placeState(tool, o))) return brushLabel(tool, o)
    }
  }
  return state.replace(/\[.*$/, '')
}

/**
 * 押したマスのほかで消えた物の文 (状態の行の後ろに足す)。壁付きのレバーとボタンは、支えを消すか頑丈でない物に置き換えると落ちる
 * (エンジンの形状更新。V09 §3.1・§4.1)。今の盤面で、押したマスのほかの物が消えるのはこれだけ。1 マスなら名前と座標、2 マス以上なら数
 */
function droppedNote(before: Board, after: Board, changes: readonly CellChange[], pressed: string): string {
  if (after === before) return ''
  const gone = new Map<string, CellChange>()
  for (const c of changes) {
    const k = cellKey(c.x, c.y, c.z)
    if (k !== pressed && before.blocks.has(k) && !after.blocks.has(k)) gone.set(k, c)
  }
  if (gone.size === 0) return ''
  if (gone.size > 1) return `。ほかに ${gone.size} マスが消えた (支えが無くなった)`
  const [[k, c]] = gone
  return `。(${c.x}, ${c.y}, ${c.z}) の${stateLabel(before.blocks.get(k) ?? '')}も落ちた (支えが無くなった)`
}

/**
 * 準備のできていない時に、置く・消すを断る理由 (文の頭。「…ので、」まで)。
 * 読み込みの失敗と、読み込めた後に編集の世界を作れなかった失敗 (#attach) を分ける
 */
const NOT_READY: Readonly<Record<'loading' | 'load' | 'world', string>> = Object.freeze({
  loading: 'エンジンの準備の前なので',
  load: 'エンジンを読み込めなかったので',
  world: '編集の世界を作れなかったので',
})

/** 予約の数の句 (状態の行の後ろに足す)。0 件なら足さない */
function pendingNote(pending: number): string {
  return pending > 0 ? `。予約 ${pending} 件は、開始の後に動く (編集の間は時間が止まっている)` : ''
}

/** 覚えた失敗 (同じ (マス, 置きたい状態) に、手の列が変わるまで返す答え) */
interface Failure {
  readonly result: EditResult
  readonly message: string
  readonly status: number
}

export class Editor {
  readonly #source: EngineSource
  #snapshot: EditorSnapshot
  readonly #listeners = new Set<() => void>()
  #engine: Engine | null = null
  #world: RustWorld | null = null
  #ready: Promise<Engine>
  /** 手の列 (通った手だけ。畳んだ区間は無い)。伸ばす・畳む時は新しい配列に替える (先に渡した設計図は変わらない) */
  #moves: readonly Move[] = []
  /** 手ごとの変化の列の長さ (`#moves` と同じ並び) と、その和 (`MAX_CHANGES` と比べる) */
  #counts: readonly number[] = []
  #total = 0
  /** 編集の世界の今の要約。世界が無い時は null */
  #summary: string | null = null
  /** 畳みの覚え: 列の長さ k の後の要約 → k (今の長さまで) */
  #seen = new Map<string, number>()
  /** 失敗の覚え。鍵は「マスの鍵|置きたい状態」。手の列が変わったら全部忘れる */
  readonly #failed = new Map<string, Failure>()
  /** 読み込みの番号。古い読み込みの結果は捨てる */
  #generation = 0
  /** failed の時、どこで失敗したか (読み込み・編集の世界を作る所)。置く・消すを断る文に使う */
  #failure: 'load' | 'world' = 'load'
  #disposed = false

  /** 作った時に、エンジンの読み込みを始める (盤面は床だけで、待たずに描ける) */
  constructor(source: EngineSource) {
    this.#source = source
    this.#snapshot = { engine: 'loading', board: createBoard(), states: null, status: 0, message: 'エンジンを読み込んでいる' }
    this.#ready = this.#connect(source.get())
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  getSnapshot = (): EditorSnapshot => this.#snapshot

  /** 設計図の盤面 */
  get board(): Board {
    return this.#snapshot.board
  }

  /**
   * 設計図 (手の列と盤面の組・編集の世界の要約・変化したマスの和)。開始はこれを受ける。後の手で、先に取った物は変わらない
   */
  get design(): Design {
    return { board: this.#snapshot.board, moves: this.#moves, summary: this.#summary, changeCount: this.#total }
  }

  /** 準備ができた Engine。準備の前と失敗の時は null */
  get engine(): Engine | null {
    return this.#engine
  }

  /** 編集の世界 (試験から見る)。作り直すと別の物になるので、持ち続けない */
  get world(): RustWorld | null {
    return this.#world
  }

  /** 準備を待つ (開始が使う)。読み込みに失敗したら reject。読み直したら、新しい方を待つ */
  ready(): Promise<Engine> {
    return this.#ready
  }

  /**
   * 道具で 1 マスを置く・消す・使う (リピーター)。左クリックは選んだ道具、右クリックは消しゴム (`eraser`)。
   * `orientation` は向きのある道具 (レバー・ボタン・リピーター) の向き (棚で選んだ物)。省けば候補の先頭 (レバーとボタンは床置き・
   * リピーターは東へ流す向き)。向きを持たない道具には渡さない
   * (board の `placeState` が RangeError にする。呼び手の誤りなので、結果にせず投げる)。消しゴムでは読まない。
   * `start` は押し始めか (描く側の `onBlockClick` の `start`)。同じ置き方のリピーターを使うのは、これが真の時だけ。
   * 手は `applyMove` で入れ、変化の列は入力の直後に読み切る。設計図の盤面はその列だけで直し、通った手を列に足す。
   * 置けなかった時 (状態コード 0 で、置いたマスに道具のブロックが無い) は、選んだ向きの支えの側を状態の行に出す。
   * 塊の途中の失敗の扱い (向き替えの失敗・trap・例外) は、ファイルの冒頭と `EditResult` の注のとおり
   */
  edit(tool: Tool, x: number, y: number, z: number, orientation?: Orientation | null, start = true): EditResult {
    if (this.#disposed) return 'refused'
    const o = tool === 'eraser' ? null : (orientation ?? defaultOrientation(tool))
    const wanted = tool === 'eraser' ? undefined : placeState(tool, o)
    const label = brushLabel(tool, o)
    if (!isEditable(x, y, z)) {
      this.#set({ message: `(${x}, ${y}, ${z}) は編集できない (盤面の外か床)` })
      return 'refused'
    }
    const engine = this.#engine
    const world = this.#world
    if (engine === null || world === null) {
      const why = this.#snapshot.engine === 'failed' ? NOT_READY[this.#failure] : NOT_READY.loading
      this.#set({ message: `${why}、${label}を受けない` })
      return 'refused'
    }
    const board = this.#snapshot.board
    const key = cellKey(x, y, z)
    const here = board.blocks.get(key)
    // 同じ置き方: リピーターを押し始めた時だけ、編集の世界へ「使う」を入れて遅延を回す。ほかは呼ばない
    const same = isSamePlacement(here, wanted)
    const cycling = same && tool === 'repeater' && start
    if (same && !cycling) return 'same'
    // 手の列の上限 (手の数と、変化したマスの数の和): 塊の前で 1 回だけ見る (塊は途中で切らない)
    if (this.#moves.length >= MAX_MOVES || this.#total >= MAX_CHANGES) {
      this.#set({
        message: `手順が上限 (${MAX_MOVES.toLocaleString('en-US')} 手か、変化したマス ${MAX_CHANGES.toLocaleString('en-US')}) になったので、`
          + 'これより先の編集は受けない。開始はできる。ページを開き直すと最初から',
      })
      return 'refused'
    }
    // 失敗の覚え: 手の列が変わらない間、同じ (マス, 置きたい状態) はエンジンへ入れずに、覚えた答えを返す
    const memo = wanted === undefined || cycling ? null : `${key}|${wanted}`
    const failed = memo === null ? undefined : this.#failed.get(memo)
    if (failed !== undefined) {
      this.#set({ status: failed.status, message: failed.message })
      return failed.result
    }
    // 向きだけ違う置き直し (同じブロック)。置けなければ、塊ごと捨てて列から作り直す
    const turning = !cycling && here !== undefined && wanted !== undefined && isSameBlock(here, wanted)

    const pos: Pos3 = [x, y, z]
    /** この塊の、通った手 (変化の列が空でなかった手) と、その変化の数 */
    const passed: Move[] = []
    const counts: number[] = []
    const changes: CellChange[] = []
    let status = 0
    let entering: Move | null = null
    const enter = (move: Move): void => {
      entering = move
      const r = applyMove(world, engine.states, move)
      status |= r.status
      if (r.changes.length === 0) return
      passed.push(move)
      counts.push(r.changes.length)
      changes.push(...r.changes)
    }
    try {
      if (cycling) enter({ kind: 'use', pos })
      else if (here !== undefined) enter({ kind: 'break', pos })
      if (wanted !== undefined && !cycling) enter({ kind: 'place', pos, state: wanted })
    } catch (e) {
      if (e instanceof EngineStoppedError) {
        // この Engine はもう使えない。塊ごと捨て (列に足さない)、新しい Engine で列から作り直す
        this.#lost(e, `(${x}, ${y}, ${z}) の${label}で wasm の中の trap が起きた。入れる前の設計図に戻し、エンジンを読み直す`)
        return 'refused'
      }
      if (e instanceof ChangesUnreadError && entering !== null) {
        // 入力は戻ったが、変化を読めなかった: 入ったか分からないので、その手も列に足し、列から世界と盤面を作り直す
        // (断られていた手が混ざっても、入れ直しでまた断られるだけ。変化の数は作り直しで数え直す)
        this.#commit([...passed, entering], [...counts, 0])
        const rebuilt = this.#rebuild()
        if (!rebuilt.ok) return 'refused'
        const now = this.#snapshot.board
        this.#set({ message: `(${x}, ${y}, ${z}) の${label}の後で変化を読めなかったので、手順から編集の世界を作り直した: ${(e as Error).message}` })
        return now === board ? 'unchanged' : 'changed'
      }
      // 入力が投げた (その手は入っていない)。世界は生きているので、それまでに通った手は列にも設計図にも入れる
      this.#commit(passed, counts)
      const pending = this.#settle(world)
      const next = applyChanges(board, changes)
      const kept = next === board ? '' : '。それまでに入った分は残した'
      const what = cycling ? `の${label}を使えなかった` : `に${label}を入れられなかった`
      this.#set({ board: next, message: `(${x}, ${y}, ${z}) ${what}: ${(e as Error).message}${kept}${pending}` })
      return next === board ? 'refused' : 'changed'
    }
    const next = applyChanges(board, changes)
    const after = next.blocks.get(key)
    const placed = wanted !== undefined && isSameBlock(after, wanted)
    // エンジンが置かなかった時の理由。空のマスへの、規則のある要求が状態コード 0 で断られるのは、支えが居させない時だけ
    // (rse-core の置く手順の 3。V04 §4.13 の手順 5)。向きのある道具なら、選んだ向きの支えの側を言う
    const support = o === null ? '' : supportHint(o, x, y, z)

    if (turning && !placed) {
      // 新しい向きに置けなかった: 塊の手 (壊した分) を列に足さずに、元の状態を置き直す。要約が塊の前と同じなら、そのまま終わる
      // (#71。列は伸びず、設計図は同じ参照のまま)。戻らない時と、置き直しが trap でない例外を投げた時は、列から編集の世界を作り直す
      let restored = false
      try {
        const r = applyMove(world, engine.states, { kind: 'place', pos, state: here as string })
        status |= r.status
        restored = this.#summary !== null && world.stateSummary() === this.#summary
      } catch (e) {
        if (e instanceof EngineStoppedError) {
          this.#lost(e, `(${x}, ${y}, ${z}) の${TOOL_LABELS[tool]}を元の向きに置き直す所で wasm の中の trap が起きた。入れる前の設計図に戻し、エンジンを読み直す`)
          return 'refused'
        }
      }
      const message = status !== 0
        ? `(${x}, ${y}, ${z}) の${label}で状態コード: ${statusMessage(status)}`
        : `(${x}, ${y}, ${z}) の${TOOL_LABELS[tool]}の向きを変えられなかった${support}。前の向きのまま`
      if (restored) {
        // 状態コードは塊の物で上書きする (列の手で立つ状態コードは、その手を入れた時にもう出している)
        const shown = message + this.#settle(world)
        this.#set({ status, message: shown })
        if (memo !== null) this.#failed.set(memo, { result: 'unchanged', message: shown, status })
        return 'unchanged'
      }
      const rebuilt = this.#rebuild()
      if (!rebuilt.ok) return 'refused'
      const pending = this.#pendingNote()
      // 状態コードは塊の物で上書きする (列の手で立つ状態コードは、その手を入れた時にもう出している)
      this.#set({ status, message: message + rebuilt.note + pending })
      // 設計図を直した時は覚えない (断られたのは、ずれた世界での答え)
      if (memo !== null && rebuilt.note === '') this.#failed.set(memo, { result: 'unchanged', message: message + pending, status })
      return this.#snapshot.board === board ? 'unchanged' : 'changed'
    }

    this.#commit(passed, counts)
    const pending = this.#settle(world)
    const delay = after === undefined ? undefined : delayOf(after)
    let message: string
    if (status !== 0) message = `(${x}, ${y}, ${z}) の${label}で状態コード: ${statusMessage(status)}`
    else if (wanted === undefined) message = `(${x}, ${y}, ${z}) を消した`
    else if (cycling) message = `(${x}, ${y}, ${z}) の${label}の遅延${next === board ? 'は変わらなかった' : `を ${delay} にした`}`
    else if (placed) message = `(${x}, ${y}, ${z}) に${label}を置いた${delay === undefined ? '' : ` (遅延 ${delay}。押すたびに回る)`}`
    else {
      const broke = next === board ? `(${x}, ${y}, ${z}) には` : `(${x}, ${y}, ${z}) は壊したが、`
      message = `${broke}${label}を置けなかった${support}`
    }
    message += droppedNote(board, next, changes, key) + pending
    this.#set({ board: next, status, message })
    const result: EditResult = next === board ? 'unchanged' : 'changed'
    // 空のマスへの断り (列は伸びていない): 同じ要求は、列が変わるまで入れ直さない
    if (memo !== null && !placed && passed.length === 0) this.#failed.set(memo, { result, message, status })
    return result
  }

  /**
   * 手の列から、編集の世界と設計図の盤面を作り直す (再生器が、開始で入れ直した盤面が設計図と違ったと知らせた時。main.tsx でつなぐ)。
   * 置き直しの失敗の戻しと同じ関数で、投げた時の扱いも同じ。盤面が違っていれば直して、状態の行で知らせる
   */
  resync(): void {
    if (this.#disposed || this.#engine === null) return
    const rebuilt = this.#rebuild()
    if (rebuilt.ok && rebuilt.note !== '') this.#set({ message: `手順から編集の世界を作り直した${rebuilt.note}` })
  }

  /** 読み直す (読み込みの失敗の後の「読み直す」と、trap の後)。設計図はそのまま残し、手の列から編集の世界を作り直す */
  recover(): Promise<Engine> {
    if (this.#disposed) return Promise.reject(new Error('捨てた編集の流れ'))
    this.#drop()
    this.#set({ engine: 'loading', states: null, message: 'エンジンを読み直している' })
    this.#ready = this.#connect(this.#source.reload())
    return this.#ready
  }

  /** 編集の世界を捨てる。以後の置く・消すは断る */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#generation++
    this.#drop()
  }

  /** 通った手 (と、その変化の数) を列に足す。列が変わったら、失敗の覚えを全部忘れる */
  #commit(moves: readonly Move[], counts: readonly number[]): void {
    if (moves.length === 0) return
    this.#moves = [...this.#moves, ...moves]
    this.#counts = [...this.#counts, ...counts]
    this.#total += counts.reduce((a, b) => a + b, 0)
    this.#failed.clear()
  }

  /**
   * 編集の世界が変わって終わった後: 要約を読み直し、列の前のどこかの長さの要約と同じなら、列をそこまで畳む (k より長い分の覚えは捨てる。
   * 列が変わるので、失敗の覚えも忘れる)。状態の行の後ろに足す、予約の数の句を返す。
   * 読む所が投げたら、要約を忘れ (畳まず、開始で比べない)、句は足さない (世界が壊れていれば、次の入力が今の道で扱う)
   */
  #settle(world: RustWorld): string {
    let summary: string
    let pending: number
    try {
      summary = world.stateSummary()
      pending = world.scheduledTicks().ticks.length
    } catch {
      this.#summary = null
      this.#seen = new Map()
      return ''
    }
    this.#summary = summary
    const k = this.#seen.get(summary)
    if (k !== undefined && k < this.#moves.length) {
      this.#moves = this.#moves.slice(0, k)
      this.#counts = this.#counts.slice(0, k)
      this.#total = this.#counts.reduce((a, b) => a + b, 0)
      for (const [s, n] of this.#seen) if (n > k) this.#seen.delete(s)
      this.#failed.clear()
    } else {
      this.#seen.set(summary, this.#moves.length)
    }
    return pendingNote(pending)
  }

  /** 今の編集の世界の、予約の数の句 (作り直した後に使う。読めなければ足さない) */
  #pendingNote(): string {
    try {
      return pendingNote(this.#world?.scheduledTicks().ticks.length ?? 0)
    } catch {
      return ''
    }
  }

  /** 作り直した世界に合わせて、手ごとの変化の数・和・要約・畳みの覚えを置き直す (前の世界で覚えた要約は使わない) */
  #restart(built: ReturnType<typeof buildWorld>): void {
    this.#counts = built.changeCounts
    this.#total = built.changeCounts.reduce((a, b) => a + b, 0)
    this.#summary = built.summary
    this.#seen = new Map([[built.summary, this.#moves.length]])
  }

  /**
   * 今の Engine で、手の列から編集の世界を作り直す (古い世界は先に捨てる)。
   * - 設計図と比べ、違えば入れ直した盤面に直して、知らせの文 (`note`) を返す (世界と設計図をずらさない。知らせるかは呼び手が決める)。
   *   直した時は、失敗の覚えも全部忘れる (ずれた世界での断りなので)
   * - trap: Engine を読み直し、新しい Engine で作り直す (`#lost` → `#attach`)。そこでも投げたら、`#attach` が failed で止める
   *   (自分からは 2 回読み直さない)
   * - trap でない例外: 編集の世界を捨てて failed。`ready()` も拒否に替える (failed の間の開始は断る)。「読み直す」で戻れる
   */
  #rebuild(): { ok: boolean; note: string } {
    const engine = this.#engine
    if (engine === null) return { ok: false, note: '' }
    const old = this.#world
    this.#world = null
    try {
      old?.dispose()
      // 作り直しは要約を比べない (違いは盤面で知らせる。要約は作り直した世界の物に置き直す)
      const built = buildWorld(engine, { board: this.#snapshot.board, moves: this.#moves })
      this.#world = built.world
      this.#restart(built)
      const differs = built.differs.length > 0
      if (differs) this.#failed.clear()
      this.#set({ board: differs ? built.board : this.#snapshot.board, status: built.status })
      return { ok: true, note: differs ? `。入れ直した盤面が、${differsLabel(built.differs)}ので、設計図を直した` : '' }
    } catch (e) {
      if (e instanceof EngineStoppedError) {
        this.#lost(e, '手順から編集の世界を作り直す途中で wasm の中の trap が起きた。エンジンを読み直す')
        return { ok: false, note: '' }
      }
      this.#generation++
      this.#drop()
      this.#failure = 'world'
      const rejected = Promise.reject<Engine>(e)
      // 待つ人がいない時の reject を、取り残さない (失敗は状態の行に出している)
      rejected.catch(() => {})
      this.#ready = rejected
      this.#set({ engine: 'failed', states: null, message: `編集の世界を作れない: ${(e as Error).message}` })
      return { ok: false, note: '' }
    }
  }

  /**
   * 読み込みを待ち、編集の世界を作る。古い読み込み (後に読み直した) の結果は捨て、待っていた人には新しい方を待たせる
   * (捨てた後は断る)
   */
  #connect(loading: Promise<Engine>): Promise<Engine> {
    const generation = ++this.#generation
    const newer = (): Promise<Engine> => {
      if (this.#disposed) throw new Error('捨てた編集の流れ')
      return this.#ready
    }
    const ready = loading.then(
      engine => {
        if (generation !== this.#generation) return newer()
        this.#attach(engine)
        return engine
      },
      (e: unknown) => {
        if (generation !== this.#generation) return newer()
        this.#failure = 'load'
        this.#set({ engine: 'failed', states: null, message: `エンジンを読み込めない: ${e instanceof Error ? e.message : String(e)}` })
        throw e
      },
    )
    // 待つ人がいない時の reject を、取り残さない (失敗は状態の行に出している)
    ready.catch(() => {})
    return ready
  }

  /**
   * 編集の世界を、手の列から作る (`buildWorld`。初めは列が空なので、床を読むだけ)。入れ直した盤面が設計図と違えば、設計図を直して知らせる。
   * どこで投げても (引けない名前・盤面の崩れ・世界を作れない・読み込めない・trap)、作った世界は捨ててあり、failed と理由を出して投げる
   * (ここでは読み直さない。trap の後の読み直しがまた trap しても、繰り返さない)
   */
  #attach(engine: Engine): void {
    let built: ReturnType<typeof buildWorld>
    try {
      built = buildWorld(engine, { board: this.#snapshot.board, moves: this.#moves })
    } catch (e) {
      this.#failure = 'world'
      this.#set({ engine: 'failed', states: null, message: `編集の世界を作れない: ${(e as Error).message}` })
      throw e
    }
    this.#engine = engine
    this.#world = built.world
    this.#restart(built)
    const differs = built.differs.length > 0
    if (differs) this.#failed.clear()
    const note = differs ? `。手順を入れ直した盤面が、${differsLabel(built.differs)}ので、設計図を直した` : ''
    this.#set({
      engine: 'ready',
      states: engine.states,
      board: differs ? built.board : this.#snapshot.board,
      status: built.status,
      message: (built.status !== 0 ? `読み込みで状態コード: ${statusMessage(built.status)}` : '準備ができた。左クリックで置く・右クリックで消す') + note,
    })
  }

  /** trap を受けた: この Engine はもう使えない。読み直して、手の列から編集の世界を作り直す */
  #lost(e: EngineStoppedError, message: string): void {
    this.recover().catch(() => {})
    this.#set({ message: `${message} (${e.message})` })
  }

  #drop(): void {
    const world = this.#world
    this.#world = null
    this.#engine = null
    this.#summary = null
    this.#seen = new Map()
    world?.dispose()
  }

  /** 欄を直して知らせる。全部の欄が同じなら、snapshot を替えず知らせない */
  #set(patch: Partial<EditorSnapshot>): void {
    const next = { ...this.#snapshot, ...patch }
    if ((Object.keys(next) as (keyof EditorSnapshot)[]).every(k => Object.is(next[k], this.#snapshot[k]))) return
    this.#snapshot = next
    for (const listener of this.#listeners) listener()
  }
}
