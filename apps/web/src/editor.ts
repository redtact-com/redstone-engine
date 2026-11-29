/**
 * 編集の流れ (React を知らない)。置く・消すのたびにエンジンの編集の世界へ入力し、設計図 (Board) は返った変化の列だけで直す。
 *
 * - 編集の世界は 1 つだけ持ち、作った時に床と設計図を settled で読み込む。step も use もしない (全部切れに保つ。#13 の性質の試験の前提)
 * - 置く: 空のマスは `place`。違うブロックがあるマスは `breakBlock` → `place` の 2 件で替える (実機の操作と同じ)。
 *   同じブロック (board の `isSameBlock`) なら呼ばない。消しゴムは `breakBlock`
 * - ダストの形と点灯を TS で書かない。置いた時の状態はエンジンの置く入力 (V04 §4.13・V06 §4.4) が決める
 * - 範囲の外と準備の前は断り、状態の行 (`message`) に出す。盤面 (床) は準備を待たずに描ける (`board` はいつもある)
 * - trap の後は Engine を読み直し、床と設計図を settled で読んで編集の世界を作り直す。全部切れの盤面は不動点なので、
 *   置いて組んだ世界と同じになる (#13 の試験)
 * - 19 §6.3 の「編集画面は wasm を待たない」から外れる (置く・消すは準備を待つ)。理由はダストの形をエンジンが決めるため (#13)。
 *   docs/architecture.md §1 に書いた
 * - React へは `subscribe` と `getSnapshot` で見せる (useSyncExternalStore)。中身が変わらなければ同じ snapshot のままで、知らせない
 */

import {
  EngineStoppedError,
  type Engine,
  type RustWorld,
  type StateTable,
} from '@redstone-engine/engine-js'
import {
  PLACE_STATES,
  applyChanges,
  cellKey,
  cellsToLoad,
  createBoard,
  isEditable,
  isSameBlock,
  type Board,
  type CellChange,
  type Tool,
} from '@redstone-engine/board'
import { readChanges, statusMessage, toEngineCells, type EngineSource } from './bridge'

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
 * 置く・消すの結果。
 * - changed: 設計図が変わった。途中で trap でない例外が出た時も、それまでに入った入力で変わったなら changed
 *   (世界は生きていて、入った分はもう世界にあるので、設計図にも当てる。理由は状態の行)
 * - unchanged: 入力したが、何も変わらなかった (置けない所)
 * - same: 同じブロックなので、エンジンを呼ばずに済んだ
 * - refused: 断った・入れられなかった。設計図は変わらない (範囲の外・準備の前・trap。trap では入れる前の設計図から作り直す)
 */
export type EditResult = 'changed' | 'unchanged' | 'same' | 'refused'

/** 道具の名前 (画面の道具の棚と状態の行で使う。ここ 1 か所だけに置く) */
export const TOOL_LABELS: Readonly<Record<Tool, string>> = Object.freeze({ lever: 'レバー', button: 'ボタン', dust: 'ダスト', lamp: 'ランプ', eraser: '消しゴム' })

export class Editor {
  readonly #source: EngineSource
  #snapshot: EditorSnapshot
  readonly #listeners = new Set<() => void>()
  #engine: Engine | null = null
  #world: RustWorld | null = null
  #ready: Promise<Engine>
  /** 読み込みの番号。古い読み込みの結果は捨てる */
  #generation = 0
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

  /** 設計図 */
  get board(): Board {
    return this.#snapshot.board
  }

  /** 準備ができた Engine。準備の前と失敗の時は null */
  get engine(): Engine | null {
    return this.#engine
  }

  /** 編集の世界 (試験から、全部切れのままかと、捨てた後を見る) */
  get world(): RustWorld | null {
    return this.#world
  }

  /** 準備を待つ (開始が使う)。読み込みに失敗したら reject。読み直したら、新しい方を待つ */
  ready(): Promise<Engine> {
    return this.#ready
  }

