import { describe, it, expect } from 'vitest'
import { fitDistance } from '../camera'
import {
  viewMatrixOf, projMatrixOf, canvasRay, pointToCanvas, pickCell, pickRoleFrom, pickNearest, pickHeightOf, pickTarget,
  PICK_HEIGHTS, PICK_PASS_THROUGH, TOUCH_PICK_RADII,
} from './picking'
import type { CameraPose, Cell3, Ray, Size3 } from './picking'

/**
 * 3D 盤面のピッキング (redstone-sim#397) の計算を確かめる。
 *
 * 描画 (WebGL) は vitest で動かせないので、**描画と同じ行列**で
 * 「マスの中心を画面に出す → その点から光線を出す → 同じマスに戻る」往復を見る。
 * 描画とピックが同じ viewMatrixOf / projMatrixOf を使っているので、
 * ここで往復が合えば、画面で押した所のマスが返る。
 */

const W = 800
const H = 600

function poseOf(rotX: number, rotY: number, size: Size3, pan: [number, number] = [0, 0]): CameraPose {
  return { rotX, rotY, distance: fitDistance(size, { aspect: W / H }), panX: pan[0], panZ: pan[1] }
}

function rayAt(cam: CameraPose, size: Size3, px: number, py: number): Ray {
  const ray = canvasRay(px, py, W, H, viewMatrixOf(cam, size), projMatrixOf(W / H))
  if (!ray) throw new Error('光線を作れない')
  return ray
}

function project(cam: CameraPose, size: Size3, p: readonly number[]): { x: number; y: number } {
  const c = pointToCanvas(p, W, H, viewMatrixOf(cam, size), projMatrixOf(W / H))
  if (!c) throw new Error(`カメラの後ろ: ${p.join(',')}`)
  return c
}

/** マスの中心を通る光線 */
function rayThroughCell(cam: CameraPose, size: Size3, cell: readonly number[]): Ray {
  const c = project(cam, size, [cell[0] + 0.5, cell[1] + 0.5, cell[2] + 0.5])
  return rayAt(cam, size, c.x, c.y)
}

const key = (c: readonly number[]) => `${c[0]},${c[1]},${c[2]}`

/** テストの「押せる物」: アプリが状態表の性質で決める所の代わり。名前で決める */
const TARGETS = new Set(['lever', 'stone_button', 'oak_door'])
const pickRole = pickRoleFrom(state => TARGETS.has(state.split('[')[0]))

/** 盤面 (鍵 → blockstate の文字列) のマスの扱い。空のマスは null (IsometricView と同じく pickRole を呼ばない) */
function roleFrom(blocks: Map<string, string>) {
  return (x: number, y: number, z: number) => {
    const s = blocks.get(`${x},${y},${z}`)
    return s === undefined ? null : pickRole(s)
  }
}

const LEVER = 'lever[face=floor,facing=north,powered=false]'
const WIRE = 'redstone_wire[east=side,north=none,power=0,south=none,west=side]'

const CAMERAS: [string, (s: Size3) => CameraPose][] = [
  ['既定 45/45', s => poseOf(45, 45, s)],
  ['ほぼ真上 80/45', s => poseOf(80, 45, s)],
  ['ほぼ真横 5/0', s => poseOf(5, 0, s)],
  ['下から 175/300', s => poseOf(175, 300, s)],
  ['真上 90/0 (topDown と同じ)', s => poseOf(90, 0, s)],
  ['パンあり 60/120', s => poseOf(60, 120, s, [2.3, -1.7])],
]

