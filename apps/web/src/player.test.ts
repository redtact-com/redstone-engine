import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import { applyChanges, cellKey, createBoard, type Board, type CellChange, type Tool } from '@redstone-engine/board'
import { PICK_PASS_THROUGH } from '@redstone-engine/view-3d'
import { PRELOAD_NAMES, pickRoleOf, type EngineSource } from './bridge'
import { Editor } from './editor'
import { PLAY_INTERVAL_MS, Player, type Timers } from './player'

/**
 * 再生器 (player.ts) の試験。エンジンは本物の wasm (`loadEngineFromFiles`)。設計図は編集の流れで道具を使って置く。
 * fixture 2 本を再生器で回し、毎 tick expect と一致し、tick (`gameTime()`) が fixture の t と同じことを見る。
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
  inputs: { tick: number; pos: P3; action: string }[]
  expect: { tick: number; changes: { pos: P3; block: string }[] }[]
}

const readFixture = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf-8')) as FixtureJson
const TOOL_OF: Record<string, Tool> = { lever: 'lever', redstone_wire: 'dust', redstone_lamp: 'lamp' }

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

/** fixture の y=1 のブロックを編集の流れで置いた設計図 */
async function designOf(f: FixtureJson): Promise<Board> {
  const editor = new Editor(fileSource())
  await editor.ready()
  for (const b of f.blocks.filter(b => b.pos[1] === 1)) {
    const open = b.block.indexOf('[')
    editor.edit(TOOL_OF[open < 0 ? b.block : b.block.slice(0, open)], ...b.pos)
  }
  const board = editor.board
  editor.dispose()
  return board
}

