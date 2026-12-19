import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import { FLOOR_STATE, FLOOR_Y, applyChanges, cellKey, createBoard, isAllOff, type Board, type CellChange, type Facing, type Orientation, type Tool } from '@redstone-engine/board'
import { PICK_PASS_THROUGH, type IsometricViewHandle } from '@redstone-engine/view-3d'
import { pickRoleOf } from './App'
import { PRELOAD_NAMES, readChanges, type EngineSource } from './bridge'
import type { CellDiff, Design, Move } from './design'
import { Editor } from './editor'
import { PLAY_INTERVAL_MS, Player, YIELD_AT_CHANGES, nextFrame, type Timers } from './player'
import { attachTestHook, type RseTest } from './testHook'
import { requestOf } from '../../../packages/engine-js/test/fixture'

/**
 * 再生器 (player.ts) の試験。エンジンは本物の wasm (`loadEngineFromFiles`)。設計図は編集の流れで道具を使って置く。
 * fixture を再生器で回し、毎 tick expect と一致し、tick (`gameTime()`) が fixture の t と同じことを見る。
 */

const FIXTURES = new URL('../../../conformance/fixtures/', import.meta.url)
const WASM = readFileSync(new URL('rse_wasm.wasm', GENERATED_DIR))
const STATES = readFileSync(new URL('states.json', GENERATED_DIR), 'utf-8')

type P3 = [number, number, number]
interface FixtureJson {
  name: string
  ticks: number
  region: { from: P3; to: P3 }
  blocks: { pos: P3; block: string }[]
  /** 入力。place の block は 26.3 の記録 (答え。道具と向きを引くのに使い、そのまま要求にはしない) */
  inputs: { tick: number; pos: P3; action: string; block?: string }[]
  expect: { tick: number; changes: { pos: P3; block: string }[] }[]
}

const readFixture = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf-8')) as FixtureJson
const TOOL_OF: Record<string, Tool> = {
  lever: 'lever', stone_button: 'button', redstone_wire: 'dust', repeater: 'repeater', redstone_lamp: 'lamp', stone: 'stone',
  redstone_block: 'redstone_block',
}

/**
 * リピーターのある fixture のうち、道具で組む物。fixture の置き場から、初めの盤面にリピーターがあり、全部切れの物を選ぶ
 * (名前を書き写さないので、fixture が増えれば、ここも増える。本数は下の試験が見る)。
 * 選ばれないのは repeater-lock と repeater-locked-front-update。初めの盤面に入ったレバー・入ったリピーター・点いたランプ・
 * locked が真のリピーターがあり、全部切れでないので、道具では組めない (editor.test.ts の注)。
 * 初めの盤面にコンパレーターがある物も選ばない (棚にコンパレーターの道具が無い。コンパレーターの道具が入る時 (#45 の PR 18) に戻す)
 */
const REPEATER_FIXTURES = readdirSync(FIXTURES).filter(n => n.endsWith('.json')).map(n => readFixture(n.slice(0, -'.json'.length)))
  .filter(f => f.blocks.some(b => b.block.startsWith('repeater[')))
  .filter(f => !f.blocks.some(b => b.block.startsWith('comparator[')))
  .filter(f => isAllOff({ bounds: createBoard().bounds, blocks: new Map(f.blocks.map(b => [cellKey(...b.pos), b.block])) }))
  .map(f => f.name)

/**
 * 道具で置くと、fixture の初めの盤面と形の違うマス (鍵は fixture の座標。editor.test.ts の RESHAPED の注)。違うのは、線の端の
 * ダストの east だけ (道具で置けば V06 §4.3 で直線になる)。power ほかの値は、初めも expect も fixture のまま比べる
 */
const RESHAPED: Readonly<Record<string, Readonly<Record<string, readonly [string, string]>>>> = {
  'repeater-nc-own-tick': { '4,1,0': ['east=none', 'east=side'] },
}

let engine: Engine
beforeAll(async () => {
  engine = await loadEngineFromFiles()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fileSource(first: Promise<Engine> = loadEngineFromFiles()): EngineSource {
  let current = first
  return { get: () => current, reload: () => (current = loadEngineFromFiles()) }
}

function patchedEngine(patch: (real: RseExports) => Partial<RseExports>): Engine {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM), {}).exports as unknown as RseExports
  return Engine.fromExports({ ...real, ...patch(real) } as unknown as WebAssembly.Exports, STATES)
}

/** blockstate のプロパティの値 */
const prop = (state: string, key: string) => new RegExp(`[[,]${key}=([^,\\]]+)`).exec(state)?.[1]

/**
 * 盤面 (x・z は 0 から) に収まるように fixture をずらす量。region の端 (from) を 0 に寄せる (端が正の物も、15 を超える物も収まる)。
 * 元の座標でチャンクの境目をまたぐ物も、画面の試験では 1 つのチャンクに入る。境目をまたぐ形は、実行器 2 つが元の座標で見る
 */
const shiftOf = (f: FixtureJson): P3 => [-f.region.from[0], 0, -f.region.from[2]]
/** fixture の座標を、盤面の座標にする */
const onBoard = (f: FixtureJson, p: P3): P3 => {
  const d = shiftOf(f)
  return [p[0] + d[0], p[1] + d[1], p[2] + d[2]]
}
/** fixture のマスの文字列 (道具で置いた時に形の違うマスだけ直す) */
const blockOn = (f: FixtureJson, { pos, block }: { pos: P3; block: string }): string => {
  const reshaped = RESHAPED[f.name]?.[cellKey(...pos)]
  if (reshaped === undefined) return block
  // 読み替えが要らなくなったら (fixture の字が変わったら) 気付けるように、元の字があることを見る
  expect(block, `${f.name} (${pos.join(', ')}) の読み替え`).toContain(reshaped[0])
  return block.replace(...reshaped)
}

/**
 * fixture の y=1 のブロックを編集の流れで置いた設計図。どの手も設計図を変える。
 * リピーターは facing を向きで選び、置いてから同じ道具で押して、遅延を fixture の値まで回す
 */
async function designOf(f: FixtureJson): Promise<Design> {
  const editor = new Editor(fileSource())
  await editor.ready()
  for (const { pos, block } of f.blocks.filter(b => b.pos[1] === 1)) {
    const open = block.indexOf('[')
    const tool = TOOL_OF[open < 0 ? block : block.slice(0, open)]
    const o: Orientation | null = tool === 'repeater' ? { facing: prop(block, 'facing') as Facing } : null
    const uses = tool === 'repeater' ? Number(prop(block, 'delay')) - 1 : 0
    for (let i = 0; i <= uses; i++) expect(editor.edit(tool, ...onBoard(f, pos), o), `${block} ${i}`).toBe('changed')
  }
  const design = editor.design
  editor.dispose()
  return design
}

/** 何も置いていない設計図 (床だけ・手は無い) */
const emptyDesign = (): Design => ({ board: createBoard(), moves: [] })

/** region の全マスの文字列 (何も無いマスは air。鍵は盤面の座標 = fixture の座標をずらした物) */
function regionOf(board: Board, f: FixtureJson): Map<string, string> {
  const out = new Map<string, string>()
  const [a, b] = [onBoard(f, f.region.from), onBoard(f, f.region.to)]
  for (let y = a[1]; y <= b[1]; y++) {
    for (let z = a[2]; z <= b[2]; z++) {
      for (let x = a[0]; x <= b[0]; x++) out.set(cellKey(x, y, z), board.blocks.get(cellKey(x, y, z)) ?? 'air')
    }
  }
  return out
}