describe('往復: マスの中心を画面に出し、その点の光線で同じマスが返る', () => {
  for (const size of [[16, 16, 16], [7, 3, 12]] as Size3[]) {
    for (const [name, mk] of CAMERAS) {
      it(`${size.join('x')} / ${name}`, () => {
        const cam = mk(size)
        const wrong: string[] = []
        for (let x = 0; x < size[0]; x++) {
          for (let y = 0; y < size[1]; y++) {
            for (let z = 0; z < size[2]; z++) {
              const ray = rayThroughCell(cam, size, [x, y, z])
              // そのマスだけを当たりにする (ほかは空)
              const hit = pickCell(ray, size, (cx, cy, cz) =>
                cx === x && cy === y && cz === z ? 'target' : null)
              if (!hit || key(hit) !== key([x, y, z])) wrong.push(`${x},${y},${z} → ${hit ? key(hit) : 'null'}`)
            }
          }
        }
        expect(wrong).toEqual([])
      })
    }
  }
})

/** 再現できる乱数 (mulberry32) */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 光線 (t >= 0) がマス [c, c+1) を通る区間。入る t と長さ (通らなければ 0) */
function throughCell(ray: Ray, c: readonly number[]): { tIn: number; len: number } {
  let t0 = 0, t1 = Infinity
  for (let i = 0; i < 3; i++) {
    const o = ray.origin[i], d = ray.dir[i]
    if (Math.abs(d) < 1e-12) {
      if (o < c[i] || o >= c[i] + 1) return { tIn: 0, len: 0 }
      continue
    }
    let ta = (c[i] - o) / d, tb = (c[i] + 1 - o) / d
    if (ta > tb) [ta, tb] = [tb, ta]
    t0 = Math.max(t0, ta)
    t1 = Math.min(t1, tb)
  }
  return { tIn: t0, len: Math.max(0, t1 - t0) }
}

describe('格子の辿り方', () => {
  it('光線が通るマスを、手前から順に、過不足なく辿る (総当たりと突き合わせる)', () => {
    // 往復のテストは「目的のマスに届くか」しか見ないので、余計なマスを辿っても通ってしまう。
    // 余計なマスが押せる素子なら、押していない素子が切り替わる。ここで 1 マスずつ突き合わせる
    const rnd = seeded(397)
    const size: Size3 = [16, 16, 16]
    let hits = 0
    const inBox = () => [rnd() * size[0], rnd() * size[1], rnd() * size[2]]
    for (let n = 0; n < 300; n++) {
      let ray: Ray
      if (n % 3 === 0) {
        // カメラから、箱の中の適当な点が描かれる画素へ
        const cam = poseOf(5 + rnd() * 170, rnd() * 360, size)
        const c = project(cam, size, inBox())
        ray = rayAt(cam, size, c.x, c.y)
      } else {
        // 箱の中や外の適当な点から、箱の中の点へ向けて / 適当な向きへ (箱を外れるものも混ぜる)
        const o: [number, number, number] = [rnd() * 40 - 12, rnd() * 40 - 12, rnd() * 40 - 12]
        const to = n % 3 === 1 ? inBox() : [o[0] + rnd() - 0.5, o[1] + rnd() - 0.5, o[2] + rnd() - 0.5]
        const d = [to[0] - o[0], to[1] - o[1], to[2] - o[2]]
        const len = Math.hypot(d[0], d[1], d[2])
        ray = { origin: o, dir: [d[0] / len, d[1] / len, d[2] / len] }
      }
      const walked: string[] = []
      pickCell(ray, size, (x, y, z) => { walked.push(key([x, y, z])); return null })

      const expected: { k: string; t: number }[] = []
      for (let x = 0; x < size[0]; x++) {
        for (let y = 0; y < size[1]; y++) {
          for (let z = 0; z < size[2]; z++) {
            const h = throughCell(ray, [x, y, z])
            if (h.len > 1e-9) expected.push({ k: key([x, y, z]), t: h.tIn })
          }
        }
      }
      expected.sort((a, b) => a.t - b.t)
      expect(walked, `ray #${n}`).toEqual(expected.map(e => e.k))
      if (walked.length > 0) hits++
    }
    // 箱に当たらない光線ばかりだと確かめたことにならない
    expect(hits).toBeGreaterThan(150)
  })
})

