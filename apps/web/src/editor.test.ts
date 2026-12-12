import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import ts from 'typescript'
import { ABI_STATUS, ENGINE_STATUS, Engine, EngineError, RustWorld, type RseExports } from '@redstone-engine/engine-js'
import { GENERATED_DIR, loadEngineFromFiles } from '@redstone-engine/engine-js/node'
import {
  FLOOR_STATE, FLOOR_Y, ORIENTATIONS, TOOLS, cellKey, cellsToLoad, createBoard, isAllOff, isSameBlock, placeState,
  type Board, type CellChange, type Facing, type Orientation, type Tool,
} from '@redstone-engine/board'
import { cellKey as viewCellKey } from '@redstone-engine/view-3d'
import { readChanges, toEngineCells, type EngineSource } from './bridge'
import { MAX_CHANGES, MAX_MOVES, buildWorld, moveLabel } from './design'
import { Editor, type EditResult } from './editor'
import { Player } from './player'

/**
 * 編集の流れ (editor.ts) の試験。エンジンは本物の wasm (`loadEngineFromFiles`)。
 * 置く・消すが全部エンジンの入力を通り、設計図が返った変化の列だけで直ることを、fixture の初めの盤面の再現で見る。
 */

const FIXTURES = new URL('../../../conformance/fixtures/', import.meta.url)
const WASM = readFileSync(new URL('rse_wasm.wasm', GENERATED_DIR))
const STATES = readFileSync(new URL('states.json', GENERATED_DIR), 'utf-8')

type P3 = [number, number, number]
interface FixtureJson {
  name: string
  region: { from: P3; to: P3 }
  blocks: { pos: P3; block: string }[]
}

const readFixture = (name: string) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf-8')) as FixtureJson

/** fixture のブロックの名前 → 置く道具 */
const TOOL_OF: Record<string, Tool> = {
  lever: 'lever', stone_button: 'button', redstone_wire: 'dust', repeater: 'repeater', redstone_lamp: 'lamp', stone: 'stone',
  redstone_block: 'redstone_block',
}

/**
 * リピーターのある fixture のうち、道具で組む物 (A1 のリピーター系 13 本から repeater-lock を除いた 12 本と、優先度の 8 本から
 * repeater-locked-front-update を除いた 7 本)。
 * repeater-lock は、初めの盤面に入ったレバー・入ったリピーター・それでロックされたリピーターがあるので、道具では組めない。
 * repeater-locked-front-update も、初めの盤面に入ったレバー・点いたランプ・locked が真のリピーターがあるので、道具では組めない:
 * 編集で「使う」を入れるのはリピーターだけで、置いた時はいつも切 (V09 §4.1・V07 §4.13) だから、レバーとリピーターは入らない
 * (レッドストーンブロック (#71) を置くと、ダストとランプは点くが、レバーとリピーターは切のまま)
 * 初めの盤面にコンパレーターがある物 (comparator-nc-own-tick・pulse-gen) も入れない: 棚にコンパレーターの道具が無い
 * (コンパレーターの道具が入る時 (#45 の PR 18) に戻す)
 */
const REPEATER_FIXTURES = [
  'dust-block-repeater', 'dust-line-powering', 'pulse-2gt-repeater-d2', 'repeater-chain-off', 'repeater-delay-1', 'repeater-delay-2',
  'repeater-delay-3', 'repeater-delay-4', 'repeater-lock-memory', 'repeater-nc-own-tick', 'repeater-pulse-train-101', 'short-pulse-repeater',
  'priority-face-to-face', 'priority-off-vs-self-off', 'priority-on-vs-button', 'priority-on-vs-lamp', 'priority-on-vs-self-off-lock',
  'priority-series-vs-self-off', 'priority-side-lock',
]

/**
 * 道具で置くと、fixture の初めの盤面と形の違うマス (鍵は fixture の座標)。repeater-nc-own-tick は形を書いて撮った盤面で、線の端の
 * ダスト (4, 1, 0) は、接続が西の 1 本だけなのに東が none である。道具で置けば、接続 1 本のダストは直線になる (V06 §4.3 の延長) ので、
 * 東も side になる。違うのはこのマスの east だけで、下の試験は、ここに書いたマスのほかが 1 字も違わないことも見る
 */
const RESHAPED: Readonly<Record<string, Readonly<Record<string, readonly [string, string]>>>> = {
  'repeater-nc-own-tick': { '4,1,0': ['east=none', 'east=side'] },
}

/** 入力の種類の番号 (engine-js の INPUT_KIND) */
const KIND_USE = 0
const KIND_PLACE = 2
const KIND_BREAK = 3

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

/** blockstate のプロパティの値 */
const prop = (state: string, key: string) => new RegExp(`[[,]${key}=([^,\\]]+)`).exec(state)?.[1]

/**
 * 盤面 (x・z は 0 から) に収まるように fixture をずらす量。region の端 (from) を 0 に寄せる (端が正の物も、15 を超える物も収まる)。
 * 元の座標でチャンクの境目をまたぐ物も、画面の試験では 1 つのチャンクに入る。境目をまたぐ形は、実行器 2 つが元の座標で見る
 */
const shiftOf = (f: FixtureJson): P3 => [-f.region.from[0], 0, -f.region.from[2]]
const add = (p: P3, d: P3): P3 => [p[0] + d[0], p[1] + d[1], p[2] + d[2]]

/** リピーターの向き (blockstate の facing。入力側) */
const dio = (facing: Facing): Orientation => ({ facing })

/**
 * fixture の y=1 のブロックを、道具で置く (y=0 は床で、もう石がある)。リピーターは facing を向きで選び、置いてから
 * 同じ道具で押して、遅延を fixture の値まで回す (押すのは 遅延 − 1 回。V07 §4.14)
 */
function placeFixture(editor: Editor, f: FixtureJson, reverse = false): void {
  const blocks = f.blocks.filter(b => b.pos[1] === 1)
  for (const { pos, block } of reverse ? [...blocks].reverse() : blocks) {
    const tool = TOOL_OF[block.slice(0, block.indexOf('[') < 0 ? undefined : block.indexOf('['))]
    const at = add(pos, shiftOf(f))
    const o = tool === 'repeater' ? dio(prop(block, 'facing') as Facing) : null
    const uses = tool === 'repeater' ? Number(prop(block, 'delay')) - 1 : 0
    for (let i = 0; i <= uses; i++) expect(editor.edit(tool, ...at, o), `${block} ${i}`).toBe('changed')
  }
}

/** region の全マスの文字列 (何も無いマスは air。鍵は盤面の座標 = fixture の座標をずらした物) */
function regionOf(board: Board, f: FixtureJson): Map<string, string> {
  const out = new Map<string, string>()
  const [a, b] = [add(f.region.from, shiftOf(f)), add(f.region.to, shiftOf(f))]
  for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
    for (let z = Math.min(a[2], b[2]); z <= Math.max(a[2], b[2]); z++) {
      for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
        out.set(cellKey(x, y, z), board.blocks.get(cellKey(x, y, z)) ?? 'air')
      }
    }
  }
  return out
}

/**
 * fixture の初めの盤面の region (書いていないマスは air。鍵は盤面の座標)。
 * 床の段 (y=0) は、アプリの盤面ではいつも 16 × 16 の全部が石なので、fixture が床を書いていないマス (繋がっていない床) も石にする
 */
function expectedRegion(f: FixtureJson): Map<string, string> {
  const out = regionOf({ bounds: { x: [0, 0], y: [0, 0], z: [0, 0] }, blocks: new Map() }, f)
  for (const key of out.keys()) if (key.split(',')[1] === String(FLOOR_Y)) out.set(key, FLOOR_STATE)
  for (const { pos, block } of f.blocks) {
    const key = cellKey(...add(pos, shiftOf(f)))
    const reshaped = RESHAPED[f.name]?.[cellKey(...pos)]
    // 読み替えが要らなくなったら (fixture の字が変わったら) 気付けるように、元の字があることを見る
    if (reshaped !== undefined) expect(block, `${f.name} (${pos.join(', ')}) の読み替え`).toContain(reshaped[0])
    if (out.has(key)) out.set(key, reshaped === undefined ? block : block.replace(...reshaped))
  }
  return out
}

const sorted = (board: Board) => [...board.blocks].sort()

const wall = (facing: Facing): Orientation => ({ face: 'wall', facing })
/** リピーターの設計図の文字列 (ロックなし・切) */
const REPEATER = (facing: string, delay: number) => `repeater[delay=${delay},facing=${facing},locked=false,powered=false]`
/** リピーターの向きの名前 (信号の流れる向き)。facing は入力側なので、その逆 (V07 §2.1)。editor.ts の表と別に書く */
const FLOW: Readonly<Record<Facing, string>> = { west: '東向き', north: '南向き', east: '西向き', south: '北向き' }
const LEVER_FLOOR: Orientation = { face: 'floor', facing: 'north' }
const WALL_LEVER = (facing: string) => `lever[face=wall,facing=${facing},powered=false]`
const BUTTON = (face: string, facing: string) => `stone_button[face=${face},facing=${facing},powered=false]`
/** 壁付きの facing ごとの、支えのマスへのずれ (facing の逆。V09 §3.1) */
const SUPPORT_OFFSET: Readonly<Record<Facing, readonly [number, number]>> = {
  north: [0, 1], east: [-1, 0], south: [0, -1], west: [1, 0],
}
/**
 * (7, 1, 7) に壁付きのレバーを置けなかった時の文の全文 (facing ごと)。支えの側の名前と座標を、editor.ts の表と別に書く
 * (表の向きと名前を取り違えると落ちる)
 */