/**
 * fixture の初めの盤面の region (fixture の blocks から作る。書いていないマスは air)。
 * 床の段 (y=0) は、アプリの盤面ではいつも 16 × 16 の全部が石なので、fixture が床を書いていないマスも石にする
 */
function expectedRegion(f: FixtureJson): Map<string, string> {
  const out = regionOf({ bounds: { x: [0, 0], y: [0, 0], z: [0, 0] }, blocks: new Map() }, f)
  for (const key of out.keys()) if (key.split(',')[1] === String(FLOOR_Y)) out.set(key, FLOOR_STATE)
  for (const b of f.blocks) {
    const key = cellKey(...onBoard(f, b.pos))
    if (out.has(key)) out.set(key, blockOn(f, b))
  }
  return out
}

/** 手で回す偽の timer。`fire` で、持っている timer を 1 回ずつ呼ぶ */
function manualTimers(): Timers & { active: Map<number, () => void>; fire: () => void } {
  let next = 1
  const active = new Map<number, () => void>()
  return {
    active,
    setInterval: handler => {
      active.set(next, handler)
      return next++
    },
    clearInterval: id => {
      active.delete(id as number)
    },
    fire: () => {
      for (const handler of [...active.values()]) handler()
    },
  }
}

const started = async (player: Player, design: Design) => {
  expect(await player.start(design)).toBe(true)
  return player
}

/** 投げた EngineError の状態コード */
function thrownStatus(f: () => unknown): number {
  try {
    f()
  } catch (e) {
    if (e instanceof EngineError) return e.status
    throw e
  }
  return 0
}

