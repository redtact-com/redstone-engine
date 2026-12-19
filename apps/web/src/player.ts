/**
 * 再生器 (React を知らない)。開始・+1 tick・連続・止める・入力・編集に戻るを持つ (redstone-sim の 20 §5.2・§5.3)。
 *
 * - 開始: 設計図 (手の列と盤面。design.ts) を受け、新しい世界へ床を読んで**同じ手を順に入れ直してから**、時間を動かす
 *   (design.ts の `buildWorld`)。編集の世界で溜まった予約と予約順は、入れ直しで同じ物が出来る (設計図を settled で読む道は無い)。
 *   引けない名前の手は一覧を出して断り (PR #2 の「19 §11 の扱い」の 5)、盤面の鍵の崩れと範囲の外も断る。
 *   入れ直した盤面が設計図と違った時は、入れ直した世界で始め (開始の定義がそれなので)、状態の行と `onDiffers` で知らせる
 *   (編集の流れが、手の列から設計図を作り直す。だから知らせは 1 回だけになる)。盤面が同じで、状態の要約だけが違った時も
 *   (設計図が要約を持つ時。#71)、入れ直した世界で始め、状態の行と `onDiffers` で知らせる。要約の文は盤面が同じ時だけ出す
 *   (要約は空気でないマスを全部含むので、盤面が違えば要約も違う)。
 *   手順で変化したマスの和が `YIELD_AT_CHANGES` を超える重い手順は、phase を rebuilding にして状態の行に出し、1 フレーム譲ってから
 *   入れ直す (#71。入れ直しは同期で、上限の手前では数秒かかる)。軽い手順は今のまま、同じタスクの中で始める
 *   エンジンの準備の前に押されたら、準備を待ってから始める (19 §6.3)。待つ間に「編集に戻る」を押せば取り消す
 * - 動かす世界は編集の世界と別にする。編集に戻ると、timer を止めて動かす世界を dispose する。動かした後の盤面は残さない
 *   (19 §6.3・20 §1.3・§4.3)
 * - 時計は 1 つ。tick は step と入力の後に `gameTime()` を 1 回読む (変化を読み切った後。描画の中では読まない)
 * - 連続の timer は、この再生器が 1 つだけ持つ (何度 play しても 1 つ)。1 回の呼び出しで 1 tick だけ進め、経った時間は見ない
 *   (裏のタブで間引かれても追い付かない。20 §5.3)。step が投げたら止める。エンジンの状態コードが立ったら、名前を出して止める
 *   (黙って捨てない)
 * - 入力: 動かしていても止めていても、その場で `use` (区間 A) → 変化を読み切る。step は同期なので、必ず tick の境目に入る
 *   (19 §2.7・§4.1・V01 §2.4)。入力は {tick, 座標} で記録する。押したのがリピーターなら、状態の行に使った後の遅延も出す
 *   (TS で足さず、変化を当てた写しから読む)
 * - 変化は `changes()` の直後に同期で `CellChange` の配列にし、写し (`board`) と `onChanges` (描く側の `applyChanges`) の両方へ渡す
 *   (docs/architecture.md §2)。開始の盤面 (`opened`) は設計図と別の参照で、動かす間は替えない
 * - trap の後は、動かす世界を捨てて止まり、`onTrap` で知らせる (Engine ごと読み直すのは編集の流れ)
 * - React へは `subscribe` と `getSnapshot` で見せる。中身が変わらなければ同じ snapshot のままで、知らせない
 */

import { EngineStoppedError, type Engine, type RustWorld } from '@redstone-engine/engine-js'
import { applyChanges, cellKey, cellsToLoad, delayOf, type Board, type CellChange, type Pos3 } from '@redstone-engine/board'
import { readChanges, statusMessage } from './bridge'
import { UnknownStatesError, buildWorld, differsLabel, type CellDiff, type Design } from './design'

/**
 * idle は編集の間。starting は準備を待って始める間。rebuilding は、準備のできた重い手順を入れ直す前に 1 フレーム譲る間 (#71)。
 * paused と playing は動かす世界がある間
 */
export type PlayerPhase = 'idle' | 'starting' | 'rebuilding' | 'paused' | 'playing'