const REFUSED_AT_777: Readonly<Record<Facing, string>> = {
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
    expect(editor.edit('repeater', 3, 1, 3)).toBe('refused')
    expect(editor.getSnapshot().message).toBe('エンジンの準備の前なので、東向きのリピーターを受けない')
    expect(editor.edit('repeater', 3, 1, 3, dio('north'), false)).toBe('refused')
    expect(editor.getSnapshot().message).toBe('エンジンの準備の前なので、南向きのリピーターを受けない')
    expect(editor.board).toBe(before)
    wait.resolve(await loadEngineFromFiles())
    await editor.ready()
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.edit('dust', 3, 1, 3)).toBe('changed')
    editor.dispose()
  })

  it('道具で組む fixture は、リピーターのある fixture のうち、初めの盤面が全部切れの物の全部 (repeater-lock と repeater-locked-front-update だけが残る)', () => {
    const boardOf = (f: FixtureJson): Board => ({ bounds: createBoard().bounds, blocks: new Map(f.blocks.map(b => [cellKey(...b.pos), b.block])) })
    let withRepeater = readdirSync(FIXTURES).filter(n => n.endsWith('.json')).map(n => readFixture(n.slice(0, -'.json'.length)))
      .filter(f => f.blocks.some(b => b.block.startsWith('repeater[')))
    // 初めの盤面にコンパレーターがある物は、道具が無いので選ばない (コンパレーターの道具が入る時 (#45 の PR 18) に戻す)
    const withComparator = withRepeater.filter(f => f.blocks.some(b => b.block.startsWith('comparator['))).map(f => f.name)
    expect(withComparator).toEqual(['comparator-nc-own-tick', 'pulse-gen'])
    withRepeater = withRepeater.filter(f => !withComparator.includes(f.name))
    expect(withRepeater).toHaveLength(21)
    expect(withRepeater.filter(f => isAllOff(boardOf(f))).map(f => f.name).sort()).toEqual([...REPEATER_FIXTURES].sort())
    expect(withRepeater.filter(f => !isAllOff(boardOf(f))).map(f => f.name)).toEqual(['repeater-lock', 'repeater-locked-front-update'])
  })

  for (const name of ['lever-wire-lamp', 'lamp-off-delay', 'stone-button', ...REPEATER_FIXTURES]) {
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

  it('信号を出す道具 (RB) を置かなければ、編集の世界は全部切れのまま: step を呼ばず、時計は 0。「使う」はリピーターだけで、レバー・ボタン・ダスト・ランプ・石を同じ道具で押しても使わない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const step = vi.spyOn(RustWorld.prototype, 'step')
    const use = vi.spyOn(RustWorld.prototype, 'use')
    placeFixture(editor, readFixture('lever-wire-lamp'))
    for (const [tool, x, z] of [['lever', 0, 1], ['dust', 1, 1], ['lamp', 6, 0], ['eraser', 2, 0], ['dust', 2, 0]] as const) {
      editor.edit(tool, x, 1, z)
    }
    // 置いてある素子を、同じ道具で押し始める (2 回ずつ)
    editor.edit('button', 8, 1, 8)
    editor.edit('stone', 9, 1, 9)
    const before = editor.board
    for (const [tool, x, z] of [['lever', 0, 1], ['button', 8, 8], ['dust', 1, 1], ['lamp', 6, 0], ['stone', 9, 9]] as const) {
      for (const n of [1, 2]) expect(editor.edit(tool, x, 1, z, null, true), `${tool} ${n} 回目`).toBe('same')
    }
    expect(editor.board).toBe(before)
    expect(use).not.toHaveBeenCalled()
    // リピーターは使う。ほかの道具でリピーターを押しても使わない (違うブロックなので置き換える)
    expect(editor.edit('repeater', 12, 1, 12)).toBe('changed')
    expect(use).not.toHaveBeenCalled()
    expect(editor.edit('repeater', 12, 1, 12)).toBe('changed')
    expect(use.mock.calls).toEqual([[12, 1, 12]])
    expect(editor.edit('lever', 12, 1, 12)).toBe('changed')
    expect(editor.edit('repeater', 12, 1, 12)).toBe('changed')
    expect(use).toHaveBeenCalledTimes(1)
    expect(step).not.toHaveBeenCalled()
    expect(isAllOff(editor.board)).toBe(true)
    expect(editor.world?.gameTime()).toBe(0)
    editor.dispose()
  })

  it('リピーター: 置く → 同じ向きで押すたびに「使う」を 1 回だけ入れ、遅延が 2 → 3 → 4 → 1 と回る (V07 §4.14)。4 向きとも。名前は信号の流れる向き', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const use = vi.spyOn(RustWorld.prototype, 'use')
    const at = cellKey(5, 1, 5)
    for (const o of ORIENTATIONS.repeater) {
      vi.clearAllMocks()
      const facing = o.facing
      expect(editor.edit('repeater', 5, 1, 5, o)).toBe('changed')
      expect(editor.board.blocks.get(at)).toBe(REPEATER(facing, 1))
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: `(5, 1, 5) に${FLOW[facing]}のリピーターを置いた (遅延 1。押すたびに回る)` })
      for (const delay of [2, 3, 4, 1]) {
        expect(editor.edit('repeater', 5, 1, 5, o)).toBe('changed')
        expect(editor.board.blocks.get(at)).toBe(REPEATER(facing, delay))
        expect(editor.getSnapshot()).toMatchObject({ status: 0, message: `(5, 1, 5) の${FLOW[facing]}のリピーターの遅延を ${delay} にした` })
      }
      expect(use).toHaveBeenCalledTimes(4)
      expect([place.mock.calls.length, breakBlock.mock.calls.length]).toEqual([1, 0])
      expect(editor.edit('eraser', 5, 1, 5)).toBe('changed')
    }
    // 向きを省けば、候補の先頭 (東へ流す facing=west)
    expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    expect(editor.board.blocks.get(at)).toBe(placeState('repeater'))
    expect(isAllOff(editor.board)).toBe(true)
    editor.dispose()
  })

  it('リピーター: 押し始めでない時 (なぞって動かした時) は使わない。同じ置き方なら呼ばず、違う置き方なら今までどおり置き換える', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const use = vi.spyOn(RustWorld.prototype, 'use')
    const west = ORIENTATIONS.repeater[0]
    const at = cellKey(5, 1, 5)
    // 置くのは、押し始めでなくてもよい (なぞって置く)。置いた後に、押したまま動いても遅延 1 のまま
    expect(editor.edit('repeater', 5, 1, 5, west, false)).toBe('changed')
    const placed = editor.board
    for (let i = 0; i < 5; i++) expect(editor.edit('repeater', 5, 1, 5, west, false)).toBe('same')
    expect(editor.board).toBe(placed)
    expect(use).not.toHaveBeenCalled()
    // 押し始めは 1 回だけ使う。同じ押しの中で動いても回らない
    expect(editor.edit('repeater', 5, 1, 5, west, true)).toBe('changed')
    for (let i = 0; i < 5; i++) expect(editor.edit('repeater', 5, 1, 5, west, false)).toBe('same')
    expect(editor.board.blocks.get(at)).toBe(REPEATER('west', 2))
    expect(use).toHaveBeenCalledTimes(1)
    // なぞって通った、違う向きのリピーターは置き直す (レバーと同じ。遅延は 1 に戻る)。使わない
    const north = ORIENTATIONS.repeater[1]
    expect(editor.edit('repeater', 5, 1, 5, north, false)).toBe('changed')
    expect(editor.board.blocks.get(at)).toBe(REPEATER('north', 1))
    expect(use).toHaveBeenCalledTimes(1)
    editor.dispose()
  })

  it('なぞり (押し始めでない): どの道具でも、空のマスへ置く・違う置き方を替える (壊す → 置く)・消すは押し始めと同じで、同じ置き方なら呼ばない。使わない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const use = vi.spyOn(RustWorld.prototype, 'use')
    const at = cellKey(5, 1, 5)
    /** (5, 1, 5) を、押したまま動かした時の呼び方で押す。結果・壊す回数・置く回数・押した後の設計図 */
    const drag = (tool: Tool, o: Orientation | null = null): [EditResult, number, number, string | undefined] => {
      vi.clearAllMocks()
      const result = editor.edit(tool, 5, 1, 5, o, false)
      expect(editor.getSnapshot().status, tool).toBe(0)
      return [result, breakBlock.mock.calls.length, place.mock.calls.length, editor.board.blocks.get(at)]
    }
    const cross = 'redstone_wire[east=side,north=side,power=0,south=side,west=side]'
    const line = 'redstone_wire[east=side,north=none,power=0,south=none,west=side]'
    // 壁付き (facing=east) の支えになる石を、西の隣になぞって置く
    expect(editor.edit('stone', 4, 1, 5, null, false)).toBe('changed')
    const steps: [Tool, Orientation | null, string | undefined][] = [
      ['dust', null, cross],
      ['stone', null, 'stone'],
      ['lever', null, placeState('lever')],
      ['lever', wall('east'), WALL_LEVER('east')],          // 向き違いの置き直し
      ['button', wall('east'), BUTTON('wall', 'east')],
      ['eraser', null, undefined],
      ['repeater', dio('west'), REPEATER('west', 1)],
      ['repeater', dio('north'), REPEATER('north', 1)],     // 向き違いの置き直し
      ['lamp', null, placeState('lamp')],
      ['dust', null, cross],
      ['repeater', dio('east'), REPEATER('east', 1)],
      ['eraser', null, undefined],
    ]
    let here: string | undefined
    for (const [tool, o, after] of steps) {
      const what = `${here ?? '空'} → ${tool}`
      expect(drag(tool, o), what).toEqual(['changed', here === undefined ? 0 : 1, tool === 'eraser' ? 0 : 1, after])
      const board = editor.board
      // 同じマスの中で動かしても (同じ置き方・何も無いマスの消しゴム)、もう呼ばない
      for (let n = 0; n < 3; n++) expect(drag(tool, o), `${what} の後 ${n}`).toEqual(['same', 0, 0, after])
      expect(editor.board, what).toBe(board)
      expect(use, what).not.toHaveBeenCalled()
      here = after
    }
    // 支えの無い向きへの置き直しは、なぞっても元に戻る (壊す → 置けない → 手の列から編集の世界を作り直す)
    expect(drag('lever', wall('east'))).toEqual(['changed', 0, 1, WALL_LEVER('east')])
    const kept = editor.board
    // (壊す・置くの回数は、作り直しの入れ直しの分も数えるので、ここでは見ない)
    expect(drag('lever', wall('west')).filter((_, i) => i === 0 || i === 3)).toEqual(['unchanged', WALL_LEVER('east')])
    expect(editor.board).toBe(kept)
    // なぞって通った隣の置き換えと消しゴムの変化も、設計図に入る (東隣のダストの形・支えを消されたレバー)
    expect(editor.edit('dust', 6, 1, 5, null, false)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 5))).toBe(line)
    expect(editor.edit('eraser', 4, 1, 5, null, false)).toBe('changed')
    expect(editor.board.blocks.has(at)).toBe(false)
    expect(editor.board.blocks.get(cellKey(6, 1, 5))).toBe(cross)
    expect(isAllOff(editor.board)).toBe(true)
    editor.dispose()
  })

  it('リピーター: 違う向きで押すと置き直す (壊す → 置く。遅延は 1 に戻る)。使わない。真下はいつも床の石なので断られず、戻しの道に来ない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    const use = vi.spyOn(RustWorld.prototype, 'use')
    // 盤面の隅と真ん中・4 つの向き × 4 つの遅延 × ほかの 3 つの向きの全部で、1 回で置き直せる
    for (const [x, z] of [[0, 0], [15, 0], [0, 15], [15, 15], [7, 7]] as const) {
      for (const from of ORIENTATIONS.repeater) {
        for (const delay of [1, 2, 3, 4]) {
          for (const to of ORIENTATIONS.repeater.filter(o => o !== from)) {
            expect(editor.edit('repeater', x, 1, z, from)).toBe('changed')
            for (let i = 1; i < delay; i++) expect(editor.edit('repeater', x, 1, z, from)).toBe('changed')
            expect(editor.board.blocks.get(cellKey(x, 1, z))).toBe(REPEATER(from.facing, delay))
            vi.clearAllMocks()
            expect(editor.edit('repeater', x, 1, z, to)).toBe('changed')
            expect(editor.board.blocks.get(cellKey(x, 1, z))).toBe(REPEATER(to.facing, 1))
            // 壊す 1 回・置く 1 回 (元の状態を置き直す 2 回目の place が無い)
            expect([breakBlock.mock.calls.length, place.mock.calls.length, use.mock.calls.length]).toEqual([1, 1, 0])
            expect(editor.getSnapshot().message).toBe(`(${x}, 1, ${z}) に${FLOW[to.facing]}のリピーターを置いた (遅延 1。押すたびに回る)`)
            expect(editor.edit('eraser', x, 1, z)).toBe('changed')
          }
        }
      }
    }
    editor.dispose()
  })

  it('リピーターの「使う」で trap なら、入れる前の設計図に戻して作り直す (遅延も編集の世界に残る)', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => {
        if (trap && kind === KIND_USE) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(h, kind, ...rest)
      },
    }))
    const source = fileSource(Promise.resolve(broken))
    const editor = new Editor(source)
    await editor.ready()
    editor.edit('repeater', 6, 1, 6)
    expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    const before = editor.board
    expect(before.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 2))
    trap = true
    expect(editor.edit('repeater', 6, 1, 6)).toBe('refused')
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot().message).toContain('(6, 1, 6) の東向きのリピーターで wasm の中の trap が起きた。入れる前の設計図に戻し')
    await editor.ready()
    expect(source.reloads).toBe(1)
    // 新しい編集の世界にも、遅延 2 のリピーターがある (使うと 3 になる)
    expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 3))
    editor.dispose()
  })

  it('リピーターの「使う」で trap でない例外なら断り、状態コードなら名前を出す。どちらも設計図と編集の世界がずれない', async () => {
    let refuse = false
    let extra = 0
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) =>
        (refuse && kind === KIND_USE ? ABI_STATUS.ARGUMENT : real.rse_input(h, kind, ...rest) | (kind === KIND_USE ? extra : 0)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    editor.edit('repeater', 6, 1, 6)
    const before = editor.board
    refuse = true
    expect(editor.edit('repeater', 6, 1, 6)).toBe('refused')
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot().message).toMatch(/^\(6, 1, 6\) の東向きのリピーターを使えなかった: use: ARGUMENT/)
    expect(odd.stopped).toBe(false)
    refuse = false
    // 状態コードが立っても、入った分 (遅延 2) は設計図に当てる
    extra = ENGINE_STATUS.UNIMPLEMENTED
    expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 2))
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.UNIMPLEMENTED)
    expect(editor.getSnapshot().message).toContain('UNIMPLEMENTED')
    extra = 0
    expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 3))
    expect(editor.getSnapshot().status).toBe(0)
    editor.dispose()
  })

  it('リピーターの「使う」で何も変わらなければ unchanged で、遅延は変わらなかったと言う (設計図は同じ参照)', async () => {
    let idle = false
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => (idle && kind === KIND_USE ? 0 : real.rse_input(h, kind, ...rest)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    editor.edit('repeater', 6, 1, 6, dio('east'))
    const before = editor.board
    idle = true
    expect(editor.edit('repeater', 6, 1, 6, dio('east'))).toBe('unchanged')
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot()).toMatchObject({ status: 0, message: '(6, 1, 6) の西向きのリピーターの遅延は変わらなかった' })
    idle = false
    expect(editor.edit('repeater', 6, 1, 6, dio('east'))).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('east', 2))
    editor.dispose()
  })

  it('リピーターの向きを替えるたびに、4 隣のダストの形が設計図で直る: 軸の 2 つは直線・ほかの 2 つは十字で、消すと 4 つとも十字 (V06 §4.1・§4.3・§4.6)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    const cross = 'redstone_wire[east=side,north=side,power=0,south=side,west=side]'
    const eastWest = 'redstone_wire[east=side,north=none,power=0,south=none,west=side]'
    const northSouth = 'redstone_wire[east=none,north=side,power=0,south=side,west=none]'
    const around: Readonly<Record<Facing, P3>> = { north: [7, 1, 6], east: [8, 1, 7], south: [7, 1, 8], west: [6, 1, 7] }
    const shapes = () => Object.fromEntries(Object.entries(around).map(([side, p]) => [side, editor.board.blocks.get(cellKey(...p))]))
    const allCross = { north: cross, east: cross, south: cross, west: cross }
    // 接続するのは軸 (facing とその逆) のダストだけ (V06 §4.1)。接続 1 本のダストは直線になる (V06 §4.3)
    const along = (facing: Facing) => (facing === 'west' || facing === 'east'
      ? { ...allCross, east: eastWest, west: eastWest }
      : { ...allCross, north: northSouth, south: northSouth })
    for (const p of Object.values(around)) expect(editor.edit('dust', ...p)).toBe('changed')
    expect(shapes()).toEqual(allCross)
    // west → north → east → south と置き直す (押し始めと、なぞった時の両方で)。間で遅延を回しても、形は変わらない
    for (const start of [true, false]) {
      for (const { facing } of ORIENTATIONS.repeater) {
        expect(editor.edit('repeater', 7, 1, 7, dio(facing), start), facing).toBe('changed')
        expect(editor.board.blocks.get(cellKey(7, 1, 7))).toBe(REPEATER(facing, 1))
        expect(shapes(), `${facing} ${start}`).toEqual(along(facing))
        expect(editor.edit('repeater', 7, 1, 7, dio(facing)), facing).toBe('changed')
        expect(shapes(), `${facing} ${start} を使った後`).toEqual(along(facing))
      }
      // 違うブロックへの置き換えでも直る (ランプには繋がらない)。リピーターへ戻しても直る
      expect(editor.edit('lamp', 7, 1, 7, null, start)).toBe('changed')
      expect(shapes()).toEqual(allCross)
      expect(editor.edit('repeater', 7, 1, 7, dio('north'), start)).toBe('changed')
      expect(shapes()).toEqual(along('north'))
      expect(editor.edit('eraser', 7, 1, 7, null, start)).toBe('changed')
      expect(shapes()).toEqual(allCross)
    }
    editor.dispose()
  })

  /**
   * 乱数の手 (リピーターも使う。なぞりと置き直しも。道具は棚の全部で、レッドストーンブロックも入る) を、編集の流れに入れる。
   * 試験の中だけの乱数 (線形合同) で、種は固定 (#71 で、RB を足した並びで 4 向き × 4 遅延が全部出る 0x3b に替えた。前の 0x36 では 15)。
   * 1 手ごとに: 状態コードが 0・使う・なぞる・向きを替える手の結果・**編集の世界へ設計図を settled で読み直しても正味の変化が無い**
   * (編集の世界そのものが設計図と同じ。変化を読めなかった後のずれは、これでしか見えない)。編集の世界は、戻しで作り直されるので
   * 手ごとに取り直す。`everyHand` は 1 手ごとの追加の確かめ、`atEnd` は 1 本の終わりの確かめ
   */
  async function randomHands(
    rounds: number,
    everyHand: (editor: Editor, engine: Engine, i: number, last: boolean, what: string) => void,
    atEnd: (editor: Editor, engine: Engine, what: string) => void,
  ): Promise<void> {
    let seed = 0x3b
    const below = (n: number): number => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
      return Math.floor((seed / 2 ** 32) * n)
    }
    const SIZE = 5
    const HIGH = 11
    const HANDS = 80
    /**
     * 手の数: 使った・なぞって通った (同じ置き方で、押し始めでない)・違う向きへ置き直した・向き替えの失敗を元の向きの置き直しで戻した・
     * 手の列から作り直した・列を畳んだ・RB を置いた・終わった時に予約が残っていた手
     */
    const count = { used: 0, passed: 0, turned: 0, restored: 0, rebuilt: 0, folded: 0, rb: 0, pending: 0 }
    /** 盤面の端のマスで、設計図が変わった手の数 (低い側 = x か z が 0・高い側 = x か z が 15) */
    const edge = { low: 0, high: 0 }
    const delays = new Set<string>()
    const tools = new Set<string>()
    for (let round = 0; round < rounds; round++) {
      const editor = new Editor(fileSource())
      const engine = await editor.ready()
      /** 盤面の全マス (範囲の全部。何も無いマスは空気) を、設計図のとおりの StateId で並べる */
      const cellsOf = (board: Board) => {
        const list: CellChange[] = []
        const { x: bx, y: by, z: bz } = board.bounds
        for (let y = by[0]; y <= by[1]; y++) {
          for (let z = bz[0]; z <= bz[1]; z++) {
            for (let x = bx[0]; x <= bx[1]; x++) list.push({ x, y, z, state: board.blocks.get(cellKey(x, y, z)) ?? 'air' })
          }
        }
        const { cells, unknown } = toEngineCells(engine.states, list)
        expect(unknown).toEqual([])
        return cells
      }
      const step = vi.spyOn(RustWorld.prototype, 'step')
      const hands: string[] = []
      // 3 本に 1 本は、窓を盤面の高い側の角 (x と z が 11〜15) に置く。残りは低い側の角 (0〜4)
      const corner = round % 3 === 2 ? HIGH : 0
      for (let i = 0; i < HANDS; i++) {
        const [x, z] = [corner + below(SIZE), corner + below(SIZE)]
        const here = editor.board.blocks.get(cellKey(x, 1, z)) ?? 'air'
        // リピーターのあるマスでは、4 回に 2 回は同じ向き (使う)、1 回は違う向き (置き直す)、1 回はほかのマスと同じ乱数の道具
        const facing = here.startsWith('repeater[') ? prop(here, 'facing') : undefined
        const kind = facing === undefined ? 3 : below(4)
        const tool = kind < 3 ? 'repeater' : TOOLS[below(TOOLS.length)]
        const list = tool === 'eraser' ? [] : ORIENTATIONS[tool]
        const o = kind < 2 ? dio(facing as Facing)
          : kind === 2 ? list.filter(c => c.facing !== facing)[below(3)]
            : list.length === 0 ? null : list[below(list.length)]
        // 4 回に 1 回は、押したまま動かした時の呼び方
        const start = below(4) !== 0
        hands.push(`${tool}${o === null ? '' : `[${o.face ?? ''} ${o.facing}]`} (${x}, 1, ${z})${start ? '' : ' なぞり'}`)
        const what = `${round} 本目の ${i} 手目: ${hands[i]} (手前は ${here})`
        const worldBefore = editor.world
        const movesBefore = editor.design.moves.length
        const result = editor.edit(tool, x, 1, z, o, start)
        if (editor.world !== worldBefore) count.rebuilt++
        else if (result === 'unchanged' && tool !== 'eraser' && here !== 'air' && isSameBlock(here, placeState(tool, o))) count.restored++
        if (editor.design.moves.length < movesBefore) count.folded++
        if (tool === 'redstone_block' && result === 'changed') count.rb++
        if (/予約 \d+ 件は、開始の後に動く/.test(editor.getSnapshot().message)) count.pending++
        expect(editor.getSnapshot().status, what).toBe(0)
        if (result === 'changed' && (x === 0 || z === 0)) edge.low++
        if (result === 'changed' && (x === 15 || z === 15)) edge.high++
        const same = tool === 'repeater' && facing !== undefined && facing === o?.facing
        if (same && start) {
          count.used++
          expect(result, what).toBe('changed')
          const next = (Number(prop(here, 'delay')) % 4) + 1
          expect(editor.board.blocks.get(cellKey(x, 1, z)), what).toBe(here.replace(/delay=\d/, `delay=${next}`))
        } else if (same) {
          count.passed++
          expect(result, what).toBe('same')
          expect(editor.board.blocks.get(cellKey(x, 1, z)), what).toBe(here)
        } else if (tool === 'repeater' && facing !== undefined) {
          count.turned++
          expect(result, what).toBe('changed')
          expect(prop(editor.board.blocks.get(cellKey(x, 1, z)) ?? '', 'delay'), what).toBe('1')
        }
        // 編集の世界の全マスが設計図と同じ: 設計図を編集の世界へ settled で読み直しても、正味の変化が 1 つも無い
        // (違うマスがあれば、そのマスが列に出る。空気のマスも書くので、世界にだけある物も出る)。予約は消えない
        const world = editor.world
        if (world === null) throw new Error(`編集の世界が無い: ${what}`)
        expect(world.load(cellsOf(editor.board), 'settled'), what).toBe(0)
        expect(readChanges(world, engine.states), what).toEqual([])
        everyHand(editor, engine, i, i === HANDS - 1, what)
      }
      expect(step).not.toHaveBeenCalled()
      step.mockRestore()
      for (const [k, s] of editor.board.blocks) {
        if (k.split(',')[1] !== '1') continue
        tools.add(s.slice(0, s.indexOf('[') < 0 ? undefined : s.indexOf('[')))
        if (s.startsWith('repeater[')) delays.add(`${prop(s, 'facing')} ${prop(s, 'delay')}`)
      }
      atEnd(editor, engine, `${round} 本目 (手: ${hands.join(' / ')})`)
      editor.dispose()
    }
    if (rounds < 60) return
    // 乱数が素通りしていない: 使った・なぞって通った・向きを替えた回数・置き直しで戻した回数・作り直した回数・畳んだ回数・RB を置いた回数・
    // 予約の残った手・盤面の端の両側・4 向き × 4 遅延の全部・全部の素子が最後の設計図に出た (#71 で数え直した。境は測った数の 8 割ほど)
    console.log(`[editor.test 乱数の手] ${JSON.stringify({ ...count, ...edge, delays: delays.size })}`)
    expect(count.used).toBeGreaterThan(200)
    expect(count.passed).toBeGreaterThan(60)
    expect(count.turned).toBeGreaterThan(150)
    expect(count.restored).toBeGreaterThan(10)
    expect(count.rebuilt).toBeGreaterThan(0)
    expect(count.folded).toBeGreaterThan(0)
    expect(count.rb).toBeGreaterThan(350)
    expect(count.pending).toBeGreaterThan(1000)
    expect(edge.low).toBeGreaterThan(400)
    expect(edge.high).toBeGreaterThan(200)
    expect(delays.size).toBe(16)
    expect([...tools].sort()).toEqual(['lever', 'redstone_block', 'redstone_lamp', 'redstone_wire', 'repeater', 'stone', 'stone_button'])
  }

  /** 1 本の終わりの 2 つの世界の比べで数える物: 予約の残った本・開始の後の 24 tick に変化のあった本 */
  const runs = { pending: 0, active: 0 }

  /**
   * 2 つの世界の要約の値が同じで、24 tick の毎 tick の変化の列と要約の値が同じで、同じ入力 (レバー・ボタン・リピーターを全部使う) に
   * 毎 tick 同じ変化を返すこと (#71。前は「どちらも 8 tick 変わらない」を見ていたが、RB があると予約が溜まり、開始の後に動く)。
   * 違った時の中身は変化の列で出す。1 tick ずつ読む (変化の列は正味なので、まとめると、点いて消えた物が出ない)。
   * 予約の一覧の比べは、要約に入るので重ねない
   */
  function expectSameRuns(engine: Engine, board: Board, a: RustWorld, b: RustWorld, names: readonly [string, string], last: string): void {
    expect(a.stateSummary(), `要約: ${last}`).toBe(b.stateSummary())
    if (a.scheduledTicks().ticks.length > 0) runs.pending++
    let active = false
    for (let t = 1; t <= 24; t++) {
      expect(a.step(1), `${names[0]} tick ${t}: ${last}`).toBe(0)
      const changes = readChanges(a, engine.states)
      expect(b.step(1), `${names[1]} tick ${t}: ${last}`).toBe(0)
      expect(readChanges(b, engine.states), `tick ${t}: ${last}`).toEqual(changes)
      expect(a.stateSummary(), `要約 tick ${t}: ${last}`).toBe(b.stateSummary())
      if (changes.length > 0) active = true
    }
    if (active) runs.active++
    const pressed = [...board.blocks].filter(([, s]) => /^(lever|stone_button|repeater)\[/.test(s)).map(([k]) => k.split(',').map(Number) as P3)
    const both = (what: string, act: (w: RustWorld) => number) => {
      const [x, y] = [a, b].map(w => {
        const status = act(w)
        return { status, changes: readChanges(w, engine.states) }
      })
      expect(x, `${what}: ${last}`).toEqual(y)
      expect(x.status, `${what}: ${last}`).toBe(0)
    }
    for (const p of pressed) {
      both(`(${p.join(', ')}) を使う`, w => w.use(...p))
      for (let t = 1; t <= 10; t++) both(`(${p.join(', ')}) を使って ${t} tick`, w => w.step(1))
    }
  }

  // E1。1 手ごとの buildWorld は重いので (CI で既定の 5 秒を超える)、8 手ごとと最後の手で見る
  it('編集の世界は、手の列を入れ直した世界と同じ (乱数の手。RB も置く・リピーターも使う・なぞる・置き直す・畳む): 入れ直した盤面は設計図と 1 字も違わず、要約が同じで、24 tick の毎 tick の変化と要約が同じで、同じ入力に毎 tick 同じ変化を返す', { timeout: 30_000 }, async () => {
    runs.pending = 0
    runs.active = 0
    await randomHands(
      60,
      (editor, engine, i, last, what) => {
        if (i % 8 !== 7 && !last) return
        const built = buildWorld(engine, editor.design)
        expect(built.differs, what).toEqual([])
        // 畳んだ列から入れ直しても、編集の世界と要約が同じ (#71)
        expect(built.summaryDiffers, what).toBe(false)
        expect(built.status, what).toBe(0)
        built.world.dispose()
      },
      (editor, engine, last) => {
        const built = buildWorld(engine, editor.design)
        expect(built.differs, last).toEqual([])
        expect(sorted(built.board), last).toEqual(sorted(editor.board))
        expectSameRuns(engine, editor.board, editor.world as RustWorld, built.world, ['編集の世界', '入れ直した世界'], last)
        built.world.dispose()
      },
    )
    // 予約を持って終わる本と、開始の後に動く本がある (RB が乱数の手に入った証。境は測った数の 8 割ほど)
    console.log(`[editor.test 乱数の手] 予約の残った本 ${runs.pending}・動いた本 ${runs.active}`)
    expect(runs.pending).toBeGreaterThan(45)
    expect(runs.active).toBeGreaterThan(44)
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
    let onlyBreak = 0
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) => real.rse_input(h, kind, section, x, y, z, arg) | extra | (kind === KIND_BREAK ? onlyBreak : 0),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    extra = ENGINE_STATUS.UNIMPLEMENTED
    expect(editor.edit('dust', 2, 1, 2)).toBe('changed')
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.UNIMPLEMENTED)
    expect(editor.getSnapshot().message).toContain('UNIMPLEMENTED')
    // 置き換えの塊の状態コードは、2 手の OR (壊す方だけに立っても出す)
    extra = 0
    onlyBreak = ENGINE_STATUS.CHAIN_LIMIT
    expect(editor.edit('dust', 4, 1, 4)).toBe('changed')
    expect(editor.edit('lamp', 4, 1, 4)).toBe('changed')
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.CHAIN_LIMIT)
    onlyBreak = 0
    extra = ENGINE_STATUS.UNIMPLEMENTED
    // 使う・消すも。状態コードが立っても、通った手は列に足す (足さないと、開始で消える)。消すのは、前のどの手の後とも違う状態になる
    // (2, 1, 2) のダスト (リピーターを消すと、置く前と全く同じ状態に戻って畳まれる。#71)
    for (const [tool, x, z] of [['repeater', 6, 6], ['repeater', 6, 6], ['eraser', 2, 2]] as const) expect(editor.edit(tool, x, 1, z), tool).toBe('changed')
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.UNIMPLEMENTED)
    expect(editor.design.moves.map(m => m.kind)).toEqual(['place', 'place', 'break', 'place', 'place', 'use', 'break'])
    extra = 0
    expect(editor.edit('lamp', 3, 1, 2)).toBe('changed')
    expect(editor.getSnapshot().status).toBe(0)
    const built = buildWorld(odd, editor.design)
    expect(built.differs).toEqual([])
    built.world.dispose()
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
    // 「壊したが置けなかった」(列が伸びた手) は覚えない: 同じ要求の 2 回目は、空のマスへの断りとして入れ直す
    const bare = editor.design
    const tried = vi.spyOn(RustWorld.prototype, 'place')
    expect(editor.edit('lever', 5, 1, 5, wall('west'), false)).toBe('unchanged')
    expect(tried).toHaveBeenCalledTimes(1)
    expect(editor.board).toBe(bare.board)
    expect(editor.design.moves).toBe(bare.moves)
    expect(editor.getSnapshot().message)
      .toBe('(5, 1, 5) には壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (6, 1, 5) に、こちらを向いた頑丈な面が無い')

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
    // 1 回目は押し始め、2 回目は同じ押しの中で動かした時 (start = false)
    for (const n of [1, 2]) {
      expect(editor.edit('lever', 3, 1, 3, wall('west'), n === 1), `${n} 回目`).toBe('unchanged')
      expect(editor.board, `${n} 回目`).toBe(before)
      expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('north'))
      expect(editor.board.blocks.get(cellKey(4, 1, 3))).toBe(dust)
      expect(editor.getSnapshot()).toMatchObject({ status: 0, message: refused })
    }
    // 1 回目は 壊す → 新しい向き (断り) → 元の向きで置き直す (要約が塊の前と同じなので、作り直さない。#71)。
    // 2 回目は覚えで答え、エンジンへ入れない。文は 1 回目だけ変わる (2 回目は同じ snapshot)
    expect([breakBlock.mock.calls.length, place.mock.calls.length]).toEqual([1, 2])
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
    expect(() => editor.edit('repeater', 2, 1, 2, wall('north'))).toThrow(RangeError)
    expect(() => editor.edit('lever', 2, 1, 2, dio('north'))).toThrow(RangeError)
    expect(place).not.toHaveBeenCalled()
    // 消しゴムは向きを読まない
    expect(editor.edit('eraser', 2, 1, 2, wall('north'))).toBe('same')
    editor.dispose()
  })

  // ---- 手の列・入れ直し (design.ts) との継ぎ目 ----

  /** 窓口の呼び出しを数える Engine (読み込んだマスの数・入力の数) */
  function countingEngine(): { engine: Engine; loads: number[]; inputs: number } {
    const seen = { loads: [] as number[], inputs: 0 }
    const engine = patchedEngine(real => ({
      rse_load: (h, ptr, n, mode) => {
        seen.loads.push(n)
        return real.rse_load(h, ptr, n, mode)
      },
      rse_input: (...args: Parameters<RseExports['rse_input']>) => {
        seen.inputs++
        return real.rse_input(...args)
      },
    }))
    return Object.assign(seen, { engine })
  }

  /**
   * 置き直しで要約が戻らない形を作る (#71): (rx, 1, rz) に、入力が RB のリピーターを置く (RB はリピーターの入力側の隣)。
   * リピーターは予約を持ち、隣の向き替えの壊す・置くの近隣更新のたびに予約を積み直そうとして、予約順のカウンターが進む
   * (重複で捨てる予約でも進む)。だから、その隣で向き替えが断られると、置き直しても要約が戻らず、手の列から作り直す
   */
  const PENDING_IN: Readonly<Record<Facing, readonly [number, number]>> = { west: [-1, 0], east: [1, 0], north: [0, -1], south: [0, 1] }
  function pendingRepeater(editor: Editor, rx: number, rz: number, facing: Facing): void {
    const [dx, dz] = PENDING_IN[facing]
    expect(editor.edit('redstone_block', rx + dx, 1, rz + dz)).toBe('changed')
    expect(editor.edit('repeater', rx, 1, rz, dio(facing))).toBe('changed')
    expect(editor.getSnapshot().message).toMatch(/。予約 \d+ 件は、開始の後に動く \(編集の間は時間が止まっている\)$/)
  }

  /** 設計図の盤面を、編集の世界へ settled で読み直しても正味の変化が無い (編集の世界そのものが設計図と同じ) */
  function expectWorldIsBoard(editor: Editor, what: string): void {
    const engine = editor.engine as Engine
    const world = editor.world as RustWorld
    const list: CellChange[] = []
    for (let y = 0; y <= 1; y++) {
      for (let z = 0; z <= 15; z++) {
        for (let x = 0; x <= 15; x++) list.push({ x, y, z, state: editor.board.blocks.get(cellKey(x, y, z)) ?? 'air' })
      }
    }
    world.load(toEngineCells(engine.states, list).cells, 'settled')
    expect(readChanges(world, engine.states), what).toEqual([])
  }

  const labels = (editor: Editor) => editor.design.moves.map(moveLabel)
  const DUST = 'redstone_wire[east=none,north=none,power=0,south=none,west=none]'
  const LEVER = (face: string, facing: string) => `lever[face=${face},facing=${facing},powered=false]`

  // E5
  it('手の列: 通った手 (変化のあった手) だけを、入れた順に足す。置き換えは break → place。断り・同じ置き方・範囲の外・準備の前は足さない。先に取った設計図は変わらない。前と全く同じ状態に戻ると、そこまで畳む (列は通った手の全部ではない)', async () => {
    const wait = deferred<Engine>()
    const editor = new Editor(fileSource(wait.promise))
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')                       // 準備の前
    expect(editor.design.moves).toEqual([])
    wait.resolve(await loadEngineFromFiles())
    await editor.ready()
    expect(editor.edit('dust', 1, 1, 1)).toBe('changed')                       // 置く
    const first = editor.design
    expect(editor.edit('dust', 1, 1, 1)).toBe('same')                          // 同じ置き方
    expect(editor.edit('dust', 1, 0, 1)).toBe('refused')                       // 床
    expect(editor.edit('dust', 16, 1, 1)).toBe('refused')                      // 範囲の外
    expect(editor.edit('lever', 5, 1, 5, wall('west'))).toBe('unchanged')      // 断り (支えが無い)
    expect(editor.design.moves).toBe(first.moves)                              // 列は同じ参照のまま
    expect(editor.edit('lamp', 1, 1, 1)).toBe('changed')                       // 置き換え
    expect(editor.edit('repeater', 2, 1, 1)).toBe('changed')                   // 置く
    expect(editor.edit('repeater', 2, 1, 1)).toBe('changed')                   // 使う
    expect(editor.edit('repeater', 2, 1, 1, dio('north'))).toBe('changed')     // 向き替え
    expect(editor.edit('repeater', 2, 1, 1, dio('north'), false)).toBe('same') // なぞって通った
    expect(editor.edit('lever', 1, 1, 1, wall('north'))).toBe('changed')       // 違うブロックへ: 壊したが置けなかった (支えの南が空)
    expect(labels(editor)).toEqual([
      `place ${DUST} (1, 1, 1)`,
      'break (1, 1, 1)', 'place redstone_lamp[lit=false] (1, 1, 1)',
      `place ${REPEATER('west', 1)} (2, 1, 1)`,
      'use (2, 1, 1)',
      'break (2, 1, 1)', `place ${REPEATER('north', 1)} (2, 1, 1)`,
      'break (1, 1, 1)',
    ])
    // 消すと、盤面も予約も時計も初めと全く同じ状態 (要約が同じ) に戻るので、列を初めの長さ (0) まで畳む (#71)
    expect(editor.edit('eraser', 2, 1, 1)).toBe('changed')                     // 消す
    expect(editor.edit('eraser', 2, 1, 1)).toBe('same')                        // 何も無いマスの消しゴム
    expect(labels(editor)).toEqual([])
    expect(editor.design.changeCount).toBe(0)
    // 先に取った設計図は、後の手で変わらない (盤面も列も)
    expect(first.moves.map(moveLabel)).toEqual([`place ${DUST} (1, 1, 1)`])
    expect(first.board.blocks.get(cellKey(1, 1, 1))).toContain('redstone_wire[')
    expect(editor.design.board).toBe(editor.board)
    // 入れ直した盤面は設計図と同じ
    const built = buildWorld(editor.engine as Engine, editor.design)
    expect(built.differs).toEqual([])
    built.world.dispose()
    editor.dispose()
  })

  it('手の列: 入力が trap でない例外を投げたら、その手は足さず、それまでに通った手だけを足す (置き換えの壊した分)', async () => {
    let refuse = false
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => (refuse && kind === KIND_PLACE ? ABI_STATUS.ARGUMENT : real.rse_input(h, kind, ...rest)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    // ダストを 2 つ並べる。(6, 1, 6) を壊した後の盤面 ((7, 1, 6) だけの点のダスト) は、前のどの手の後とも違うので畳まれない (#71)
    editor.edit('dust', 6, 1, 6)
    editor.edit('dust', 7, 1, 6)
    refuse = true
    expect(editor.edit('lamp', 6, 1, 6)).toBe('changed')
    expect(editor.edit('lamp', 9, 1, 6)).toBe('refused')
    refuse = false
    expect(labels(editor)).toEqual([`place ${DUST} (6, 1, 6)`, `place ${DUST} (7, 1, 6)`, 'break (6, 1, 6)'])
    expectWorldIsBoard(editor, '例外の後')
    // 断りの覚えには入っていない (入力が投げたのは、断りではない): 同じ要求が、今度は通る
    expect(editor.edit('lamp', 9, 1, 6)).toBe('changed')
    editor.dispose()
  })

  // 条件 5: 入力は戻ったが、変化を読む所が投げた。入ったか分からないので、その手も列に足し、列から世界と盤面を作り直す
  const UNREAD: [string, (e: Editor) => EditResult, (e: Editor) => void][] = [
    ['空のマスへ置く', e => e.edit('lamp', 8, 1, 8), () => {}],
    ['置き換えの壊す方', e => e.edit('lamp', 8, 1, 8), e => void e.edit('dust', 8, 1, 8)],
    ['置き換えの置く方', e => e.edit('lamp', 8, 1, 8), e => void e.edit('dust', 8, 1, 8)],
    ['断られる place', e => e.edit('lever', 8, 1, 8, wall('west')), () => {}],
    ['使う', e => e.edit('repeater', 8, 1, 8), e => void e.edit('repeater', 8, 1, 8)],
    ['消す', e => e.edit('eraser', 8, 1, 8), e => void e.edit('dust', 8, 1, 8)],
    ['向き替えの壊す方', e => e.edit('repeater', 8, 1, 8, dio('north')), e => void e.edit('repeater', 8, 1, 8)],
    ['向き替えの置く方', e => e.edit('repeater', 8, 1, 8, dio('north')), e => void e.edit('repeater', 8, 1, 8)],
  ]
  /** 2 手目 (置く方) で投げる物 */
  const SECOND = new Set(['置き換えの置く方', '向き替えの置く方'])
  /** 作り直した後の、押したマス */
  const LEFT: Readonly<Record<string, string | undefined>> = {
    空のマスへ置く: 'redstone_lamp[lit=false]', 置き換えの置く方: 'redstone_lamp[lit=false]', 使う: REPEATER('west', 2), 向き替えの置く方: REPEATER('north', 1),
  }
  for (const [name, act, setup] of UNREAD) {
    for (const drained of [false, true]) {
      it(`変化を読む所が投げる (${name}・${drained ? '読み出した後' : '読む前'}): その手も列に足して作り直すので、編集の世界・設計図・手の列がずれない`, async () => {
        // 何回目の rse_changes で投げるか (0 は投げない)。読み出した後 = 本物を呼んで窓を空にしてから、無かったことにする
        let arm = 0
        const odd = patchedEngine(real => ({
          rse_changes: (h, lenOut) => {
            if (arm > 0 && --arm === 0) {
              if (drained) real.rse_changes(h, lenOut)
              return 0
            }
            return real.rse_changes(h, lenOut)
          },
        }))
        const source = fileSource(Promise.resolve(odd))
        const editor = new Editor(source)
        await editor.ready()
        expect(editor.edit('dust', 7, 1, 8)).toBe('changed')
        setup(editor)
        const before = editor.design.moves.length
        arm = SECOND.has(name) ? 2 : 1
        const result = act(editor)
        expect(arm).toBe(0)
        expect(source.reloads).toBe(0)
        expect(editor.getSnapshot().engine).toBe('ready')
        expect(editor.getSnapshot().message).toContain('変化を読めなかったので、手順から編集の世界を作り直した')
        // 断られる place は、足されても入れ直しでまた断られるだけ (盤面は変わらない)
        expect(result).toBe(name === '断られる place' ? 'unchanged' : 'changed')
        expect(editor.design.moves.length).toBe(before + (SECOND.has(name) ? 2 : 1))
        expectWorldIsBoard(editor, '作り直した後')
        // 次の手の後も、入れ直した盤面は設計図と同じで、編集の世界も設計図と同じ
        expect(editor.edit('stone', 9, 1, 8)).toBe('changed')
        const built = buildWorld(editor.engine as Engine, editor.design)
        expect(built.differs).toEqual([])
        built.world.dispose()
        expectWorldIsBoard(editor, '次の手の後')
        expect(editor.board.blocks.get(cellKey(8, 1, 8))).toBe(LEFT[name])
        editor.dispose()
      })
    }
  }

  it('変化を読めず、作り直しでも読めなければ、failed で止まる (refused)。「読み直す」で、足した手の入った列から戻れる', async () => {
    let broken = false
    const odd = patchedEngine(real => ({ rse_changes: (h, lenOut) => (broken ? 0 : real.rse_changes(h, lenOut)) }))
    const source = fileSource(Promise.resolve(odd))
    const editor = new Editor(source)
    await editor.ready()
    expect(editor.edit('dust', 7, 1, 8)).toBe('changed')
    broken = true
    expect(editor.edit('lamp', 8, 1, 8)).toBe('refused')
    expect(source.reloads).toBe(0)
    expect(editor.getSnapshot()).toMatchObject({ engine: 'failed', states: null })
    expect(editor.getSnapshot().message).toMatch(/^編集の世界を作れない/)
    await expect(editor.ready()).rejects.toThrow('changes')
    await editor.recover()
    expect(editor.board.blocks.get(cellKey(8, 1, 8))).toBe('redstone_lamp[lit=false]')
    expectWorldIsBoard(editor, '戻った後')
    editor.dispose()
  })

  // E6
  it('editor.ts は、世界の place・breakBlock・use・input・load・step を呼ばない (手を入れるのは design.ts の applyMove だけ)', () => {
    const FORBIDDEN = new Set(['place', 'breakBlock', 'use', 'input', 'load', 'step'])
    /** `….名前(…)` の呼び出しのうち、禁じた名前の物 (構文木で数える。注と文字列は数えない) */
    const calls = (name: string, text: string): string[] => {
      const sf = ts.createSourceFile(name, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS)
      const found: string[] = []
      const walk = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && FORBIDDEN.has(node.expression.name.text)) {
          found.push(node.expression.name.text)
        }
        ts.forEachChild(node, walk)
      }
      walk(sf)
      return found.sort()
    }
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf-8')
    expect(calls('editor.ts', read('editor.ts'))).toEqual([])
    // 見張りが効くこと: 手を入れる所 (design.ts) は拾い、注と文字列は拾わない
    expect(calls('design.ts', read('design.ts'))).toEqual(['breakBlock', 'load', 'place', 'use'])
    expect(calls('x.ts', "// world.place(1)\nconst s = 'world.step(1)'\nw.input('use', 'A', 0, 0, 0); w?.step(2)")).toEqual(['input', 'step'])
  })

  // E3
  for (const pending of [false, true]) {
    it(pending
      ? '置き直しの失敗の戻し (要約が戻らない時): 予約を持つリピーターの隣では、元の向きで置き直しても予約順のカウンターが進むので、手の列から編集の世界を作り直す (古い世界は捨てる・列は伸びない・設計図は同じ参照)。続きは、失敗の無い流れと 1 手ずつ同じ'
      : '置き直しの失敗の戻し: 元の向きで置き直し、要約が塊の前と同じなら、作り直さない (#71。世界は同じ・列は伸びない・設計図は同じ参照)。続きは、失敗の無い流れと 1 手ずつ同じ', async () => {
      const editor = new Editor(fileSource())
      const plain = new Editor(fileSource())
      await Promise.all([editor.ready(), plain.ready()])
      // pending の時は、(2, 1, 3) の北向きのリピーターの入力側 (2, 1, 2) に RB を置き、リピーターに予約を持たせる
      const first: [Tool, number, number, Orientation | null][] = [
        ...(pending ? [['redstone_block', 2, 2, null] as [Tool, number, number, null]] : []),
        ['stone', 3, 4, null], ['lever', 3, 3, wall('north')], ['dust', 4, 3, null], ['repeater', 2, 3, dio('north')], ['repeater', 2, 3, dio('north')],
      ]
      for (const [tool, x, z, o] of first) expect(editor.edit(tool, x, 1, z, o)).toBe(plain.edit(tool, x, 1, z, o))
      const before = editor.design
      const old = editor.world as RustWorld
      const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
      // 西向き (支えは東の隣のダスト。頑丈でない) には替えられない
      expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
      expect(createWorld).toHaveBeenCalledTimes(pending ? 1 : 0)
      expect(old.disposed).toBe(pending)
      if (pending) expect(editor.world).not.toBe(old)
      else expect(editor.world).toBe(old)
      expect(editor.board).toBe(before.board)
      expect(editor.design.moves).toBe(before.moves)
      expect(editor.getSnapshot().message)
        .toBe('(3, 1, 3) のレバーの向きを変えられなかった: 支えにする東の隣 (4, 1, 3) に、こちらを向いた頑丈な面が無い。前の向きのまま'
          + (pending ? '。予約 1 件は、開始の後に動く (編集の間は時間が止まっている)' : ''))
      expectWorldIsBoard(editor, '戻しの後')
      const rest: [Tool, number, number, Orientation | null][] = [
        ['repeater', 2, 3, dio('north')], ['eraser', 4, 3, null], ['lamp', 4, 3, null], ['lever', 3, 3, wall('west')],
        ['eraser', 3, 4, null], ['dust', 3, 4, null], ['eraser', 4, 3, null],
      ]
      for (const [tool, x, z, o] of rest) {
        expect(editor.edit(tool, x, 1, z, o), `${tool} (${x}, 1, ${z})`).toBe(plain.edit(tool, x, 1, z, o))
        expect(sorted(editor.board), `${tool} (${x}, 1, ${z})`).toEqual(sorted(plain.board))
        expect(labels(editor)).toEqual(labels(plain))
        expect(editor.design.summary, `${tool} (${x}, 1, ${z})`).toBe(plain.design.summary)
      }
      editor.dispose()
      plain.dispose()
    })
  }

  /**
   * 向き替えの塊の place だけを数え、構えた後の 2 回目 (= 元の向きの置き直し) を壊す Engine (#71)。
   * 1 回目は新しい向きの place (支えが無いので断られる)。3 回目からは本物 (作り直しの入れ直し)
   */
  function breakingRestore(broken: (real: RseExports, ...args: Parameters<RseExports['rse_input']>) => number) {
    const seen = { armed: false, places: 0 }
    const engine = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => {
        if (seen.armed && args[1] === KIND_PLACE && ++seen.places === 2) return broken(real, ...args)
        return real.rse_input(...args)
      },
    }))
    return Object.assign(seen, { engine })
  }

  // E3 (置き直しが投げた時。方針 §3 の 5・条件 3)
  it('置き直しの失敗の戻しで、元の向きの place が trap: trap の道 (入れる前の設計図に戻し、Engine を 1 回読み直して列から作り直す)', async () => {
    const odd = breakingRestore(() => {
      throw new WebAssembly.RuntimeError('unreachable')
    })
    const source = fileSource(Promise.resolve(odd.engine))
    const editor = new Editor(source)
    await editor.ready()
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    odd.armed = true
    // 西向き (支えは東の隣 (4, 1, 3)。空) には替えられない
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('refused')
    expect(odd.places).toBe(2)
    expect(editor.getSnapshot().message).toMatch(/^\(3, 1, 3\) のレバーを元の向きに置き直す所で wasm の中の trap が起きた/)
    await editor.ready()
    expect(source.reloads).toBe(1)
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    expectWorldIsBoard(editor, '読み直した後')
    editor.dispose()
  })

  it('置き直しの失敗の戻しで、元の向きの place が trap でない例外: 作り直しの道 (同じ Engine で列から編集の世界を作り直す。読み直さない)', async () => {
    const odd = breakingRestore(() => ABI_STATUS.ARGUMENT)
    const source = fileSource(Promise.resolve(odd.engine))
    const editor = new Editor(source)
    const engine = await editor.ready()
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    const old = editor.world as RustWorld
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    odd.armed = true
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    // 新しい向き・壊した置き直し・作り直しの入れ直しの 1 手
    expect(odd.places).toBe(3)
    expect(createWorld).toHaveBeenCalledTimes(1)
    expect(source.reloads).toBe(0)
    expect(odd.engine.stopped).toBe(false)
    expect(old.disposed).toBe(true)
    expect(editor.world).not.toBe(old)
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    expectWorldIsBoard(editor, '作り直した後')
    const built = buildWorld(engine, editor.design)
    expect(built.differs).toEqual([])
    expect(built.summaryDiffers).toBe(false)
    built.world.dispose()
    editor.dispose()
  })

  it('置き直しの失敗の戻しは、壊して置き直すのではない: 遅延 3 のリピーターの向き替えが断られても、遅延は 3 のまま', async () => {
    // 北向き (facing=north) のリピーターの place だけを断る疑似の Engine (何もせずに 0 を返す)
    const north = (await loadEngineFromFiles()).states.id(REPEATER('north', 1)) as number
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) => (kind === KIND_PLACE && arg === north ? 0 : real.rse_input(h, kind, section, x, y, z, arg)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    for (let i = 0; i < 3; i++) expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    const before = editor.board
    expect(before.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 3))
    expect(editor.edit('repeater', 6, 1, 6, dio('north'))).toBe('unchanged')
    expect(editor.board).toBe(before)
    expect(editor.getSnapshot().message).toContain('(6, 1, 6) のリピーターの向きを変えられなかった')
    expectWorldIsBoard(editor, '戻しの後')
    // 編集の世界でも遅延 3: 使うと 4 になる
    expect(editor.edit('repeater', 6, 1, 6)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(6, 1, 6))).toBe(REPEATER('west', 4))
    editor.dispose()
  })

  it('戻しで入れ直した盤面が設計図と違ったら (列に無い入力が編集の世界に入っていた)、設計図を入れ直した盤面に直して知らせる', async () => {
    const editor = new Editor(fileSource())
    const engine = await editor.ready()
    // 編集の流れを通さずに、編集の世界へ石を直に入れる (手の列にも設計図にも無い)。その石を支えに、壁付きのレバーを置く
    const world = editor.world as RustWorld
    world.place(4, 1, 3, engine.states.id('stone') as number)
    readChanges(world, engine.states)
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('changed')
    expect(editor.edit('lever', 9, 1, 9)).toBe('changed')
    // (9, 1, 9) の東に予約を持つリピーターを置く: 置き直しで要約が戻らないので、戻しは手の列から作り直す (#71。戻る時は、列に無い
    // 入力のずれを、向き替えの失敗では直さず、開始の要約の比べで見つける)
    pendingRepeater(editor, 10, 9, 'east')
    const before = editor.design
    // 離れたマスの向き替えが断られて、戻しが走る: 入れ直した盤面には、石も、それを支えにしたレバーも無い
    expect(editor.edit('lever', 9, 1, 9, wall('north'))).toBe('changed')
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board.blocks.has(cellKey(3, 1, 3))).toBe(false)
    expect(editor.board.blocks.get(cellKey(9, 1, 9))).toBe(LEVER('floor', 'north'))
    expect(editor.getSnapshot().message).toBe(
      '(9, 1, 9) のレバーの向きを変えられなかった: 支えにする南の隣 (9, 1, 10) に、こちらを向いた頑丈な面が無い。前の向きのまま'
      + '。入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 3))ので、設計図を直した'
      + '。予約 1 件は、開始の後に動く (編集の間は時間が止まっている)',
    )
    expectWorldIsBoard(editor, '直した後')
    // 直した回は覚えない。2 回目は直った世界で試し直し (知らせは無い)、3 回目から覚えで答える
    const fixed = editor.board
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    for (const made of [1, 1]) {
      expect(editor.edit('lever', 9, 1, 9, wall('north'), false)).toBe('unchanged')
      expect(createWorld).toHaveBeenCalledTimes(made)
      expect(editor.board).toBe(fixed)
      expect(editor.getSnapshot().message)
        .toBe('(9, 1, 9) のレバーの向きを変えられなかった: 支えにする南の隣 (9, 1, 10) に、こちらを向いた頑丈な面が無い。前の向きのまま'
          + '。予約 1 件は、開始の後に動く (編集の間は時間が止まっている)')
    }
    editor.dispose()
  })

  // E4。完了条件の読み替え (承認済み): 同じマス・同じ置きたい状態は、手の列が変わらない間は 1 回。違うマスはマスごとに 1 回。
  // 間に通った手が入れば、同じマスも試し直す
  // E4 (#48 の完了条件の読み替え。#71 でユーザが承認した読み替え: 置き直しで戻れば 0 回)
  for (const pending of [false, true]) {
    it(pending
      ? '失敗の覚え (置き直しで戻らない時): 支えの側に予約を持つリピーターがあると作り直す。なぞり 1 回 (押し始め + 同じマスの押し直し 5 回) で、世界を作るのは 1 回。2 つのマスを交互になぞっても 2 回。断りと押し始めを挟んでも増えない'
      : '失敗の覚え: なぞり 1 回 (押し始め + 同じマスの押し直し 5 回) で、置き直しで戻るので世界を作るのは 0 回 (#71)。2 つのマスを交互になぞっても 0 回。断りと押し始めを挟んでも、エンジンへ入れ直さない', async () => {
      const editor = new Editor(fileSource())
      await editor.ready()
      for (const [x, z] of [[3, 3], [6, 6]] as const) {
        expect(editor.edit('lever', x, 1, z)).toBe('changed')
        // pending の時は、西向きの支えの側 (東の隣) に、入力が RB の東から来るリピーターを置く (頑丈でないので、支えにはならない)
        if (pending) pendingRepeater(editor, x + 1, z, 'east')
      }
      const before = editor.design
      const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
      const place = vi.spyOn(RustWorld.prototype, 'place')
      const note = pending ? '。予約 2 件は、開始の後に動く (編集の間は時間が止まっている)' : ''
      const refused = (x: number, z: number) =>
        `(${x}, 1, ${z}) のレバーの向きを変えられなかった: 支えにする東の隣 (${x + 1}, 1, ${z}) に、こちらを向いた頑丈な面が無い。前の向きのまま${note}`
      for (let n = 0; n < 6; n++) {
        expect(editor.edit('lever', 3, 1, 3, wall('west'), n === 0), `${n} 回目`).toBe('unchanged')
        expect(editor.getSnapshot().message).toBe(refused(3, 3))
      }
      expect(createWorld).toHaveBeenCalledTimes(pending ? 1 : 0)
      // 戻る時は、新しい向きの place と、置き直しの place の 2 回だけ (覚えで答える後の 5 回は入れない)
      if (!pending) expect(place).toHaveBeenCalledTimes(2)
      // 2 つのマスを交互に 6 回: もう 1 つのマスの分の 1 回だけ増える (戻る時は増えない)
      for (let n = 0; n < 6; n++) {
        const [x, z] = n % 2 === 0 ? [6, 6] : [3, 3]
        expect(editor.edit('lever', x, 1, z, wall('west'), false), `交互 ${n} 回目`).toBe('unchanged')
        expect(editor.getSnapshot().message).toBe(refused(x, z))
      }
      expect(createWorld).toHaveBeenCalledTimes(pending ? 2 : 0)
      // 空のマスへの断り・押し始め・同じ置き方を挟んでも、覚えは消えない (手の列が変わっていない)
      const placed = place.mock.calls.length
      expect(editor.edit('lever', 10, 1, 10, wall('west'))).toBe('unchanged')
      expect(place).toHaveBeenCalledTimes(placed + 1)
      expect(editor.edit('lever', 3, 1, 3, LEVER_FLOOR)).toBe('same')
      expect(editor.edit('lever', 3, 1, 3, wall('west'), true)).toBe('unchanged')
      expect(editor.edit('lever', 6, 1, 6, wall('west'), true)).toBe('unchanged')
      // 同じ空のマスへの同じ要求の 2 回目は、place を呼ばない
      expect(editor.edit('lever', 10, 1, 10, wall('west'))).toBe('unchanged')
      expect(editor.getSnapshot().message).toBe(`(10, 1, 10) には壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (11, 1, 10) に、こちらを向いた頑丈な面が無い${note}`)
      expect(place).toHaveBeenCalledTimes(placed + 1)
      expect(createWorld).toHaveBeenCalledTimes(pending ? 2 : 0)
      expect(editor.design.moves).toBe(before.moves)
      expect(editor.board).toBe(before.board)
      editor.dispose()
    })
  }

  it('失敗の覚えの鍵は (マス, 置きたい状態): 断られた向きを、支えのある別のマスには置ける。同じマスでも、支えのある別の向きには替えられる。手の列が変われば試し直す', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('stone', 6, 1, 3)).toBe('changed')           // (5, 1, 3) の西向きの支え
    expect(editor.edit('stone', 3, 1, 4)).toBe('changed')           // (3, 1, 3) の北向きの支え
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    // (3, 1, 3) の西向きは断られる (東の隣が空)
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    // 空のマスへの断りも覚える
    expect(editor.edit('lever', 9, 1, 9, wall('west'))).toBe('unchanged')
    // 同じ向きを、支えのある別のマスには置ける (鍵からマスを落とすと、ここで置けない)。列が変わるので、覚えは全部忘れる
    const moves = editor.design.moves.length
    expect(editor.edit('lever', 5, 1, 3, wall('west'))).toBe('changed')
    expect(editor.design.moves.length).toBe(moves + 1)
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    // 同じマスでも、支えのある別の向きには替えられる (鍵から置きたい状態を落とすと、ここで替えられない)
    expect(editor.edit('lever', 3, 1, 3, wall('north'))).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('north'))
    // 支えを置けば (手の列が変わる)、断られていた要求が通る
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    expect(editor.edit('stone', 4, 1, 3)).toBe('changed')
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 3))).toBe(WALL_LEVER('west'))
    editor.dispose()
  })

  it('失敗の覚えは、結果・文・状態コードを覚える: 間に別の状態コードが立っても、同じ要求には覚えた状態コードで答える', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_input: (...args: Parameters<RseExports['rse_input']>) => real.rse_input(...args) | extra }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    expect(editor.edit('lever', 7, 1, 7, wall('north'))).toBe('unchanged')
    const first = editor.getSnapshot()
    expect(first).toMatchObject({ status: 0, message: REFUSED_AT_777.north })
    // 別のマスへの断りで、状態コードが立つ (変化は無いので、手の列は変わらない)
    extra = ENGINE_STATUS.UNIMPLEMENTED
    expect(editor.edit('lever', 2, 1, 2, wall('north'))).toBe('unchanged')
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.UNIMPLEMENTED)
    const second = editor.getSnapshot().message
    expect(second).toContain('UNIMPLEMENTED')
    // 初めの要求は、エンジンへ入れずに、覚えた答え (状態コード 0) に戻る。2 つ目の要求は、覚えた状態コードと文
    const place = vi.spyOn(RustWorld.prototype, 'place')
    expect(editor.edit('lever', 7, 1, 7, wall('north'))).toBe('unchanged')
    expect(editor.getSnapshot()).toMatchObject({ status: 0, message: REFUSED_AT_777.north })
    extra = 0
    expect(editor.edit('lever', 2, 1, 2, wall('north'))).toBe('unchanged')
    expect(editor.getSnapshot()).toMatchObject({ status: ENGINE_STATUS.UNIMPLEMENTED, message: second })
    expect(place).not.toHaveBeenCalled()
    editor.dispose()
  })

  it('失敗の覚え (向き替えの側): 状態コードの立った失敗は、状態コードの名前を出し、結果・文・状態コードごと覚える', async () => {
    let extra = 0
    const west = (await loadEngineFromFiles()).states.id(WALL_LEVER('west')) as number
    // 状態コードは、断られる向きの place だけに立つ (戻しの入れ直しには立たない)
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) => real.rse_input(h, kind, section, x, y, z, arg) | (kind === KIND_PLACE && arg === west ? extra : 0),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    extra = ENGINE_STATUS.UNIMPLEMENTED
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('unchanged')
    // 元の向きで置き直して要約が戻るので、世界は作り直さない (#71)
    expect(createWorld).toHaveBeenCalledTimes(0)
    const answer = { status: ENGINE_STATUS.UNIMPLEMENTED, message: '(3, 1, 3) の壁付き・西向きのレバーで状態コード: UNIMPLEMENTED (未実装の経路を通った)' }
    expect(editor.getSnapshot()).toMatchObject(answer)
    // 間に、状態コードの立たない断り (変化は無いので、手の列は変わらない)
    extra = 0
    expect(editor.edit('lever', 9, 1, 9, wall('west'))).toBe('unchanged')
    expect(editor.getSnapshot().status).toBe(0)
    // 2 回目は、世界を作り直さずに、覚えた結果・文・状態コードで答える
    expect(editor.edit('lever', 3, 1, 3, wall('west'), false)).toBe('unchanged')
    expect(editor.getSnapshot()).toMatchObject(answer)
    expect(createWorld).toHaveBeenCalledTimes(0)
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    editor.dispose()
  })

  it('作り直し (resync) の入れ直しで立った状態コードは、snapshot に出す', async () => {
    let extra = 0
    const odd = patchedEngine(real => ({ rse_load: (...args: Parameters<RseExports['rse_load']>) => real.rse_load(...args) | extra }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    await editor.ready()
    expect(editor.getSnapshot().status).toBe(0)
    extra = ENGINE_STATUS.TICK_CARRYOVER
    editor.resync()
    expect(editor.getSnapshot().status).toBe(ENGINE_STATUS.TICK_CARRYOVER)
    editor.dispose()
  })

  for (const how of ['開始 (resync)', 'trap の後', '向き替えの失敗の戻し'] as const) {
    it(`失敗の覚えは、入れ直した盤面が設計図と違ったら忘れる (ずれた世界での断りを残さない): ${how}`, async () => {
      // 「石を置く」をダストに替える疑似の Engine: 手の列は石、編集の世界と設計図はダスト
      let swap = true
      let trap = false
      const real0 = await loadEngineFromFiles()
      const [stone, dust] = [real0.states.id('stone') as number, real0.states.id(DUST) as number]
      const odd = patchedEngine(real => ({
        rse_input: (h, kind, section, x, y, z, arg) => {
          if (trap) throw new WebAssembly.RuntimeError('unreachable')
          return real.rse_input(h, kind, section, x, y, z, swap && kind === KIND_PLACE && arg === stone ? dust : arg)
        },
      }))
      const editor = new Editor(fileSource(Promise.resolve(odd)))
      await editor.ready()
      expect(editor.edit('stone', 9, 1, 9)).toBe('changed')
      swap = false
      const turn = how === '向き替えの失敗の戻し'
      // 向き替えの時は、レバーの西に予約を持つリピーターを置き、置き直しで要約が戻らずに作り直しの道へ来るようにする (#71)
      if (turn) pendingRepeater(editor, 8, 8, 'west')
      if (turn) expect(editor.edit('lever', 9, 1, 8)).toBe('changed')
      // 南のダストは支えにならないので断られる (向き替えの時は、その戻しで設計図が石に直る)
      expect(editor.edit('lever', 9, 1, 8, wall('north'))).toBe(turn ? 'changed' : 'unchanged')
      if (how === '開始 (resync)') editor.resync()
      if (how === 'trap の後') {
        trap = true
        expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
        await editor.ready()
      }
      expect(editor.board.blocks.get(cellKey(9, 1, 9))).toBe('stone')
      expect(editor.edit('lever', 9, 1, 8, wall('north'), false)).toBe('changed')
      expect(editor.board.blocks.get(cellKey(9, 1, 8))).toBe(WALL_LEVER('north'))
      editor.dispose()
    })
  }

  // E2
  it('trap の後は、読み直した Engine で手の列から作り直す: 読み込むのは床の 256 マスだけで、入力は列の数だけ (設計図を settled で読まない)', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(...args)
      },
    }))
    const next = countingEngine()
    const source = { reloads: 0, get: () => Promise.resolve(broken), reload: () => (source.reloads++, Promise.resolve(next.engine)) }
    const editor = new Editor(source)
    await editor.ready()
    for (const [tool, x, z] of [['lever', 0, 0], ['dust', 1, 0], ['repeater', 2, 0], ['repeater', 2, 0], ['lamp', 4, 2]] as const) {
      expect(editor.edit(tool, x, 1, z)).toBe('changed')
    }
    const before = editor.design
    trap = true
    expect(editor.edit('dust', 3, 1, 0)).toBe('refused')
    expect(await editor.ready()).toBe(next.engine)
    expect(source.reloads).toBe(1)
    expect(next.loads).toEqual([256])
    expect(next.inputs).toBe(before.moves.length)
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    expect(editor.getSnapshot()).toMatchObject({ engine: 'ready', message: '準備ができた。左クリックで置く・右クリックで消す' })
    expectWorldIsBoard(editor, '作り直した後')
    editor.dispose()
  })

  // E8
  it('trap の後に入れ直した盤面が設計図と違ったら、設計図を直して知らせる (世界は手の列から作る。設計図の盤面からではない)', async () => {
    // 「ランプを置く」を「石を置く」に替える疑似の Engine: 編集の世界と設計図は石、手の列はランプ
    let trap = false
    const real0 = await loadEngineFromFiles()
    const [lamp, stone] = [real0.states.id('redstone_lamp[lit=false]') as number, real0.states.id('stone') as number]
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(h, kind, section, x, y, z, kind === KIND_PLACE && arg === lamp ? stone : arg)
      },
    }))
    const source = fileSource(Promise.resolve(odd))
    const editor = new Editor(source)
    await editor.ready()
    expect(editor.edit('lamp', 3, 1, 2)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(3, 1, 2))).toBe('stone')
    const moves = editor.design.moves
    trap = true
    expect(editor.edit('dust', 5, 1, 5)).toBe('refused')
    await editor.ready()
    expect(source.reloads).toBe(1)
    // 本物の Engine では、手の列からランプになる
    expect(editor.design.moves).toBe(moves)
    expect(editor.board.blocks.get(cellKey(3, 1, 2))).toBe('redstone_lamp[lit=false]')
    expect(editor.getSnapshot().message)
      .toBe('準備ができた。左クリックで置く・右クリックで消す。手順を入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 2))ので、設計図を直した')
    expectWorldIsBoard(editor, '直した後')
    editor.dispose()
  })

  it('trap の後の入れ直しで状態コードが立ち、盤面も違ったら、状態コードの名前と、設計図を直した知らせの両方を出す', async () => {
    // 読み直した Engine は、ランプの place を UNIMPLEMENTED で断り、何も書かない (状態コードと違いの原因が 1 つ)
    let trap = false
    const broken = patchedEngine(real => ({
      rse_input: (...args: Parameters<RseExports['rse_input']>) => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_input(...args)
      },
    }))
    const lamp = broken.states.id('redstone_lamp[lit=false]') as number
    const next = patchedEngine(real => ({
      rse_input: (h, kind, section, x, y, z, arg) =>
        (kind === KIND_PLACE && arg === lamp ? ENGINE_STATUS.UNIMPLEMENTED : real.rse_input(h, kind, section, x, y, z, arg)),
    }))
    const editor = new Editor({ get: () => Promise.resolve(broken), reload: () => Promise.resolve(next) })
    await editor.ready()
    expect(editor.edit('lamp', 3, 1, 2)).toBe('changed')
    trap = true
    expect(editor.edit('dust', 5, 1, 5)).toBe('refused')
    await editor.ready()
    expect(editor.board.blocks.has(cellKey(3, 1, 2))).toBe(false)
    expect(editor.getSnapshot()).toMatchObject({
      engine: 'ready',
      status: ENGINE_STATUS.UNIMPLEMENTED,
      message: '読み込みで状態コード: UNIMPLEMENTED (未実装の経路を通った)。手順を入れ直した盤面が、設計図と 1 マス違った (最初は (3, 1, 2))ので、設計図を直した',
    })
    expectWorldIsBoard(editor, '直した後')
    editor.dispose()
  })

  // E9。戻しの buildWorld が投げた時
  it('戻しの入れ直しで trap: Engine を読み直して作り直す (読み直しは 1 回・設計図は同じ参照)', async () => {
    let trap = false
    const broken = patchedEngine(real => ({
      rse_world_new: () => {
        if (trap) throw new WebAssembly.RuntimeError('unreachable')
        return real.rse_world_new()
      },
    }))
    const source = fileSource(Promise.resolve(broken))
    const editor = new Editor(source)
    await editor.ready()
    // レバーの西に予約を持つリピーターを置き、置き直しで要約が戻らずに作り直しの道へ来るようにする (#71)
    pendingRepeater(editor, 2, 3, 'west')
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    trap = true
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('refused')
    expect(editor.getSnapshot().engine).toBe('loading')
    await editor.ready()
    expect(source.reloads).toBe(1)
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.board).toBe(before.board)
    expect(editor.design.moves).toBe(before.moves)
    expectWorldIsBoard(editor, '読み直した後')
    expect(editor.edit('eraser', 3, 1, 3)).toBe('changed')
    editor.dispose()
  })

  it('読み直した Engine でも入れ直しが trap したら、もう自分からは読み直さない: failed で止まり、「読み直す」で戻れる', async () => {
    const trapping = () => patchedEngine(real => {
      let n = 0
      return {
        // 1 つ目の世界 (初めの編集の世界) は作れる。2 つ目から trap
        rse_world_new: () => {
          if (++n > 1) throw new WebAssembly.RuntimeError('unreachable')
          return real.rse_world_new()
        },
      }
    })
    const always = () => patchedEngine(() => ({
      rse_world_new: () => {
        throw new WebAssembly.RuntimeError('unreachable')
      },
    }))
    const queue: (() => Engine | Promise<Engine>)[] = [always, always, () => loadEngineFromFiles()]
    const source = { reloads: 0, get: () => Promise.resolve(first), reload: () => (source.reloads++, Promise.resolve((queue.shift() as () => Engine)())) }
    const first = trapping()
    const editor = new Editor(source)
    await editor.ready()
    pendingRepeater(editor, 2, 3, 'west')
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('refused')
    await expect(editor.ready()).rejects.toThrow('createWorld')
    // 読み直しは 1 回だけ (繰り返さない)
    await new Promise(ok => setTimeout(ok, 20))
    expect(source.reloads).toBe(1)
    expect(editor.getSnapshot()).toMatchObject({ engine: 'failed', states: null })
    expect(editor.getSnapshot().message).toContain('編集の世界を作れない')
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
    expect(editor.board).toBe(before.board)
    // 「読み直す」は、押すたびに 1 回読む。直れば、手の列から戻る
    await expect(editor.recover()).rejects.toThrow('createWorld')
    expect(source.reloads).toBe(2)
    await editor.recover()
    expect(source.reloads).toBe(3)
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.design.moves).toBe(before.moves)
    expectWorldIsBoard(editor, '戻った後')
    editor.dispose()
  })

  it('戻しの入れ直しで trap でない例外: 編集の世界を捨てて failed。ready() は拒否になり、開始は断る。「読み直す」で戻れる', async () => {
    let refuse = false
    const odd = patchedEngine(real => ({
      rse_load: (...args: Parameters<RseExports['rse_load']>) => (refuse ? ABI_STATUS.ARGUMENT : real.rse_load(...args)),
    }))
    const source = fileSource(Promise.resolve(odd))
    const editor = new Editor(source)
    await editor.ready()
    pendingRepeater(editor, 2, 3, 'west')
    expect(editor.edit('lever', 3, 1, 3)).toBe('changed')
    const before = editor.design
    const old = editor.world as RustWorld
    refuse = true
    expect(editor.edit('lever', 3, 1, 3, wall('west'))).toBe('refused')
    expect(source.reloads).toBe(0)
    expect(odd.stopped).toBe(false)
    expect(old.disposed).toBe(true)
    expect(editor.world).toBeNull()
    expect(editor.engine).toBeNull()
    expect(editor.getSnapshot()).toMatchObject({ engine: 'failed', states: null })
    expect(editor.getSnapshot().message).toMatch(/^編集の世界を作れない: load: ARGUMENT/)
    await expect(editor.ready()).rejects.toThrow('ARGUMENT')
    // failed の間の置く・消すと開始は断る
    expect(editor.edit('dust', 1, 1, 1)).toBe('refused')
    expect(editor.getSnapshot().message).toBe('編集の世界を作れなかったので、ダストを受けない')
    const player = new Player({ engine: () => editor.ready() })
    expect(await player.start(editor.design)).toBe(false)
    expect(player.getSnapshot().message).toContain('始められない')
    await editor.recover()
    expect(editor.getSnapshot().engine).toBe('ready')
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    expectWorldIsBoard(editor, '戻った後')
    editor.dispose()
  })

  // E7
  /**
   * 手の列を、畳まれない 1 マスの手で `n` 手まで伸ばす (#71)。(5, 1, 5) に、入力が RB (4, 1, 5) のリピーター (東へ流す) を置いて消すのを
   * 繰り返す。置くたびに予約順のカウンターが進む (重複で捨てる予約でも進む) ので、前の要約へ戻らず、畳まれない。
   * 回数に上限を付け、届かなければ落とす (同期の無限ループにしない)
   */
  function growTo(editor: Editor, n: number): void {
    if (!editor.board.blocks.has(cellKey(4, 1, 5))) expect(editor.edit('redstone_block', 4, 1, 5)).toBe('changed')
    for (let i = 0; i < 2 * n && editor.design.moves.length < n; i++) {
      expect(editor.edit(editor.board.blocks.has(cellKey(5, 1, 5)) ? 'eraser' : 'repeater', 5, 1, 5), `${i} 回目`).toBe('changed')
    }
    expect(editor.design.moves.length).toBe(n)
  }

  it('手の列の上限: 塊の前で 1 回見る (2 手の塊は 1 手だけ越えうる)。達したら、置く・置き換え・消す・使うを断る。同じ置き方は same のまま。開始はできる', { timeout: 30_000 }, async () => {
    const editor = new Editor(fileSource())
    const engine = await editor.ready()
    expect(editor.edit('repeater', 0, 1, 0)).toBe('changed')
    expect(editor.edit('dust', 2, 1, 2)).toBe('changed')
    // 畳まれない 1 マスの手で、上限の 1 手前まで伸ばす (変化したマスの和は、手の数と同じくらいで MAX_CHANGES に届かない)
    growTo(editor, MAX_MOVES - 1)
    expect(editor.design.changeCount).toBeLessThan(MAX_CHANGES)
    // 上限の 1 手前の置き換え (2 手) は、途中で切らずに通る
    expect(editor.edit('lamp', 2, 1, 2)).toBe('changed')
    expect(editor.design.moves.length).toBe(MAX_MOVES + 1)
    const before = editor.design
    const full = '手順が上限 (20,000 手か、変化したマス 100,000) になったので、これより先の編集は受けない。開始はできる。ページを開き直すと最初から'
    const refusedEdits: [string, () => EditResult][] = [
      ['置く', () => editor.edit('stone', 9, 1, 9)],
      ['置き換え', () => editor.edit('dust', 2, 1, 2)],
      ['消す', () => editor.edit('eraser', 2, 1, 2)],
      ['使う', () => editor.edit('repeater', 0, 1, 0)],
    ]
    for (const [name, act] of refusedEdits) {
      editor.edit('dust', 16, 1, 0)   // 文を替えておく
      expect(act(), name).toBe('refused')
      expect(editor.getSnapshot().message, name).toBe(full)
    }
    expect(editor.edit('lamp', 2, 1, 2)).toBe('same')
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    // 開始はできる (入れ直した盤面は設計図と同じ)
    const onDiffers = vi.fn()
    const player = new Player({ engine: async () => engine, onDiffers })
    expect(await player.start(editor.design)).toBe(true)
    expect(onDiffers).not.toHaveBeenCalled()
    expect(sorted(player.getSnapshot().board as Board)).toEqual(sorted(editor.board))
    player.stop()
    editor.dispose()
  })

  it('手の列の上限ちょうど (20,000 手): 1 手の塊で達しても、置く・置き換え・消す・使うを断る', { timeout: 30_000 }, async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('repeater', 0, 1, 0)).toBe('changed')
    expect(editor.edit('dust', 2, 1, 2)).toBe('changed')
    growTo(editor, MAX_MOVES)
    const before = editor.design
    expect(before.moves.length).toBe(MAX_MOVES)
    expect(editor.edit('stone', 9, 1, 9), '置く').toBe('refused')
    expect(editor.edit('lamp', 2, 1, 2), '置き換え').toBe('refused')
    expect(editor.edit('eraser', 2, 1, 2), '消す').toBe('refused')
    expect(editor.edit('repeater', 0, 1, 0), '使う').toBe('refused')
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    editor.dispose()
  })


  // ── レッドストーンブロック・予約の句・畳み・変化したマスの和の上限 (#71) ──

  const RB = 'redstone_block'
  const PENDING = (n: number) => `。予約 ${n} 件は、開始の後に動く (編集の間は時間が止まっている)`

  // R1
  it('レッドストーンブロック: 置くと、隣のダストの強さとランプの点灯が設計図に出る (変化の列だけで直る)。同じ道具で押すとエンジンを呼ばない。違うブロックの上は壊す → 置く。消しゴムと右クリックで消える', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('dust', 3, 1, 3)).toBe('changed')
    expect(editor.edit('lamp', 4, 1, 4)).toBe('changed')
    expect(editor.edit('redstone_block', 4, 1, 3)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(4, 1, 3))).toBe(RB)
    expect(prop(editor.board.blocks.get(cellKey(3, 1, 3)) ?? '', 'power')).toBe('15')
    expect(editor.board.blocks.get(cellKey(4, 1, 4))).toBe('redstone_lamp[lit=true]')
    expect(editor.getSnapshot().message).toBe('(4, 1, 3) にレッドストーンブロックを置いた')
    expectWorldIsBoard(editor, 'RB を置いた後')
    const place = vi.spyOn(RustWorld.prototype, 'place')
    const breakBlock = vi.spyOn(RustWorld.prototype, 'breakBlock')
    expect(editor.edit('redstone_block', 4, 1, 3)).toBe('same')
    expect(editor.edit('redstone_block', 4, 1, 3, null, false)).toBe('same')
    expect([place.mock.calls.length, breakBlock.mock.calls.length]).toEqual([0, 0])
    // ダストの上は、壊す → 置くの置き換え
    expect(editor.edit('redstone_block', 3, 1, 3)).toBe('changed')
    expect(labels(editor).slice(-2)).toEqual(['break (3, 1, 3)', `place ${RB} (3, 1, 3)`])
    // 消しゴム (右クリックも消しゴム)
    expect(editor.edit('eraser', 3, 1, 3)).toBe('changed')
    expect(editor.board.blocks.has(cellKey(3, 1, 3))).toBe(false)
    expectWorldIsBoard(editor, '消した後')
    editor.dispose()
  })

  // R2
  it('状態の行の予約の句: RB の隣に置いたリピーターは点かずに予約が 1 件残る。点いたランプの電源を消すと消灯の予約が 1 件残る。予約 0 件では足さない。同じ置き方と断りでは足さない', async () => {
    const a = new Editor(fileSource())
    await a.ready()
    expect(a.edit('redstone_block', 2, 1, 5)).toBe('changed')
    expect(a.getSnapshot().message).toBe('(2, 1, 5) にレッドストーンブロックを置いた')
    expect(a.edit('repeater', 3, 1, 5)).toBe('changed')
    expect(a.getSnapshot().message).toBe('(3, 1, 5) に東向きのリピーターを置いた (遅延 1。押すたびに回る)' + PENDING(1))
    expect(a.board.blocks.get(cellKey(3, 1, 5))).toBe(REPEATER('west', 1))   // 点かない (編集の間は時間が止まっている)
    expect(a.edit('repeater', 3, 1, 5, dio('west'), false)).toBe('same')
    expect(a.getSnapshot().message).toBe('(3, 1, 5) に東向きのリピーターを置いた (遅延 1。押すたびに回る)' + PENDING(1))
    expect(a.edit('dust', 16, 1, 0)).toBe('refused')
    expect(a.getSnapshot().message).toBe('(16, 1, 0) は編集できない (盤面の外か床)')
    a.dispose()
    const b = new Editor(fileSource())
    await b.ready()
    expect(b.edit('redstone_block', 7, 1, 7)).toBe('changed')
    expect(b.edit('lamp', 8, 1, 7)).toBe('changed')
    expect(b.getSnapshot().message).toBe('(8, 1, 7) にランプを置いた')
    expect(b.edit('eraser', 7, 1, 7)).toBe('changed')
    expect(b.board.blocks.get(cellKey(8, 1, 7))).toBe('redstone_lamp[lit=true]')   // 点いたまま (消灯は 4 gt の予約)
    expect(b.getSnapshot().message).toBe('(7, 1, 7) を消した' + PENDING(1))
    b.dispose()
  })

  // R3
  it('道具で置いた盤面が redstone-block-static の初めの盤面を region の中で文字列まで再現する (並べる順を逆にしても)', async () => {
    const f = readFixture('redstone-block-static')
    for (const reverse of [false, true]) {
      const editor = new Editor(fileSource())
      await editor.ready()
      placeFixture(editor, f, reverse)
      expect(regionOf(editor.board, f), `逆 ${reverse}`).toEqual(expectedRegion(f))
      expect(isAllOff(editor.board)).toBe(false)
      editor.dispose()
    }
  })

  /**
   * 変化したマスの和を、畳まれない手で `target` の手前 (RB の 1 往復の分の内) まで伸ばす。z=0〜13 をダストで埋め (RB を置く (8, 1, 8) と、
   * 入力がダストの隅のリピーター (0, 1, 0) を除く)、(8, 1, 8) に RB を置いて消すのを繰り返す。RB の置く・壊すでリピーターの入力が替わり、
   * 予約を積み直そうとして予約順のカウンターが進むので、畳まれない。回数に上限を付け、届かなければ落とす
   */
  function growChanges(editor: Editor, target: number): void {
    for (let z = 0; z <= 13; z++) {
      for (let x = 0; x < 16; x++) if (!(x === 8 && z === 8) && !(x === 0 && z === 0)) expect(editor.edit('dust', x, 1, z)).toBe('changed')
    }
    expect(editor.edit('repeater', 0, 1, 0, dio('east'))).toBe('changed')
    for (let i = 0; i < 2_000 && (editor.design.changeCount ?? 0) < target - 500; i++) {
      expect(editor.edit(editor.board.blocks.get(cellKey(8, 1, 8)) === RB ? 'eraser' : 'redstone_block', 8, 1, 8), `${i} 回目`).toBe('changed')
    }
    expect(editor.design.changeCount).toBeGreaterThanOrEqual(target - 500)
    expect(editor.design.changeCount).toBeLessThan(target)
  }

  /** 1 マスだけ変わる、畳まれない手 ((3, 1, 15) に、入力が RB (2, 1, 15) のリピーターを置いて消す) を 1 つ入れる */
  function oneChange(editor: Editor): void {
    if (!editor.board.blocks.has(cellKey(2, 1, 15))) expect(editor.edit('redstone_block', 2, 1, 15)).toBe('changed')
    const before = editor.design.changeCount ?? 0
    expect(editor.edit(editor.board.blocks.has(cellKey(3, 1, 15)) ? 'eraser' : 'repeater', 3, 1, 15)).toBe('changed')
    expect(editor.design.changeCount).toBe(before + 1)
  }

  // R4 (後半): 和の上限の手前で、置けない向きのまま 8 マスをなぞっても世界を作らない
  it('向き替えの失敗の戻し: 和の上限の手前の列でも、置けない向きのまま 8 マスをなぞると、元の向きの置き直しで戻るので世界を作らない (列は参照で同じ)', { timeout: 30_000 }, async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    for (let x = 0; x < 8; x++) expect(editor.edit('lever', x, 1, 15)).toBe('changed')
    growChanges(editor, MAX_CHANGES)
    const before = editor.design
    const world = editor.world
    const createWorld = vi.spyOn(Engine.prototype, 'createWorld')
    for (let x = 0; x < 8; x++) {
      // 西向きの支えは東の隣 (レバーか空気。頑丈でない)
      expect(editor.edit('lever', x, 1, 15, wall('west'), x === 0), `(${x}, 1, 15)`).toBe('unchanged')
      expect(editor.world, `(${x}, 1, 15)`).toBe(world)
    }
    expect(createWorld).not.toHaveBeenCalled()
    expect(editor.design.moves).toBe(before.moves)
    expect(editor.board).toBe(before.board)
    editor.dispose()
  })

  // R6
  it('畳み: RB を置いて消すと、列が置く前の長さに戻る (先に取った設計図は変わらない)。捨てた長さの要約へ別の道で戻っても畳まない (K1)・リピーターの遅延を 4 回回すと 4 手前へ畳む (K2)・置き換えの 2 手の塊の後でも畳む (K3)・失敗を覚えた直後の塊で畳むと、同じ要求を試し直す (K4)', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('redstone_block', 1, 1, 1)).toBe('changed')
    const one = editor.design
    expect(editor.edit('lamp', 9, 1, 9)).toBe('changed')                       // A
    expect(editor.edit('eraser', 9, 1, 9)).toBe('changed')                     // A を消す: RB だけに戻る
    expect(labels(editor)).toEqual([`place ${RB} (1, 1, 1)`])
    expect(editor.design.moves).not.toBe(one.moves)
    expect(one.moves.map(moveLabel)).toEqual([`place ${RB} (1, 1, 1)`])
    // K1: RB → B → A → B を消す。盤面は「RB と A」(前に畳んで捨てた長さの要約) だが、その覚えは捨てたので畳まない
    expect(editor.edit('stone', 12, 1, 12)).toBe('changed')                    // B
    expect(editor.edit('lamp', 9, 1, 9)).toBe('changed')                       // A
    expect(editor.edit('eraser', 12, 1, 12)).toBe('changed')                   // B を消す
    expect(labels(editor)).toEqual([`place ${RB} (1, 1, 1)`, 'place stone (12, 1, 12)', 'place redstone_lamp[lit=false] (9, 1, 9)', 'break (12, 1, 12)'])
    let built = buildWorld(editor.engine as Engine, editor.design)
    expect(built.differs).toEqual([])
    expect(built.summaryDiffers).toBe(false)
    built.world.dispose()
    // K2: リピーターを置いて 4 回使う (遅延 1 → 2 → 3 → 4 → 1)。4 回目で置いた直後と同じ状態に戻り、4 手前へ畳む
    expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    const placed = editor.design.moves.length
    for (let n = 1; n <= 3; n++) expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    expect(editor.design.moves.length).toBe(placed + 3)
    expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    expect(editor.design.moves.length).toBe(placed)
    // K3: ダスト → ランプ (壊す → 置く) → ダスト (壊す → 置く) で、ダストを置いた直後へ畳む
    expect(editor.edit('dust', 7, 1, 3)).toBe('changed')
    const dust = editor.design.moves.length
    expect(editor.edit('lamp', 7, 1, 3)).toBe('changed')
    expect(editor.design.moves.length).toBe(dust + 2)
    expect(editor.edit('dust', 7, 1, 3)).toBe('changed')
    expect(editor.design.moves.length).toBe(dust)
    // K4: 石 → 床置きのレバー → 石を消す → 西向きの壁付き (支えが無い。覚える) → 石を置くと「石とレバー」へ畳み、覚えを忘れて試し直す
    expect(editor.edit('stone', 12, 1, 3)).toBe('changed')
    expect(editor.edit('lever', 11, 1, 3)).toBe('changed')
    const withStone = editor.design.moves.length
    expect(editor.edit('eraser', 12, 1, 3)).toBe('changed')
    expect(editor.edit('lever', 11, 1, 3, wall('west'))).toBe('unchanged')
    expect(editor.edit('stone', 12, 1, 3)).toBe('changed')
    expect(editor.design.moves.length).toBe(withStone)
    expect(editor.edit('lever', 11, 1, 3, wall('west'), false)).toBe('changed')
    expect(editor.board.blocks.get(cellKey(11, 1, 3))).toBe(WALL_LEVER('west'))
    built = buildWorld(editor.engine as Engine, editor.design)
    expect(built.differs).toEqual([])
    expect(built.summaryDiffers).toBe(false)
    built.world.dispose()
    editor.dispose()
  })

  // R7
  it('畳まない: リピーターの入力側に RB を置いて消すと、盤面は戻っても予約と予約順のカウンターが残るので畳まない', async () => {
    const editor = new Editor(fileSource())
    await editor.ready()
    expect(editor.edit('repeater', 5, 1, 5)).toBe('changed')
    const board = editor.board
    expect(editor.edit('redstone_block', 4, 1, 5)).toBe('changed')
    expect(editor.edit('eraser', 4, 1, 5)).toBe('changed')
    expect(sorted(editor.board)).toEqual(sorted(board))
    expect(labels(editor)).toEqual([`place ${REPEATER('west', 1)} (5, 1, 5)`, `place ${RB} (4, 1, 5)`, 'break (4, 1, 5)'])
    expect(editor.getSnapshot().message).toBe('(4, 1, 5) を消した' + PENDING(1))
    editor.dispose()
  })

  // R8・R9
  it('畳んだ列から開始しても、要約の知らせは出ない。作り直し (resync) の後は、前の世界で覚えた要約へ畳まない。入力が投げた枝の後も要約を読み直している (開始で知らせが出ない)', async () => {
    let refuse = false
    const odd = patchedEngine(real => ({
      rse_input: (h, kind, ...rest) => (refuse && kind === KIND_PLACE ? ABI_STATUS.ARGUMENT : real.rse_input(h, kind, ...rest)),
    }))
    const editor = new Editor(fileSource(Promise.resolve(odd)))
    const engine = await editor.ready()
    const startedMessage = async () => {
      const onDiffers = vi.fn()
      const player = new Player({ engine: async () => engine, onDiffers })
      expect(await player.start(editor.design)).toBe(true)
      const m = player.getSnapshot().message
      player.stop()
      expect(onDiffers).not.toHaveBeenCalled()
      return m
    }
    const plain = '開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続'
    expect(editor.edit('redstone_block', 5, 1, 5)).toBe('changed')
    expect(editor.edit('lamp', 6, 1, 5)).toBe('changed')
    expect(editor.edit('eraser', 6, 1, 5)).toBe('changed')                     // 畳む
    expect(editor.design.moves).toHaveLength(1)
    expect(await startedMessage()).toBe(plain)
    // resync の後は、覚えが「今の要約 → 今の長さ (1)」だけ。RB を消して空に戻っても、前の世界で覚えた長さ 0 へは畳まない
    editor.resync()
    expect(editor.edit('eraser', 5, 1, 5)).toBe('changed')
    expect(labels(editor)).toEqual([`place ${RB} (5, 1, 5)`, 'break (5, 1, 5)'])
    expect(await startedMessage()).toBe(plain)
    // 入力が投げた枝: ダストを 2 つ置き、片方の置き換えの置く方で投げる (壊した分だけが残る)。その後の開始で知らせが出ない
    expect(editor.edit('dust', 9, 1, 9)).toBe('changed')
    expect(editor.edit('dust', 10, 1, 9)).toBe('changed')
    refuse = true
    expect(editor.edit('lamp', 9, 1, 9)).toBe('changed')
    refuse = false
    expect(await startedMessage()).toBe(plain)
    editor.dispose()
  })

  // R10・K5
  it('変化したマスの和の上限: 手前で、畳む手を入れると和が戻り、畳まなければ断られるはずの次の手が通る。和は、列を別の世界へ入れ直して数えた変化の数の和と同じ (K5)。届いた後は、置く・置き換え・消す・使うを断り、開始はできる', { timeout: 30_000 }, async () => {
    const editor = new Editor(fileSource())
    const engine = await editor.ready()
    growChanges(editor, MAX_CHANGES)
    const near = editor.design.changeCount as number
    // 畳む手 (遠いマスに石を置いて消す) を、畳まなければ上限に届く回数だけ繰り返しても、和は戻り、通り続ける
    for (let n = 0; n <= (MAX_CHANGES - near) / 2 + 1; n++) {
      expect(editor.edit('stone', 15, 1, 15), `置く ${n}`).toBe('changed')
      expect(editor.edit('eraser', 15, 1, 15), `消す ${n}`).toBe('changed')
      expect(editor.design.changeCount, `${n}`).toBe(near)
    }
    // K5: 和は、列を別の世界へ 1 手ずつ入れて数えた変化の数の和と同じ
    const built = buildWorld(engine, editor.design)
    expect(built.changeCounts.reduce((a, b) => a + b, 0)).toBe(near)
    expect(built.changeCounts).toHaveLength(editor.design.moves.length)
    built.world.dispose()
    // RB の 1 往復で上限に届く
    for (let i = 0; i < 4 && (editor.design.changeCount as number) < MAX_CHANGES; i++) {
      expect(editor.edit(editor.board.blocks.get(cellKey(8, 1, 8)) === RB ? 'eraser' : 'redstone_block', 8, 1, 8)).toBe('changed')
    }
    expect(editor.design.changeCount).toBeGreaterThanOrEqual(MAX_CHANGES)
    const before = editor.design
    const full = '手順が上限 (20,000 手か、変化したマス 100,000) になったので、これより先の編集は受けない。開始はできる。ページを開き直すと最初から'
    for (const [name, act] of [
      ['置く', () => editor.edit('stone', 9, 1, 15)],
      ['置き換え', () => editor.edit('lamp', 3, 1, 3)],
      ['消す', () => editor.edit('eraser', 3, 1, 3)],
      ['使う', () => editor.edit('repeater', 0, 1, 0, dio('east'))],
    ] as const) {
      expect(act(), name).toBe('refused')
      expect(editor.getSnapshot().message, name).toBe(full)
    }
    expect(editor.design.moves).toBe(before.moves)
    const player = new Player({ engine: async () => engine })
    expect(await player.start(editor.design)).toBe(true)
    expect(sorted(player.getSnapshot().board as Board)).toEqual(sorted(editor.board))
    player.stop()
    editor.dispose()
  })

  // R11
  it('変化したマスの和の上限ちょうど: 1 手の塊で達しても断る。上限の 1 手前の 2 手の塊は、途中で切らずに通る (塊の前で 1 回見る)', { timeout: 30_000 }, async () => {
    for (const exact of [true, false]) {
      const editor = new Editor(fileSource())
      await editor.ready()
      growChanges(editor, MAX_CHANGES)
      expect(editor.edit('stone', 5, 1, 15)).toBe('changed')                   // 置き換えに使う石
      while ((editor.design.changeCount as number) < MAX_CHANGES - 1) oneChange(editor)
      expect(editor.design.changeCount).toBe(MAX_CHANGES - 1)
      if (exact) {
        oneChange(editor)
        expect(editor.design.changeCount).toBe(MAX_CHANGES)
        expect(editor.edit('stone', 9, 1, 15)).toBe('refused')
      } else {
        // 置き換え (石 → ランプ。壊す・置くの 2 手) は塊の前の 1 回しか見ないので、越えても通る
        expect(editor.edit('lamp', 5, 1, 15)).toBe('changed')
        expect(editor.design.changeCount).toBeGreaterThan(MAX_CHANGES)
        expect(editor.edit('stone', 9, 1, 15)).toBe('refused')
      }
      editor.dispose()
    }
  })

  it('board の鍵は view-3d の cellKey と同じ字面', () => {
    for (const [x, y, z] of [[0, 0, 0], [15, 1, 15], [-3, 64, 1000], [7, -1, -20]] as const) {
      expect(cellKey(x, y, z)).toBe(viewCellKey(x, y, z))
    }
  })
})
