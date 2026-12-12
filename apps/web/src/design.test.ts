import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, EngineStoppedError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import { applyChanges, cellKey, createBoard, type Board, type CellChange } from '@redstone-engine/board'
import { readChanges } from './bridge'
import { requestOf } from '../../../packages/engine-js/test/fixture'
import { ChangesUnreadError, MAX_CHANGES, MAX_MOVES, UnknownStatesError, applyMove, buildWorld, diffBoards, differsLabel, moveLabel, type Design, type Move } from './design'

/**
 * 設計図 (design.ts) の試験。エンジンは本物の wasm。`buildWorld` を直に呼び、「同じ手を、別の世界へ 1 手ずつ直に入れた物」と比べる
 * (直に入れる側は design.ts を通さない)。窓口にマスを読む口は無く (予約の一覧と要約の口は版 3 にある)、世界どうしは、
 * 毎 tick の変化の列で比べる。
 */

const WASM = readFileSync(new URL('rse_wasm.wasm', GENERATED_DIR))
const STATES = readFileSync(new URL('states.json', GENERATED_DIR), 'utf-8')

type P3 = [number, number, number]

let engine: Engine
beforeAll(async () => {
  engine = await loadEngineFromFiles()
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** 本物の wasm の書き出しの一部を差し替えた Engine (trap と状態コードを起こす試験用) */
function patchedEngine(patch: (real: RseExports) => Partial<RseExports>): Engine {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM), {}).exports as unknown as RseExports
  return Engine.fromExports({ ...real, ...patch(real) } as unknown as WebAssembly.Exports, STATES)
}

const DUST = 'redstone_wire[east=none,north=none,power=0,south=none,west=none]'
const LAMP = 'redstone_lamp[lit=false]'
const LEVER = 'lever[face=floor,facing=north,powered=false]'
const LEVER_ON = 'lever[face=floor,facing=north,powered=true]'
const REPEATER = (facing: string, delay = 1, powered = false) => `repeater[delay=${delay},facing=${facing},locked=false,powered=${powered}]`
const place = (x: number, z: number, state: string, y = 1): Move => ({ kind: 'place', pos: [x, y, z], state })
const use = (x: number, z: number): Move => ({ kind: 'use', pos: [x, 1, z] })
const brk = (x: number, z: number): Move => ({ kind: 'break', pos: [x, 1, z] })

/** 床を読んだ新しい世界と、その盤面 (design.ts を通さない) */
function floored(e: Engine = engine): { world: RustWorld; board: Board } {
  const world = e.createWorld()
  const stone = e.states.id('stone') as number
  const cells = [...createBoard().blocks.keys()].map(k => k.split(',').map(Number) as P3).map(([x, y, z]) => ({ x, y, z, state: stone }))
  expect(world.load(cells, 'settled')).toBe(0)
  return { world, board: applyChanges({ bounds: createBoard().bounds, blocks: new Map() }, readChanges(world, e.states)) }
}

/** 手を 1 つ、世界へ直に入れる (design.ts を通さない)。変化の列を返す */
function direct(world: RustWorld, m: Move, e: Engine = engine): CellChange[] {
  if (m.kind === 'place') expect(world.place(...m.pos, e.states.id(m.state) as number)).toBe(0)
  else if (m.kind === 'use') expect(world.use(...m.pos)).toBe(0)
  else expect(world.breakBlock(...m.pos)).toBe(0)
  return readChanges(world, e.states)
}

/** 手を 1 手ずつ直に入れた世界と、その設計図 (盤面は変化の列だけで作る。通った手だけを列に入れる) */
function directDesign(moves: readonly Move[]): { world: RustWorld; design: Design } {
  const { world, board: floor } = floored()
  let board = floor
  const passed: Move[] = []
  for (const m of moves) {
    const changes = direct(world, m)
    if (changes.length === 0) continue
    passed.push(m)
    board = applyChanges(board, changes)
  }
  return { world, design: { board, moves: passed } }
}

/** 2 つの世界を `ticks` 回進め、毎 tick の変化の列が同じことを見る。変化のあった tick の一覧を返す */
function expectSameTicks(a: RustWorld, b: RustWorld, ticks: number, what: string): number[] {
  const active: number[] = []
  for (let t = 1; t <= ticks; t++) {
    expect(a.step(1), `${what} t=${t}`).toBe(0)
    const ca = readChanges(a, engine.states)
    expect(b.step(1), `${what} t=${t}`).toBe(0)
    expect(readChanges(b, engine.states), `${what} t=${t}`).toEqual(ca)
    if (ca.length > 0) active.push(t)
  }
  return active
}

