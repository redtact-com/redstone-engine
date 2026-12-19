import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  BOARD_BOUNDS, EDIT_Y, FLOOR_STATE, FLOOR_Y, ORIENTATIONS, TOOLS,
  applyChanges, blockNamesOf, cellKey, cellsToLoad, createBoard, defaultOrientation, delayOf, isAllOff, isEditable, isSameBlock,
  isSamePlacement, nextOrientation, outputSideOf, placeState, supportSideOf,
  type AttachedOrientation, type Board, type CellChange, type DiodeOrientation, type Facing, type Orientation, type PlaceTool,
} from '../src/index'

const LEVER_OFF = 'lever[face=floor,facing=north,powered=false]'
const LEVER_ON = 'lever[face=floor,facing=north,powered=true]'
const DUST_DOT = 'redstone_wire[east=none,north=none,power=0,south=none,west=none]'
const DUST_LINE = (power: number) => `redstone_wire[east=side,north=none,power=${power},south=none,west=side]`
const LAMP = (lit: boolean) => `redstone_lamp[lit=${lit}]`
const WALL = (facing: string, powered = false) => `lever[face=wall,facing=${facing},powered=${powered}]`
/** レバーとボタンの状態 (プロパティは face・facing・powered。V09 §3.1) */
const SWITCH = (name: string, face: string, facing: string, powered = false) => `${name}[face=${face},facing=${facing},powered=${powered}]`
const BUTTON_OFF = SWITCH('stone_button', 'floor', 'north')
/** リピーターの状態 (プロパティは delay・facing・locked・powered。V07 §3.1。facing は入力側) */
const REPEATER = (facing: string, delay = 1, powered = false, locked = false) =>
  `repeater[delay=${delay},facing=${facing},locked=${locked},powered=${powered}]`

/** 置く道具 (消しゴムのほか) */
const PLACE_TOOLS: readonly PlaceTool[] = ['lever', 'button', 'dust', 'repeater', 'redstone_block', 'lamp', 'stone']
/** 向きのある道具と、そのブロックの名前と、その素子を床置きで持つ fixture */
const ATTACHED: readonly { readonly tool: 'lever' | 'button'; readonly name: string; readonly fixtures: readonly string[] }[] = [
  { tool: 'lever', name: 'lever', fixtures: ['lever-wire-lamp', 'lamp-off-delay'] },
  { tool: 'button', name: 'stone_button', fixtures: ['stone-button'] },
]
/** 向きを持たない道具の置きたい状態 */
const FIXED: Readonly<Record<Exclude<PlaceTool, 'lever' | 'button' | 'repeater'>, string>> = {
  dust: DUST_DOT, redstone_block: 'redstone_block', lamp: LAMP(false), stone: 'stone',
}
const o = (face: AttachedOrientation['face'], facing: Facing): AttachedOrientation => ({ face, facing })
/** リピーターの向き (facing だけ) */
const d = (facing: Facing): DiodeOrientation => ({ facing })
/** 置ける状態の全部 (向きの候補ごと) */
const ALL_PLACE_STATES: readonly string[] = PLACE_TOOLS.flatMap(t =>
  ORIENTATIONS[t].length === 0 ? [placeState(t)] : ORIENTATIONS[t].map(x => placeState(t, x)))

/** 床の盤面に、y=1 のマスを足した物 */
function boardWith(cells: Record<string, string>): Board {
  const b = createBoard()
  return { bounds: b.bounds, blocks: new Map([...b.blocks, ...Object.entries(cells)]) }
}

const change = (x: number, y: number, z: number, state: string): CellChange => ({ x, y, z, state })

describe('範囲と床', () => {
  it('x・z は 0〜15、y は床 (0) と編集する段 (1)。凍っていて書き換えられない', () => {
    expect(BOARD_BOUNDS).toEqual({ x: [0, 15], y: [0, 1], z: [0, 15] })
    expect([FLOOR_Y, EDIT_Y]).toEqual([0, 1])
    expect(Object.isFrozen(BOARD_BOUNDS) && Object.isFrozen(BOARD_BOUNDS.x) && Object.isFrozen(BOARD_BOUNDS.y)
      && Object.isFrozen(BOARD_BOUNDS.z)).toBe(true)
  })

  it('床だけの盤面は、y=0 の 256 マスが全部石で、ほかのマスは無い', () => {
    const b = createBoard()
    expect(b.bounds).toBe(BOARD_BOUNDS)
    expect(b.blocks.size).toBe(256)
    for (let z = 0; z <= 15; z++) {
      for (let x = 0; x <= 15; x++) expect(b.blocks.get(cellKey(x, 0, z))).toBe(FLOOR_STATE)
    }
    expect(FLOOR_STATE).toBe('stone')
    expect([...b.blocks.keys()].every(k => k.split(',')[1] === '0')).toBe(true)
  })

  it('作るたびに別の表を返す (片方を当てても、もう片方は変わらない)', () => {
    const a = createBoard()
    const b = createBoard()
    expect(a.blocks).not.toBe(b.blocks)
    applyChanges(a, [change(0, 1, 0, LEVER_OFF)])
    expect(b.blocks.size).toBe(256)
  })

  it('原点は fixture と同じ: fixture の回路は盤面の範囲に収まり、床の段は石・素子の段は y=1', () => {
    for (const name of ['lever-wire-lamp', 'lamp-off-delay', 'stone-button']) {
      const fx = fixture(name)
      expect(fx.region.from).toEqual([0, 0, 0])
      for (const { pos: [x, y, z], block } of fx.blocks) {
        expect(x >= 0 && x <= 15 && z >= 0 && z <= 15 && (y === 0 || y === 1), `${name} ${x},${y},${z}`).toBe(true)
        if (y === FLOOR_Y) expect(block).toBe(FLOOR_STATE)
        else expect(isEditable(x, y, z)).toBe(true)
      }
    }
  })
})