describe('手前のマスの扱い (素通り・遮る)', () => {
  const size: Size3 = [16, 16, 16]
  const lever: Cell3 = [8, 1, 8]

  for (const [name, mk] of CAMERAS) {
    it(`${name}: 光線上でレバーの手前にあるマスがワイヤーなら素通り、石なら遮る`, () => {
      const cam = mk(size)
      const ray = rayThroughCell(cam, size, lever)
      // 光線がレバーより前に通るマスを集める
      const before: Cell3[] = []
      pickCell(ray, size, (x, y, z) => {
        if (key([x, y, z]) === key(lever)) return 'target'
        before.push([x, y, z])
        return null
      })
      expect(before.length).toBeGreaterThan(0)
      const front = before[before.length - 1]

      const blocks = new Map<string, string>([[key(lever), LEVER]])
      const roleAt = roleFrom(blocks)
      for (const t of [WIRE, 'redstone_torch[lit=true]', 'repeater[delay=1,facing=north,locked=false,powered=false]',
        'rail[shape=north_south,waterlogged=false]', 'glass', 'lime_stained_glass_pane[east=false,north=true,south=true,waterlogged=false,west=false]',
        'water[level=0]']) {
        blocks.set(key(front), t)
        expect(pickCell(ray, size, roleAt), `${t} は素通り`).toEqual(lever)
      }
      for (const t of ['stone', 'smooth_stone_slab[type=bottom,waterlogged=false]', 'redstone_lamp[lit=false]', 'piston[extended=false,facing=up]', 'glowstone']) {
        blocks.set(key(front), t)
        expect(pickCell(ray, size, roleAt), `${t} は遮る`).toBeNull()
      }
      // 手前が押せる素子なら、そちらが当たる (奥のレバーではない)
      blocks.set(key(front), 'stone_button[face=floor,facing=north,powered=false]')
      expect(pickCell(ray, size, roleAt)).toEqual(front)
    })
  }

  it('軸に沿った光線: 手前のワイヤーは素通り、石の奥のレバーは null', () => {
    const ray: Ray = { origin: [5.5, 1.5, -3], dir: [0, 0, 1] }
    const blocks = new Map<string, string>([
      ['5,1,5', LEVER],
      ['5,1,3', WIRE],
    ])
    expect(pickCell(ray, size, roleFrom(blocks))).toEqual([5, 1, 5])
    blocks.set('5,1,3', 'stone')
    expect(pickCell(ray, size, roleFrom(blocks))).toBeNull()
  })

  it('奥の素子より手前の素子が先に当たる', () => {
    const ray: Ray = { origin: [5.5, 1.5, -3], dir: [0, 0, 1] }
    const blocks = new Map<string, string>([
      ['5,1,9', LEVER],
      ['5,1,4', 'oak_door[facing=north,half=lower,hinge=left,open=false,powered=false]'],
    ])
    expect(pickCell(ray, size, roleFrom(blocks))).toEqual([5, 1, 4])
  })
})

describe('外れ', () => {
  const size: Size3 = [16, 16, 16]
  const all = () => 'target' as const

  it('盤面の箱から外れた光線は null', () => {
    // 箱の横を素通りする
    expect(pickCell({ origin: [-5, 20, -5], dir: [0, -1, 0] }, size, all)).toBeNull()
    // 箱と反対を向いている
    expect(pickCell({ origin: [8, 20, 8], dir: [0, 1, 0] }, size, all)).toBeNull()
    // 斜めに外れる
    const d = Math.SQRT1_2
    expect(pickCell({ origin: [-10, 8, 30], dir: [d, 0, d] }, size, all)).toBeNull()
  })

  it('何も無い盤面を通り抜けたら null', () => {
    const cam = poseOf(45, 45, size)
    const ray = rayAt(cam, size, W / 2, H / 2)
    expect(pickCell(ray, size, () => null)).toBeNull()
  })

  it('画面の隅 (盤面の外) から出した光線は null', () => {
    const cam = poseOf(45, 45, size)
    expect(pickCell(rayAt(cam, size, 2, 2), size, all)).toBeNull()
  })
})

