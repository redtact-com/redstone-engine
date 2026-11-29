import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import { FLOOR_STATE, PLACE_STATES, cellKey, isAllOff, type Board, type Tool } from '@redstone-engine/board'
import { cellKey as viewCellKey } from '@redstone-engine/view-3d'
import type { EngineSource } from './bridge'
import { Editor, type EditResult } from './editor'

/**
 * 編集の流れ (editor.ts) の試験。エンジンは本物の wasm (`loadEngineFromFiles`)。
 * 置く・消すが全部エンジンの入力を通り、設計図が返った変化の列だけで直ることを、fixture の初めの盤面の再現で見る。
 */

const FIXTURES = new URL('../../../conformance/fixtures/', import.meta.url)
const WASM = readFileSync(new URL('rse_wasm.wasm', GENERATED_DIR))
const STATES = readFileSync(new URL('states.json', GENERATED_DIR), 'utf-8')

interface FixtureJson {
  name: string
  region: { from: [number, number, number]; to: [number, number, number] }
  blocks: { pos: [number, number, number]; block: string }[]
}

const readFixture = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf-8')) as FixtureJson

/** fixture のブロックの名前 → 置く道具 */
const TOOL_OF: Record<string, Tool> = { lever: 'lever', stone_button: 'button', redstone_wire: 'dust', redstone_lamp: 'lamp' }

/** 入力の種類の番号 (engine-js の INPUT_KIND) */
const KIND_PLACE = 2

/** 何度読んでも同じ Engine を返し、reload で新しいインスタンスを読む出どころ */
function fileSource(first: Promise<Engine> = loadEngineFromFiles()): EngineSource & { reloads: number } {
  let current = first
  const source = {
    reloads: 0,
    get: () => current,
    reload: () => {
      source.reloads++
      current = loadEngineFromFiles()
      return current
    },
  }
  return source
}

/** 外から解く Promise */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((ok, ng) => {
    resolve = ok
    reject = ng
  })
  return { promise, resolve, reject }
}

/** 本物の wasm の書き出しの一部を差し替えた Engine (trap と状態コードを起こす試験用) */
function patchedEngine(patch: (real: RseExports) => Partial<RseExports>): Engine {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM), {}).exports as unknown as RseExports
  return Engine.fromExports({ ...real, ...patch(real) } as unknown as WebAssembly.Exports, STATES)
}

/** fixture の y=1 のブロックを、道具で置く (y=0 は床で、もう石がある) */
function placeFixture(editor: Editor, f: FixtureJson, reverse = false): void {
  const blocks = f.blocks.filter(b => b.pos[1] === 1)
  for (const b of reverse ? [...blocks].reverse() : blocks) {
    const name = b.block.slice(0, b.block.indexOf('[') < 0 ? undefined : b.block.indexOf('['))
    expect(editor.edit(TOOL_OF[name], ...b.pos), b.block).toBe('changed')
  }
}

/** region の全マスの文字列 (何も無いマスは air) */
function regionOf(board: Board, f: FixtureJson): Map<string, string> {
  const out = new Map<string, string>()
  const [a, b] = [f.region.from, f.region.to]
  for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
    for (let z = Math.min(a[2], b[2]); z <= Math.max(a[2], b[2]); z++) {
      for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
        out.set(cellKey(x, y, z), board.blocks.get(cellKey(x, y, z)) ?? 'air')
      }
    }
  }
  return out
}

/** fixture の初めの盤面の region (書いていないマスは air) */
function expectedRegion(f: FixtureJson): Map<string, string> {
  const out = regionOf({ bounds: { x: [0, 0], y: [0, 0], z: [0, 0] }, blocks: new Map() }, f)
  for (const b of f.blocks) if (out.has(cellKey(...b.pos))) out.set(cellKey(...b.pos), b.block)
  return out
}

const sorted = (board: Board) => [...board.blocks].sort()

afterEach(() => {
  vi.restoreAllMocks()
})