describe('鍵', () => {
  it('"x,y,z" の形 (描く側の鍵と同じ)', () => {
    expect(cellKey(1, 2, 3)).toBe('1,2,3')
    expect(cellKey(0, 1, 15)).toBe('0,1,15')
    expect(cellKey(-4, 0, -12)).toBe('-4,0,-12')
  })
})

describe('編集できるマス (断る所)', () => {
  it('範囲の中の y=1 だけ編集できる', () => {
    expect(isEditable(0, 1, 0)).toBe(true)
    expect(isEditable(15, 1, 15)).toBe(true)
    expect(isEditable(7, 1, 3)).toBe(true)
  })

  it('範囲の外と y≠1 (床と、その上下) は断る。整数でない座標も断る', () => {
    for (const [x, y, z] of [
      [16, 1, 0], [-1, 1, 0], [0, 1, 16], [0, 1, -1],     // 範囲の外
      [0, 0, 0], [15, 0, 15],                              // 床
      [0, 2, 0], [0, -1, 0],                               // 床の下・編集する段の上
      [0.5, 1, 0], [0, 1, Number.NaN], [Infinity, 1, 0],  // 整数でない
    ]) {
      expect(isEditable(x, y, z), `${x},${y},${z}`).toBe(false)
    }
  })
})