describe('軸に平行な光線でも 0 で割らない', () => {
  const size: Size3 = [16, 16, 16]

  it('真下向き: 上から順に見て最初の素子を返す', () => {
    const ray: Ray = { origin: [3.5, 40, 7.5], dir: [0, -1, 0] }
    const blocks = new Map<string, string>([
      ['3,2,7', LEVER],
      ['3,0,7', 'stone'],
    ])
    expect(pickCell(ray, size, roleFrom(blocks))).toEqual([3, 2, 7])
    blocks.set('3,5,7', 'stone')
    expect(pickCell(ray, size, roleFrom(blocks))).toBeNull()
  })

  it('真上のカメラ (90/0) の画面の中心', () => {
    // 中心がマスの境界に乗らないよう半マスずらす
    const cam = poseOf(90, 0, size, [0.5, 0.5])
    const ray = rayAt(cam, size, W / 2, H / 2)
    expect(ray.origin.every(Number.isFinite)).toBe(true)
    expect(ray.dir.every(Number.isFinite)).toBe(true)
    const blocks = new Map<string, string>([['8,0,8', LEVER]])
    expect(pickCell(ray, size, roleFrom(blocks))).toEqual([8, 0, 8])
  })
})

describe('pickRoleFrom: マスの扱いの分け方', () => {
  it('アプリが押せると言った物は当たり。素通りの一覧より先に見る', () => {
    expect(pickRole(LEVER)).toBe('target')
    expect(pickRole('stone_button[face=wall,facing=east,powered=true]')).toBe('target')
    // 一覧にある名前でも、アプリが押せると言えば当たり
    const wireTarget = pickRoleFrom(s => s.startsWith('redstone_wire'))
    expect(wireTarget(WIRE)).toBe('target')
  })

  it('素通りの一覧は名前で引く (プロパティは見ない)。色付きのガラスとガラス板・鉄格子・氷も素通り', () => {
    const none = pickRoleFrom(() => false)
    for (const name of PICK_PASS_THROUGH) expect(none(name), name).toBe('pass')
    for (const s of [WIRE, 'redstone_wall_torch[facing=east,lit=false]', 'comparator[facing=north,mode=compare,powered=false]',
      'black_stained_glass', 'white_stained_glass_pane[east=true,north=false,south=false,waterlogged=false,west=true]',
      'iron_bars[east=false,north=false,south=false,waterlogged=false,west=false]', 'ice', 'bubble_column[drag=true]']) {
      expect(none(s), s).toBe('pass')
    }
  })

  it('一覧に無い名前は遮る (安全側)。押せるかの意味は持たない (アプリが言わなければレバーも遮る)', () => {
    const none = pickRoleFrom(() => false)
    for (const s of ['stone', 'redstone_lamp[lit=true]', LEVER, 'glowstone', 'sea_lantern', 'unknown_block']) {
      expect(none(s), s).toBe('block')
    }
  })
})