/** 記録した入力 (20 §5.3 の入力の列) */
export interface PlayerInput {
  readonly tick: number
  readonly pos: Pos3
}

export interface PlayerSnapshot {
  readonly phase: PlayerPhase
  /** 世界の時計 (`gameTime()`)。動かす世界が無い時は null */
  readonly tick: number | null
  /** 開始の盤面 (設計図と別の参照)。描く側へ `board` の props で渡す。動かす間は替えない */
  readonly opened: Board | null
  /** 動かす盤面の写し (変化の列だけで直す) */
  readonly board: Board | null
  /** 最後の読み込み・step・入力で立ったエンジンの状態コード */
  readonly status: number
  readonly inputs: readonly PlayerInput[]
  /** 状態の行。編集の間 (idle) は、開始を断った理由や trap を残す (`dismiss` で消す) */
  readonly message: string
}

/** 連続の timer の口 (試験で偽の timer を渡せる) */
export interface Timers {
  setInterval(handler: () => void, ms: number): unknown
  clearInterval(id: unknown): void
  /** 1 フレーム譲る (重い手順の開始の前。省けば `nextFrame`) */
  nextFrame?(): Promise<void>
}

/** 開始の前に 1 フレーム譲る、手順で変化したマスの和 (これを超える時だけ。#71。手元の最悪で約 0.5 秒・CPU 4 倍で約 2 秒の入れ直し) */
export const YIELD_AT_CHANGES = 20_000

/**
 * 既定の譲り方: 裏のタブ (`document.hidden`) では譲らない (requestAnimationFrame が呼ばれず、描く物も無い)。
 * requestAnimationFrame があれば、その後の setTimeout 0 (描いた後) まで待つ。無ければ (Node) setTimeout 0 だけ
 */
export function nextFrame(): Promise<void> {
  const doc = (globalThis as { document?: { hidden?: boolean } }).document
  if (doc?.hidden === true) return Promise.resolve()
  return new Promise(resolve => {
    const later = () => {
      globalThis.setTimeout(resolve, 0)
    }
    if (typeof globalThis.requestAnimationFrame === 'function') globalThis.requestAnimationFrame(later)
    else later()
  })
}

export interface PlayerOptions {
  /** 準備を待つ (編集の流れの `ready`)。準備の前に開始を押されたら、これを待つ */
  readonly engine: () => Promise<Engine>
  /** 変化の列 (読み切った物)。描く側の `applyChanges` へ渡す */
  readonly onChanges?: (changes: readonly CellChange[]) => void
  /** trap を受けた (Engine ごと読み直す時) */
  readonly onTrap?: (error: EngineStoppedError) => void
  /**
   * 開始で入れ直した盤面か要約が、設計図と違った (編集の流れが、手の列から設計図を作り直す)。要約だけが違った時の `differs` は空
   */
  readonly onDiffers?: (differs: readonly CellDiff[]) => void
  /** 連続の間隔 (既定 100 ms) */
  readonly intervalMs?: number
  readonly timers?: Timers
}

/** 連続の間隔 (20 §5.1 の今の形と同じ 100 ms) */
export const PLAY_INTERVAL_MS = 100

const IDLE: PlayerSnapshot = Object.freeze({ phase: 'idle', tick: null, opened: null, board: null, status: 0, inputs: [], message: '' })

/** 理由を文にする */
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))

export class Player {
  readonly #options: PlayerOptions
  readonly #timers: Timers
  readonly #listeners = new Set<() => void>()
  #snapshot: PlayerSnapshot = IDLE
  #engine: Engine | null = null
  #world: RustWorld | null = null
  #timer: unknown = null
  /** 開始の番号。準備を待つ間に「編集に戻る」を押されたら、古い開始を捨てる */
  #generation = 0