describe('再生器 (player.ts)', () => {
  it('道具で組むリピーターの fixture は 19 本 (repeater-lock と repeater-locked-front-update のほかの全部)', () => {
    const hint = 'fixture を足したら、道具で組めるかを見る。組めるなら本数を直し、組めない物は REPEATER_FIXTURES の選ぶ条件から外す'
    expect(REPEATER_FIXTURES, hint).toHaveLength(19)
    expect(REPEATER_FIXTURES, hint).not.toContain('repeater-lock')
    expect(REPEATER_FIXTURES, hint).not.toContain('repeater-locked-front-update')
    // リピーターとコンパレーターの両方がある 2 本は、道具が無いので外れる
    for (const name of ['comparator-nc-own-tick', 'pulse-gen']) expect(REPEATER_FIXTURES, hint).not.toContain(name)
  })

  // redstone-block-static (#71) は expect が空: 道具で組んで開始すると、8 tick 変わらない
  for (const name of ['lever-wire-lamp', 'lamp-off-delay', 'stone-button', 'redstone-block-static', ...REPEATER_FIXTURES]) {
    it(`${name} を回すと毎 tick expect と一致し、tick (gameTime) が fixture の t と同じ`, async () => {
      const f = readFixture(name)
      const design = await designOf(f)
      const player = await started(new Player({ engine: async () => engine }), design)
      const expected = expectedRegion(f)
      for (let t = 0; t <= f.ticks; t++) {
        // 初めの盤面は tick −1。t = 0 では進めず、tick 0 の入力だけを入れる (19 §4.1)
        if (t > 0) player.step()
        for (const i of f.inputs.filter(i => i.tick === t)) {
          expect(i.action).toBe('use')
          player.use(...onBoard(f, i.pos))
        }
        for (const e of f.expect.filter(e => e.tick === t)) {
          for (const c of e.changes) expected.set(cellKey(...onBoard(f, c.pos)), blockOn(f, c))
        }
        const s = player.getSnapshot()
        expect(s.tick, `t=${t}`).toBe(t)
        expect(s.status, `t=${t}`).toBe(0)
        expect(regionOf(s.board as Board, f), `t=${t}`).toEqual(expected)
      }
      // 入力は {tick, 座標} で記録する
      expect(player.getSnapshot().inputs).toEqual(f.inputs.map(i => ({ tick: i.tick, pos: onBoard(f, i.pos) })))
      player.stop()
    })
  }



  // ── 道具で組む 26.3 の手で組む回路 (#71。#76 が写した hand-*) ──

  /**
   * 初めの盤面が床 (y=0 の石) だけで、入力が 1 つ以上あり、全部 tick 0 の fixture (名前で選ばず、性質で選ぶ)。
   * 外れる hand-* (hand-lamp-off-first-wins・hand-place-order-a・b・hand-break-restore・hand-look-sneak) は、tick 0 のほかにも
   * 入力がある (動かす間に置く・壊す・天井付けのレバー)。アプリは動かす間に置く・壊すを受けない
   */
  const TICK0_FIXTURES = readdirSync(FIXTURES).filter(n => n.endsWith('.json')).map(n => readFixture(n.slice(0, -'.json'.length)))
    .filter(f => f.blocks.every(b => b.pos[1] === FLOOR_Y && b.block === FLOOR_STATE))
    .filter(f => f.inputs.length > 0 && f.inputs.every(i => i.tick === 0))

  /** fixture の tick 0 の入力を、道具で同じ順に入れる。place は道具と向き、use は同じ向きのリピーターで押す、break は消しゴム */
  async function designByTools(f: FixtureJson): Promise<{ design: Design; tick0: Board }> {
    const editor = new Editor(fileSource())
    await editor.ready()
    for (const i of f.inputs) {
      let r
      if (i.action === 'place') {
        const block = i.block as string
        const open = block.indexOf('[')
        const tool = TOOL_OF[open < 0 ? block : block.slice(0, open)]
        const o: Orientation | null = tool === 'repeater' ? { facing: prop(block, 'facing') as Facing }
          : tool === 'lever' || tool === 'button' ? { face: prop(block, 'face') as 'floor' | 'wall', facing: prop(block, 'facing') as Facing } : null
        r = editor.edit(tool, ...onBoard(f, i.pos), o)
      } else if (i.action === 'use') {
        const here = editor.board.blocks.get(cellKey(...onBoard(f, i.pos))) as string
        expect(here, `${f.name} の use は、リピーターだけ`).toMatch(/^repeater\[/)
        r = editor.edit('repeater', ...onBoard(f, i.pos), { facing: prop(here, 'facing') as Facing })
      } else {
        expect(i.action).toBe('break')
        r = editor.edit('eraser', ...onBoard(f, i.pos))
      }
      expect(r, `${f.name} ${i.action} (${i.pos.join(', ')})`).toBe('changed')
    }
    const out = { design: editor.design, tick0: editor.board }
    editor.dispose()
    return out
  }

  it('道具で組む hand-* は、入力が全部 tick 0 の 6 本 (#76 の写し)。道具で組んだ手の列は、engine-js の requestOf で写した手の列と 1 字も同じ', async () => {
    const hint = 'fixture を足したら、道具で組めるかを見る。組めるなら本数と名前を直す'
    expect(TICK0_FIXTURES.map(f => f.name).sort(), hint).toEqual([
      'hand-block-then-repeater', 'hand-break-lamp-source', 'hand-order-lamp-first', 'hand-order-repeater-first', 'hand-repeater-ring',
      'hand-repeater-then-block',
    ])
    for (const f of TICK0_FIXTURES) {
      const { design } = await designByTools(f)
      const copied: Move[] = f.inputs.map(i => i.action === 'place'
        ? { kind: 'place', pos: onBoard(f, i.pos), state: engine.states.name(requestOf(engine.resolve(i.block as string), engine)) }
        : { kind: i.action as 'use' | 'break', pos: onBoard(f, i.pos) })
      expect(design.moves, f.name).toEqual(copied)
    }
  })

  for (const name of ['hand-block-then-repeater', 'hand-break-lamp-source', 'hand-order-lamp-first', 'hand-order-repeater-first', 'hand-repeater-ring', 'hand-repeater-then-block']) {
    it(`${name} を道具で同じ順に組むと、編集の盤面が tick 0 の expect と同じで、開始すると毎 tick expect と一致し、tick が fixture の t と同じ`, async () => {
      const f = readFixture(name)
      const { design, tick0 } = await designByTools(f)
      const expected = expectedRegion(f)
      for (const e of f.expect.filter(e => e.tick === 0)) for (const c of e.changes) expected.set(cellKey(...onBoard(f, c.pos)), c.block)
      expect(regionOf(tick0, f), '編集の盤面').toEqual(expected)
      const player = await started(new Player({ engine: async () => engine }), design)
      const want = expectedRegion(f)
      for (let t = 0; t <= f.ticks; t++) {
        if (t > 0) player.step()
        for (const e of f.expect.filter(e => e.tick === t)) for (const c of e.changes) want.set(cellKey(...onBoard(f, c.pos)), c.block)
        const s = player.getSnapshot()
        expect(s.tick, `t=${t}`).toBe(t)
        expect(s.status, `t=${t}`).toBe(0)
        expect(regionOf(s.board as Board, f), `t=${t}`).toEqual(want)
      }
      player.stop()
    })
  }

  // ── 要約の比べと、重い手順の開始の前に譲る (#71) ──

  /** RB の入力でリピーターに予約を持たせ、RB を消した設計図 (編集の流れで作る。要約と変化したマスの和を持つ) */
  async function pendingDesign(): Promise<Design> {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    expect(editor.edit('redstone_block', 4, 1, 5)).toBe('changed')
    expect(editor.edit('eraser', 4, 1, 5)).toBe('changed')
    const design = editor.design
    editor.dispose()
    return design
  }
  const OPENED = '開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続'

  // P1・P2
  it('要約の比べ: 盤面が同じで要約だけが違えば、入れ直した世界で始めて要約の文を出し、onDiffers を 1 回。盤面が違えば盤面の文だけ。要約が同じか null なら知らせない', async () => {
    const design = await pendingDesign()
    expect(typeof design.summary).toBe('string')
    // 要約が同じ
    const quiet = vi.fn()
    const a = await started(new Player({ engine: async () => engine, onDiffers: quiet }), design)
    expect(a.getSnapshot().message).toBe(OPENED)
    a.stop()
    // 要約が null (比べない)
    const b = await started(new Player({ engine: async () => engine, onDiffers: quiet }), { ...design, summary: null, moves: design.moves.slice(0, 1).concat(design.moves.slice(2)) })
    expect(b.getSnapshot().message).toBe(OPENED)
    b.stop()
    expect(quiet).not.toHaveBeenCalled()
    // 盤面が同じで、RB を置く手を抜いた (予約が無い)
    const onDiffers = vi.fn()
    const c = await started(new Player({ engine: async () => engine, onDiffers }), { ...design, moves: [design.moves[0], design.moves[2]] })
    expect(c.getSnapshot().message).toBe(`${OPENED}。手順を入れ直した世界が、編集の世界と予約などで違った (盤面は同じ)。入れ直した世界で始めた`)
    expect(onDiffers).toHaveBeenCalledTimes(1)
    expect(onDiffers).toHaveBeenCalledWith([])
    c.stop()
    // 盤面も違う (設計図にだけ石がある): 盤面の文だけ (要約の文は付けない)
    const both = vi.fn()
    const board = applyChanges(design.board, [{ x: 9, y: 1, z: 9, state: 'stone' }])
    const d = await started(new Player({ engine: async () => engine, onDiffers: both }), { ...design, board })
    expect(d.getSnapshot().message).toBe(`${OPENED}。手順を入れ直した盤面が、設計図と 1 マス違った (最初は (9, 1, 9))。入れ直した盤面で始めた`)
    expect(both).toHaveBeenCalledTimes(1)
    d.stop()
  })

  // P3
  it('重い手順 (変化したマスの和が YIELD_AT_CHANGES を超える) の開始は、rebuilding と「入れ直している」を出し、1 フレーム譲ってから入れ直す。譲る間に盤面を押すと理由を出し、編集に戻ると始めない。軽い手順は譲らない', async () => {
    const design = await pendingDesign()
    const frames: (() => void)[] = []
    const timers: Timers = { ...manualTimers(), nextFrame: () => new Promise<void>(ok => frames.push(ok)) }
    // 軽い手順 (和がちょうど閾): 譲らずに始める
    const light = new Player({ engine: async () => engine, timers })
    expect(await light.start({ ...design, changeCount: YIELD_AT_CHANGES })).toBe(true)
    expect(frames).toHaveLength(0)
    light.stop()
    // 重い手順: 譲る間は rebuilding
    const heavy = new Player({ engine: async () => engine, timers })
    const starting = heavy.start({ ...design, changeCount: YIELD_AT_CHANGES + 1 })
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    expect(heavy.getSnapshot()).toMatchObject({ phase: 'rebuilding', message: `手順 ${design.moves.length} 手を新しい世界へ入れ直している` })
    expect(heavy.world).toBeNull()
    heavy.notifyBusy()
    expect(heavy.getSnapshot().message).toBe('手順を新しい世界へ入れ直しているので、盤面は受けない')
    frames.shift()?.()
    expect(await starting).toBe(true)
    expect(heavy.getSnapshot()).toMatchObject({ phase: 'paused', message: OPENED })
    heavy.stop()
    // 譲る間に編集に戻る: 始めない
    const back = new Player({ engine: async () => engine, timers })
    const cancelled = back.start({ ...design, changeCount: YIELD_AT_CHANGES + 1 })
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    back.stop()
    frames.shift()?.()
    expect(await cancelled).toBe(false)
    expect(back.getSnapshot().phase).toBe('idle')
    expect(back.world).toBeNull()
  })

  it('既定の譲り方 (nextFrame): 裏のタブ (document.hidden) では譲らない。requestAnimationFrame があれば、その後の setTimeout 0 まで待つ。無ければ setTimeout 0 だけ', async () => {
    const g = globalThis as unknown as { document?: unknown; requestAnimationFrame?: unknown }
    const saved = { document: g.document, raf: g.requestAnimationFrame }
    vi.useFakeTimers()
    try {
      // 裏のタブ: 時計を進めなくても、すぐに終わる
      g.document = { hidden: true }
      let done = false
      void nextFrame().then(() => { done = true })
      await Promise.resolve()
      expect(done).toBe(true)
      // requestAnimationFrame がある: 描いた後の setTimeout 0 で終わる
      g.document = { hidden: false }
      const rafs: (() => void)[] = []
      g.requestAnimationFrame = (cb: () => void) => rafs.push(cb)
      done = false
      void nextFrame().then(() => { done = true })
      await Promise.resolve()
      expect([done, rafs.length]).toEqual([false, 1])
      rafs[0]()
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toBe(true)
      // requestAnimationFrame が無い (Node): setTimeout 0 だけ
      g.requestAnimationFrame = undefined
      done = false
      void nextFrame().then(() => { done = true })
      await Promise.resolve()
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toBe(true)
    } finally {
      vi.useRealTimers()
      g.document = saved.document
      g.requestAnimationFrame = saved.raf
    }
  })

  it('開始の文は、押せる物 (レバー・ボタン・リピーター) の全部に合う', async () => {
    const player = await started(new Player({ engine: async () => engine }), emptyDesign())
    expect(player.getSnapshot().message).toBe('開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続')
    player.stop()
  })

  it('動かす時にリピーターを押すと遅延が回る (tick は進まない)。入っていても回り、積んである予約の時刻は古い遅延のまま (V07 §4.14)', async () => {
    const f = readFixture('repeater-delay-2')
    const [lever, repeater, far] = [[0, 1, 0], [2, 1, 0], [4, 1, 0]] as P3[]
    const player = await started(new Player({ engine: async () => engine }), await designOf(f))
    const at = (p: P3) => player.getSnapshot().board?.blocks.get(cellKey(...p))
    const state = (delay: number, powered: boolean) => `repeater[delay=${delay},facing=west,locked=false,powered=${powered}]`
    for (const delay of [3, 4, 1, 2]) {
      player.use(...repeater)
      expect(at(repeater)).toBe(state(delay, false))
      // 状態の行に、使った後の遅延を出す (2D の編集と同じ。変化の後の盤面から読む)
      expect(player.getSnapshot()).toMatchObject({ tick: 0, status: 0, message: `tick 0: (2, 1, 0) を押した (遅延 ${delay})` })
    }
    // レバーを入れると遅延 2 (4 gt) の予約を積む。その後に遅延を 3 にしても、点くのは 4 gt 後のまま。遅延の無い物には足さない
    player.use(...lever)
    expect(player.getSnapshot().message).toBe('tick 0: (0, 1, 0) を押した')
    player.use(...repeater)
    expect(at(repeater)).toBe(state(3, false))
    expect(player.getSnapshot().message).toBe('tick 0: (2, 1, 0) を押した (遅延 3)')
    for (let t = 1; t <= 4; t++) {
      expect(prop(at(far) ?? '', 'power'), `t${t} の前`).toBe('0')
      player.step()
    }
    expect(at(repeater)).toBe(state(3, true))
    expect(prop(at(far) ?? '', 'power')).toBe('14')
    // 入っている間も回る (3 → 4)。切ると、今度は遅延 4 (8 gt) で消える
    player.use(...repeater)
    expect(at(repeater)).toBe(state(4, true))
    expect(player.getSnapshot().message).toBe('tick 4: (2, 1, 0) を押した (遅延 4)')
    player.use(...lever)
    for (let t = 1; t <= 7; t++) player.step()
    expect(at(repeater)).toBe(state(4, true))
    player.step()
    expect(at(repeater)).toBe(state(4, false))
    expect(player.getSnapshot()).toMatchObject({ tick: 12, status: 0 })
    player.stop()
  })

  it('準備の前に押した開始は、準備を待ってから始まる。待つ間に盤面を押すと理由を出す', async () => {
    let resolve!: (e: Engine) => void
    const editor = new Editor(fileSource(new Promise<Engine>(ok => (resolve = ok))))
    const player = new Player({ engine: () => editor.ready() })
    const starting = player.start(editor.design)
    expect(player.getSnapshot().phase).toBe('starting')
    expect(player.getSnapshot().tick).toBeNull()
    player.notifyBusy()
    expect(player.getSnapshot().message).toContain('盤面は受けない')
    resolve(await loadEngineFromFiles())
    expect(await starting).toBe(true)
    expect(player.getSnapshot().phase).toBe('paused')
    expect(player.getSnapshot().tick).toBe(0)
    player.notifyBusy()   // 動かしている間は何もしない
    expect(player.getSnapshot().message).toContain('開始した')
    player.stop()
    editor.dispose()
  })

  it('準備を待つ間に編集に戻ったら、始めない', async () => {
    let resolve!: (e: Engine) => void
    const player = new Player({ engine: () => new Promise<Engine>(ok => (resolve = ok)) })
    const starting = player.start(emptyDesign())
    player.stop()
    resolve(engine)
    expect(await starting).toBe(false)
    expect(player.getSnapshot().phase).toBe('idle')
    expect(player.world).toBeNull()
  })

  it('開始の盤面は設計図と別の参照。編集に戻ると動かす世界を捨て、動かした盤面は残さない', async () => {
    const f = readFixture('lever-wire-lamp')
    const design = await designOf(f)
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    const player = await started(new Player({ engine: async () => engine }), design)
    const opened = player.getSnapshot().opened as Board
    expect(opened).not.toBe(design.board)
    expect(opened.blocks).not.toBe(design.board.blocks)
    expect([...opened.blocks].sort()).toEqual([...design.board.blocks].sort())
    expect(createWorld).toHaveBeenCalledTimes(1)

    player.use(0, 1, 0)
    player.step()
    expect(player.getSnapshot().board?.blocks.get(cellKey(4, 1, 0))).toBe('redstone_lamp[lit=true]')
    expect(player.getSnapshot().opened).toBe(opened)   // 動かす間は替えない
    const world = player.world as RustWorld
    player.stop()
    expect(world.disposed).toBe(true)
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null, opened: null, board: null })

    // もう一度始めると、設計図から (点いていない盤面で、tick 0 から)
    await started(player, design)
    expect(player.getSnapshot().tick).toBe(0)
    expect([...(player.getSnapshot().board as Board).blocks].sort()).toEqual([...design.board.blocks].sort())
    expect(createWorld).toHaveBeenCalledTimes(2)
    player.stop()
  })

  // レバー (5,1,4) の南の石 (5,1,5) の先にランプ A (5,1,6)、西の石 (4,1,4) の先にランプ B (3,1,4)。
  // 壁付きのレバーが強く入れるのは支え (facing の逆の隣) だけ (V09 §3.1・§4.1)。ランプはどちらもレバーの隣ではない
  const cases: [Facing, P3, P3][] = [['north', [5, 1, 6], [3, 1, 4]], ['east', [3, 1, 4], [5, 1, 6]]]
  for (const [facing, lit, dark] of cases) {
    it(`壁付きのレバー (${facing}) を開始の後に入れると、支えの石だけが強く入り、その先のランプ (${lit.join(',')}) だけが点く`, async () => {
      const editor = new Editor(fileSource())
      await editor.ready()
      const wall: Orientation = { face: 'wall', facing }
      const parts: [Tool, P3][] = [['stone', [5, 1, 5]], ['stone', [4, 1, 4]], ['lamp', [5, 1, 6]], ['lamp', [3, 1, 4]]]
      for (const [tool, pos] of parts) {
        expect(editor.edit(tool, ...pos)).toBe('changed')
      }
      expect(editor.edit('lever', 5, 1, 4, wall)).toBe('changed')
      const design = editor.design
      editor.dispose()
      expect(design.board.blocks.get(cellKey(5, 1, 4))).toBe(`lever[face=wall,facing=${facing},powered=false]`)

      const player = await started(new Player({ engine: async () => engine }), design)
      player.use(5, 1, 4)
      player.step()
      const board = player.getSnapshot().board as Board
      expect(board.blocks.get(cellKey(5, 1, 4))).toBe(`lever[face=wall,facing=${facing},powered=true]`)
      expect(board.blocks.get(cellKey(...lit))).toBe('redstone_lamp[lit=true]')
      expect(board.blocks.get(cellKey(...dark))).toBe('redstone_lamp[lit=false]')
      expect(player.getSnapshot().status).toBe(0)
      player.stop()
    })
  }

  it('動かしている間の開始は false で、世界も tick もそのまま', async () => {
    const design = await designOf(readFixture('lever-wire-lamp'))
    const player = await started(new Player({ engine: async () => engine }), design)
    player.step()
    const world = player.world
    const before = player.getSnapshot()
    expect(await player.start(design)).toBe(false)
    expect(player.world).toBe(world)
    expect(world?.disposed).toBe(false)
    expect(player.getSnapshot()).toBe(before)
    player.stop()
  })

  it('往復: 全部のレバーを入れて戻し、静かになるまで進めると元の盤面に戻る', async () => {
    const design = await designOf(readFixture('lever-wire-lamp'))
    const seen: CellChange[] = []
    const player = await started(new Player({ engine: async () => engine, onChanges: c => seen.push(...c) }), design)
    const opened = player.getSnapshot().opened as Board
    const levers = [...opened.blocks].filter(([, s]) => s.startsWith('lever[')).map(([k]) => k.split(',').map(Number) as P3)
    expect(levers.length).toBeGreaterThan(0)
    for (const p of levers) player.use(...p)
    for (let i = 0; i < 5; i++) player.step()
    expect(player.getSnapshot().board?.blocks.get(cellKey(4, 1, 0))).toBe('redstone_lamp[lit=true]')
    for (const p of levers) player.use(...p)
    let quiet = 0
    for (let i = 0; i < 100 && quiet < 10; i++) {
      const before = player.getSnapshot().board
      player.step()
      quiet = player.getSnapshot().board === before ? quiet + 1 : 0
    }
    expect(quiet).toBe(10)
    const board = player.getSnapshot().board as Board
    expect([...board.blocks].sort()).toEqual([...opened.blocks].sort())
    // 描く側へ渡した変化を開始の盤面に当てると、写しと同じになる
    expect([...applyChanges(opened, seen).blocks].sort()).toEqual([...board.blocks].sort())
    player.stop()
  })

  it('状態表で引けない名前の手があれば、世界を作らずに、一覧を出して始めない', async () => {
    const moves: Move[] = [
      { kind: 'place', pos: [1, 1, 1], state: 'glass' },
      { kind: 'place', pos: [2, 1, 1], state: 'redstone_lamp[lit=maybe]' },
      { kind: 'break', pos: [1, 1, 1] },
      { kind: 'place', pos: [3, 1, 1], state: 'glass' },
    ]
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    const player = new Player({ engine: async () => engine })
    expect(await player.start({ board: createBoard(), moves })).toBe(false)
    expect(player.getSnapshot().phase).toBe('idle')
    expect(player.getSnapshot().message).toBe('状態表に無いブロックがあるので始めない: glass, redstone_lamp[lit=maybe]')
    expect(createWorld).not.toHaveBeenCalled()
  })

  it('設計図の盤面が崩れていたら (鍵の形・範囲の外)、世界を作らずに、starting に残さず理由を出して始めない', async () => {
    const design = createBoard()
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    const player = new Player({ engine: async () => engine })
    for (const [key, why] of [['1,1', '形でない'], ['99,1,0', '範囲の外']] as const) {
      const blocks = new Map(design.blocks)
      blocks.set(key, 'stone')
      expect(await player.start({ board: { bounds: design.bounds, blocks }, moves: [] }), key).toBe(false)
      expect(player.getSnapshot().phase).toBe('idle')
      expect(player.getSnapshot().message).toContain(why)
      expect(player.world).toBeNull()
    }
    expect(createWorld).not.toHaveBeenCalled()
  })

  // P2: 開始は、編集の世界で溜まった予約まで運ぶ (手を入れ直すので)。設計図を settled で読む形に戻すと、予約が無くなって落ちる
  it('開始は同じ手を入れ直す: レバーを使う手のある設計図で、毎 tick の盤面が、1 手ずつ直に入れた世界と同じ (リピーターは予約どおりに点く)', async () => {
    // レバー → ダスト → リピーター (置いた後に 1 回使って遅延 2) → ダスト → ランプ。最後にレバーを入れる
    const moves: Move[] = [
      { kind: 'place', pos: [0, 1, 0], state: 'lever[face=floor,facing=north,powered=false]' },
      { kind: 'place', pos: [1, 1, 0], state: 'redstone_wire[east=none,north=none,power=0,south=none,west=none]' },
      { kind: 'place', pos: [2, 1, 0], state: 'repeater[delay=1,facing=west,locked=false,powered=false]' },
      { kind: 'use', pos: [2, 1, 0] },
      { kind: 'place', pos: [3, 1, 0], state: 'redstone_wire[east=none,north=none,power=0,south=none,west=none]' },
      { kind: 'place', pos: [4, 1, 0], state: 'redstone_lamp[lit=false]' },
      { kind: 'use', pos: [0, 1, 0] },
    ]
    // 1 手ずつ直に入れた世界 (design.ts を通さない)
    const direct = engine.createWorld()
    const floor = [...createBoard().blocks.keys()].map(k => k.split(',').map(Number) as P3)
    direct.load(floor.map(([x, y, z]) => ({ x, y, z, state: engine.states.id('stone') as number })), 'settled')
    let board = applyChanges({ bounds: createBoard().bounds, blocks: new Map() }, readChanges(direct, engine.states))
    for (const m of moves) {
      if (m.kind === 'place') direct.place(...m.pos, engine.states.id(m.state) as number)
      else if (m.kind === 'use') direct.use(...m.pos)
      else direct.breakBlock(...m.pos)
      board = applyChanges(board, readChanges(direct, engine.states))
    }
    expect(board.blocks.get(cellKey(0, 1, 0))).toBe('lever[face=floor,facing=north,powered=true]')
    expect(board.blocks.get(cellKey(2, 1, 0))).toBe('repeater[delay=2,facing=west,locked=false,powered=false]')

    const onDiffers = vi.fn()
    const player = await started(new Player({ engine: async () => engine, onDiffers }), { board, moves })
    expect(onDiffers).not.toHaveBeenCalled()
    expect(player.getSnapshot().message).toBe('開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続')
    const lit: number[] = []
    for (let t = 0; t <= 12; t++) {
      if (t > 0) {
        player.step()
        expect(direct.step(1)).toBe(0)
        board = applyChanges(board, readChanges(direct, engine.states))
      }
      expect([...(player.getSnapshot().board as Board).blocks].sort(), `t=${t}`).toEqual([...board.blocks].sort())
      if (board.blocks.get(cellKey(4, 1, 0)) === 'redstone_lamp[lit=true]') lit.push(t)
    }
    // 遅延 2 のリピーターは、入力の 4 gt 後に点く (予約は編集の間に積まれ、開始の後に発火する。V01 §2.4・V07 §4.7)
    expect(lit[0]).toBe(4)
    direct.dispose()
    player.stop()
  })

  // P3: 中身の字が違う時だけ、知らせて始める。知らせは 1 回 (編集の流れが、手の列から設計図を作り直す)
  it('入れ直した盤面が設計図と違ったら、入れ直した盤面で始めて知らせる。編集の流れが設計図を直すので、2 回目の開始は知らせない', async () => {
    // 編集の間だけ「ランプを置く」を「石を置く」に替える疑似の Engine: 編集の世界と設計図は石、手の列はランプ
    let swap = true
    const lamp = engine.states.id('redstone_lamp[lit=false]') as number
    const stone = engine.states.id('stone') as number
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) => real.rse_input(h, kind, section, x, y, z, swap && kind === 2 && arg === lamp ? stone : arg),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    expect(editor.edit('dust', 2, 1, 2)).toBe('changed')
    expect(editor.edit('lamp', 3, 1, 2)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 2))).toBe('stone')
    swap = false

    const seen: (readonly CellDiff[])[] = []
    const player = new Player({
      engine: () => editor.ready(),
      onDiffers: d => {
        seen.push(d)
        editor.resync()
      },
    })
    const before = editor.design
    expect(await player.start(before)).toBe(true)
    expect(seen).toEqual([[{ x: 3, y: 1, z: 2, design: 'stone', built: 'redstone_lamp[lit=false]' }]])
    expect(player.getSnapshot().message).toBe(
      '開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続。手順を入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 2))。入れ直した盤面で始めた',
    )
    // 開始の盤面は、入れ直した盤面 (動く物と見える物が合う)
    expect(player.getSnapshot().opened?.blocks.get(cellKey(3, 1, 2))).toBe('redstone_lamp[lit=false]')
    // 編集の設計図も揃った (手の列は同じで、盤面が直った)。状態の行で知らせる
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board.blocks.get(cellKey(3, 1, 2))).toBe('redstone_lamp[lit=false]')
    expect(editor.getSnapshot().message).toBe('手順から編集の世界を作り直した。入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 2))ので、設計図を直した')
    player.stop()

    // 2 回目は知らせない
    expect(await player.start(editor.design)).toBe(true)
    expect(seen).toHaveLength(1)
    expect(player.getSnapshot().message).toBe('開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続')
    player.stop()
    // 続きの手は、直した設計図の上で通る (離れたマスの手で、関係の無いマスが変わらない)
    expect(editor.edit('lever', 9, 1, 9)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 2))).toBe('redstone_lamp[lit=false]')
    editor.dispose()
  })

  it('開始の入れ直しで状態コードが立ち、盤面も設計図と違ったら、状態コードの名前と違いの両方を出し、onDiffers で知らせる', async () => {
    const odd = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | ENGINE_STATUS.CHAIN_LIMIT,
    }))
    const onDiffers = vi.fn()
    const player = await started(new Player({ engine: async () => odd, onDiffers }), {
      board: createBoard(), moves: [{ kind: 'place', pos: [3, 1, 2], state: 'stone' }],
    })
    expect(player.getSnapshot()).toMatchObject({
      status: ENGINE_STATUS.CHAIN_LIMIT,
      message: '読み込みで状態コード: CHAIN_LIMIT (近隣更新の連鎖が上限に達し、新しい分を捨てた)。手順を入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 2))。入れ直した盤面で始めた',
    })
    expect(onDiffers).toHaveBeenCalledTimes(1)
    player.stop()
  })

  // P5: 開始の入れ直しの途中の trap
  it('開始の入れ直しで trap が起きたら、idle に戻り、世界を持たず、onTrap が 1 回', async () => {
    const design = await designOf(readFixture('lever-wire-lamp'))
    const broken = patchedEngine(() => ({
      rse_input: () => {
        throw new WebAssembly.RuntimeError('unreachable')
      },
    }))
    const onTrap = vi.fn()
    const player = new Player({ engine: async () => broken, onTrap })
    expect(await player.start(design)).toBe(false)
    expect(onTrap).toHaveBeenCalledTimes(1)
    expect(player.world).toBeNull()
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null, opened: null, board: null })
    expect(player.getSnapshot().message).toContain('trap')
  })

  it('開始の入れ直しの手で状態コードが立ったら、始めたうえで名前を出す (床の読み込みと全部の手の OR)', async () => {
    const design = await designOf(readFixture('lever-wire-lamp'))
    let n = 0
    const odd = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | (++n === 2 ? ENGINE_STATUS.CHAIN_LIMIT : 0),
    }))
    const player = await started(new Player({ engine: async () => odd }), design)
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 0, status: ENGINE_STATUS.CHAIN_LIMIT })
    expect(player.getSnapshot().message).toContain('読み込みで状態コード: CHAIN_LIMIT')
    player.stop()
  })

  it('連続の timer は 1 つだけ (偽の timer)。止めた後と編集に戻った後は進まない', async () => {
    const player = await started(new Player({ engine: async () => engine }), await designOf(readFixture('lever-wire-lamp')))
    vi.useFakeTimers()
    player.play()
    player.play()
    expect(vi.getTimerCount()).toBe(1)
    expect(player.getSnapshot().phase).toBe('playing')
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    expect(player.getSnapshot().tick).toBe(1)
    vi.advanceTimersByTime(PLAY_INTERVAL_MS * 2.5)
    expect(player.getSnapshot().tick).toBe(3)
    // 動かしている間も、押すとその場で入る (tick の境目)
    player.use(0, 1, 0)
    expect(player.getSnapshot().inputs).toEqual([{ tick: 3, pos: [0, 1, 0] }])
    player.pause()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(PLAY_INTERVAL_MS * 10)
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 3 })
    player.play()
    expect(vi.getTimerCount()).toBe(1)
    player.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(PLAY_INTERVAL_MS * 10)
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null })
  })

  it('裏のタブで timer が間引かれても追い付かない: 時計が大きく進んでから呼ばれても 1 回に 1 tick', async () => {
    const timers = manualTimers()
    const player = await started(new Player({ engine: async () => engine, timers }), emptyDesign())
    // Date と performance を偽にし、呼ぶ間に時計を進める (経った時間から tick の数を決める形なら、ここで追い付いてしまう)
    vi.useFakeTimers({ toFake: ['Date', 'performance'] })
    player.play()
    player.play()
    expect(timers.active.size).toBe(1)
    const [d0, p0] = [Date.now(), performance.now()]
    vi.advanceTimersByTime(60_000)
    expect(Date.now() - d0).toBe(60_000)
    expect(performance.now() - p0).toBe(60_000)
    timers.fire()
    expect(player.getSnapshot().tick).toBe(1)
    vi.advanceTimersByTime(5_000)
    timers.fire()
    expect(player.getSnapshot().tick).toBe(2)
    player.stop()
    expect(timers.active.size).toBe(0)
  })

  it('step が trap を投げたら止める (動かす世界を捨てて知らせる)', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_step: (h: number, n: number) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_step(h, n)
      },
    }))
    const onTrap = vi.fn()
    const player = await started(new Player({ engine: async () => broken, onTrap }), emptyDesign())
    vi.useFakeTimers()
    player.play()
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    expect(player.getSnapshot().tick).toBe(1)
    trap = true
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(0)
    expect(onTrap).toHaveBeenCalledTimes(1)
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null, board: null })
    expect(player.getSnapshot().message).toContain('trap')
    expect(player.world).toBeNull()
  })

  it('step が trap でない例外 (窓口の状態コード) を投げたら、連続を止めて名前を出す (世界は残す)', async () => {
    let refuse = false
    const odd = patchedEngine(real => ({ rse_step: (h: number, n: number) => (refuse ? ABI_STATUS.ARGUMENT : real.rse_step(h, n)) }))
    const onTrap = vi.fn()
    const player = await started(new Player({ engine: async () => odd, onTrap }), emptyDesign())
    vi.useFakeTimers()
    player.play()
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    refuse = true
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(0)
    expect(onTrap).not.toHaveBeenCalled()
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 1 })
    expect(player.getSnapshot().message).toContain('ARGUMENT')
    expect(player.world).not.toBeNull()
    player.stop()
  })

  it('エンジンの状態コードが立ったら、名前を出して連続を止める (step)', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_step: (h: number, n: number) => real.rse_step(h, n) | extra }))
    const player = await started(new Player({ engine: async () => odd }), emptyDesign())
    vi.useFakeTimers()
    player.play()
    vi.advanceTimersByTime(PLAY_INTERVAL_MS * 2)
    expect(player.getSnapshot().tick).toBe(2)
    extra = ENGINE_STATUS.UNIMPLEMENTED
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    expect(vi.getTimerCount()).toBe(0)
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 3, status: ENGINE_STATUS.UNIMPLEMENTED })
    expect(player.getSnapshot().message).toContain('UNIMPLEMENTED')
    vi.advanceTimersByTime(PLAY_INTERVAL_MS * 5)
    expect(player.getSnapshot().tick).toBe(3)
    player.stop()
  })

  it('連続中の入力で状態コードが立ったら、名前を出して連続を止める (use)', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | extra }))
    const player = await started(new Player({ engine: async () => odd }), await designOf(readFixture('lever-wire-lamp')))
    vi.useFakeTimers()
    player.play()
    vi.advanceTimersByTime(PLAY_INTERVAL_MS)
    extra = ENGINE_STATUS.CHAIN_LIMIT
    player.use(0, 1, 0)
    expect(vi.getTimerCount()).toBe(0)
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 1, status: ENGINE_STATUS.CHAIN_LIMIT })
    expect(player.getSnapshot().message).toContain('CHAIN_LIMIT')
    expect(player.getSnapshot().inputs).toEqual([{ tick: 1, pos: [0, 1, 0] }])
    player.stop()
  })

  it('開始の読み込みで状態コードが立ったら、始めたうえで名前を出す', async () => {
    const odd = patchedEngine(real => ({
      rse_load: (...args: Parameters<RseExports['rse_load']>) => real.rse_load(...args) | ENGINE_STATUS.SAFETY,
    }))
    const player = await started(new Player({ engine: async () => odd }), emptyDesign())
    expect(player.playing).toBe(false)
    expect(player.getSnapshot()).toMatchObject({ phase: 'paused', tick: 0, status: ENGINE_STATUS.SAFETY })
    expect(player.getSnapshot().message).toContain('SAFETY')
    player.stop()
  })

  it('残した理由は、編集の間に dismiss で消す (動かしている間は消さない)', async () => {
    const player = new Player({ engine: async () => Promise.reject(new Error('wasm を取れない')) })
    expect(await player.start(emptyDesign())).toBe(false)
    expect(player.getSnapshot().message).toContain('始められない')
    player.dismiss()
    expect(player.getSnapshot().message).toBe('')
    const running = await started(new Player({ engine: async () => engine }), emptyDesign())
    const message = running.getSnapshot().message
    running.dismiss()
    expect(running.getSnapshot().message).toBe(message)
    running.stop()
  })

  it('React への口: 開始・step・use のたびに知らせ、時計は step と use の後に 1 回だけ読む (snapshot を読んでも読まない)', async () => {
    const design = await designOf(readFixture('lever-wire-lamp'))
    const gameTime = vi.spyOn(RustWorld.prototype, 'gameTime')
    const player = new Player({ engine: async () => engine })
    const listener = vi.fn()
    const off = player.subscribe(listener)
    await started(player, design)
    expect(gameTime).toHaveBeenCalledTimes(1)
    const afterStart = listener.mock.calls.length
    expect(afterStart).toBeGreaterThan(0)
    const s0 = player.getSnapshot()
    for (let i = 0; i < 5; i++) expect(player.getSnapshot()).toBe(s0)
    expect(gameTime).toHaveBeenCalledTimes(1)

    player.step()
    expect(gameTime).toHaveBeenCalledTimes(2)
    expect(listener).toHaveBeenCalledTimes(afterStart + 1)
    player.use(0, 1, 0)
    expect(gameTime).toHaveBeenCalledTimes(3)
    expect(listener).toHaveBeenCalledTimes(afterStart + 2)
    for (let i = 0; i < 5; i++) player.getSnapshot()
    expect(gameTime).toHaveBeenCalledTimes(3)
    // 中身が変わらない操作 (止めている時の pause) は知らせない
    player.pause()
    expect(listener).toHaveBeenCalledTimes(afterStart + 2)

    off()
    player.step()
    expect(listener).toHaveBeenCalledTimes(afterStart + 2)
    player.stop()
  })

  it('中身が同じなら snapshot を替えず知らせない: 理由が空の idle の dismiss と、starting の間の 2 回目の notifyBusy', async () => {
    const player = new Player({ engine: () => new Promise<Engine>(() => {}) })   // 準備が終わらない
    const listener = vi.fn()
    player.subscribe(listener)
    const idle = player.getSnapshot()
    player.dismiss()
    expect(player.getSnapshot()).toBe(idle)
    expect(listener).not.toHaveBeenCalled()

    void player.start(emptyDesign())
    expect(player.getSnapshot().phase).toBe('starting')
    const afterStart = listener.mock.calls.length
    player.notifyBusy()
    expect(listener).toHaveBeenCalledTimes(afterStart + 1)
    const busy = player.getSnapshot()
    player.notifyBusy()
    expect(player.getSnapshot()).toBe(busy)
    expect(listener).toHaveBeenCalledTimes(afterStart + 1)
    player.stop()
  })

  it('捨てた後の操作: 再生器は何もせず、捨てた世界は HANDLE で断る', async () => {
    const player = await started(new Player({ engine: async () => engine }), emptyDesign())
    const world = player.world as RustWorld
    player.stop()
    player.step()
    player.play()
    player.use(0, 1, 0)
    expect(player.playing).toBe(false)
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null, inputs: [] })
    for (const op of [() => world.step(), () => world.use(0, 1, 0), () => world.changes(), () => world.gameTime()]) {
      expect(thrownStatus(op)).toBe(ABI_STATUS.HANDLE)
    }
  })

  it('押せる物: 全部の状態で Lever・Button・Repeater は target・Wire と Comparator は pass・Lamp と RedstoneBlock と石は block。素通りの一覧と重なる押せる名前は repeater だけ', () => {
    const states = engine.states
    const role = pickRoleOf(states)
    const BY_BEHAVIOR: Record<string, string> = { Lever: 'target', Button: 'target', Wire: 'pass', Lamp: 'block', Inert: 'block', Repeater: 'target', Comparator: 'pass', RedstoneBlock: 'block' }
    const targets = new Set<string>()
    for (let id = 0; id < states.size; id++) {
      const block = states.block(id)
      if (block.name === 'air') continue   // 空のマスでは pickRole を呼ばない
      expect(Object.hasOwn(BY_BEHAVIOR, block.behavior), block.behavior).toBe(true)
      expect(role(states.name(id)), states.name(id)).toBe(BY_BEHAVIOR[block.behavior])
      if (role(states.name(id)) === 'target') targets.add(block.name)
    }
    expect([...targets]).toEqual(['lever', 'repeater', 'stone_button', 'oak_button'])
    // 描く側の素通りの一覧 (細い物) にもリピーターがある。押せる物を先に見るので、target になる
    expect([...targets].filter(n => PICK_PASS_THROUGH.has(n))).toEqual(['repeater'])
    // ダストの use (十字 ⇔ 点) はわざと外す
    expect(role('redstone_wire[east=none,north=none,power=0,south=none,west=none]')).toBe('pass')
  })

  it('preloadNames は状態表の blocks (air を除く) と同じ', () => {
    const names = engine.states.blocks.map(b => b.name).filter(n => n !== 'air')
    expect([...PRELOAD_NAMES].sort()).toEqual(names.sort())
  })

  it('画面 (App.tsx・main.tsx) と e2e の窓口 (testHook.ts) は時計を読まない (描画の中で gameTime を呼ばない。時計は再生器の snapshot の tick だけ)', () => {
    /** `….gameTime(…)` の呼び出しの数 (構文木で数える。注と文字列は数えない) */
    const calls = (name: string, text: string) => {
      const sf = ts.createSourceFile(name, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
      let n = 0
      const walk = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'gameTime') n++
        ts.forEachChild(node, walk)
      }
      walk(sf)
      return n
    }
    for (const file of ['App.tsx', 'main.tsx', 'testHook.ts']) {
      expect(calls(file, readFileSync(new URL(file, import.meta.url), 'utf-8')), file).toBe(0)
    }
    // 見張りが効くこと: 呼び出しは拾い、注と文字列は拾わない
    expect(calls('x.tsx', 'const t = player.world?.gameTime()\nconst u = <b>{w.gameTime()}</b>')).toBe(2)
    expect(calls('x.tsx', "// w.gameTime()\nconst s = 'w.gameTime()'")).toBe(0)
  })

  // P3 は試験の中でつなぐので、本番のつなぎ (main.tsx の 1 行) はここで見る
  it('main.tsx は、再生器の onDiffers を編集の流れの resync につなぐ', () => {
    /** `onDiffers: …` の値の中の `editor.resync()` の呼び出しの数 (構文木で数える。注と文字列は数えない) */
    const wired = (text: string) => {
      const sf = ts.createSourceFile('main.tsx', text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
      let n = 0
      const walk = (node: ts.Node, inside: boolean): void => {
        const here = inside || (ts.isPropertyAssignment(node) && node.name.getText(sf) === 'onDiffers')
        if (here && ts.isCallExpression(node) && node.expression.getText(sf) === 'editor.resync') n++
        ts.forEachChild(node, child => walk(child, here))
      }
      walk(sf, false)
      return n
    }
    expect(wired(readFileSync(new URL('main.tsx', import.meta.url), 'utf-8'))).toBe(1)
    // 見張りが効くこと
    expect(wired('new Player({ onDiffers: () => editor.resync() })')).toBe(1)
    expect(wired('// onDiffers: () => editor.resync()\nnew Player({ onTrap: () => editor.resync(), onDiffers: () => {} })')).toBe(0)
  })

  it('e2e の窓口 (testHook.ts) は読む関数 4 つだけで、読むたびに今の設計図・動かす盤面の写し・描く側から引き、時計を読まない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const player = new Player({ engine: () => editor.ready() })
    const viewRef: { current: IsometricViewHandle | null } = { current: null }
    const target: { __rseTest?: RseTest } = {}
    attachTestHook(target, { editor, player, viewRef })
    const hook = target.__rseTest
    if (hook === undefined) throw new Error('窓口が付いていない')
    expect(Object.keys(hook).sort()).toEqual(['blockToClient', 'designAt', 'drawnAt', 'runAt'])
    expect(Object.isFrozen(hook)).toBe(true)
    const gameTime = vi.spyOn(RustWorld.prototype, 'gameTime')

    // 描く側が無い間は null。設計図は床だけ
    expect(hook.blockToClient(0, 1, 0)).toBeNull()
    expect(hook.drawnAt(0, 1, 0)).toBeNull()
    expect(hook.designAt(0, 0, 0)).toBe('stone')
    expect(hook.designAt(0, 1, 0)).toBeNull()
    expect(editor.edit('lamp', 0, 1, 0)).toBe('changed')
    expect(hook.designAt(0, 1, 0)).toBe('redstone_lamp[lit=false]')
    expect(hook.runAt(0, 1, 0)).toBeNull()

    // 動かす間は写しを読む。描く側は、付いた後の物を引く (覚えない)
    expect(await player.start(editor.design)).toBe(true)
    const calls = gameTime.mock.calls.length
    expect(hook.runAt(0, 1, 0)).toBe('redstone_lamp[lit=false]')
    expect(hook.runAt(1, 1, 0)).toBeNull()
    viewRef.current = {
      blockToClient: ([x, , z]) => ({ x: x * 10, y: z * 10 }),
      stateAt: ([x, y, z]) => `drawn ${x},${y},${z}`,
      invalidate: () => {},
      applyChanges: () => ({ changed: 0, outside: 0 }),
    }
    expect(hook.blockToClient(3, 1, 4)).toEqual({ x: 30, y: 40 })
    expect(hook.drawnAt(3, 1, 4)).toBe('drawn 3,1,4')
    expect(gameTime).toHaveBeenCalledTimes(calls)

    // 編集に戻ると写しは無い
    player.stop()
    expect(hook.runAt(0, 1, 0)).toBeNull()
    expect(hook.designAt(0, 1, 0)).toBe('redstone_lamp[lit=false]')
    editor.dispose()
  })

  it('設計図・編集の流れ・再生器・橋渡しは engine-js と board だけに依る (React・view-3d・deepslate を読まない)', () => {
    const ALLOWED = new Set(['@redstone-engine/engine-js', '@redstone-engine/board', './bridge', './design'])
    for (const file of ['design.ts', 'editor.ts', 'player.ts', 'bridge.ts']) {
      const text = readFileSync(new URL(file, import.meta.url), 'utf-8')
      const imports = ts.preProcessFile(text, true, true).importedFiles.map(f => f.fileName)
      expect(imports.length, file).toBeGreaterThan(0)
      expect(imports.filter(i => !ALLOWED.has(i)), file).toEqual([])
    }
  })
})
