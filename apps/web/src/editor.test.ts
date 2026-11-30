import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import { FLOOR_STATE, ORIENTATIONS, cellKey, isAllOff, placeState, type Board, type Orientation, type Tool } from '@redstone-engine/board'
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

const wall = (facing: Orientation['facing']): Orientation => ({ face: 'wall', facing })
const WALL_LEVER = (facing: string) => `lever[face=wall,facing=${facing},powered=false]`
const BUTTON = (face: string, facing: string) => `stone_button[face=${face},facing=${facing},powered=false]`
/** 壁付きの facing ごとの、支えのマスへのずれ (facing の逆。V09 §3.1) */
const SUPPORT_OFFSET: Readonly<Record<Orientation['facing'], readonly [number, number]>> = {
  north: [0, 1], east: [-1, 0], south: [0, -1], west: [1, 0],
}
/**
 * (7, 1, 7) に壁付きのレバーを置けなかった時の文の全文 (facing ごと)。支えの側の名前と座標を、editor.ts の表と別に書く
 * (表の向きと名前を取り違えると落ちる)
 */
const REFUSED_AT_777: Readonly<Record<Orientation['facing'], string>> = {
  north: '(7, 1, 7) には壁付き・北向きのレバーを置けなかった: 支えにする南の隣 (7, 1, 8) に、こちらを向いた頑丈な面が無い',
  east: '(7, 1, 7) には壁付き・東向きのレバーを置けなかった: 支えにする西の隣 (6, 1, 7) に、こちらを向いた頑丈な面が無い',
  south: '(7, 1, 7) には壁付き・南向きのレバーを置けなかった: 支えにする北の隣 (7, 1, 6) に、こちらを向いた頑丈な面が無い',
  west: '(7, 1, 7) には壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (8, 1, 7) に、こちらを向いた頑丈な面が無い',
}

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
    expect(editor.getSnapshot().message).toBe('エンジンの準備の前なので、消しゴムを受けない')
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
    expect(editor.board.blocks.get(cellKey(5, 1, 5))).toBe(placeState('lamp'))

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
    // 読み込みは済んでいるので「読み込めなかった」とは言わない (PR #20 の「後で」のアプリの文の継ぎ目)
    expect(editor.getSnapshot().message).toBe('編集の世界を作れなかったので、ダストを受けない')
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
    expect(editor.getSnapshot().message).toBe('エンジンを読み込めなかったので、ダストを受けない')
    expect(editor.edit('lever', 1, 1, 1, wall('east'))).toBe('refused')
    expect(editor.getSnapshot().message).toBe('エンジンを読み込めなかったので、壁付き・東向きのレバーを受けない')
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

  it('石は y=1 に置け、消せる (プロパティを持たない材料。エンジンの置く入力のまま)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('stone', 4, 1, 4)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(4, 1, 4))).toBe('stone')
    expect(editor.getSnapshot()).toMatchObject({ status: 0, message: '(4, 1, 4) に石を置いた' })
    expect(editor.edit('stone', 4, 1, 4)).toBe('same')
    // 違うブロックは置き換える (石 → ダスト → 石)
    expect(editor.edit('dust', 4, 1, 4)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(4, 1, 4))?.startsWith('redstone_wire[')).toBe(true)
    expect(editor.edit('stone', 4, 1, 4)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(4, 1, 4))).toBe('stone')
    expect(editor.edit('eraser', 4, 1, 4)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(4, 1, 4))).toBe(false)
    expect(editor.getSnapshot().message).toBe('(4, 1, 4) を消した')
    // 石の上 (y=2) と床 (y=0) は編集できない
    expect(editor.edit('stone', 4, 2, 4)).toBe('refused')
    expect(editor.edit('stone', 4, 0, 4)).toBe('refused')
    editor.dispose()
  })

  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    it(`壁付きのレバー (${facing}): 支えの無い時の文 (全文) → 石の隣に置くと、設計図の face と facing が選んだとおり (V09 §3.1)。切れたまま`, async () => {
      const editor = new Editor(fileSource())
      await editor.ready()
      const [dx, dz] = SUPPORT_OFFSET[facing]
      const lever: [number, number, number] = [7, 1, 7]
      expect(editor.edit('lever', ...lever, wall(facing))).toBe('unchanged')
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: REFUSED_AT_777[facing] })
      expect(editor.edit('stone', 7 + dx, 1, 7 + dz)).toBe('changed')
      expect(editor.edit('lever', ...lever, wall(facing))).toBe('changed')
      expect(editor.board.blocks.get(cellKey(...lever))).toBe(WALL_LEVER(facing))
      expect(editor.board.blocks.get(cellKey(7 + dx, 1, 7 + dz))).toBe('stone')
      expect(editor.getSnapshot()).toMatchObject({ status: 0 })
      expect(editor.getSnapshot().message).toBe(`(7, 1, 7) に壁付き・${({ north: '北', east: '東', south: '南', west: '西' })[facing]}向きのレバーを置いた`)
      expect(isAllOff(editor.board)).toBe(true)
      // 同じ向きなら呼ばない
      expect(editor.edit('lever', ...lever, wall(facing))).toBe('same')
      editor.dispose()
    })
  }

  for (const facing of ['north', 'east', 'south', 'west'] as const) {
    it(`壁付きのボタン (${facing}): レバーと同じく、支えの無い時の文 (全文) → 石の隣に置くと、設計図の face と facing が選んだとおり (V09 §3.1)`, async () => {
      const editor = new Editor(fileSource())
      await editor.ready()
      const [dx, dz] = SUPPORT_OFFSET[facing]
      const button: [number, number, number] = [7, 1, 7]
      const label = `壁付き・${({ north: '北', east: '東', south: '南', west: '西' })[facing]}向きのボタン`
      expect(editor.edit('button', ...button, wall(facing))).toBe('unchanged')
      // 文の形はレバーと同じで、名前だけが違う
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: REFUSED_AT_777[facing].replace('レバー', 'ボタン') })
      expect(editor.edit('stone', 7 + dx, 1, 7 + dz)).toBe('changed')
      expect(editor.edit('button', ...button, wall(facing))).toBe('changed')
      expect(editor.board.blocks.get(cellKey(...button))).toBe(BUTTON('wall', facing))
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: `(7, 1, 7) に${label}を置いた` })
      expect(isAllOff(editor.board)).toBe(true)
      expect(editor.edit('button', ...button, wall(facing))).toBe('same')
      // 支えの石を壊すと落ち、落ちた物を向きまで言う (ボタンも支えの形状更新で壊れる。V09 §4.1)
      expect(editor.edit('eraser', 7 + dx, 1, 7 + dz)).toBe('changed')
      expect(editor.board.blocks.has(cellKey(...button))).toBe(false)
      expect(editor.getSnapshot().message).toBe(`(${7 + dx}, 1, ${7 + dz}) を消した。(7, 1, 7) の${label}も落ちた (支えが無くなった)`)
      editor.dispose()
    })
  }

  it('ボタンの床置き → 壁付き → 支えの無い向き は置き直し・戻しになり、レバーとボタンの置き換えは違うブロックとして壊して置く', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    expect(editor.edit('stone', 3, 1, 4)).toBe('changed')
    expect(editor.edit('button', 3, 1, 3)).toBe('changed')                      // 床置き (向きを省けば候補の先頭)
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(BUTTON('floor', 'north'))
    expect(editor.edit('button', 3, 1, 3, ORIENTATIONS.button[0])).toBe('same')
    expect(editor.edit('button', 3, 1, 3, wall('north'))).toBe('changed')       // 南に石がある
    expect(breakBlock).toHaveBeenCalledTimes(1)
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(BUTTON('wall', 'north'))
    // 西向き (支えは東の隣。何も無い): 向きを変えられず、前の向きのまま
    const north = editor.board
    expect(editor.edit('button', 3, 1, 3, wall('west'))).toBe('unchanged')
    expect(editor.board).toBe(north)
    expect(editor.getSnapshot().message)
      .toBe('(3, 1, 3) のボタンの向きを変えられなかった: 支えにする東の隣 (4, 1, 3) に、こちらを向いた頑丈な面が無い。前の向きのまま')
    // 同じ向きでも、レバーとボタンは違うブロック (壊す → 置く)
    const placed = breakBlock.mock.calls.length
    expect(editor.edit('lever', 3, 1, 3, wall('north'))).toBe('changed')
    expect(breakBlock).toHaveBeenCalledTimes(placed + 1)
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('north'))
    expect(editor.edit('button', 3, 1, 3, wall('north'))).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(BUTTON('wall', 'north'))
    expect(isAllOff(editor.board)).toBe(true)
    editor.dispose()
  })

  it('支えの無い向きには置かれず (エンジンが確かめる)、状態の行に支えの側を出す', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const before = editor.board
    // 隣に何も無い: 4 向きとも置かれない。エンジンは呼ぶ (TS は支えを確かめない)
    for (const o of ORIENTATIONS.lever.filter(x => x.face === 'wall')) {
      expect(editor.edit('lever', 7, 1, 7, o), o.facing).toBe('unchanged')
      expect(editor.board).toBe(before)
      expect(editor.getSnapshot().status).toBe(0)
    }
    expect(place).toHaveBeenCalledTimes(4)
    expect(editor.edit('lever', 7, 1, 7, wall('north'))).toBe('unchanged')
    expect(editor.getSnapshot().message)
      .toBe('(7, 1, 7) には壁付き・北向きのレバーを置けなかった: 支えにする南の隣 (7, 1, 8) に、こちらを向いた頑丈な面が無い')
    expect(editor.edit('lever', 7, 1, 7, wall('east'))).toBe('unchanged')
    expect(editor.getSnapshot().message).toContain('支えにする西の隣 (6, 1, 7)')

    // 隣が頑丈でない (ダスト) でも置かれない。満杯の立方体 (ランプ) なら置かれる
    expect(editor.edit('dust', 7, 1, 8)).toBe('changed')
    expect(editor.edit('lever', 7, 1, 7, wall('north'))).toBe('unchanged')
    expect(editor.board.blocks.has(cellKey(7, 1, 7))).toBe(false)
    expect(editor.edit('lamp', 7, 1, 8)).toBe('changed')
    expect(editor.edit('lever', 7, 1, 7, wall('north'))).toBe('changed')
    expect(editor.board.blocks.get(cellKey(7, 1, 7))).toBe(WALL_LEVER('north'))

    // 盤面の端: 支えのマスが盤面の外 (x=-1) なので置かれない
    expect(editor.edit('lever', 0, 1, 3, wall('east'))).toBe('unchanged')
    expect(editor.getSnapshot().message).toContain('支えにする西の隣 (-1, 1, 3)')
    // 床置きは床 (y=0 の石) が支えなので置かれる
    expect(editor.edit('lever', 0, 1, 3, ORIENTATIONS.lever[0])).toBe('changed')
    expect(editor.board.blocks.get(cellKey(0, 1, 3))).toBe(placeState('lever'))
    editor.dispose()
  })

  it('違う向きを選んで押すと置き直す。支えの無い向きなら元の向きに戻し、違うブロックからは壊したことを言う。支えを消すと落ちた物も言う', async () => {
    const editor = new Editor(fileSource())
    const plain = new Editor(fileSource())
    await Promise.all([editor.ready(), plain.ready()])
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    expect(editor.edit('stone', 3, 1, 4)).toBe('changed')
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')                       // 床置き
    expect(editor.edit('lever', 3, 1, 3, ORIENTATIONS.lever[0])).toBe('same')
    expect(breakBlock).not.toHaveBeenCalled()
    expect(editor.edit('lever', 3, 1, 3, wall('north'))).toBe('changed')        // 南に石がある
    expect(breakBlock).toHaveBeenCalledTimes(1)
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('north'))
    // 西向き (支えは東の隣 (4, 1, 3)。何も無い): 向きを変えられず、前の向きのまま (全部戻る。設計図も同じ参照)
    const north = editor.board
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    expect(editor.board).toBe(north)
    expect(editor.getSnapshot().message)
      .toBe('(3, 1, 3) のレバーの向きを変えられなかった: 支えにする東の隣 (4, 1, 3) に、こちらを向いた頑丈な面が無い。前の向きのまま')

    // 違うブロック (ダスト) からの置き換えは、実機の操作と同じく壊したまま (支えの無い向き)
    expect(editor.edit('dust', 5, 1, 5)).toBe('changed')
    expect(editor.edit('lever', 5, 1, 5, wall('west'))).toBe('changed')
    expect(editor.board.blocks.has(cellKey(5, 1, 5))).toBe(false)
    expect(editor.getSnapshot().message)
      .toBe('(5, 1, 5) は壊したが、壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (6, 1, 5) に、こちらを向いた頑丈な面が無い')

    // 支えの石を壊すと、壁付きのレバーも落ちる (エンジンの形状更新)。設計図も、返った変化の列で両方とも消え、落ちた物を言う
    expect(editor.edit('eraser', 3, 1, 4)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(3, 1, 4))).toBe(false)
    expect(editor.board.blocks.has(cellKey(3, 1, 3))).toBe(false)
    expect(editor.getSnapshot().message).toBe('(3, 1, 4) を消した。(3, 1, 3) の壁付き・北向きのレバーも落ちた (支えが無くなった)')
    // 頑丈でない物 (ダスト) に置き換えても落ちる
    expect(editor.edit('stone', 3, 1, 4)).toBe('changed')
    expect(editor.edit('lever', 3, 1, 3, wall('north'))).toBe('changed')
    expect(editor.edit('dust', 3, 1, 4)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(3, 1, 3))).toBe(false)
    expect(editor.getSnapshot().message).toBe('(3, 1, 4) にダストを置いた。(3, 1, 3) の壁付き・北向きのレバーも落ちた (支えが無くなった)')
    // 2 マス以上落ちたら数で言う (石の北と東に付けた 2 本)
    expect(editor.edit('stone', 9, 1, 9)).toBe('changed')
    expect(editor.edit('lever', 9, 1, 8, wall('north'))).toBe('changed')
    expect(editor.edit('lever', 10, 1, 9, wall('east'))).toBe('changed')
    expect(editor.edit('eraser', 9, 1, 9)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(9, 1, 8))).toBe(false)
    expect(editor.board.blocks.has(cellKey(10, 1, 9))).toBe(false)
    expect(editor.getSnapshot().message).toBe('(9, 1, 9) を消した。ほかに 2 マスが消えた (支えが無くなった)')

    // 同じ手 (置けた物だけ) を、空の設計図から並べ直した世界と同じ (編集の世界は設計図と揃っている)
    const steps = [
      ['stone', 3, 4, null], ['lever', 3, 3, wall('north')], ['eraser', 3, 4, null],
      ['stone', 3, 4, null], ['lever', 3, 3, wall('north')], ['dust', 3, 4, null],
      ['stone', 9, 9, null], ['lever', 9, 8, wall('north')], ['lever', 10, 9, wall('east')], ['eraser', 9, 9, null],
    ] as const
    for (const [tool, x, z, o] of steps) plain.edit(tool, x, 1, z, o)
    expect(sorted(editor.board)).toEqual(sorted(plain.board))
    expect(isAllOff(editor.board)).toBe(true)
    editor.dispose()
    plain.dispose()
  })

  it('支えの無い向きで、置いてあるレバーを 2 回続けて押してもレバーが残る (なぞった時。隣のダストの形も元に戻る)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    // 南の石に付けた北向きのレバーと、その東のダスト (西向きの支えの側。頑丈でない)
    expect(editor.edit('stone', 3, 1, 4)).toBe('changed')
    expect(editor.edit('lever', 3, 1, 3, wall('north'))).toBe('changed')
    expect(editor.edit('dust', 4, 1, 3)).toBe('changed')
    const before = editor.board
    const dust = before.blocks.get(cellKey(4, 1, 3))
    expect(dust).toContain('west=side')                                         // レバーへ繋がる
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const listener = vi.fn()
    editor.subscribe(listener)
    const refused = '(3, 1, 3) のレバーの向きを変えられなかった: 支えにする東の隣 (4, 1, 3) に、こちらを向いた頑丈な面が無い。前の向きのまま'
    for (const n of [1, 2]) {
      expect(editor.edit('lever', 3, 1, 3, wall('west')), `${n} 回目`).toBe('unchanged')
      expect(editor.board, `${n} 回目`).toBe(before)
      expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('north'))
      expect(editor.board.blocks.get(cellKey(4, 1, 3))).toBe(dust)
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: refused })
    }
    // 1 回ごとに 壊す → 新しい向き → 元の向き。文は 1 回目だけ変わる (2 回目は同じ snapshot)
    expect([breakBlock.mock.calls.length, place.mock.calls.length]).toEqual([2, 4])
    expect(listener).toHaveBeenCalledTimes(1)
    // 世界にもレバーが北向きで残っている: 支えの石を壊すと落ち、ダストの形も変わる
    expect(editor.edit('eraser', 3, 1, 4)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(3, 1, 3))).toBe(false)
    expect(editor.board.blocks.get(cellKey(4, 1, 3))).not.toBe(dust)
    expect(isAllOff(editor.board)).toBe(true)
    editor.dispose()
  })

  it('向きを持たない道具に向きを渡すのは呼び手の誤り (RangeError を投げ、エンジンを呼ばない)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    expect(() => editor.edit('dust', 2, 1, 2, wall('north'))).toThrow(RangeError)
    expect(() => editor.edit('lever', 2, 1, 2, { face: 'floor', facing: 'east' })).toThrow(RangeError)
    expect(() => editor.edit('button', 2, 1, 2, { face: 'floor', facing: 'east' })).toThrow(RangeError)
    expect(place).not.toHaveBeenCalled()
    // 消しゴムは向きを読まない
    expect(editor.edit('eraser', 2, 1, 2, wall('north'))).toBe('same')
    editor.dispose()
  })

  it('board の鍵は view-3d の cellKey と同じ字面', () => {
    for (const [x, y, z] of [[0, 0, 0], [15, 1, 15], [-3, 64, 1000], [7, -1, -20]] as const) {
      expect(cellKey(x, y, z)).toBe(viewCellKey(x, y, z))
    }
  })
})