describe('変化の当て方 (applyChanges)', () => {
  it('範囲の中の変化を当てた新しい盤面を返し、渡した盤面は書き換えない', () => {
    const b = createBoard()
    const next = applyChanges(b, [change(0, 1, 0, LEVER_OFF), change(1, 1, 0, DUST_DOT)])
    expect(next).not.toBe(b)
    expect(next.bounds).toBe(b.bounds)
    expect(next.blocks.get('0,1,0')).toBe(LEVER_OFF)
    expect(next.blocks.get('1,1,0')).toBe(DUST_DOT)
    expect(next.blocks.size).toBe(258)
    expect(b.blocks.size).toBe(256)
    expect(b.blocks.has('0,1,0')).toBe(false)
  })

  it('air・cave_air・void_air (minecraft: 付きも) は、表から消す', () => {
    const b = boardWith({ '0,1,0': LEVER_OFF, '1,1,0': DUST_DOT, '2,1,0': LAMP(false), '3,1,0': LAMP(false) })
    const next = applyChanges(b, [
      change(0, 1, 0, 'air'), change(1, 1, 0, 'cave_air'), change(2, 1, 0, 'void_air'), change(3, 1, 0, 'minecraft:air'),
    ])
    expect(next.blocks.size).toBe(256)
    for (const k of ['0,1,0', '1,1,0', '2,1,0', '3,1,0']) expect(next.blocks.has(k)).toBe(false)
    // 渡した盤面は書き換えない (消す側も)
    expect(b.blocks.size).toBe(260)
    expect([b.blocks.get('0,1,0'), b.blocks.get('1,1,0'), b.blocks.get('2,1,0'), b.blocks.get('3,1,0')])
      .toEqual([LEVER_OFF, DUST_DOT, LAMP(false), LAMP(false)])
  })

  it('範囲の外と、座標が整数でない変化は当てない (それだけなら同じ盤面を返す)', () => {
    const b = createBoard()
    const outside = [
      change(16, 1, 0, LEVER_OFF), change(-1, 1, 0, LEVER_OFF), change(0, 2, 0, LEVER_OFF), change(0, -1, 0, 'stone'),
      change(0, 1, 16, LEVER_OFF), change(0.5, 1, 0, LEVER_OFF), change(0, 1, Number.NaN, LEVER_OFF),
    ]
    expect(applyChanges(b, outside)).toBe(b)
    const mixed = applyChanges(b, [...outside, change(4, 1, 4, LAMP(true))])
    expect([...mixed.blocks.keys()].filter(k => !b.blocks.has(k))).toEqual(['4,1,4'])
  })

  it('変わらなければ同じ盤面 (同じ参照) を返す: 空の列・同じ状態・無いマスを消す・A → B → A', () => {
    const b = boardWith({ '0,1,0': LEVER_OFF })
    expect(applyChanges(b, [])).toBe(b)
    expect(applyChanges(b, [change(0, 1, 0, LEVER_OFF), change(0, 0, 0, 'stone')])).toBe(b)
    expect(applyChanges(b, [change(5, 1, 5, 'air')])).toBe(b)
    expect(applyChanges(b, [change(0, 1, 0, LEVER_ON), change(0, 1, 0, LEVER_OFF)])).toBe(b)
    expect(applyChanges(b, [change(5, 1, 5, DUST_DOT), change(5, 1, 5, 'air')])).toBe(b)
  })

  it('同じマスが何度出ても、最後の状態だけを当てる', () => {
    const b = createBoard()
    const next = applyChanges(b, [change(1, 1, 0, DUST_DOT), change(1, 1, 0, DUST_LINE(15)), change(1, 1, 0, DUST_LINE(14))])
    expect(next.blocks.get('1,1,0')).toBe(DUST_LINE(14))
  })

  it('床の変化も当てる (盤面はエンジンの世界の写し)。渡した盤面の床は残る', () => {
    const b = createBoard()
    const next = applyChanges(b, [change(3, 0, 3, 'air'), change(4, 0, 4, 'glass')])
    expect(next.blocks.has('3,0,3')).toBe(false)
    expect(next.blocks.get('4,0,4')).toBe('glass')
    expect(b.blocks.size).toBe(256)
    expect([b.blocks.get('3,0,3'), b.blocks.get('4,0,4')]).toEqual([FLOOR_STATE, FLOOR_STATE])
  })

  it('範囲は盤面の bounds で決める (BOARD_BOUNDS ではない)', () => {
    const narrow: Board = { bounds: { x: [0, 3], y: [0, 1], z: [0, 0] }, blocks: new Map([['0,0,0', 'stone']]) }
    // BOARD_BOUNDS の中でも、狭い盤面の外なら当てない
    expect(applyChanges(narrow, [change(5, 1, 0, LEVER_OFF), change(0, 1, 1, LEVER_OFF)])).toBe(narrow)
    const narrowNext = applyChanges(narrow, [change(3, 1, 0, LEVER_OFF)])
    expect(narrowNext.blocks.get('3,1,0')).toBe(LEVER_OFF)
    expect(narrowNext.bounds).toBe(narrow.bounds)   // 返した盤面の範囲は、渡した盤面の範囲のまま
    // BOARD_BOUNDS の外でも、広い盤面の中なら当てる
    const wide: Board = { bounds: { x: [-8, 31], y: [0, 3], z: [0, 15] }, blocks: new Map() }
    const wideNext = applyChanges(wide, [change(-8, 3, 0, LAMP(false)), change(31, 2, 15, DUST_DOT)])
    expect(wideNext.blocks.size).toBe(2)
    expect(wideNext.bounds).toBe(wide.bounds)
  })

  it('列は配列のほか、繰り返せる物なら何でもよい (1 回だけ読む)', () => {
    let reads = 0
    function* gen(): Generator<CellChange> {
      reads++
      yield change(0, 1, 0, LEVER_ON)
    }
    expect(applyChanges(createBoard(), gen()).blocks.get('0,1,0')).toBe(LEVER_ON)
    expect(reads).toBe(1)
  })
})