/** 進めて、`pos` のマスが `state` になった最初の tick (ならなければ −1) */
function firstTick(world: RustWorld, start: Board, pos: P3, state: string, ticks: number): number {
  let board = start
  for (let t = 1; t <= ticks; t++) {
    world.step(1)
    board = applyChanges(board, readChanges(world, engine.states))
    if (board.blocks.get(cellKey(...pos)) === state) return t
  }
  return -1
}

/** 試験の中だけの乱数 (線形合同)。種は固定 */
function lcg(seed: number): (n: number) => number {
  let s = seed
  return n => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor((s / 2 ** 32) * n)
  }
}

const FACINGS = ['north', 'south', 'west', 'east']
/** 乱数の手 1 つ (壊す 2/8・使う 3/8・置く 3/8)。使うのは、どのマスにも (レバー・ボタン・リピーターに当たれば効く) */
function randomMove(below: (n: number) => number, size: number, corner = 0): Move {
  const [x, z] = [corner + below(size), corner + below(size)]
  const r = below(8)
  if (r < 2) return brk(x, z)
  if (r < 5) return use(x, z)
  const f = FACINGS[below(4)]
  const k = below(14)
  const state = k < 5 ? DUST : k < 6 ? LAMP : k < 8 ? `lever[face=floor,facing=${f},powered=false]`
    : k < 9 ? `stone_button[face=floor,facing=${f},powered=false]` : k < 11 ? 'stone' : REPEATER(f)
  return place(x, z, state)
}