  constructor(options: PlayerOptions) {
    this.#options = options
    this.#timers = options.timers ?? {
      setInterval: (handler, ms) => globalThis.setInterval(handler, ms),
      clearInterval: id => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  getSnapshot = (): PlayerSnapshot => this.#snapshot

  /** 動かす世界 (試験から、捨てた後を見る)。動かしていない時は null */
  get world(): RustWorld | null {
    return this.#world
  }

  /** 連続の timer を持っているか */
  get playing(): boolean {
    return this.#timer !== null
  }

  /**
   * 設計図から動かし始める。準備の前なら準備を待つ (待つ間は phase が starting)。編集の間 (idle) だけ受ける。
   * 始めたら true。引けない名前があった・設計図の盤面が崩れていた・準備に失敗した・待つ間に戻った・動かしている時は false
   * (理由は状態の行。動かしている時は何も変えない)。入れ直した盤面が設計図と違っても始める (知らせる)
   */
  async start(design: Design): Promise<boolean> {
    if (this.#snapshot.phase !== 'idle') return false
    const generation = ++this.#generation
    this.#set({ ...IDLE, phase: 'starting', message: 'エンジンの準備を待って始める (取り消すには「編集に戻る」)' })
    let engine: Engine
    try {
      engine = await this.#options.engine()
    } catch (e) {
      if (generation === this.#generation) this.#set({ ...IDLE, message: `始められない: ${reason(e)}` })
      return false
    }
    if (generation !== this.#generation) return false
    if ((design.changeCount ?? 0) > YIELD_AT_CHANGES) {
      this.#set({ ...IDLE, phase: 'rebuilding', message: `手順 ${design.moves.length.toLocaleString('en-US')} 手を新しい世界へ入れ直している` })
      await (this.#timers.nextFrame?.() ?? nextFrame())
      if (generation !== this.#generation) return false
    }

    try {
      const built = buildWorld(engine, design)
      // 開始の盤面は、入れ直した盤面 (設計図と別の参照)。描く側へは、その全マスを変化の列として渡す
      const opened = built.board
      this.#engine = engine
      this.#world = built.world
      this.#options.onChanges?.(cellsToLoad(opened))
      const tick = built.world.gameTime()
      const differs = built.differs.length > 0 ? `。手順を入れ直した盤面が、${differsLabel(built.differs)}。入れ直した盤面で始めた`
        : built.summaryDiffers ? '。手順を入れ直した世界が、編集の世界と予約などで違った (盤面は同じ)。入れ直した世界で始めた' : ''
      this.#set({
        phase: 'paused', tick, opened, board: opened, status: built.status, inputs: [],
        message: built.status !== 0 ? `読み込みで状態コード: ${statusMessage(built.status)}${differs}`
          : `開始した (tick ${tick})。レバー・ボタン・リピーターを押す・+1 tick・連続${differs}`,
      })
      if (built.differs.length > 0 || built.summaryDiffers) this.#options.onDiffers?.(built.differs)
      return true
    } catch (e) {
      if (e instanceof UnknownStatesError) {
        this.#set({ ...IDLE, message: `状態表に無いブロックがあるので始めない: ${e.unknown.join(', ')}` })
        return false
      }
      this.#fail('開始', e)
      return false
    }
  }

  /** 1 tick 進める (止めている時) */
  step(): void {
    if (this.#snapshot.phase !== 'paused') return
    this.#advance()
  }

  /** 連続で進める。止めている時だけ受け、timer は無い時だけ作る (何度呼んでも 1 つ) */
  play(): void {
    if (this.#snapshot.phase !== 'paused') return
    if (this.#timer === null) {
      this.#timer = this.#timers.setInterval(() => this.#advance(), this.#options.intervalMs ?? PLAY_INTERVAL_MS)
    }
    this.#set({ phase: 'playing', message: '連続で進めている' })
  }

  /** 連続を止める */
  pause(): void {
    this.#stopTimer()
    if (this.#snapshot.phase === 'playing') this.#set({ phase: 'paused', message: `止めた (tick ${this.#snapshot.tick})` })
  }

  /** 入力 (使う。区間 A)。動かしていても止めていても、その場で入れて変化を読み切る */
  use(x: number, y: number, z: number): void {
    const world = this.#world
    const engine = this.#engine
    if (world === null || engine === null) return
    try {
      const status = world.use(x, y, z, 'A')
      const changes = readChanges(world, engine.states)
      const board = this.#take(changes)
      const tick = world.gameTime()
      const inputs = [...this.#snapshot.inputs, { tick, pos: [x, y, z] as Pos3 }]
      if (status !== 0) {
        this.#stopTimer()
        this.#set({
          phase: 'paused', tick, board, status, inputs,
          message: `tick ${tick} の入力 (${x}, ${y}, ${z}) で状態コードが立ったので止めた: ${statusMessage(status)}`,
        })
        return
      }
      const here = board?.blocks.get(cellKey(x, y, z))
      const delay = here === undefined ? undefined : delayOf(here)
      const message = `tick ${tick}: (${x}, ${y}, ${z}) を押した${delay === undefined ? '' : ` (遅延 ${delay})`}`
      this.#set({ tick, board, status, inputs, message })
    } catch (e) {
      this.#fail('入力', e)
    }
  }

  /** 開始の準備を待つ間と、重い手順を入れ直す前に譲る間に盤面を押された: 受けずに、理由を状態の行に出す */
  notifyBusy(): void {
    if (this.#snapshot.phase === 'starting') {
      this.#set({ message: 'エンジンの準備を待って始めるところなので、盤面は受けない (取り消すには「編集に戻る」)' })
    } else if (this.#snapshot.phase === 'rebuilding') {
      this.#set({ message: '手順を新しい世界へ入れ直しているので、盤面は受けない' })
    }
  }

  /** 編集の間に残した理由 (開始を断った・trap) を消す。原因が解けた時 (編集の準備が済んだ・置く消すをした) に呼ぶ */
  dismiss(): void {
    if (this.#snapshot.phase === 'idle') this.#set({ message: '' })
  }

  /** 編集に戻る: timer を止め、動かす世界を dispose する。準備を待つ開始も取り消す */
  stop(): void {
    this.#generation++
    this.#stopTimer()
    this.#drop()
    this.#set(IDLE)
  }

  dispose(): void {
    this.stop()
  }

  /** 1 tick 進め、変化を読み切ってから時計を読む。状態コードが立ったら名前を出して止める */
  #advance(): void {
    const world = this.#world
    const engine = this.#engine
    if (world === null || engine === null) {
      this.#stopTimer()
      return
    }
    try {
      const status = world.step(1)
      const changes = readChanges(world, engine.states)
      const board = this.#take(changes)
      const tick = world.gameTime()
      if (status !== 0) {
        this.#stopTimer()
        this.#set({ phase: 'paused', tick, board, status, message: `tick ${tick} で状態コードが立ったので止めた: ${statusMessage(status)}` })
        return
      }
      this.#set({ tick, board, status })
    } catch (e) {
      this.#fail('step', e)
    }
  }

  /** 変化を写しと描く側へ渡す */
  #take(changes: CellChange[]): Board | null {
    const board = this.#snapshot.board === null ? null : applyChanges(this.#snapshot.board, changes)
    if (changes.length > 0) this.#options.onChanges?.(changes)
    return board
  }

  /** 投げた: 止める。trap なら動かす世界を捨てて知らせる (Engine ごと読み直す) */
  #fail(what: string, e: unknown): void {
    this.#stopTimer()
    if (e instanceof EngineStoppedError) {
      this.#generation++
      this.#drop()
      this.#set({ ...IDLE, message: `${what}で wasm の中の trap が起きたので止めた。エンジンを読み直す (${e.message})` })
      this.#options.onTrap?.(e)
      return
    }
    const message = `${what}で止めた: ${reason(e)}`
    if (this.#world === null) this.#set({ ...IDLE, message })
    else this.#set({ phase: 'paused', message })
  }

  #stopTimer(): void {
    if (this.#timer === null) return
    this.#timers.clearInterval(this.#timer)
    this.#timer = null
  }

  #drop(): void {
    const world = this.#world
    this.#world = null
    this.#engine = null
    world?.dispose()
  }

  /** 欄を直して知らせる。全部の欄が同じなら、snapshot を替えず知らせない */
  #set(patch: Partial<PlayerSnapshot>): void {
    const next = { ...this.#snapshot, ...patch }
    if ((Object.keys(next) as (keyof PlayerSnapshot)[]).every(k => Object.is(next[k], this.#snapshot[k]))) return
    this.#snapshot = next
    for (const listener of this.#listeners) listener()
  }
}