describe('エンジンへ読み込む列 (cellsToLoad)', () => {
  it('床だけの盤面は、床の 256 マスを z・x の順で並べる', () => {
    const list = cellsToLoad(createBoard())
    expect(list).toHaveLength(256)
    expect(list.slice(0, 3)).toEqual([change(0, 0, 0, 'stone'), change(1, 0, 0, 'stone'), change(2, 0, 0, 'stone')])
    expect(list[16]).toEqual(change(0, 0, 1, 'stone'))
    expect(list[255]).toEqual(change(15, 0, 15, 'stone'))
  })

  it('並びは y・z・x の小さい順で、表に入れた順によらない。fixture の blocks と同じ並びになる', () => {
    const fx = fixture('lever-wire-lamp')
    const expected = fx.blocks.map(({ pos: [x, y, z], block }) => change(x, y, z, block))
    const forward: Board = { bounds: BOARD_BOUNDS, blocks: new Map(expected.map(c => [cellKey(c.x, c.y, c.z), c.state])) }
    const reversed: Board = { bounds: BOARD_BOUNDS, blocks: new Map([...forward.blocks].reverse()) }
    expect(cellsToLoad(forward)).toEqual(expected)
    expect(cellsToLoad(reversed)).toEqual(expected)
  })

  it('床が先 (y=0 の全部が y=1 のどれよりも前)。何も無いマスは入れない', () => {
    const b = boardWith({ '15,1,0': LAMP(false), '0,1,15': LEVER_OFF, '3,1,3': 'air', '4,1,4': 'minecraft:cave_air' })
    const list = cellsToLoad(b)
    expect(list).toHaveLength(258)
    expect(list.slice(0, 256).every(c => c.y === 0)).toBe(true)
    expect(list.slice(256)).toEqual([change(15, 1, 0, LAMP(false)), change(0, 1, 15, LEVER_OFF)])
  })

  it('鍵が "x,y,z" の形でないマスと、範囲の外のマスがあれば断る (黙って落とさない)', () => {
    for (const key of ['1,1', '1,1,1,1', 'a,1,1', '01,1,1', '+1,1,1', ' 1,1,1', '1.5,1,1', '-0,1,1', '1e1,1,1']) {
      expect(() => cellsToLoad(boardWith({ [key]: LEVER_OFF })), key).toThrow(RangeError)
    }
    for (const key of ['16,1,0', '0,2,0', '0,-1,0', '-1,0,0']) {
      expect(() => cellsToLoad(boardWith({ [key]: LEVER_OFF })), key).toThrow(RangeError)
    }
    // 何も無いマスは、範囲の外でも鍵が崩れていても読み込まないので断らない
    expect(cellsToLoad(boardWith({ '99,9,9': 'air' }))).toHaveLength(256)
    expect(cellsToLoad(boardWith({ 'a,b,c': 'air', '01,1,1': 'cave_air', '1,1': 'minecraft:void_air' }))).toHaveLength(256)
  })

  it('範囲は盤面の bounds で決める (BOARD_BOUNDS ではない)', () => {
    const narrow: Board = { bounds: { x: [0, 3], y: [0, 1], z: [0, 0] }, blocks: new Map([['0,0,0', 'stone'], ['5,1,0', LEVER_OFF]]) }
    expect(() => cellsToLoad(narrow)).toThrow(RangeError)
    const wide: Board = { bounds: { x: [-8, 31], y: [0, 3], z: [0, 15] }, blocks: new Map([['31,2,15', DUST_DOT], ['-8,3,0', LAMP(false)]]) }
    expect(cellsToLoad(wide)).toEqual([change(31, 2, 15, DUST_DOT), change(-8, 3, 0, LAMP(false))])
  })
})