describe('設計図 (design.ts)', () => {
  // D1 (完了条件の 1 行目)
  it('buildWorld: レバーを使う手のある列で、1 手ずつ直に入れた世界と、入れ直した盤面も、その後の毎 tick の変化も同じ', () => {
    // レバー → ダスト → リピーター (置いてから 1 回使って遅延 2) → ダスト → ランプ。最後にレバーを入れる
    const moves = [place(0, 0, LEVER), place(1, 0, DUST), place(2, 0, REPEATER('west')), use(2, 0), place(3, 0, DUST), place(4, 0, LAMP), use(0, 0)]
    const { world, design } = directDesign(moves)
    expect(design.moves).toEqual(moves)
    expect(design.board.blocks.get(cellKey(0, 1, 0))).toBe(LEVER_ON)
    expect(design.board.blocks.get(cellKey(1, 1, 0))).toContain('power=15')
    // 置いただけ・入力を入れただけでは、リピーターは点かない (予約が溜まるだけ)。時計は進まない
    expect(design.board.blocks.get(cellKey(2, 1, 0))).toBe(REPEATER('west', 2))

    const built = buildWorld(engine, design)
    expect(built.differs).toEqual([])
    expect(built.status).toBe(0)
    expect([...built.board.blocks].sort()).toEqual([...design.board.blocks].sort())
    expect(built.world.gameTime()).toBe(0)
    // 遅延 2 のリピーターは 4 gt 後に点き、同じ tick に先のダストとランプまで届く。ほかの tick は静か
    expect(expectSameTicks(world, built.world, 16, 'D1')).toEqual([4])
    world.dispose()
    built.world.dispose()
  })

  // D2 (placement.rs の R2 と同じ 2 通り)
  it('盤面の文字列だけでは世界は決まらない: 「レバーを入れてからリピーター」と「リピーターを置いてからレバー」は、盤面が 1 字も違わず、点く tick が 1 と 2', () => {
    const lever = [place(0, 0, LEVER), use(0, 0)]
    const repeater = [place(1, 0, REPEATER('west'))]
    const a: Design = directDesign([...lever, ...repeater]).design
    const b: Design = directDesign([...repeater, ...lever]).design
    expect([...a.board.blocks].sort()).toEqual([...b.board.blocks].sort())
    const lit: number[] = []
    for (const design of [a, b]) {
      const built = buildWorld(engine, design)
      expect(built.differs).toEqual([])
      lit.push(firstTick(built.world, built.board, [1, 1, 0], REPEATER('west', 1, true), 8))
      built.world.dispose()
    }
    // 置いた後のフックの予約は 1 gt (V07 §4.13 の手順 4)。後から入力が入った時は delay × 2 gt (V07 §4.7)
    expect(lit).toEqual([1, 2])
  })

  // D3 (placement.rs の R3 と同じ 2 通り)
  it('置く順で盤面が割れる 4 マス: 同じマスに同じブロックでも、順でランプの点灯が違う。buildWorld は、列の順のとおりの盤面を作る', () => {
    const on = [place(0, 0, LEVER), use(0, 0), place(1, 0, DUST), place(2, 0, LAMP), place(1, 1, LEVER), use(1, 1)]
    const off = [place(2, 0, LAMP), place(1, 1, LEVER), use(1, 1), place(1, 0, DUST), place(0, 0, LEVER), use(0, 0)]
    const lamps: (string | undefined)[] = []
    for (const moves of [on, off]) {
      const { world, design } = directDesign(moves)
      const built = buildWorld(engine, design)
      expect(built.differs).toEqual([])
      lamps.push(built.board.blocks.get(cellKey(2, 1, 0)))
      // どちらも、そのまま 8 tick 変わらない (予約が無い)
      expect(expectSameTicks(world, built.world, 8, 'D3')).toEqual([])
      world.dispose()
      built.world.dispose()
    }
    expect(lamps).toEqual(['redstone_lamp[lit=true]', 'redstone_lamp[lit=false]'])
    // 列の順を取り違えると、設計図との比べに出る
    const { design } = directDesign(on)
    const swapped = buildWorld(engine, { board: design.board, moves: off })
    expect(swapped.differs).toEqual([{ x: 2, y: 1, z: 0, design: 'redstone_lamp[lit=true]', built: 'redstone_lamp[lit=false]' }])
    swapped.world.dispose()
  })

  // D4
  it('設計図との比べ: 1 マスでも違えば、そのマスだけが出る (字が違う・設計図にだけある・入れ直した盤面にだけある・床)。投げずに世界を返す', () => {
    const { design } = directDesign([place(3, 3, DUST), place(5, 5, LAMP)])
    const altered = (edit: (blocks: Map<string, string>) => void): Design => {
      const blocks = new Map(design.board.blocks)
      edit(blocks)
      return { board: { bounds: design.board.bounds, blocks }, moves: design.moves }
    }
    const dust = design.board.blocks.get(cellKey(3, 1, 3)) as string
    const cases: [Design, ReturnType<typeof diffBoards>][] = [
      [altered(b => b.set(cellKey(5, 1, 5), 'redstone_lamp[lit=true]')), [{ x: 5, y: 1, z: 5, design: 'redstone_lamp[lit=true]', built: LAMP }]],
      [altered(b => b.set(cellKey(9, 1, 9), 'stone')), [{ x: 9, y: 1, z: 9, design: 'stone', built: null }]],
      [altered(b => b.delete(cellKey(3, 1, 3))), [{ x: 3, y: 1, z: 3, design: null, built: dust }]],
      [altered(b => b.delete(cellKey(0, 0, 0))), [{ x: 0, y: 0, z: 0, design: null, built: 'stone' }]],
      [altered(b => (b.delete(cellKey(3, 1, 3)), b.set(cellKey(2, 1, 0), 'stone'))), [
        { x: 2, y: 1, z: 0, design: 'stone', built: null }, { x: 3, y: 1, z: 3, design: null, built: dust },
      ]],
      // 並びは y・z・x の順 (書いた順でも x の順でもない)
      [altered(b => (b.set(cellKey(9, 1, 9), 'stone'), b.set(cellKey(12, 1, 2), 'stone'), b.set(cellKey(4, 1, 2), 'stone'), b.delete(cellKey(15, 0, 15)))), [
        { x: 15, y: 0, z: 15, design: null, built: 'stone' }, { x: 4, y: 1, z: 2, design: 'stone', built: null },
        { x: 12, y: 1, z: 2, design: 'stone', built: null }, { x: 9, y: 1, z: 9, design: 'stone', built: null },
      ]],
    ]
    for (const [d, differs] of cases) {
      const built = buildWorld(engine, d)
      expect(built.differs).toEqual(differs)
      expect(built.world.disposed).toBe(false)
      built.world.dispose()
    }
    expect(differsLabel(cases[4][1])).toBe('設計図と 2 マス違った (最初は (2, 1, 0))')
    const same = buildWorld(engine, design)
    expect(same.differs).toEqual([])
    same.world.dispose()
  })

  // D5
  it('世界を作る前に断る: 引けない名前の place (重ねずに全部集める)・設計図の盤面の鍵の崩れと範囲の外', () => {
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    const moves = [place(1, 1, DUST), place(2, 1, 'glass'), place(3, 1, 'redstone_lamp[lit=maybe]'), brk(2, 1), place(4, 1, 'glass')]
    let thrown: unknown
    try {
      buildWorld(engine, { board: createBoard(), moves })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(UnknownStatesError)
    expect((thrown as UnknownStatesError).unknown).toEqual(['glass', 'redstone_lamp[lit=maybe]'])
    expect((thrown as Error).message).toBe('状態表に無いブロックがある: glass, redstone_lamp[lit=maybe]')
    for (const [key, why] of [['1,1', '形でない'], ['99,1,0', '範囲の外']] as const) {
      const blocks = new Map(createBoard().blocks).set(key, 'stone')
      expect(() => buildWorld(engine, { board: { bounds: createBoard().bounds, blocks }, moves: [] }), key).toThrow(RangeError)
      expect(() => buildWorld(engine, { board: { bounds: createBoard().bounds, blocks }, moves: [] }), key).toThrow(why)
    }
    expect(createWorld).not.toHaveBeenCalled()
  })

  // D6
  it('途中で投げたら (trap・窓口の状態コード)、作った世界を捨ててから投げ直す。状態コードは、床の読み込みと全部の手の OR', () => {
    const design = directDesign([place(1, 1, DUST), place(2, 1, LAMP), place(3, 1, 'stone')]).design
    for (const kind of ['trap', 'error'] as const) {
      let n = 0
      const broken = patchedEngine(real => ({
        rse_input: (...args: Parameters<RseExports['rse_input']>) => {
          if (++n === 2) {
            if (kind === 'trap') throw new WebAssembly.RuntimeError('unreachable')
            return ABI_STATUS.ARGUMENT
          }
          return real.rse_input(...args)
        },
      }))
      const made: RustWorld[] = []
      const createWorld = broken.createWorld.bind(broken)
      vi.spyOn(broken, 'createWorld').mockImplementation(() => {
        made.push(createWorld())
        return made[made.length - 1]
      })
      expect(() => buildWorld(broken, design), kind).toThrow(kind === 'trap' ? EngineStoppedError : EngineError)
      expect(made).toHaveLength(1)
      expect(made[0].disposed, kind).toBe(true)
    }
    let m = 0
    const odd = patchedEngine(real => ({
      rse_load: (...args: Parameters<RseExports['rse_load']>) => real.rse_load(...args) | ENGINE_STATUS.TICK_CARRYOVER,
      rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | (++m === 3 ? ENGINE_STATUS.CHAIN_LIMIT : 0),
    }))
    const built = buildWorld(odd, design)
    expect(built.status).toBe(ENGINE_STATUS.TICK_CARRYOVER | ENGINE_STATUS.CHAIN_LIMIT)
    expect(built.differs).toEqual([])
    built.world.dispose()
  })

  it('applyMove: 引けない名前と、入力が投げた時は、そのまま投げる (入っていない)。入力が戻った後の、変化を読む所が投げた時だけ ChangesUnreadError', () => {
    const { world } = floored()
    expect(() => applyMove(world, engine.states, place(1, 1, 'glass'))).toThrow(UnknownStatesError)
    // 入っていない: 同じマスへ、次の手が置ける
    expect(applyMove(world, engine.states, place(1, 1, LAMP)).changes).toEqual([{ x: 1, y: 1, z: 1, state: LAMP }])
    // 断られた手は、変化の列が空
    expect(applyMove(world, engine.states, place(1, 1, DUST))).toEqual({ status: 0, changes: [] })
    expect(applyMove(world, engine.states, brk(9, 9))).toEqual({ status: 0, changes: [] })
    expect(applyMove(world, engine.states, use(1, 1))).toEqual({ status: 0, changes: [] })
    world.dispose()

    let fault: 'none' | 'input' | 'read' | 'trap' = 'none'
    const odd = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => (fault === 'input' ? ABI_STATUS.ARGUMENT : real.rse_input(...args)),
      rse_changes: (h, lenOut) => {
        if (fault === 'trap') throw new WebAssembly.RuntimeError('unreachable')
        return fault === 'read' ? 0 : real.rse_changes(h, lenOut)
      },
    }))
    const w = floored(odd).world
    fault = 'input'
    expect(() => applyMove(w, odd.states, place(2, 2, LAMP))).toThrow(EngineError)
    fault = 'read'
    let thrown: unknown
    try {
      applyMove(w, odd.states, place(2, 2, LAMP))
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(ChangesUnreadError)
    expect((thrown as Error).message).toContain('入力の後の変化を読めなかった')
    expect((thrown as Error).cause).toBeInstanceOf(EngineError)
    // その手は入っていた (読めなかっただけ): 変化の列に、まだ残っている
    fault = 'none'
    expect(readChanges(w, odd.states)).toEqual([{ x: 2, y: 1, z: 2, state: LAMP }])
    // trap は、どこで起きてもそのまま (その Engine はもう使えない)
    fault = 'trap'
    expect(() => applyMove(w, odd.states, place(3, 3, LAMP))).toThrow(EngineStoppedError)
  })

  // D7
  it('乱数の手 (壊す・置く・どのマスにも使う) 300 本: 通った手を入れ直した世界は、1 手ずつ入れた元の世界 (断られた手も入った) と、盤面も、その後の 64 tick の毎 tick の変化も同じ', { timeout: 60_000 }, () => {
    const below = lcg(0x48)
    const count = { moves: 0, uses: 0, refused: 0, active: 0, powered: 0 }
    for (let round = 0; round < 300; round++) {
      const corner = round % 3 === 2 ? 11 : 0
      const tried = Array.from({ length: 40 }, () => randomMove(below, 5, corner))
      const { world, design } = directDesign(tried)
      count.moves += design.moves.length
      count.uses += design.moves.filter(m => m.kind === 'use').length
      count.refused += tried.length - design.moves.length
      if ([...design.board.blocks.values()].some(s => /powered=true|lit=true/.test(s))) count.powered++
      const built = buildWorld(engine, design)
      const what = `${round} 本目 (${design.moves.map(moveLabel).join(' / ')})`
      expect(built.differs, what).toEqual([])
      expect(built.status, what).toBe(0)
      if (expectSameTicks(world, built.world, 64, what).length > 0) count.active++
      world.dispose()
      built.world.dispose()
    }
    // 乱数が素通りしていない: 使う手・断られた手・給電中の盤面・開始の後に動く盤面 (予約を持って終わった)
    expect(count.moves).toBeGreaterThan(4000)
    expect(count.uses).toBeGreaterThan(400)
    expect(count.refused).toBeGreaterThan(5000)
    expect(count.powered).toBeGreaterThan(80)
    expect(count.active).toBeGreaterThan(30)
  })

  // D8。時間は測って出すだけで、合否にしない (CI の機械で揺れる)。合否は、入れ直した盤面と、その後の 64 tick。
  // 3 列は 20,000 手 (手の数の上限) まで伸ばしても、変化したマスの和が上限に届かない (#71)。RB の列は、編集で作れる畳まれない列
  // (ダスト 254 + 入力がダストの隅のリピーターの盤面の真ん中で RB を置いて壊す) を、和の上限まで入れる
  it('2,000 手の列 3 通り (乱数・ダストで全部埋めて全部消す・ダスト 256 マスの真ん中を壊して置く) と、和の上限まで入れた RB の列を入れ直して、盤面とその後の 64 tick が同じ。3 列は 20,000 手で和が上限に届かない', { timeout: 120_000 }, () => {
    const N = 2000
    const below = lcg(0x2000)
    const fill: Move[] = []
    for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) fill.push(place(x, z, DUST))
    const clear = fill.map(m => brk(m.pos[0], m.pos[2]))
    const columns: [string, () => Move][] = [
      ['乱数 (壊す・置く・使う)', () => randomMove(below, 16)],
      ['ダストで全部埋めて全部消す', (() => {
        let i = 0
        return () => [...fill, ...clear][i++ % 512]
      })()],
      ['ダスト 256 マスの真ん中を壊して置く', (() => {
        let i = 0
        return () => (i < 256 ? fill[i++] : i++ % 2 === 0 ? brk(8, 8) : place(8, 8, DUST))
      })()],
    ]
    const lines: string[] = []
    for (const [name, next] of columns) {
      const { world, board: floor } = floored()
      let board = floor
      const moves: Move[] = []
      let total = 0
      const t0 = performance.now()
      while (moves.length < N) {
        const m = next()
        const changes = direct(world, m)
        if (changes.length === 0) continue
        moves.push(m)
        total += changes.length
        board = applyChanges(board, changes)
      }
      const edited = performance.now() - t0
      const design: Design = { board, moves }
      const times: number[] = []
      for (let i = 0; i < 9; i++) {
        const t = performance.now()
        const b = buildWorld(engine, design)
        times.push(performance.now() - t)
        expect(b.differs, name).toEqual([])
        b.world.dispose()
      }
      times.sort((a, b) => a - b)
      const built = buildWorld(engine, design)
      expectSameTicks(world, built.world, 64, name)
      built.world.dispose()
      // 20,000 手まで伸ばしても、変化したマスの和は上限に届かない (手の数の上限が先に効く)
      let moved = moves.length
      for (let i = 0; i < 20 * MAX_MOVES && moved < MAX_MOVES; i++) {
        const changes = direct(world, next())
        if (changes.length === 0) continue
        moved++
        total += changes.length
      }
      expect(moved, name).toBe(MAX_MOVES)
      expect(total, name).toBeLessThan(MAX_CHANGES)
      world.dispose()
      const ms = (v: number) => v.toFixed(1)
      lines.push(`${name}: ${N} 手の入れ直し 中央 ${ms(times[4])} ms (最小 ${ms(times[0])}・最大 ${ms(times[8])})。編集の間のエンジンの時間 ${ms(edited)} ms。${MAX_MOVES} 手の変化したマスの和 ${total}`)
    }
    // RB の列: 畳まれない形で、変化したマスの和の上限まで
    {
      const { world, board: floor } = floored()
      let board = floor
      const moves: Move[] = []
      let total = 0
      const enter = (m: Move) => {
        const changes = direct(world, m)
        expect(changes.length, moveLabel(m)).toBeGreaterThan(0)
        moves.push(m)
        total += changes.length
        board = applyChanges(board, changes)
      }
      for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) if (!(x === 8 && z === 8) && !(x === 0 && z === 0)) enter(place(x, z, DUST))
      enter(place(0, 0, REPEATER('east')))
      const t0 = performance.now()
      for (let i = 0; i < 2_000 && total < MAX_CHANGES; i++) enter(i % 2 === 0 ? place(8, 8, 'redstone_block') : brk(8, 8))
      const edited = performance.now() - t0
      expect(total).toBeGreaterThanOrEqual(MAX_CHANGES)
      const design: Design = { board, moves }
      const times: number[] = []
      for (let i = 0; i < 3; i++) {
        const t = performance.now()
        const b = buildWorld(engine, design)
        times.push(performance.now() - t)
        expect(b.differs).toEqual([])
        expect(b.changeCounts.reduce((a, c) => a + c, 0)).toBe(total)
        b.world.dispose()
      }
      times.sort((a, b) => a - b)
      const built = buildWorld(engine, design)
      expectSameTicks(world, built.world, 64, 'RB の列')
      world.dispose()
      built.world.dispose()
      const ms = (v: number) => v.toFixed(1)
      lines.push(`RB の列 (ダスト 254 + 隅のリピーター。${moves.length} 手・和 ${total}): 入れ直し 中央 ${ms(times[1])} ms (最小 ${ms(times[0])}・最大 ${ms(times[2])})。編集の間のエンジンの時間 ${ms(edited)} ms`)
    }
    // 数は PR の本文に書く (`npm test -- --reporter=default apps/web/src/design.test.ts` で出る)
    console.log(`[design.test D8] ${lines.join('\n[design.test D8] ')}`)
    expect(MAX_MOVES).toBe(20_000)
    expect(MAX_CHANGES).toBe(100_000)
  })

  // D9・D10
  it('要約の比べ: 設計図の要約が入れ直した世界と同じなら summaryDiffers は偽。盤面が同じで要約だけ違う列 (リピーターの入力側に RB を置いて消した列から、RB を置く手を抜く) は真で、盤面の differs は空で、投げずに世界を返す。要約が null か無ければ比べない。手ごとの変化の数を返す', () => {
    const moves = [place(5, 5, REPEATER('west')), place(4, 5, 'redstone_block'), brk(4, 5)]
    const { world, design } = directDesign(moves)
    // 手ごとの変化の数を、別の世界へ 1 手ずつ直に入れて数える
    const { world: counting } = floored()
    const counts = design.moves.map(m => direct(counting, m).length)
    counting.dispose()
    const summary = world.stateSummary()
    world.dispose()
    const same = buildWorld(engine, { ...design, summary })
    expect(same.summaryDiffers).toBe(false)
    expect(same.summary).toBe(summary)
    expect(same.changeCounts).toEqual(counts)
    same.world.dispose()
    // RB を置く手を抜く: 盤面は同じ (リピーターだけ) だが、予約が無く、予約順のカウンターも違う
    const missing: Design = { board: design.board, moves: [moves[0], moves[2]], summary }
    const diff = buildWorld(engine, missing)
    expect(diff.differs).toEqual([])
    expect(diff.summaryDiffers).toBe(true)
    expect(diff.summary).not.toBe(summary)
    expect(diff.world.disposed).toBe(false)
    expect(diff.world.step(1)).toBe(0)
    diff.world.dispose()
    for (const quiet of [{ ...missing, summary: null }, { board: missing.board, moves: missing.moves }]) {
      const b = buildWorld(engine, quiet)
      expect(b.summaryDiffers).toBe(false)
      b.world.dispose()
    }
  })
})