describe('薄い素子の当たりの高さ (#36): 絵の高さで試し、何にも当たらなければ 1 マス全体', () => {
  const size: Size3 = [16, 2, 16]   // アプリの盤面 (床の段と、置く段)
  const REPEATER = 'repeater[delay=1,facing=west,locked=false,powered=false]'
  const BUTTON = 'stone_button[face=floor,facing=north,powered=false]'
  /** アプリの押せる物 (レバー・ボタン・リピーター) */
  const appRole = pickRoleFrom(s => ['lever', 'stone_button', 'repeater'].includes(s.split('[')[0]))
  const PLATE = 2 / 16

  /** 床 (y=0 の石) の上に、マスを置いた盤面 */
  function boardOf(cells: readonly (readonly [Cell3, string])[]): (x: number, y: number, z: number) => string | null {
    const blocks = new Map(cells.map(([c, s]) => [key(c), s]))
    return (x, y, z) => (y === 0 ? 'stone' : blocks.get(key([x, y, z])) ?? null)
  }
  const pick = (ray: Ray, stateAt: (x: number, y: number, z: number) => string | null, solid = false) => {
    const hit = pickTarget(ray, size, stateAt, appRole, solid)
    return hit === null ? null : key(hit)
  }
  /** マスの中の点 (床からの高さ h) を押す光線 */
  const rayTo = (cam: CameraPose, [x, y, z]: Cell3, dx: number, h: number, dz: number): Ray => {
    const c = project(cam, size, [x + dx, y + h, z + dz])
    return rayAt(cam, size, c.x, c.y)
  }

  it('高さの表: リピーターは 2/16 (V07 §3.3)。ほかの名前 (レバー・ボタンも) は 1 マス全体', () => {
    expect([...PICK_HEIGHTS]).toEqual([['repeater', PLATE]])
    expect(pickHeightOf(REPEATER)).toBe(PLATE)
    expect(pickHeightOf('repeater[delay=4,facing=north,locked=true,powered=true]')).toBe(PLATE)
    expect(pickHeightOf('repeater')).toBe(PLATE)
    for (const s of [LEVER, BUTTON, WIRE, 'stone', 'repeater_like', 'comparator[facing=north,mode=compare,powered=false]', '']) {
      expect(pickHeightOf(s), s).toBe(1)
    }
  })

  it('pickCell の高さ: 光線がマスの中でその高さより下を通る時だけ当たり。上を通れば素通りして、奥の物に当たる', () => {
    const at = (cell: Cell3) => (x: number, y: number, z: number) => (key([x, y, z]) === key(cell) ? 'target' as const : null)
    const low = () => PLATE
    const level = (y: number): Ray => ({ origin: [5.5, y, -3], dir: [0, 0, 1] })
    const cell: Cell3 = [5, 1, 5]
    // 水平の光線: 高さの下なら当たり、ちょうどと上なら素通り (高さを渡さなければ、マス全体が当たり)
    for (const [y, hits] of [[1.0, true], [1.05, true], [1.1249, true], [1.125, false], [1.2, false], [1.99, false]] as const) {
      expect(pickCell(level(y), size, at(cell), low), `y=${y}`).toEqual(hits ? cell : null)
      expect(pickCell(level(y), size, at(cell)), `y=${y} 高さなし`).toEqual(cell)
    }
    // 斜めの光線: 入る所か出る所の低い方で見る (下りは出る所・上りは入る所)
    const slanted = (from: readonly number[], to: readonly number[]): Ray => {
      const d = [0, 1, 2].map(i => to[i] - from[i])
      const len = Math.hypot(d[0], d[1], d[2])
      return { origin: [from[0], from[1], from[2]], dir: [d[0] / len, d[1] / len, d[2] / len] }
    }
    for (const [enter, leave, hits] of [[1.9, 1.05, true], [1.9, 1.2, false], [1.05, 1.9, true], [1.2, 1.9, false], [1.3, 1.13, false], [1.3, 1.12, true]] as const) {
      // z=5 の面を高さ enter で入り、z=6 の面を高さ leave で出る
      const ray = slanted([5.5, 2 * enter - leave, 4], [5.5, leave, 6])
      expect(pickCell(ray, size, at(cell), low), `${enter} → ${leave}`).toEqual(hits ? cell : null)
    }
    // 盤面の外の低い所から上へ向かい、側面 (z=0 の面の高さ 1.4) から入る光線: 初めのマスに入る所は、光線の始まりでなく側面
    expect(pickCell(slanted([5.5, 0.2, -3], [5.5, 1.4, 0]), size, at([5, 1, 0]), low)).toBeNull()
    expect(pickCell(slanted([5.5, 0.2, -3], [5.5, 1.4, 0]), size, at([5, 1, 0]))).toEqual([5, 1, 0])
    // 真下向き: 板を通るので当たり。光線が盤面の中から始まる時も、始まる所から先だけを見る
    expect(pickCell({ origin: [5.5, 8, 5.5], dir: [0, -1, 0] }, size, at(cell), low)).toEqual(cell)
    expect(pickCell({ origin: [5.5, 1.5, 5.5], dir: [0, 1, 0] }, size, at(cell), low)).toBeNull()
    // 素通りした先の物に当たる。奥が block なら null
    const two = (x: number, y: number, z: number) => (x === 5 && y === 1 && (z === 5 || z === 9) ? 'target' as const : null)
    const heights = (_x: number, _y: number, z: number) => (z === 5 ? PLATE : 1)
    expect(pickCell(level(1.5), size, two, heights)).toEqual([5, 1, 9])
    const walled = (x: number, y: number, z: number) => (z === 7 && y === 1 ? 'block' as const : two(x, y, z))
    expect(pickCell(level(1.5), size, walled, heights)).toBeNull()
  })

  // 床置きのレバーとボタンの絵のある辺り (マスの真ん中の柱)。開始した時の既定のカメラ (45/45・盤面の大きさに合わせた寄り) と、寄った時
  for (const [name, zoom] of [['既定の寄り', 1], ['寄り 1/3', 1 / 3]] as const) {
    it(`${name}: レバーとボタンの真ん中を押すと、周りの 8 マスのどこにリピーターがあっても (残りの 7 マスはダスト)、そのレバーとボタンに当たる (1 マス全体の当たりでは、手前のリピーターに当たることがある)`, () => {
      const cam = poseOf(45, 45, size)
      cam.distance *= zoom
      const around = [[0, 1], [-1, 1], [-1, 0], [1, 0], [1, 1], [1, -1], [0, -1], [-1, -1]] as const
      const wrong: string[] = []
      let pressed = 0
      const stolen: Record<string, number> = {}
      for (const state of [LEVER, BUTTON]) {
        for (let x = 1; x < 15; x++) {
          for (let z = 1; z < 15; z++) {
            for (const [dx, dz] of around) {
              const cell: Cell3 = [x, 1, z]
              // 残りの 7 マスのダストは素通り (ダストのある普通の回路。どちらの回でも遮らない)
              const stateAt = boardOf([[cell, state], ...around.map(([ax, az]): [Cell3, string] =>
                [[x + ax, 1, z + az], ax === dx && az === dz ? REPEATER : WIRE])])
              for (const h of [2 / 16, 3 / 16, 5 / 16, 0.5]) {
                const c = pointToCanvas([x + 0.5, 1 + h, z + 0.5], W, H, viewMatrixOf(cam, size), projMatrixOf(W / H))
                if (c === null || c.x < 0 || c.x >= W || c.y < 0 || c.y >= H) continue   // 画面の外
                const ray = rayAt(cam, size, c.x, c.y)
                pressed++
                if (pick(ray, stateAt) !== key(cell)) wrong.push(`${state} ${key(cell)} 高さ ${h} 隣 (${dx}, ${dz}) → ${pick(ray, stateAt)}`)
                // 前の形 (1 マス全体だけ) では、手前 (南・南西・西) のリピーターに取られる
                if (pick(ray, stateAt, true) !== key(cell)) stolen[`${dx},${dz}`] = (stolen[`${dx},${dz}`] ?? 0) + 1
              }
            }
          }
        }
      }
      expect(wrong).toEqual([])
      // 素通りしていない: 押した数と、前の形での取り違えが、手前の 3 方向だけに出る
      expect(pressed).toBeGreaterThan(2000)
      expect(Object.keys(stolen).sort()).toEqual(['-1,0', '-1,1', '0,1'])
    })
  }

  it('どの向きから見ても (盤面より上のカメラ)、板より高い点を押せば、周りのリピーターに取られない (乱数のカメラ)', () => {
    const rnd = seeded(36)
    for (let n = 0; n < 2000; n++) {
      const cam = poseOf(8 + rnd() * 82, rnd() * 360, size)
      cam.distance *= 0.35 + rnd()
      const cell: Cell3 = [1 + Math.floor(rnd() * 14), 1, 1 + Math.floor(rnd() * 14)]
      const around: [Cell3, string][] = []
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) around.push([[cell[0] + dx, 1, cell[2] + dz], dx === 0 && dz === 0 ? LEVER : REPEATER])
      }
      const p = [cell[0] + 0.05 + rnd() * 0.9, 1 + PLATE + rnd() * (0.95 - PLATE), cell[2] + 0.05 + rnd() * 0.9]
      const c = pointToCanvas(p, W, H, viewMatrixOf(cam, size), projMatrixOf(W / H))
      if (c === null) continue
      const ray = rayAt(cam, size, c.x, c.y)
      // カメラが板より低い所にあれば見ない (盤面の横からの光線)
      if (ray.origin[1] < 2) continue
      expect(pick(ray, boardOf(around)), `#${n}`).toBe(key(cell))
    }
  })

  it('リピーターの板を押せば、奥にレバーがあってもリピーターに当たる。奥に何も無ければ、板の上の空中 (トーチの辺り) でも当たる (2 回目の 1 マス全体)', () => {
    const cam = poseOf(45, 45, size)
    const cell: Cell3 = [7, 1, 8]
    // 奥 (北・北東・東) にレバー。手前には何も無い
    const behind = boardOf([[cell, REPEATER], [[7, 1, 7], LEVER], [[8, 1, 7], LEVER], [[8, 1, 8], LEVER]])
    const alone = boardOf([[cell, REPEATER]])
    for (const dx of [0.1, 0.5, 0.9]) {
      for (const dz of [0.1, 0.5, 0.9]) {
        for (const h of [0.02, PLATE - 0.01]) expect(pick(rayTo(cam, cell, dx, h, dz), behind), `${dx} ${h} ${dz}`).toBe(key(cell))
        for (const h of [0.02, 0.3, 0.6, 0.9]) expect(pick(rayTo(cam, cell, dx, h, dz), alone), `${dx} ${h} ${dz}`).toBe(key(cell))
      }
    }
    // 板の上の空中は、その奥にあるレバーに当たる (ほとんどの所では、そこに見えているのもレバー。トーチの上の端だけは次の試験)。
    // 奥が石なら、1 回目は石で止まり、2 回目の 1 マス全体でリピーターに当たる。
    // 押す点は、リピーターのマスの上の方を通って、東隣のマスの床の近くへ届く光線
    const far = rayTo(cam, [8, 1, 8], 0.3, 0.2, 0.5)
    const passed: string[] = []
    pickCell(far, size, (x, y, z) => { passed.push(key([x, y, z])); return null })
    expect(passed).toContain(key(cell))
    expect(pick(far, boardOf([[cell, REPEATER], [[8, 1, 8], LEVER]]))).toBe('8,1,8')
    expect(pick(far, boardOf([[cell, REPEATER], [[8, 1, 8], 'stone']]))).toBe(key(cell))
    // 手前が石なら、どちらでも当たらない (見えない物は押せない)
    expect(pick(rayTo(cam, cell, 0.5, 0.05, 0.5), boardOf([[cell, REPEATER], [[6, 1, 9], 'stone'], [[6, 1, 8], 'stone'], [[7, 1, 9], 'stone']]))).toBeNull()
  })

  it('トーチの上の端を押すと、奥もリピーターなら (レバーでも) 奥に当たる。トーチの下の方なら手前、奥に押せる物が無ければ、上の端でも手前 (今の決め。板の高さだけを見て、トーチは見ない)', () => {
    const cam = poseOf(45, 45, size)
    const cell: Cell3 = [7, 1, 8]
    /** 東へ流すリピーター (facing=west) の、出力側 (東) の端のトーチの辺り */
    const torch = (h: number) => rayTo(cam, cell, 13 / 16, h, 0.5)
    const [top, low] = [torch(7 / 16), torch(4 / 16)]
    for (const ray of [top, low]) {
      const passed: string[] = []
      pickCell(ray, size, (x, y, z) => { passed.push(key([x, y, z])); return null })
      expect(passed).toContain(key(cell))
    }
    for (const [behind, atTop] of [[REPEATER, '8,1,8'], [LEVER, '8,1,8'], [WIRE, key(cell)], ['stone', key(cell)]] as const) {
      const stateAt = boardOf([[cell, REPEATER], [[8, 1, 8], behind]])
      expect(pick(top, stateAt), `上の端、奥は ${behind}`).toBe(atTop)
      expect(pick(low, stateAt), `下の方、奥は ${behind}`).toBe(key(cell))
    }
    expect(pick(top, boardOf([[cell, REPEATER]]))).toBe(key(cell))
  })

  it('簡易表示 (全部が立方体) では、高さを見ない: 見えている立方体の全体が当たり', () => {
    const cam = poseOf(45, 45, size)
    const lever: Cell3 = [7, 1, 7]
    const stateAt = boardOf([[lever, LEVER], [[6, 1, 8], REPEATER]])
    const ray = rayTo(cam, lever, 0.5, 2 / 16, 0.5)
    expect(pick(ray, stateAt, false)).toBe(key(lever))
    expect(pick(ray, stateAt, true)).toBe('6,1,8')
    // 空のマスでは pickRole を呼ばない (どちらの回でも)
    const seen: string[] = []
    const spy = (s: string) => { seen.push(s); return appRole(s) }
    for (const solid of [false, true]) pickTarget(rayTo(cam, lever, 0.5, 0.3, 0.5), size, boardOf([]), spy, solid)
    expect(new Set(seen)).toEqual(new Set(['stone']))
  })
})