describe('道具ごとの置きたい状態', () => {
  it('道具はレバー・ボタン・ダスト・リピーター・レッドストーンブロック・ランプ・石・消しゴムの順。向きを持たない道具は、決まった状態の文字列を作る', () => {
    expect(TOOLS).toEqual(['lever', 'button', 'dust', 'repeater', 'redstone_block', 'lamp', 'stone', 'eraser'])
    // 置く道具の一覧 (この試験の PLACE_TOOLS) は、棚の道具から消しゴムを除いた物と同じ (道具を足したら、ここにも足す)
    expect(PLACE_TOOLS).toEqual(TOOLS.filter(t => t !== 'eraser'))
    for (const [t, want] of Object.entries(FIXED) as [PlaceTool, string][]) {
      expect(placeState(t), t).toBe(want)
      expect(placeState(t, null), t).toBe(want)
      expect(defaultOrientation(t), t).toBeNull()
      expect(ORIENTATIONS[t], t).toEqual([])
    }
    expect(Object.isFrozen(TOOLS) && Object.isFrozen(ORIENTATIONS)).toBe(true)
    expect(PLACE_TOOLS.every(t => Object.isFrozen(ORIENTATIONS[t]) && ORIENTATIONS[t].every(Object.isFrozen))).toBe(true)
  })

  it('レバーとボタンの向きの候補は、床置き (north) → 壁付きの北 → 東 → 南 → 西。天井付けは無い (y=2 に支えを置けない)', () => {
    for (const { tool } of ATTACHED) {
      expect(ORIENTATIONS[tool], tool).toEqual([o('floor', 'north'), o('wall', 'north'), o('wall', 'east'), o('wall', 'south'), o('wall', 'west')])
      expect(defaultOrientation(tool), tool).toEqual(o('floor', 'north'))
    }
    // ボタンの候補はレバーと同じ (取り付けと置いた時の状態の決め方が同じ親の物。V09 §3.1・§4.1)
    expect(ORIENTATIONS.button).toBe(ORIENTATIONS.lever)
  })

  it('レバーとボタンは選んだ face と facing を書き、いつも切 (V09 §3.1 の値)。向きを省けば床置き (fixture と同じ文字列)', () => {
    expect(placeState('lever')).toBe(LEVER_OFF)
    expect(placeState('button')).toBe(BUTTON_OFF)
    for (const { tool, name, fixtures } of ATTACHED) {
      const floor = SWITCH(name, 'floor', 'north')
      expect(placeState(tool), tool).toBe(floor)
      expect(placeState(tool, null), tool).toBe(floor)
      expect(placeState(tool, o('floor', 'north')), tool).toBe(floor)
      for (const facing of ['north', 'east', 'south', 'west'] as const) {
        expect(placeState(tool, o('wall', facing)), tool).toBe(SWITCH(name, 'wall', facing))
      }
      for (const f of fixtures) {
        expect(fixture(f).blocks.filter(b => b.block.startsWith(`${name}[`)).map(b => b.block), f).toEqual([placeState(tool)])
      }
    }
    // 棚のボタンは石のボタン。樫のボタンは状態表にあるが、棚には出さない
    expect(ALL_PLACE_STATES.some(s => s.startsWith('oak_button'))).toBe(false)
  })

  it('リピーターの向きの候補は facing だけで、信号の流れる向きが 東 → 南 → 西 → 北 (facing は入力側なので、その逆。V07 §2.1・§3.1)', () => {
    expect(ORIENTATIONS.repeater).toEqual([d('west'), d('north'), d('east'), d('south')])
    expect(defaultOrientation('repeater')).toEqual(d('west'))
    // face のプロパティは持たない (レバーとボタンの候補とは別の型)
    expect(ORIENTATIONS.repeater.every(x => !Object.hasOwn(x, 'face'))).toBe(true)
    expect(ORIENTATIONS.repeater.map(x => outputSideOf(x as DiodeOrientation))).toEqual(['east', 'south', 'west', 'north'])
  })

  it('信号の流れる向き (出力側) は facing の逆 (V07 §2.1・§7.1)。遅延は blockstate の delay', () => {
    const want: Readonly<Record<Facing, Facing>> = { north: 'south', east: 'west', south: 'north', west: 'east' }
    for (const [facing, flow] of Object.entries(want) as [Facing, Facing][]) expect(outputSideOf(d(facing)), facing).toBe(flow)
    for (const delay of [1, 2, 3, 4]) expect(delayOf(REPEATER('west', delay, true, true))).toBe(String(delay))
    expect(delayOf(LEVER_OFF)).toBeUndefined()
    expect(delayOf('repeater')).toBeUndefined()
  })

  it('リピーターは選んだ facing だけを書き、いつも遅延 1・ロックなし・切 (V07 §3.1・§4.13)。向きを省けば東へ流す (fixture と同じ文字列)', () => {
    expect(placeState('repeater')).toBe(REPEATER('west'))
    expect(placeState('repeater', null)).toBe(REPEATER('west'))
    for (const facing of ['north', 'east', 'south', 'west'] as const) expect(placeState('repeater', d(facing))).toBe(REPEATER(facing))
    for (const f of ['repeater-delay-1', 'repeater-chain-off', 'short-pulse-repeater', 'dust-block-repeater', 'dust-line-powering']) {
      const repeaters = fixture(f).blocks.filter(b => b.block.startsWith('repeater[')).map(b => b.block)
      expect(repeaters.length, f).toBeGreaterThan(0)
      expect([...new Set(repeaters)], f).toEqual([placeState('repeater')])
    }
  })

  it('候補に無い向き (天井付け・床置きの north のほか) と、向きを持たない道具への向きは RangeError', () => {
    for (const { tool } of ATTACHED) {
      expect(() => placeState(tool, { face: 'ceiling', facing: 'north' } as unknown as Orientation), tool).toThrow(RangeError)
      for (const facing of ['east', 'south', 'west'] as const) expect(() => placeState(tool, o('floor', facing)), tool).toThrow(RangeError)
      expect(() => placeState(tool, o('wall', 'up' as Orientation['facing'])), tool).toThrow(RangeError)
    }
    for (const t of ['dust', 'redstone_block', 'lamp', 'stone'] as const) expect(() => placeState(t, o('wall', 'north')), t).toThrow(RangeError)
    // レバーとボタンの向きはリピーターの候補でなく、その逆も候補でない
    for (const x of [o('floor', 'north'), o('wall', 'west'), d('up' as Facing)]) expect(() => placeState('repeater', x)).toThrow(RangeError)
    for (const { tool } of ATTACHED) expect(() => placeState(tool, d('north')), tool).toThrow(RangeError)
  })

  it('向きを回す: 候補を 1 つずつ進め、最後の次は先頭。候補に無い向きと、向きを持たない道具は RangeError', () => {
    for (const { tool } of ATTACHED) {
      const seen: Orientation[] = []
      let cur = defaultOrientation(tool)
      for (let i = 0; i < ORIENTATIONS[tool].length; i++) {
        if (cur === null) throw new Error(`${tool} に向きが無い`)
        seen.push(cur)
        cur = nextOrientation(tool, cur)
      }
      expect(seen, tool).toEqual(ORIENTATIONS[tool])
      expect(cur, tool).toEqual(defaultOrientation(tool))
      // 中身が同じなら、別の物でも同じ候補として回す
      expect(nextOrientation(tool, o('wall', 'west')), tool).toBe(ORIENTATIONS[tool][0])
      expect(() => nextOrientation(tool, o('floor', 'east')), tool).toThrow(RangeError)
    }
    for (const t of ['dust', 'redstone_block', 'lamp', 'stone'] as const) expect(() => nextOrientation(t, o('floor', 'north')), t).toThrow(RangeError)
    // リピーターも同じ形で 4 つを回る
    expect(['west', 'north', 'east', 'south'].map(f => nextOrientation('repeater', d(f as Facing))))
      .toEqual([d('north'), d('east'), d('south'), d('west')])
    expect(() => nextOrientation('repeater', o('wall', 'west'))).toThrow(RangeError)
  })

  it('支えのある側: 床置きとリピーターは真下 (V07 §3.3)、壁付きは facing の逆 (facing は支えから離れる向き。V09 §3.1)', () => {
    for (const facing of ['north', 'east', 'south', 'west'] as const) expect(supportSideOf(d(facing))).toBe('down')
    expect(supportSideOf(o('floor', 'north'))).toBe('down')
    expect(supportSideOf(o('floor', 'east'))).toBe('down')
    expect(supportSideOf(o('wall', 'north'))).toBe('south')
    expect(supportSideOf(o('wall', 'east'))).toBe('west')
    expect(supportSideOf(o('wall', 'south'))).toBe('north')
    expect(supportSideOf(o('wall', 'west'))).toBe('east')
  })

  it('どれもプロパティを名前順で全部書き、minecraft: を付けない (StateTable.name の形)', () => {
    for (const s of [...ALL_PLACE_STATES, FLOOR_STATE]) {
      expect(s.startsWith('minecraft:')).toBe(false)
      const open = s.indexOf('[')
      if (open < 0) continue
      const keys = s.slice(open + 1, -1).split(',').map(kv => kv.split('=')[0])
      expect(keys, s).toEqual([...keys].sort())
    }
  })

  it('engine-js の状態表 (rse-cli の生成物) に、その名前のまま入っている。ダストとランプと石は既定の状態', () => {
    // generated/ は `npm run build:engine` (npm test の前の pretest) が作る。import せずに JSON として読むだけ
    const url = new URL('../../engine-js/generated/states.json', import.meta.url)
    let text: string
    try {
      text = readFileSync(url, 'utf-8')
    } catch {
      throw new Error('packages/engine-js/generated/states.json が無い。先に npm run build:engine (npm test なら pretest が作る)')
    }
    const table = JSON.parse(text) as {
      readonly blocks: readonly { readonly name: string; readonly defaultState: number }[]
      readonly states: { readonly name: readonly string[] }
    }
    const names = new Set(table.states.name)
    // レバー 5・ボタン 5・リピーター 4 (向きの候補ごと)・ダスト・レッドストーンブロック・ランプ・石
    expect(ALL_PLACE_STATES).toHaveLength(18)
    for (const s of [...ALL_PLACE_STATES, FLOOR_STATE, 'air']) expect(names.has(s), s).toBe(true)
    const defaultOf = (block: string) => {
      const b = table.blocks.find(x => x.name === block)
      if (!b) throw new Error(`状態表に ${block} が無い`)
      return table.states.name[b.defaultState]
    }
    expect(defaultOf('redstone_wire')).toBe(placeState('dust'))
    expect(defaultOf('redstone_lamp')).toBe(placeState('lamp'))
    expect(defaultOf('redstone_block')).toBe(placeState('redstone_block'))
    expect(defaultOf('stone')).toBe(placeState('stone'))
    // レバーの既定は壁付きの north (V09 §3.1)。向きを省いた時は床置きを書くので、既定とは違う
    expect(defaultOf('lever')).toBe(WALL('north'))
    expect(placeState('lever')).not.toBe(defaultOf('lever'))
    // ボタンも同じ (V09 §3.1)
    expect(defaultOf('stone_button')).toBe(SWITCH('stone_button', 'wall', 'north'))
    expect(placeState('button')).not.toBe(defaultOf('stone_button'))
    // リピーターの既定は facing=north (V07 §3.1)。向きを省いた時は facing=west を書くので、既定とは違う
    expect(defaultOf('repeater')).toBe(REPEATER('north'))
    expect(placeState('repeater')).not.toBe(defaultOf('repeater'))
  })
})