/** conformance/fixtures の fixture のうち、この試験が読む欄 */
interface HandFixture {
  name: string
  ticks: number
  region: { from: P3; to: P3 }
  blocks: { pos: P3; block: string }[]
  inputs: { tick: number; pos: P3; action: 'place' | 'break' | 'use'; block?: string }[]
  expect: { tick: number; changes: { pos: P3; block: string }[] }[]
}

const FIXTURE_DIR = new URL('../../../conformance/fixtures/', import.meta.url)
const readHand = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURE_DIR), 'utf-8')) as HandFixture
/** redstone-sim の 26.3 のオラクルで撮った「同じ境界に手で組む」回路 (hand-*。conformance/fixtures/SOURCES.md) の名前 */
const HANDS = readdirSync(FIXTURE_DIR)
  .filter(n => n.startsWith('hand-') && n.endsWith('.json'))
  .map(n => n.slice(0, -'.json'.length))
  .sort()

/**
 * hand-* のうち、入力が全部 tick 0 の 6 本 (#70)。編集の世界 (同じ境界に手を順に入れた世界) は、この 6 本の tick 0 と同じ手で作れる。
 * 外す 5 本 (hand-lamp-off-first-wins・hand-place-order-a・hand-place-order-b・hand-break-restore・hand-look-sneak) は、入力が
 * tick 0 のほかにもある。`buildWorld` が入れるのは同じ境界 (tick 0) の手だけで、動き出した後の入力は編集の世界の外である。
 * #45 の PR 14 も、この 6 本を道具で組んで比べる
 */