  /**
   * 道具で 1 マスを置く・消す。左クリックは選んだ道具、右クリックは消しゴム (`eraser`)。
   * 変化の列は入力の直後に読み切り、設計図はその列だけで直す。置けなかった時 (状態コード 0 で変化なし) は設計図を変えない。
   * 置き換え (壊す → 置く) の途中で投げた時の扱いは `EditResult` の注のとおり
   */
  edit(tool: Tool, x: number, y: number, z: number): EditResult {
    if (this.#disposed) return 'refused'
    if (!isEditable(x, y, z)) {
      this.#set({ message: `(${x}, ${y}, ${z}) は編集できない (盤面の外か床)` })
      return 'refused'
    }
    const engine = this.#engine
    const world = this.#world
    if (engine === null || world === null) {
      const why = this.#snapshot.engine === 'failed' ? 'エンジンを読み込めなかった' : 'エンジンの準備の前'
      this.#set({ message: `${why}なので、${TOOL_LABELS[tool]}を受けない` })
      return 'refused'
    }
    const board = this.#snapshot.board
    const here = board.blocks.get(cellKey(x, y, z))
    const wanted = tool === 'eraser' ? undefined : PLACE_STATES[tool]
    if (isSameBlock(here, wanted)) return 'same'

    const changes: CellChange[] = []
    let status = 0
    try {
      if (here !== undefined) {
        status |= world.breakBlock(x, y, z)
        changes.push(...readChanges(world, engine.states))
      }
      if (wanted !== undefined) {
        const state = engine.states.id(wanted)
        if (state === undefined) throw new Error(`状態表に無い: ${wanted}`)
        status |= world.place(x, y, z, state)
        changes.push(...readChanges(world, engine.states))
      }
    } catch (e) {
      if (e instanceof EngineStoppedError) {
        // この Engine はもう使えない。入れる前の設計図のまま、新しい Engine の編集の世界を作り直す (途中の変化は当てない)
        this.#lost(e, `${TOOL_LABELS[tool]} (${x}, ${y}, ${z}) で wasm の中の trap が起きた。入れる前の設計図に戻し、エンジンを読み直す`)
        return 'refused'
      }
      // 世界は生きているので、それまでに入った分 (置き換えの壊した分ほか) は設計図にも当てる (世界とずらさない)
      const next = applyChanges(board, changes)
      const kept = next === board ? '' : '。それまでに入った分は残した'
      this.#set({ board: next, message: `${TOOL_LABELS[tool]} (${x}, ${y}, ${z}) を入れられなかった: ${(e as Error).message}${kept}` })
      return next === board ? 'refused' : 'changed'
    }
    const next = applyChanges(board, changes)
    const message = status !== 0
      ? `${TOOL_LABELS[tool]} (${x}, ${y}, ${z}) で状態コード: ${statusMessage(status)}`
      : next === board ? `(${x}, ${y}, ${z}) には${TOOL_LABELS[tool]}を置けなかった` : `${TOOL_LABELS[tool]} (${x}, ${y}, ${z})`
    this.#set({ board: next, status, message })
    return next === board ? 'unchanged' : 'changed'
  }

  /** 読み直す (読み込みの失敗の後の「読み直す」と、trap の後)。設計図はそのまま残し、編集の世界を作り直す */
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
        this.#set({ engine: 'failed', states: null, message: `エンジンを読み込めない: ${e instanceof Error ? e.message : String(e)}` })
        throw e
      },
    )
    // 待つ人がいない時の reject を、取り残さない (失敗は状態の行に出している)
    ready.catch(() => {})
    return ready
  }

  /**
   * 編集の世界を作り、床と設計図を settled で読み込む。読み込んだ変化は読み切って捨てる (設計図はもう同じ)。
   * どこで投げても (引けない名前・盤面の崩れ・世界を作れない・読み込めない・trap)、作った世界は捨て、failed と理由を出して投げる
   */
  #attach(engine: Engine): void {
    let world: RustWorld | null = null
    let status: number
    try {
      const { cells, unknown } = toEngineCells(engine.states, cellsToLoad(this.#snapshot.board))
      if (unknown.length > 0) throw new Error(`状態表に無いブロックがある: ${unknown.join(', ')}`)
      world = engine.createWorld()
      status = world.load(cells, 'settled')
      readChanges(world, engine.states)
    } catch (e) {
      world?.dispose()
      this.#set({ engine: 'failed', states: null, message: `編集の世界を作れない: ${(e as Error).message}` })
      throw e
    }
    this.#engine = engine
    this.#world = world
    this.#set({
      engine: 'ready',
      states: engine.states,
      status,
      message: status !== 0 ? `読み込みで状態コード: ${statusMessage(status)}` : '準備ができた。左クリックで置く・右クリックで消す',
    })
  }

  /** trap を受けた: この Engine はもう使えない。読み直して、設計図から編集の世界を作り直す */
  #lost(e: EngineStoppedError, message: string): void {
    this.recover().catch(() => {})
    this.#set({ message: `${message} (${e.message})` })
  }

  #drop(): void {
    const world = this.#world
    this.#world = null
    this.#engine = null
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