describe('同じブロックか (isSameBlock)', () => {
  it('ブロックの名前で比べる: 形と power の違うダストどうしは同じ (なぞるたびに置き直さない)', () => {
    expect(isSameBlock(DUST_LINE(15), placeState('dust'))).toBe(true)
    expect(isSameBlock('redstone_wire[east=up,north=side,power=3,south=none,west=none]', DUST_DOT)).toBe(true)
    expect(isSameBlock(LEVER_ON, placeState('lever'))).toBe(true)
    expect(isSameBlock(WALL('east', true), placeState('lever'))).toBe(true)
    expect(isSameBlock(SWITCH('stone_button', 'wall', 'east', true), placeState('button'))).toBe(true)
    expect(isSameBlock(LAMP(true), placeState('lamp'))).toBe(true)
    expect(isSameBlock(REPEATER('north', 3, true, true), placeState('repeater'))).toBe(true)
    expect(isSameBlock('minecraft:redstone_lamp[lit=true]', 'redstone_lamp')).toBe(true)
  })

  it('名前が違えば違う', () => {
    expect(isSameBlock(DUST_DOT, placeState('lamp'))).toBe(false)
    expect(isSameBlock(LEVER_OFF, placeState('dust'))).toBe(false)
    expect(isSameBlock('stone', placeState('lamp'))).toBe(false)
    expect(isSameBlock(placeState('stone'), LEVER_OFF)).toBe(false)
    expect(isSameBlock(BUTTON_OFF, placeState('lever'))).toBe(false)
    expect(isSameBlock(SWITCH('oak_button', 'floor', 'north'), placeState('button'))).toBe(false)
  })

  it('何も無いマス (undefined・air・cave_air・void_air) どうしは同じで、ブロックとは違う', () => {
    expect(isSameBlock(undefined, undefined)).toBe(true)
    expect(isSameBlock(undefined, 'air')).toBe(true)
    expect(isSameBlock('minecraft:cave_air', 'void_air')).toBe(true)
    expect(isSameBlock(undefined, placeState('dust'))).toBe(false)
    expect(isSameBlock('air', placeState('lever'))).toBe(false)
  })
})