describe('pickNearest: タッチの外れ補正', () => {
  it('押した点で当たれば、周りは探さない', () => {
    let calls = 0
    const hit = pickNearest(100, 100, () => { calls++; return 'A' }, () => ({ x: 100, y: 100 }), TOUCH_PICK_RADII)
    expect(hit).toBe('A')
    expect(calls).toBe(1)
  })

  it('外れたら周りの円周上を探し、画面上の中心が一番近いものを選ぶ', () => {
    const tried: [number, number][] = []
    const hit = pickNearest(
      100, 100,
      (x, y) => {
        tried.push([x, y])
        if (x > 105) return 'far'     // 右側: 中心が遠い素子
        if (y < 95) return 'near'     // 上側: 中心が近い素子
        return null
      },
      h => (h === 'far' ? { x: 130, y: 100 } : { x: 100, y: 92 }),
      TOUCH_PICK_RADII,
    )
    expect(hit).toBe('near')
    // 押した点 + 2 つの半径 × 8 方向
    expect(tried).toHaveLength(1 + TOUCH_PICK_RADII.length * 8)
    const radii = tried.slice(1).map(([x, y]) => Math.round(Math.hypot(x - 100, y - 100)))
    expect([...new Set(radii)].sort((a, b) => a - b)).toEqual([...TOUCH_PICK_RADII])
  })

  it('周りにも何も無ければ null。半径を渡さなければ押した点だけを見る', () => {
    expect(pickNearest(0, 0, () => null, () => null, TOUCH_PICK_RADII)).toBeNull()
    let calls = 0
    expect(pickNearest(0, 0, () => { calls++; return null }, () => null)).toBeNull()
    expect(calls).toBe(1)
  })
})