const HAND_TICK0 = [
  'hand-block-then-repeater',
  'hand-break-lamp-source',
  'hand-order-lamp-first',
  'hand-order-repeater-first',
  'hand-repeater-ring',
  'hand-repeater-then-block',
]

/** 状態の文字列の値 (並びは文字列のまま) */
const propsOf = (state: string) =>
  new Map((/\[(.*)\]$/.exec(state)?.[1] ?? '').split(',').filter(kv => kv !== '').map(kv => kv.split('=') as [string, string]))

/**
 * fixture の入力を、同じ順で手の列に写す。place の block は 26.3 で置いた直後の記録 (答え) なので、engine-js の実行器と同じ
 * `requestOf` で、名前と face・facing だけを残し、残りを既定の値で埋めた全部の値の字にして渡す (design.ts の `Move` の注)
 */
function movesOf(f: HandFixture): Move[] {
  return f.inputs.map(i =>
    i.action === 'place' ? { kind: 'place', pos: i.pos, state: engine.states.name(requestOf(engine.resolve(i.block!), engine)) } : { kind: i.action, pos: i.pos },
  )
}

/** 期待の盤面 (region の全マス。初めの盤面に、tick t までの expect を当てる) を t ごとに作る */
function expectedBoards(f: HandFixture): Map<string, string>[] {
  const air = engine.states.name(0)
  const want = new Map<string, string>()
  const [a, b] = [f.region.from, f.region.to]
  for (let x = a[0]; x <= b[0]; x++) for (let y = a[1]; y <= b[1]; y++) for (let z = a[2]; z <= b[2]; z++) want.set(cellKey(x, y, z), air)
  for (const { pos, block } of f.blocks) if (want.has(cellKey(...pos))) want.set(cellKey(...pos), block)
  const out: Map<string, string>[] = []
  for (let t = 0; t <= f.ticks; t++) {
    for (const e of f.expect.filter(e => e.tick === t)) for (const c of e.changes) want.set(cellKey(...c.pos), c.block)
    out.push(new Map(want))
  }
  return out
}