describe('置き直さずに済むか (isSamePlacement)', () => {
  it('向きのプロパティ (face・facing) まで同じなら真。入っているかは比べない', () => {
    expect(isSamePlacement(LEVER_ON, placeState('lever'))).toBe(true)
    expect(isSamePlacement(WALL('south', true), placeState('lever', o('wall', 'south')))).toBe(true)
    expect(isSamePlacement('minecraft:lever[face=wall,facing=west,powered=false]', WALL('west'))).toBe(true)
    expect(isSamePlacement(SWITCH('stone_button', 'floor', 'north', true), placeState('button'))).toBe(true)
    expect(isSamePlacement(SWITCH('stone_button', 'wall', 'south', true), placeState('button', o('wall', 'south')))).toBe(true)
    // リピーターは facing だけを比べる (遅延・ロック・入っているかは比べない。同じ置き方のマスを押すと、編集の流れが遅延を回す)
    for (const delay of [1, 2, 3, 4]) {
      expect(isSamePlacement(REPEATER('west', delay), placeState('repeater'))).toBe(true)
      expect(isSamePlacement(REPEATER('south', delay, true, true), placeState('repeater', d('south')))).toBe(true)
    }
  })

  it('向きが違えば偽 (違う向きを選んで押すと置き直す)', () => {
    expect(isSamePlacement(LEVER_OFF, placeState('lever', o('wall', 'north')))).toBe(false)
    expect(isSamePlacement(WALL('north'), placeState('lever', o('wall', 'east')))).toBe(false)
    expect(isSamePlacement(WALL('north'), placeState('lever'))).toBe(false)
    expect(isSamePlacement(BUTTON_OFF, placeState('button', o('wall', 'north')))).toBe(false)
    expect(isSamePlacement(SWITCH('stone_button', 'wall', 'north'), placeState('button', o('wall', 'east')))).toBe(false)
    for (const delay of [1, 2, 3, 4]) expect(isSamePlacement(REPEATER('north', delay), placeState('repeater'))).toBe(false)
    expect(isSamePlacement(REPEATER('west'), placeState('repeater', d('east')))).toBe(false)
    // 向きが同じでもブロックが違えば偽 (レバーとボタン)
    expect(isSamePlacement(LEVER_OFF, placeState('button'))).toBe(false)
  })

  it('向きを持たないブロックは名前だけで比べる。名前が違えば偽、何も無いマスどうしは真', () => {
    expect(isSamePlacement(DUST_LINE(15), placeState('dust'))).toBe(true)
    expect(isSamePlacement(LAMP(true), placeState('lamp'))).toBe(true)
    expect(isSamePlacement('stone', placeState('stone'))).toBe(true)
    expect(isSamePlacement('stone', placeState('lamp'))).toBe(false)
    expect(isSamePlacement(LEVER_OFF, placeState('stone'))).toBe(false)
    expect(isSamePlacement(undefined, placeState('stone'))).toBe(false)
    expect(isSamePlacement('stone', undefined)).toBe(false)
    expect(isSamePlacement(undefined, undefined)).toBe(true)
    expect(isSamePlacement('air', undefined)).toBe(true)
  })
})