describe('編集の流れ (editor.ts)', () => {
  it('盤面 (床) は準備を待たずにある。準備の前の置く・消すは受けず、状態の行に出す', async () => {
    const wait = deferred<Engine>()
    const editor = new Editor(fileSource(wait.promise))
    const before = editor.board
    expect(editor.getSnapshot().engine).toBe('loading')
    expect(before.blocks.size).toBe(256)
    expect([...before.blocks.values()].every(s => s === FLOOR_STATE)).toBe(true)
    expect(editor.edit('dust', 3, 1, 3)).toBe('refused')
    expect(editor.edit('eraser', 3, 1, 3)).toBe('refused')
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot().message).toContain('準備の前')
    wait.resolve(await loadEngineFromFiles())
    await editor.ready()
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.edit('dust', 3, 1, 3)).toBe('changed')
    editor.dispose()
  })

  for (const name of ['lever-wire-lamp', 'lamp-off-delay', 'stone-button']) {
    it(`道具で置いた盤面が ${name} の初めの盤面を region の中で文字列まで再現する (並べる順を逆にしても)`, async () => {
      const f = readFixture(name)
      for (const reverse of [false, true]) {
        const editor = new Editor(fileSource())
        await editor.ready()
        placeFixture(editor, f, reverse)
        expect(regionOf(editor.board, f)).toEqual(expectedRegion(f))
        expect(isAllOff(editor.board)).toBe(true)
        editor.dispose()
      }
    })
  }

  it('置き換えは壊す → 置くの 2 件。同じブロックなら呼ばない。消しゴムは壊す', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const calls = () => [breakBlock.mock.calls.length, place.mock.calls.length]

    expect(editor.edit('dust', 5, 1, 5)).toBe('changed')
    expect(calls()).toEqual([0, 1])
    const dust = editor.board.blocks.get(cellKey(5, 1, 5))
    expect(dust?.startsWith('redstone_wire[')).toBe(true)

    // 同じブロック (形の違うダストも同じ) なら呼ばない。設計図も同じ参照
    const same = editor.board
    expect(editor.edit('dust', 5, 1, 5)).toBe('same')
    expect(calls()).toEqual([0, 1])
    expect(editor.board).toBe(same)

    // 違うブロックは壊す → 置く
    expect(editor.edit('lamp', 5, 1, 5)).toBe('changed')
    expect(calls()).toEqual([1, 2])
    expect(editor.board.blocks.get(cellKey(5, 1, 5))).toBe(PLACE_STATES.lamp)

    expect(editor.edit('eraser', 5, 1, 5)).toBe('changed')
    expect(calls()).toEqual([2, 2])
    expect(editor.board.blocks.has(cellKey(5, 1, 5))).toBe(false)
    expect(editor.edit('eraser', 5, 1, 5)).toBe('same')
    expect(calls()).toEqual([2, 2])
    editor.dispose()
  })

  it('隣のダストの形も、返った変化の列で直る (TS は形を書かない)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    editor.edit('dust', 8, 1, 8)
    const alone = editor.board.blocks.get(cellKey(8, 1, 8))
    editor.edit('dust', 9, 1, 8)
    // 置いたのは (9, 1, 8) だけだが、(8, 1, 8) の文字列も変わる (エンジンの形状更新)
    expect(editor.board.blocks.get(cellKey(8, 1, 8))).not.toBe(alone)
    expect(editor.board.blocks.get(cellKey(8, 1, 8))).toContain('east=side')
    editor.dispose()
  })

  it('範囲の外と床は断る (エンジンを呼ばない)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const before = editor.board
    for (const [x, y, z] of [[16, 1, 0], [-1, 1, 0], [0, 1, 16], [0, 0, 0], [0, 2, 0], [0.5, 1, 0]] as const) {
      expect(editor.edit('lever', x, y, z), `${x},${y},${z}`).toBe('refused')
      expect(editor.edit('eraser', x, y, z), `${x},${y},${z}`).toBe('refused')
    }
    expect(place).not.toHaveBeenCalled()
    expect(breakBlock).not.toHaveBeenCalled()
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot().message).toContain('編集できない')
    editor.dispose()
  })

  it('編集の世界は全部切れのまま (step も use も呼ばず、時計は 0)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const step = vi.spyOn(RustWorld.prototype, 'step')
    const use = vi.spyOn(RustWorld.prototype, 'use')
    placeFixture(editor, readFixture('lever-wire-lamp'))
    for (const [tool, x, z] of [['lever', 0, 1], ['dust', 1, 1], ['lamp', 6, 0], ['eraser', 2, 0], ['dust', 2, 0]] as const) {
      editor.edit(tool, x, 1, z)
    }
    expect(step).not.toHaveBeenCalled()
    expect(use).not.toHaveBeenCalled()
    expect(isAllOff(editor.board)).toBe(true)
    expect(editor.world?.gameTime()).toBe(0)
    editor.dispose()
  })

  it('trap の後は Engine を読み直し、設計図から作り直した編集の世界で、続けて 1 手ずつ trap の無い流れと同じになる', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(...args)
      },
    }))
    const source = fileSource(Promise.resolve(broken))
    const editor = new Editor(source)
    const plain = new Editor(fileSource())
    await Promise.all([editor.ready(), plain.ready()])
    const first: [Tool, number, number][] = [['lever', 0, 0], ['dust', 1, 0], ['dust', 2, 0], ['lamp', 4, 2]]
    for (const [tool, x, z] of first) {
      expect(editor.edit(tool, x, 1, z)).toBe(plain.edit(tool, x, 1, z))
    }
    const before = editor.board

    trap = true
    expect(editor.edit('dust', 3, 1, 0)).toBe('refused')
    expect(broken.stopped).toBe(true)
    expect(editor.getSnapshot().engine).toBe('loading')
    expect(editor.getSnapshot().message).toContain('trap')
    expect(editor.board).toBe(before)
    const again = await editor.ready()
    expect(again).not.toBe(broken)
    expect(source.reloads).toBe(1)
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.board).toBe(before)

    // 続きは、trap の前に置いた物に触る手 (壊す・置き換える・隣に置く) にする。床だけで作り直していれば、戻り値か盤面がずれる
    const rest: [Tool, number, number][] = [
      ['dust', 3, 0], ['eraser', 2, 0], ['lamp', 2, 0], ['eraser', 0, 0], ['lever', 0, 0],
      ['dust', 4, 1], ['eraser', 4, 2], ['dust', 1, 1], ['lamp', 1, 0],
    ]
    for (const [tool, x, z] of rest) {
      const got: EditResult = editor.edit(tool, x, 1, z)
      expect(got, `${tool} (${x}, 1, ${z})`).toBe(plain.edit(tool, x, 1, z))
      expect(sorted(editor.board), `${tool} (${x}, 1, ${z})`).toEqual(sorted(plain.board))
    }
    editor.dispose()
    plain.dispose()
  })

  it('置き換えの途中 (壊した後の place) で trap なら、入れる前の設計図に戻して作り直す', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => {
        if (trap && kind === KIND_PLACE) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(h, kind, ...rest)
      },
    }))
    const editor = new Editor(fileSource(Promise.resolve(broken)))
    await editor.ready()
    expect(editor.edit('dust', 6, 1, 6)).toBe('changed')
    const before = editor.board
    trap = true
    expect(editor.edit('lamp', 6, 1, 6)).toBe('refused')
    expect(editor.board).toBe(before)                         // 壊した分は当てない
    expect(editor.getSnapshot().message).toContain('入れる前の設計図に戻し')
    await editor.ready()
    // 新しい編集の世界には、元のダストがある (設計図と同じ)
    expect(editor.edit('eraser', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(6, 1, 6))).toBe(false)
    editor.dispose()
  })

  it('置き換えの途中で trap でない例外なら、入った分 (壊した分) は設計図にも当てて世界とずらさない', async () => {
    let refuse = false
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => (refuse && kind === KIND_PLACE ? ABI_STATUS.ARGUMENT : real.rse_input(h, kind, ...rest)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    editor.edit('dust', 6, 1, 6)
    refuse = true
    expect(editor.edit('lamp', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(6, 1, 6))).toBe(false)   // 世界でも壊れている
    expect(editor.getSnapshot().message).toMatch(/入れられなかった: place: ARGUMENT.*残した/)
    expect(odd.stopped).toBe(false)
    // 空のマスへの置く入力が断られる時は、何も変わらず refused
    expect(editor.edit('lamp', 6, 1, 6)).toBe('refused')
    refuse = false
    // 世界と設計図が揃っているので、続きはそのまま通る (空のマスへ置く)
    expect(editor.edit('lamp', 6, 1, 6)).toBe('changed')
    expect(editor.edit('eraser', 6, 1, 6)).toBe('changed')
    editor.dispose()
  })

  it('置く・消すで状態コードが立ったら、snapshot と状態の行に名前を出す', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | extra }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    extra = ENGINE_STATUS.UNIMPLEMENTED
    expect(editor.edit('dust', 2, 1, 2)).toBe('changed')
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.UNIMPLEMENTED)
    expect(editor.getSnapshot().message).toContain('UNIMPLEMENTED')
    extra = 0
    expect(editor.edit('lamp', 3, 1, 2)).toBe('changed')
    expect(editor.getSnapshot().status).toBe(0)
    editor.dispose()
  })

  it('編集の世界の読み込みで状態コードが立ったら、準備はできたうえで名前を出す', async () => {
    const odd = patchedEngine(real => ({
      rse_load: (...args: Parameters<RseExports['rse_load']>) => real.rse_load(...args) | ENGINE_STATUS.TICK_CARRYOVER,
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    expect(editor.getSnapshot()).toMatchObject({ engine: 'ready', status: ENGINE_STATUS.TICK_CARRYOVER })
    expect(editor.getSnapshot().message).toContain('TICK_CARRYOVER')
    editor.dispose()
  })

  it('編集の世界を作る所で trap なら、loading に残さず failed と理由を出す。読み直せる', async () => {
    const broken = patchedEngine(() => ({
      rse_world_new: () => {
        throw new WebAssembly.RuntimeError('unreachable')
      },
    }))
    const editor = new Editor(fileSource(Promise.resolve(broken)))
    await expect(editor.ready()).rejects.toThrow('createWorld')
    expect(editor.getSnapshot()).toMatchObject({ engine: 'failed', states: null })
    expect(editor.getSnapshot().message).toContain('編集の世界を作れない')
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
    await editor.recover()
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.edit('dust', 1, 1, 1)).toBe('changed')
    editor.dispose()
  })

  it('読み込みに失敗したら failed を出し、置く・消すを断る。読み直せる', async () => {
    const source = fileSource(Promise.reject(new Error('wasm を取れない: 404')))
    const editor = new Editor(source)
    await expect(editor.ready()).rejects.toThrow('404')
    expect(editor.getSnapshot().engine).toBe('failed')
    expect(editor.getSnapshot().message).toContain('読み込めない')
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
    expect(editor.getSnapshot().message).toContain('読み込めなかった')
    await editor.recover()
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.edit('dust', 1, 1, 1)).toBe('changed')
    editor.dispose()
  })

  it('読み込みの途中で読み直したら、前の読み込みを待っていた人も新しい方を待つ', async () => {
    const slow = deferred<Engine>()
    const editor = new Editor(fileSource(slow.promise))
    const first = editor.ready()
    const second = editor.recover()
    slow.resolve(await loadEngineFromFiles())
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(editor.engine).toBe(b)
    expect(editor.edit('lamp', 2, 1, 2)).toBe('changed')
    editor.dispose()
  })

  it('React への口: 置く・消すのたびに知らせ、解除の後は知らせない。中身が同じなら同じ snapshot で、知らせない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const listener = vi.fn()
    const off = editor.subscribe(listener)
    const s0 = editor.getSnapshot()
    expect(editor.getSnapshot()).toBe(s0)

    expect(editor.edit('dust', 1, 1, 1)).toBe('changed')
    expect(listener).toHaveBeenCalledTimes(1)
    const s1 = editor.getSnapshot()
    expect(s1).not.toBe(s0)
    expect(editor.edit('dust', 1, 1, 1)).toBe('same')
    expect(editor.getSnapshot()).toBe(s1)
    expect(listener).toHaveBeenCalledTimes(1)

    // 断りも、文が変われば知らせる。同じ断りを重ねても snapshot は替えない
    expect(editor.edit('dust', 16, 1, 1)).toBe('refused')
    expect(listener).toHaveBeenCalledTimes(2)
    const s2 = editor.getSnapshot()
    expect(editor.edit('dust', 16, 1, 1)).toBe('refused')
    expect(editor.getSnapshot()).toBe(s2)
    expect(listener).toHaveBeenCalledTimes(2)

    off()
    expect(editor.edit('lamp', 2, 1, 2)).toBe('changed')
    expect(listener).toHaveBeenCalledTimes(2)
    editor.dispose()
  })

  it('捨てた後は置く・消すを断り、編集の世界は HANDLE で断る', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const world = editor.world
    editor.dispose()
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
    expect(world?.disposed).toBe(true)
    let status = 0
    try {
      world?.breakBlock(1, 1, 1)
    } catch (e) {
      if (e instanceof EngineError) status = e.status
    }
    expect(status).toBe(ABI_STATUS.HANDLE)
  })

  it('board の鍵は view-3d の cellKey と同じ字面', () => {
    for (const [x, y, z] of [[0, 0, 0], [15, 1, 15], [-3, 64, 1000], [7, -1, -20]] as const) {
      expect(cellKey(x, y, z)).toBe(viewCellKey(x, y, z))
    }
  })
})