describe('26.3 の手で組む回路 (#70)', () => {
  // 入力が全部 tick 0 の hand-* は、名指しの 6 本だけ (足した時に、黙ってこの試験から外れない)
  it('hand-* のうち入力が全部 tick 0 の物は、名指しの 6 本と同じ。ほかの 5 本は tick 0 のほかにも入力がある', () => {
    expect(HANDS).toHaveLength(11)
    expect(HANDS.filter(n => readHand(n).inputs.every(i => i.tick === 0))).toEqual(HAND_TICK0)
  })

  // 手の列に写す place の字: requestOf で削った字は、既定の状態に、記録の face・facing だけを入れた物 (hand-* の place の全部)
  it('hand-* の place 71 手: requestOf で削った字は、既定の状態に記録の face・facing だけを入れた物', () => {
    const name = (record: string) => engine.states.name(requestOf(engine.resolve(record), engine))
    const kept = (record: string) => {
      const block = record.split('[')[0]
      const props = propsOf(engine.states.name(engine.resolve(block)))
      const from = propsOf(record)
      for (const key of ['face', 'facing']) if (from.has(key)) props.set(key, from.get(key)!)
      return props.size === 0 ? block : `${block}[${[...props].map(([k, v]) => `${k}=${v}`).join(',')}]`
    }
    const places = HANDS.flatMap(n => readHand(n).inputs.flatMap(i => (i.action === 'place' ? [i.block!] : [])))
    expect(places).toHaveLength(71)
    for (const record of places) expect(name(record), record).toBe(kept(record))
    // 名指しの例: 点いた値と接続は既定へ戻り、プレイヤーの操作で決まる face・facing だけが残る
    expect(name('redstone_wire[east=side,north=none,power=15,south=none,west=side]')).toBe(DUST)
    expect(name('redstone_lamp[lit=true]')).toBe(LAMP)
    expect(name('repeater[delay=3,facing=east,locked=true,powered=true]')).toBe(REPEATER('east'))
    expect(name('lever[face=ceiling,facing=north,powered=true]')).toBe('lever[face=ceiling,facing=north,powered=false]')
    expect(name('lever[face=wall,facing=south,powered=false]')).toBe('lever[face=wall,facing=south,powered=false]')
    expect(name('redstone_block')).toBe('redstone_block')
  })

  // 編集の世界の決め直し (#48) の、コミットできる 26.3 の合否。設計図の盤面は、床 (16 × 16) に、fixture の tick 0 の盤面の y=1 のマスを
  // 載せた物。buildWorld が手を入れ直した盤面がそれと 1 マスも違わず、その後は step のたびに変化の列で盤面を直し、region の全マスを
  // expect と比べる (時計は fixture の t と同じ。tick 0 は buildWorld の直後)。fixture の床は 7 × 7 だが、region の中は同じで、
  // 6 本とも region の端に素子が無いので外の床は効かない。設計図の盤面を settled で読む形に戻すと、6 本とも tick 0 は合い、予約が無いので
  // 後で割れる (t1〜t4。PR #76 の本文)
  for (const name of HAND_TICK0) {
    it(`${name}: 手の列にして buildWorld で入れ直すと、tick 0 の盤面が 26.3 と同じで、その後の毎 tick も region の全マスが expect と同じ`, () => {
      const f = readHand(name)
      const want = expectedBoards(f)
      const blocks = new Map(createBoard().blocks)
      for (const [key, block] of want[0]) if (key.split(',')[1] === '1' && block !== engine.states.name(0)) blocks.set(key, block)
      const built = buildWorld(engine, { board: { bounds: createBoard().bounds, blocks }, moves: movesOf(f) })
      expect(built.differs).toEqual([])
      expect(built.status).toBe(0)
      expect(built.world.gameTime()).toBe(0)
      let board = built.board
      const wrong: string[] = []
      for (let t = 0; t <= f.ticks; t++) {
        if (t > 0) {
          expect(built.world.step(1)).toBe(0)
          board = applyChanges(board, readChanges(built.world, engine.states))
        }
        for (const [key, block] of want[t]) {
          const got = board.blocks.get(key) ?? engine.states.name(0)
          if (got !== block) wrong.push(`t${t} (${key}): 期待 ${block} / 実際 ${got}`)
        }
      }
      built.world.dispose()
      expect(wrong).toEqual([])
    })
  }
})