describe('見る (名前の一覧・全部切れか)', () => {
  it('盤面に出るブロックの名前を、重ねず名前順に返す (プロパティと minecraft: を外し、air は入れない)', () => {
    expect(blockNamesOf(createBoard())).toEqual(['stone'])
    const b = boardWith({ '0,1,0': LEVER_ON, '1,1,0': DUST_DOT, '2,1,0': DUST_LINE(15), '3,1,0': 'minecraft:redstone_lamp[lit=true]', '4,1,0': 'air' })
    expect(blockNamesOf(b)).toEqual(['lever', 'redstone_lamp', 'redstone_wire', 'stone'])
  })

  it('全部切れ: レバーは切・ダストは 0・ランプは消灯なら true。床だけの盤面も true', () => {
    expect(isAllOff(createBoard())).toBe(true)
    expect(isAllOff(boardWith({ '0,1,0': LEVER_OFF, '1,1,0': DUST_LINE(0), '2,1,0': DUST_DOT, '3,1,0': LAMP(false) }))).toBe(true)
  })

  it('1 つでも点いていれば false (レバー・ボタン・リピーターの powered=true・ダストの power が 0 でない・ランプの lit=true・レッドストーンブロックがある)', () => {
    expect(isAllOff(boardWith({ '0,1,0': LEVER_ON }))).toBe(false)
    for (const name of ['stone_button', 'oak_button']) {
      expect(isAllOff(boardWith({ '0,1,0': SWITCH(name, 'floor', 'north', true) })), name).toBe(false)
      expect(isAllOff(boardWith({ '0,1,0': SWITCH(name, 'floor', 'north', false) })), name).toBe(true)
    }
    // リピーターは向きと遅延によらず powered で見る。ロックは点いている印ではない (V07 §3.1)
    for (const delay of [1, 2, 3, 4]) {
      for (const facing of ['north', 'east', 'south', 'west']) {
        expect(isAllOff(boardWith({ '0,1,0': REPEATER(facing, delay, true) })), `${facing} ${delay}`).toBe(false)
        expect(isAllOff(boardWith({ '0,1,0': REPEATER(facing, delay, false) })), `${facing} ${delay}`).toBe(true)
      }
    }
    expect(isAllOff(boardWith({ '0,1,0': REPEATER('west', 1, false, true) }))).toBe(true)
    expect(isAllOff(boardWith({ '0,1,0': REPEATER('west', 1, true, true) }))).toBe(false)
    expect(isAllOff(boardWith({ '1,1,0': DUST_LINE(1) }))).toBe(false)
    expect(isAllOff(boardWith({ '1,1,0': DUST_LINE(15) }))).toBe(false)
    expect(isAllOff(boardWith({ '2,1,0': LAMP(true) }))).toBe(false)
    for (const s of ['redstone_block', 'minecraft:redstone_block']) expect(isAllOff(boardWith({ '1,1,0': s }))).toBe(false)
    expect(isAllOff(boardWith({ '2,1,0': 'minecraft:redstone_lamp[lit=true]' }))).toBe(false)
  })

  it('プロパティの無い lever・redstone_wire・redstone_lamp は切と読む (点いている印が無い)', () => {
    expect(isAllOff(boardWith({ '0,1,0': 'lever', '1,1,0': 'redstone_wire', '2,1,0': 'minecraft:redstone_lamp' }))).toBe(true)
    expect(isAllOff(boardWith({ '0,1,0': 'lever[]', '1,1,0': 'redstone_wire[east=side]', '2,1,0': 'redstone_lamp[' }))).toBe(true)
  })

  it('ほかのブロックの powered・lit は見ない', () => {
    expect(isAllOff(boardWith({ '0,1,0': 'note_block[instrument=harp,note=0,powered=true]', '1,1,0': 'furnace[facing=north,lit=true]' })))
      .toBe(true)
  })
})

// ── fixture を読む ────────────────────────────────────────────────────────

interface FixtureBlocks {
  readonly region: { readonly from: readonly number[]; readonly to: readonly number[] }
  readonly blocks: readonly { readonly pos: readonly [number, number, number]; readonly block: string }[]
}

function fixture(name: string): FixtureBlocks {
  return JSON.parse(readFileSync(new URL(`../../../conformance/fixtures/${name}.json`, import.meta.url), 'utf-8')) as FixtureBlocks
}