/** region の全マスの文字列 (何も無いマスは air) */
function regionOf(board: Board, f: FixtureJson): Map<string, string> {
  const out = new Map<string, string>()
  const [a, b] = [f.region.from, f.region.to]
  for (let y = a[1]; y <= b[1]; y++) {
    for (let z = a[2]; z <= b[2]; z++) {
      for (let x = a[0]; x <= b[0]; x++) out.set(cellKey(x, y, z), board.blocks.get(cellKey(x, y, z)) ?? 'air')
    }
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

const started = async (player: Player, design: Board) => {
  expect(await player.start(design)).toBe(true)
  return player
}

describe('再生器 (player.ts)', () => {
  for (const name of ['lever-wire-lamp', 'lamp-off-delay']) {
    it(`${name} を回すと毎 tick expect と一致し、tick (gameTime) が fixture の t と同じ`, async () => {
      const f = readFixture(name)
      const design = await designOf(f)
      const player = await started(new Player({ engine: async () => engine }), design)
      const expected = regionOf(design, f)
      for (let t = 0; t <= f.ticks; t++) {
        // 初めの盤面は tick −1。t = 0 では進めず、tick 0 の入力だけを入れる (19 §4.1)
        if (t > 0) player.step()
        for (const i of f.inputs.filter(i => i.tick === t)) {
          expect(i.action).toBe('use')
          player.use(...i.pos)
        }
        for (const e of f.expect.filter(e => e.tick === t)) {
          for (const c of e.changes) expected.set(cellKey(...c.pos), c.block)
        }
        const s = player.getSnapshot()
        expect(s.tick, `t=${t}`).toBe(t)
        expect(s.status, `t=${t}`).toBe(0)
        expect(regionOf(s.board as Board, f), `t=${t}`).toEqual(expected)
      }
      // 入力は {tick, 座標} で記録する
      expect(player.getSnapshot().inputs).toEqual(f.inputs.map(i => ({ tick: i.tick, pos: i.pos })))
      player.stop()
    })
  }

  it('準備の前に押した開始は、準備を待ってから始まる', async () => {
    let resolve!: (e: Engine) => void
    const editor = new Editor(fileSource(new Promise<Engine>(ok => (resolve = ok))))
    const player = new Player({ engine: () => editor.ready() })
    const starting = player.start(editor.board)
    expect(player.getSnapshot().phase).toBe('starting')
    expect(player.getSnapshot().tick).toBeNull()
    resolve(await loadEngineFromFiles())
    expect(await starting).toBe(true)
    expect(player.getSnapshot().phase).toBe('paused')
    expect(player.getSnapshot().tick).toBe(0)
    player.stop()
    editor.dispose()
  })

  it('準備を待つ間に編集に戻ったら、始めない', async () => {
    let resolve!: (e: Engine) => void
    const player = new Player({ engine: () => new Promise<Engine>(ok => (resolve = ok)) })
    const starting = player.start(createBoard())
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
    expect(opened).not.toBe(design)
    expect(opened.blocks).not.toBe(design.blocks)
    expect([...opened.blocks].sort()).toEqual([...design.blocks].sort())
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
    expect([...(player.getSnapshot().board as Board).blocks].sort()).toEqual([...design.blocks].sort())
    expect(createWorld).toHaveBeenCalledTimes(2)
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

  it('状態表で引けない名前があれば、一覧を出して始めない', async () => {
    const design = createBoard()
    const blocks = new Map(design.blocks)
    blocks.set(cellKey(1, 1, 1), 'glass')
    blocks.set(cellKey(2, 1, 1), 'redstone_lamp[lit=maybe]')
    blocks.set(cellKey(3, 1, 1), 'glass')
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    const player = new Player({ engine: async () => engine })
    expect(await player.start({ bounds: design.bounds, blocks })).toBe(false)
    expect(player.getSnapshot().phase).toBe('idle')
    expect(player.getSnapshot().message).toContain('glass, redstone_lamp[lit=maybe]')
    expect(createWorld).not.toHaveBeenCalled()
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

  it('裏のタブで timer が間引かれても追い付かない (1 回に 1 tick)', async () => {
    const timers = manualTimers()
    const player = await started(new Player({ engine: async () => engine, timers }), createBoard())
    player.play()
    player.play()
    expect(timers.active.size).toBe(1)
    timers.fire()
    expect(player.getSnapshot().tick).toBe(1)
    timers.fire()
    expect(player.getSnapshot().tick).toBe(2)
    player.stop()
    expect(timers.active.size).toBe(0)
  })

  it('step が投げたら止める (trap: 動かす世界を捨てて知らせる)', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_step: (h: number, n: number) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_step(h, n)
      },
    }))
    const onTrap = vi.fn()
    const player = await started(new Player({ engine: async () => broken, onTrap }), createBoard())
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

  it('エンジンの状態コードが立ったら、名前を出して連続を止める', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_step: (h: number, n: number) => real.rse_step(h, n) | extra }))
    const player = await started(new Player({ engine: async () => odd }), createBoard())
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

  it('捨てた後の操作: 再生器は何もせず、捨てた世界は HANDLE で断る', async () => {
    const player = await started(new Player({ engine: async () => engine }), createBoard())
    const world = player.world as RustWorld
    player.stop()
    player.step()
    player.play()
    player.use(0, 1, 0)
    expect(player.playing).toBe(false)
    expect(player.getSnapshot()).toMatchObject({ phase: 'idle', tick: null, inputs: [] })
    for (const op of [() => world.step(), () => world.use(0, 1, 0), () => world.changes(), () => world.gameTime()]) {
      let status = 0
      try {
        op()
      } catch (e) {
        if (e instanceof EngineError) status = e.status
      }
      expect(status).toBe(ABI_STATUS.HANDLE)
    }
  })

  it('押せる物: 全部の状態で Lever は target・Wire は pass・Lamp と石は block。押せる名前は素通りの一覧と重ならない', () => {
    const states = engine.states
    const role = pickRoleOf(states)
    const BY_BEHAVIOR: Record<string, string> = { Lever: 'target', Wire: 'pass', Lamp: 'block', Inert: 'block' }
    const targets = new Set<string>()
    for (let id = 0; id < states.size; id++) {
      const block = states.block(id)
      if (block.name === 'air') continue   // 空のマスでは pickRole を呼ばない
      expect(Object.hasOwn(BY_BEHAVIOR, block.behavior), block.behavior).toBe(true)
      expect(role(states.name(id)), states.name(id)).toBe(BY_BEHAVIOR[block.behavior])
      if (role(states.name(id)) === 'target') targets.add(block.name)
    }
    expect([...targets]).toEqual(['lever'])
    expect([...targets].filter(n => PICK_PASS_THROUGH.has(n))).toEqual([])
    // ダストの use (十字 ⇔ 点) はわざと外す
    expect(role('redstone_wire[east=none,north=none,power=0,south=none,west=none]')).toBe('pass')
  })

  it('preloadNames は状態表の blocks (air を除く) と同じ', () => {
    const names = engine.states.blocks.map(b => b.name).filter(n => n !== 'air')
    expect([...PRELOAD_NAMES].sort()).toEqual(names.sort())
  })
})
