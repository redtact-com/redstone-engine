/**
 * リピーターの流れ (#36)。簡易表示で回す (7 本目の「絵の形がある時」だけは、描く側の JSON の取得に試験用の形を答えて、形のある絵で描く)。
 * 1 本目: 棚で向きを選ぶ (名前と矢印は信号の流れる向き・data-facing は blockstate の facing)。4 向きに置き、設計図の文字列を見る。
 * 2 本目: 遅延 2 のリピーターを組む (置いて、同じ道具でもう一度押す) → 開始 → 3D でレバーを入れる → 4 tick 後に先のダストが 15
 *   (fixture repeater-delay-2 の t2 → t6) → 3D でリピーターを押すと遅延が回る。
 * 3 本目: なぞった時の守り。1 回の押し (pointerdown から pointerup まで) で遅延が回るのは、押し始めのマスの 1 回だけ。
 * 4 本目: 左を押したままの右押し (消した物を同じ押しで置き直さない) と、マウスの戻る・進む (押し始めにしない)。
 * 5 本目: スマホの幅。同じ点を 2 回押すと、置く → 使う (状態の文が変わっても、折り返しても、canvas の高さが変わらない。文は全部見え、
 *   canvas に重なった所の押しは canvas に届く)。
 * 6 本目: タッチ。タップで置き、もう一度のタップで遅延が回る。
 * 7 本目: 3D でレバーの手前にリピーターがある時に、どちらに当たるか (絵の形がある時と、簡易表示の時)。
 *
 * - 期待は fixture の blocks・inputs・expect から作る。置く・押す・なぞるは本物のマウスで、盤面はテスト用の窓口から読む
 * - リピーターの facing は入力側で、信号は facing の逆へ流れる (V07 §2.1・§3.1・§7.1)。下の FLOW は、その対応を
 *   アプリの表と別に書いた物
 */

import { test, expect, type Page } from '@playwright/test'
import {
  appRoot, blockName, callsOf, canvasOf, clickCell, colorAt, diffPixels, expectTick, expectedAt, grab, keyOf, openReady, placementsOf,
  pointOf, probeWasm, propOf, readCell, readCells, readFixture, readPng, regionCells, sameHue, solidColor, twoFrames, viewer, watchPage,
  type P3, type RGB,
} from './support'

const FIXTURE = readFixture('repeater-delay-2')
const REGION = regionCells(FIXTURE)
const PLACEMENTS = placementsOf(FIXTURE)
const INPUT_AT = new Map(FIXTURE.inputs.map(i => [i.tick, i]))

const repeater = (facing: string, delay: number) => `repeater[delay=${delay},facing=${facing},locked=false,powered=false]`

/** R で回る順の、信号の流れる向きと、その blockstate の facing (入力側 = 流れる向きの逆) */
const FLOW = [
  { text: '東向き →', label: '東向き', facing: 'west' },
  { text: '南向き ↓', label: '南向き', facing: 'north' },
  { text: '西向き ←', label: '西向き', facing: 'east' },
  { text: '北向き ↑', label: '北向き', facing: 'south' },
] as const

const statusLine = (page: Page) => page.getByTestId('status-line')
const design = (page: Page, pos: P3) => readCell(page, 'designAt', pos)
const delayOf = async (page: Page, pos: P3) => propOf(await design(page, pos), 'delay')

/** 棚の向きが、流れる向きの名前と、その facing */
async function expectOrientation(page: Page, { text, facing }: (typeof FLOW)[number]): Promise<void> {
  const b = page.getByTestId('btn-orientation')
  await expect(b).toHaveText(`向き (R): ${text}`)
  await expect(b).toHaveAttribute('data-facing', facing)
}

test('棚のリピーター: 名前と矢印は信号の流れる向きで、data-facing は blockstate の facing。R で 東 → 南 → 西 → 北 と回し、4 向きに置く。押すたびに遅延が回る', async ({ page }) => {
  const log = watchPage(page)
  await openReady(page)
  const root = appRoot(page)
  const orientation = page.getByTestId('btn-orientation')

  await expect(page.getByTestId('tool-repeater')).toHaveText('リピーター')
  await page.getByTestId('tool-repeater').click()
  // リピーターに face は無いので、data-face は付かない
  await expectOrientation(page, FLOW[0])
  await expect(orientation).not.toHaveAttribute('data-face')
  await expect(orientation).toHaveAttribute('title', '信号の流れる向きを回す (R)')

  // ── 4 向きに置く。設計図の facing は、棚の名前 (流れる向き) の逆 ──
  for (const [i, flow] of FLOW.entries()) {
    const pos: P3 = [4 + 2 * i, 1, 5]
    await expectOrientation(page, flow)
    // 置く前の絵 (床の石)。簡易表示では石とリピーターの色合いが同じなので、色合いだけでは描けたことにならない
    const p = await pointOf(page, pos)
    const bare = await grab(page, p, 4)
    expect(diffPixels(await grab(page, p, 4), bare), '置く前の絵は止まっている').toBe(0)
    await clickCell(page, pos)
    await expect.poll(() => design(page, pos)).toBe(repeater(flow.facing, 1))
    expect(await readCell(page, 'drawnAt', pos)).toBe(repeater(flow.facing, 1))
    await expect(statusLine(page)).toContainText(`(${pos.join(', ')}) に${flow.label}のリピーターを置いた (遅延 1。押すたびに回る)`)
    await expect(root).toHaveAttribute('data-engine-status', '0')
    // 描けたか: マスの真ん中の画素が全部変わり、中心が簡易表示のリピーターの色
    await expect.poll(async () => diffPixels(await grab(page, p, 4), bare)).toBe(64)
    expect(sameHue(await colorAt(page, p), solidColor('repeater'))).toBe(true)
    // 同じ道具・同じ向きでもう一度押すと、遅延が 2 → 3 → 4 → 1 と回る (V07 §4.14)。向きは変わらない
    for (const delay of [2, 3, 4, 1]) {
      await clickCell(page, pos)
      await expect.poll(() => design(page, pos), `${flow.label} の遅延`).toBe(repeater(flow.facing, delay))
      expect(await readCell(page, 'drawnAt', pos)).toBe(repeater(flow.facing, delay))
      await expect(statusLine(page)).toContainText(`(${pos.join(', ')}) の${flow.label}のリピーターの遅延を ${delay} にした`)
    }
    // 向きの違いを次で見るので、遅延を 3 にしておく
    await clickCell(page, pos)
    await clickCell(page, pos)
    await expect.poll(() => delayOf(page, pos)).toBe('3')
    await page.keyboard.press('r')
  }
  // 一回りして東に戻る。棚のボタンでも回る
  await expectOrientation(page, FLOW[0])
  await orientation.click()
  await expectOrientation(page, FLOW[1])

  // ── 違う向きで押すと置き直す (遅延は 1 に戻る)。同じ向きの物は遅延が回る ──
  await clickCell(page, [4, 1, 5])
  await expect.poll(() => design(page, [4, 1, 5])).toBe(repeater('north', 1))
  await expect(statusLine(page)).toContainText('(4, 1, 5) に南向きのリピーターを置いた (遅延 1。押すたびに回る)')
  await clickCell(page, [6, 1, 5])
  await expect.poll(() => design(page, [6, 1, 5])).toBe(repeater('north', 4))

  // ── ほかの道具は使わない: レバーとボタンを同じ道具で押しても、1 回ごとに切れたまま ──
  for (const [tool, pos, off] of [
    ['lever', [4, 1, 9], 'lever[face=floor,facing=north,powered=false]'],
    ['button', [6, 1, 9], 'stone_button[face=floor,facing=north,powered=false]'],
  ] as const) {
    await page.getByTestId(`tool-${tool}`).click()
    const at: P3 = [...pos]
    for (let n = 0; n < 3; n++) {
      await clickCell(page, at)
      await twoFrames(page)
      expect(await design(page, at), `${tool} ${n + 1} 回目`).toBe(off)
    }
  }
  // 向きは道具ごとに覚える
  await page.getByTestId('tool-repeater').click()
  await expectOrientation(page, FLOW[1])

  // 右クリックで消す
  await clickCell(page, [10, 1, 5], 'right')
  await expect.poll(() => design(page, [10, 1, 5])).toBeNull()
  await expect(root).toHaveAttribute('data-engine-status', '0')
  expect(log.errors).toEqual([])
})

test('遅延 2 のリピーターを組む → 開始 → レバーを入れる → 4 tick 後に先のダストが 15 (repeater-delay-2 の時間割) → 3D でリピーターを押すと遅延が回る', async ({ page }) => {
  expect(FIXTURE.inputs.every(i => i.action === 'use')).toBe(true)
  const at = (name: string) => {
    const p = PLACEMENTS.find(p => blockName(p.block) === name)
    if (p === undefined) throw new Error(`fixture に ${name} が無い`)
    return p
  }
  const [rep, lever] = [at('repeater'), at('lever')]
  expect(propOf(rep.block, 'delay')).toBe('2')
  /** リピーターの先のダスト */
  const next: P3 = [rep.pos[0] + 1, rep.pos[1], rep.pos[2]]
  // 入れた tick から、先のダストが 15 になる expect の tick まで
  const onAt = FIXTURE.inputs[0].tick
  const lit = FIXTURE.expect.find(e => e.changes.some(c => keyOf(c.pos) === keyOf(next) && propOf(c.block, 'power') === '15'))
  if (lit === undefined) throw new Error('fixture に、先のダストが 15 になる expect が無い')
  expect(lit.tick - onAt).toBe(4)

  const log = watchPage(page)
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)

  // ── 2D でマウスで置く。リピーターは、置いてから同じ道具で押して遅延を fixture の値まで回す ──
  for (const { pos, tool, block, uses } of PLACEMENTS) {
    await page.getByTestId(`tool-${tool}`).click()
    await clickCell(page, pos)
    await expect.poll(async () => blockName((await design(page, pos)) ?? 'air')).toBe(blockName(block))
    for (let n = 1; n <= uses; n++) {
      await clickCell(page, pos)
      await expect.poll(() => delayOf(page, pos)).toBe(String(1 + n))
    }
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  // 設計図が、fixture の初めの盤面と文字列まで同じ (region の全マス)
  const initial = expectedAt(FIXTURE, -1)
  await expect.poll(() => readCells(page, 'designAt', REGION)).toEqual(initial)
  expect(await readCells(page, 'drawnAt', REGION)).toEqual(initial)
  // 編集の間は、時計を読まず、tick も進めない
  expect(await callsOf(page, 'rse_game_time')).toBe(0)
  expect(await callsOf(page, 'rse_step')).toBe(0)

  // ── 開始 (3D) ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)
  await expect(statusLine(page)).toContainText('開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続')

  for (let t = 1; t <= FIXTURE.ticks; t++) {
    await page.getByTestId('btn-step').click()
    await expectTick(page, t)
    const input = INPUT_AT.get(t)
    if (input !== undefined) {
      await clickCell(page, input.pos)
      await expect.poll(() => readCell(page, 'runAt', input.pos)).toBe(expectedAt(FIXTURE, t)[keyOf(input.pos)])
      await expectTick(page, t)
    }
    const want = expectedAt(FIXTURE, t)
    expect(await readCells(page, 'runAt', REGION), `t${t} の動かす盤面`).toEqual(want)
    expect(await readCells(page, 'drawnAt', REGION), `t${t} の描く盤面`).toEqual(want)
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  const steps = await callsOf(page, 'rse_step')
  expect(steps).toBe(FIXTURE.ticks)

  // ── 3D でリピーターを押す: 遅延が 3 → 4 → 1 → 2 と回る。tick は進まない。ほかのマスは変わらない ──
  const before = await readCells(page, 'runAt', REGION)
  for (const delay of ['3', '4', '1', '2']) {
    await clickCell(page, rep.pos)
    const state = rep.block.replace('delay=2', `delay=${delay}`)
    await expect.poll(() => readCell(page, 'runAt', rep.pos)).toBe(state)
    expect(await readCells(page, 'runAt', REGION)).toEqual({ ...before, [keyOf(rep.pos)]: state })
    expect(await readCell(page, 'drawnAt', rep.pos)).toBe(state)
    await expectTick(page, FIXTURE.ticks)
  }
  // 押せる物はレバー・ボタン・リピーターだけ: ダストを押しても何も起きない (入力も増えない)
  const inputs = await callsOf(page, 'rse_input')
  await clickCell(page, next)
  await twoFrames(page)
  expect(await callsOf(page, 'rse_input')).toBe(inputs)
  // 1 にしてレバーを入れると、2 tick 後に先のダストが 15 になる (遅延 1 = 2 gt。fixture repeater-delay-1 と同じ)
  for (const delay of ['3', '4', '1']) {
    await clickCell(page, rep.pos)
    await expect.poll(async () => propOf(await readCell(page, 'runAt', rep.pos), 'delay')).toBe(delay)
  }
  await clickCell(page, lever.pos)
  for (const power of ['0', '15']) {
    await page.getByTestId('btn-step').click()
    await expect.poll(async () => propOf(await readCell(page, 'runAt', next), 'power')).toBe(power)
  }
  await expect(root).toHaveAttribute('data-engine-status', '0')

  // ── 編集に戻る: 設計図の遅延は 2 のまま (動かした盤面は残さない) ──
  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect.poll(() => readCells(page, 'drawnAt', REGION)).toEqual(initial)
  expect(await readCells(page, 'designAt', REGION)).toEqual(initial)
  expect(log.errors).toEqual([])
})

/** 押したまま、点の周りを小さく動かす (マスの中。手ぶれ)。1 マスの大きさの 2 割まで */
async function wobble(page: Page, p: { x: number; y: number }, r: number): Promise<void> {
  for (let i = 1; i <= 12; i++) await page.mouse.move(p.x + r * Math.cos(i), p.y + r * Math.sin(i))
}

test('なぞった時の守り: 1 回の押しで遅延が回るのは、押し始めのマスの 1 回だけ。置いたのと同じ押しでは回らず、なぞって通ったリピーターも回らない', async ({ page }) => {
  const log = watchPage(page)
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)
  const A: P3 = [4, 1, 4]
  const B: P3 = [5, 1, 4]
  const C: P3 = [6, 1, 4]
  const EMPTY: P3 = [3, 1, 4]
  const cells = { A: await pointOf(page, A), B: await pointOf(page, B), C: await pointOf(page, C), EMPTY: await pointOf(page, EMPTY) }
  /** 1 マスの画面の幅 (px) */
  const unit = cells.B.x - cells.A.x
  expect(unit).toBeGreaterThan(10)
  const delays = async () => Promise.all([A, B, C].map(p => delayOf(page, p)))
  const settle = () => twoFrames(page)
  await page.getByTestId('tool-repeater').click()

  // ── 置いてから、そのまま動かしても遅延 1 のまま ──
  await page.mouse.move(cells.A.x, cells.A.y)
  await page.mouse.down()
  await expect.poll(() => design(page, A)).toBe(repeater('west', 1))
  await wobble(page, cells.A, unit * 0.2)
  await settle()
  expect(await delayOf(page, A)).toBe('1')
  // そのまま B・C へなぞると、どちらも遅延 1 で置かれる (なぞって置くのは今までどおり)
  await page.mouse.move(cells.B.x, cells.B.y, { steps: 4 })
  await wobble(page, cells.B, unit * 0.2)
  await page.mouse.move(cells.C.x, cells.C.y, { steps: 4 })
  await wobble(page, cells.C, unit * 0.2)
  await page.mouse.up()
  await settle()
  expect(await delays()).toEqual(['1', '1', '1'])

  // ── 押したまま同じマスの中で動かしても、遅延は 1 回しか回らない。離して押し直せば、また 1 回 ──
  for (const delay of ['2', '3']) {
    const inputs = await callsOf(page, 'rse_input')
    await page.mouse.move(cells.A.x, cells.A.y)
    await page.mouse.down()
    await expect.poll(() => delayOf(page, A)).toBe(delay)
    await wobble(page, cells.A, unit * 0.2)
    await settle()
    await page.mouse.up()
    await settle()
    expect(await delayOf(page, A)).toBe(delay)
    // 入れた入力も 1 つだけ (使うを 4 回入れて元に戻ったのではない)
    expect(await callsOf(page, 'rse_input')).toBe(inputs + 1)
  }

  // ── なぞって通った所のリピーターの遅延は変わらない。押し始めのマスへ戻っても、もう回らない ──
  await page.mouse.move(cells.A.x, cells.A.y)
  await page.mouse.down()
  await expect.poll(() => delayOf(page, A)).toBe('4')
  const afterPress = await callsOf(page, 'rse_input')
  await page.mouse.move(cells.C.x, cells.C.y, { steps: 12 })
  await wobble(page, cells.C, unit * 0.2)
  await page.mouse.move(cells.A.x, cells.A.y, { steps: 12 })
  await wobble(page, cells.A, unit * 0.2)
  await page.mouse.up()
  await settle()
  expect(await delays()).toEqual(['4', '1', '1'])
  expect(await callsOf(page, 'rse_input')).toBe(afterPress)

  // ── 空のマスから押し始めて (置く)、リピーターの上をなぞっても回らない。置いた物も回らない ──
  await page.mouse.move(cells.EMPTY.x, cells.EMPTY.y)
  await page.mouse.down()
  await expect.poll(() => design(page, EMPTY)).toBe(repeater('west', 1))
  await page.mouse.move(cells.C.x, cells.C.y, { steps: 12 })
  await page.mouse.move(cells.EMPTY.x, cells.EMPTY.y, { steps: 12 })
  await page.mouse.up()
  await settle()
  expect(await delayOf(page, EMPTY)).toBe('1')
  expect(await delays()).toEqual(['4', '1', '1'])

  // ── 盤面の外で押し始めて中へなぞっても回らない (押し始めのマスが無い) ──
  const corner = await pointOf(page, [0, 1, 4])
  const outside = { x: corner.x - unit * 1.5, y: corner.y }
  const inputs = await callsOf(page, 'rse_input')
  await page.mouse.move(outside.x, outside.y)
  await page.mouse.down()
  await settle()
  expect(await callsOf(page, 'rse_input'), '盤面の外で押しただけでは何も入らない').toBe(inputs)
  // 盤面の外から、A の行へ直に入る (間のマスには置かない)
  await page.mouse.move(cells.A.x, cells.A.y)
  await wobble(page, cells.A, unit * 0.2)
  await page.mouse.up()
  await settle()
  expect(await delays()).toEqual(['4', '1', '1'])
  expect(await callsOf(page, 'rse_input')).toBe(inputs)

  // ── 違う向きで押し始めると置き直す (遅延 1)。そのまま動かしても回らない ──
  await page.keyboard.press('r')
  await page.mouse.move(cells.A.x, cells.A.y)
  await page.mouse.down()
  await expect.poll(() => design(page, A)).toBe(repeater('north', 1))
  await wobble(page, cells.A, unit * 0.2)
  await page.mouse.up()
  await settle()
  expect(await design(page, A)).toBe(repeater('north', 1))

  await expect(root).toHaveAttribute('data-engine-status', '0')
  expect(log.errors).toEqual([])
})

test('左を押したまま右を押すと消え、同じ押しの続きでは置き直さない。マウスの戻る・進むでは、置かず、遅延も回らない', async ({ page }) => {
  const log = watchPage(page)
  await probeWasm(page)
  // マウスの戻る・進むでページが移らないように、ブラウザの既定の動きだけを止める (見るのは、アプリがこの押しを受けないこと)
  await page.addInitScript(() => {
    for (const type of ['mousedown', 'mouseup'] as const) {
      window.addEventListener(type, e => { if (e.button === 3 || e.button === 4) e.preventDefault() }, true)
    }
  })
  await openReady(page)
  const A: P3 = [5, 1, 5]
  await page.getByTestId('tool-repeater').click()
  const p = await pointOf(page, A)
  const unit = (await pointOf(page, [6, 1, 5])).x - p.x

  // ── 左を押したまま (遅延を 2 まで回した押しの中で) 右を押して離す ──
  await clickCell(page, A)
  await expect.poll(() => design(page, A)).toBe(repeater('west', 1))
  await page.mouse.move(p.x, p.y)
  await page.mouse.down()
  await expect.poll(() => design(page, A)).toBe(repeater('west', 2))
  await page.mouse.down({ button: 'right' })
  await expect.poll(() => design(page, A)).toBeNull()
  await page.mouse.up({ button: 'right' })
  const inputs = await callsOf(page, 'rse_input')
  // 左はまだ押している。動かしても、消した所にも隣にも置かれない
  await wobble(page, p, unit * 0.2)
  await page.mouse.move(p.x + unit, p.y, { steps: 4 })
  await page.mouse.move(p.x, p.y, { steps: 4 })
  await twoFrames(page)
  expect(await readCells(page, 'designAt', [A, [6, 1, 5]])).toEqual({ [keyOf(A)]: null, '6,1,5': null })
  expect(await callsOf(page, 'rse_input')).toBe(inputs)
  await page.mouse.up()
  // 離して押し直せば、今までどおり置ける
  await clickCell(page, A)
  await expect.poll(() => design(page, A)).toBe(repeater('west', 1))

  // ── マウスの戻る (3)・進む (4) ──
  const before = await callsOf(page, 'rse_input')
  const cdp = await page.context().newCDPSession(page)
  for (const at of [p, { x: p.x + 2 * unit, y: p.y }]) {
    for (const [button, buttons] of [['back', 8], ['forward', 16]] as const) {
      const mouse = { x: at.x, y: at.y, button, clickCount: 1 }
      await page.mouse.move(at.x, at.y)
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons, ...mouse })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons, ...mouse, x: at.x + 2 })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...mouse, x: at.x + 2 })
      await twoFrames(page)
    }
  }
  expect(await design(page, A)).toBe(repeater('west', 1))
  expect(await design(page, [7, 1, 5])).toBeNull()
  expect(await callsOf(page, 'rse_input')).toBe(before)
  // 左は今までどおり
  await clickCell(page, A)
  await expect.poll(() => design(page, A)).toBe(repeater('west', 2))
  expect(log.errors).toEqual([])
})

/** 設計図の y=1 の段にある物 (鍵 → 文字列) */
async function placedCells(page: Page): Promise<Record<string, string>> {
  const cells: P3[] = []
  for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) cells.push([x, 1, z])
  const got = await readCells(page, 'designAt', cells)
  return Object.fromEntries(Object.entries(got).filter((e): e is [string, string] => e[1] !== null))
}

/** 状態の行の場所の高さ (1 行分) と、文の 1 行の高さ (px)・背景の色。App.tsx の statusBar・statusText・bar */
const STATUS = { place: 30, line: 18, background: [38, 38, 42] as RGB }

/**
 * 状態の行の文が、切れずに全部見えている。文の行の数を返す。
 * (a) 頁の幅も高さも増えていない (b) 文が、文の箱でも中の span でも切れていない (c) 場所は 1 行分のままで、canvas は場所の上の端で終わる
 * (d) 場所より上に重なった所でも、文が見え (描く側の物が 1 画素も掛からず)、押しを受けるのは canvas
 */
async function expectWholeStatus(page: Page, what: string): Promise<number> {
  const got = await page.evaluate(() => {
    const el = (id: string): HTMLElement => {
      const found = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
      if (found === null) throw new Error(`${id} が無い`)
      return found
    }
    const text = el('status-text')
    const message = el('status-message')
    const canvas = document.querySelector('[data-viewer-status] canvas')!.getBoundingClientRect()
    const place = el('status-line').getBoundingClientRect()
    const box = text.getBoundingClientRect()
    /** 重なった所 (文の箱のうち、場所より上) の点を受ける要素 */
    const takers = new Set<string>()
    for (let y = box.top + 1; y < place.top; y += 4) {
      for (let x = box.left + 1; x < box.right; x += 4) takers.add(document.elementFromPoint(x, y)?.tagName ?? '無し')
    }
    const screen = document.documentElement
    return {
      page: { width: screen.scrollWidth - window.innerWidth, height: screen.scrollHeight - window.innerHeight },
      cut: { width: text.scrollWidth - text.clientWidth, height: text.scrollHeight - text.clientHeight },
      inner: { width: message.scrollWidth - message.clientWidth, height: message.scrollHeight - message.clientHeight },
      canvas: place.top - canvas.bottom,
      place: { height: place.height, bottom: window.innerHeight - place.bottom },
      box: { left: box.left, right: window.innerWidth - box.right, bottom: window.innerHeight - box.bottom },
      clip: { x: box.left, y: box.top, width: box.width, height: box.height },
      takers: [...takers],
    }
  })
  const lines = 1 + (got.clip.height - STATUS.place) / STATUS.line
  expect({ ...got, clip: null }, what).toEqual({
    page: { width: 0, height: 0 },
    cut: { width: 0, height: 0 },
    inner: { width: 0, height: 0 },
    canvas: 0,
    place: { height: STATUS.place, bottom: 0 },
    box: { left: 0, right: 0, bottom: 0 },
    clip: null,
    takers: lines > 1 ? ['CANVAS'] : [],
  })
  expect(Number.isInteger(lines) && lines >= 1, `${what} の行の数 ${lines}`).toBe(true)
  // 絵でも: どの行にも、状態の行の背景と文の画素がある (重なった行が、canvas の下に隠れたり、切り取られたりしていない)。
  // 背景は半分より多い (隠れた行でも、場所に掛かる 1/3 は背景の色になる。見えている行は、確かめた書体の一番少ない物でも 5 割 2 分)
  const png = readPng(await page.screenshot({ clip: got.clip }))
  // 描く側を隠して撮っても同じ (描く側の注や canvas が、文に 1 画素も掛かっていない)
  const hide = await page.addStyleTag({ content: '[data-viewer-status] * { visibility: hidden }' })
  expect(diffPixels(readPng(await page.screenshot({ clip: got.clip })), png), `${what} に掛かった画素`).toBe(0)
  await hide.evaluate(e => (e as Element).remove())
  const pad = (STATUS.place - STATUS.line) / 2
  for (let n = 0; n < lines; n++) {
    let plain = 0
    const from = (pad + n * STATUS.line) * png.width
    const to = from + STATUS.line * png.width
    for (let i = from; i < to; i++) if (STATUS.background.every((v, c) => png.data[4 * i + c] === v)) plain++
    expect(plain / (to - from), `${what} の ${n + 1} 行目の背景`).toBeGreaterThan(0.5)
    expect(to - from - plain, `${what} の ${n + 1} 行目の文`).toBeGreaterThan(0)
  }
  return lines
}

for (const width of [350, 390, 414]) {
  test(`幅 ${width} (スマホ): 同じ点を 2 回押すと、置く → 使う。状態の文が変わっても折り返しても、canvas の高さは変わらず、文は全部見える (編集でも、動かす時でも)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 })
    const log = watchPage(page)
    await openReady(page)
    const line = page.getByTestId('status-line')
    const message = page.getByTestId('status-message')
    const heights = async () => ({ canvas: (await canvasOf(page).boundingBox())?.height, line: (await line.boundingBox())?.height })
    const A: P3 = [9, 1, 6]

    await page.getByTestId('tool-repeater').click()
    const p = await pointOf(page, A)
    const before = await heights()
    for (const delay of [1, 2, 3]) {
      // 盤面の点を読み直さずに、同じ点を押す
      await page.mouse.click(p.x, p.y)
      await expect.poll(() => placedCells(page)).toEqual({ [keyOf(A)]: repeater('west', delay) })
      await twoFrames(page)
      expect(await heights(), `遅延 ${delay} の後`).toEqual(before)
      expect(await pointOf(page, A), '盤面の絵も動かない').toEqual(p)
      await expect(message).toHaveText(delay === 1 ? '(9, 1, 6) に東向きのリピーターを置いた (遅延 1。押すたびに回る)' : `(9, 1, 6) の東向きのリピーターの遅延を ${delay} にした`)
      await expectWholeStatus(page, `遅延 ${delay} の後`)
    }

    // ── 断りの長い文 (壁付きのレバー): 2 行以上に折り返しても、canvas の高さも盤面の点も変わらない ──
    // ここで見るのは盤面の押しで変わらないこと。棚の高さが道具で変わらないことは shelf.spec.ts が見る (#50) ので、替えた後の高さと比べる。
    // 行の数は字の幅 (書体) で変わるので (日本語の書体の無い環境では、1 行に収まる文がある)、ここからは字の間を広げて見る
    await page.addStyleTag({ content: '[data-testid="status-text"] { letter-spacing: 6px }' })
    const B: P3 = [4, 1, 10]
    await page.getByTestId('tool-lever').click()
    await page.keyboard.press('r')
    await expect(page.getByTestId('btn-orientation')).toHaveText('向き (R): 壁付き・北向き ↑')
    await twoFrames(page)
    const b = await pointOf(page, B)
    const lever = await heights()
    expect(lever.line).toBe(before.line)
    for (const nth of ['1 回目', '2 回目']) {
      await page.mouse.click(b.x, b.y)
      await expect(message).toHaveText('(4, 1, 10) には壁付き・北向きのレバーを置けなかった: 支えにする南の隣 (4, 1, 11) に、こちらを向いた頑丈な面が無い')
      await twoFrames(page)
      expect(await expectWholeStatus(page, `断りの文 ${nth}`)).toBeGreaterThanOrEqual(2)
      expect(await heights(), `断りの文 ${nth}`).toEqual(lever)
      expect(await pointOf(page, B)).toEqual(b)
      expect(await placedCells(page)).toEqual({ [keyOf(A)]: repeater('west', 3) })
    }

    // ── 動かす時: 開始の文から、最初の 1 押しでも変わらない ──
    await page.getByTestId('btn-start').click()
    await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
    await expect(message).toHaveText('開始した (tick 0)。レバー・ボタン・リピーターを押す・+1 tick・連続')
    const q = await pointOf(page, A)
    const running = await heights()
    expect(running.line).toBe(before.line)
    expect(await expectWholeStatus(page, '開始の文')).toBeGreaterThanOrEqual(2)
    for (const delay of ['4', '1']) {
      await page.mouse.click(q.x, q.y)
      await expect.poll(async () => propOf(await readCell(page, 'runAt', A), 'delay')).toBe(delay)
      await expect(message).toHaveText(`tick 0: (9, 1, 6) を押した (遅延 ${delay})`)
      await twoFrames(page)
      expect(await heights()).toEqual(running)
      expect(await pointOf(page, A)).toEqual(q)
      await expectWholeStatus(page, `押した後 (遅延 ${delay})`)
    }

    // 切れ目の無い長い語 (読み込みの失敗の理由の URL ほか) でも折り返し、頁の幅は増えず、動かす時の canvas の高さも同じ。文が空なら 1 行。
    // 文はページの中で書き入れる
    for (const [text, least, most] of [['x'.repeat(400), 4, 99], ['', 1, 1]] as const) {
      await message.evaluate((el, t) => { el.textContent = t }, text)
      const lines = await expectWholeStatus(page, `${text.length} 字の語`)
      expect(lines >= least && lines <= most, `${text.length} 字の語の行の数 ${lines}`).toBe(true)
      expect(await heights()).toEqual(running)
    }
    expect(log.errors).toEqual([])
  })
}

test.describe('タッチ', () => {
  test.use({ hasTouch: true })

  test('タップで置き、もう一度のタップで遅延が回る (押し始めの知らせは、指でも同じ)。3D でもタップで回る', async ({ page }) => {
    const log = watchPage(page)
    await probeWasm(page)
    await openReady(page)
    const A: P3 = [6, 1, 7]
    await page.getByTestId('tool-repeater').tap()
    const p = await pointOf(page, A)
    for (const delay of [1, 2, 3]) {
      await page.touchscreen.tap(p.x, p.y)
      await expect.poll(() => design(page, A)).toBe(repeater('west', delay))
      await twoFrames(page)
      expect(await callsOf(page, 'rse_input')).toBe(delay)
    }
    expect(Object.keys(await placedCells(page))).toEqual([keyOf(A)])
    await page.getByTestId('btn-start').tap()
    await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
    const q = await pointOf(page, A)
    await page.touchscreen.tap(q.x, q.y)
    await expect.poll(async () => propOf(await readCell(page, 'runAt', A), 'delay')).toBe('4')
    expect(log.errors).toEqual([])
  })
})

/** 試験のために作った形 (バニラのモデルではない): 床の石は立方体、レバーは低い箱、リピーターは高さ 2/16 の板 */
const SHAPES = (() => {
  const box = (from: P3, to: P3) => ({
    textures: { all: 'block/test' },
    elements: [{ from, to, faces: Object.fromEntries(['down', 'up', 'north', 'south', 'west', 'east'].map(f => [f, { texture: '#all' }])) }],
  })
  return {
    states: Object.fromEntries(['stone', 'lever', 'repeater'].map(n => [n, { variants: { '': { model: `block/test_${n}` } } }])),
    models: {
      'block/test_stone': box([0, 0, 0], [16, 16, 16]),
      'block/test_lever': box([5, 0, 5], [11, 6, 11]),
      'block/test_repeater': box([0, 0, 0], [16, 2, 16]),
    },
  }
})()

for (const shapes of [true, false]) {
  test(`3D で、手前 (南・南西・西) にリピーターのあるレバーの真ん中を押す: ${shapes ? '絵の形がある時は、レバーに当たる (板の上の空中は素通り)' : '簡易表示では、見えている立方体 (手前のリピーター) に当たる'}`, async ({ page }) => {
    if (shapes) {
      // 描く側の JSON の取得にだけ、上の形を答える (外へは出ない)。テクスチャは取れないので、単色で描く (data-viewer-assets は partial)
      const answer = (url: string, json: unknown) => page.route(url, r => r.fulfill({ json, headers: { 'access-control-allow-origin': '*' } }))
      await answer('**/blocks_states.json', SHAPES.states)
      await answer('**/blocks_models.json', SHAPES.models)
    }
    await openReady(page)
    await expect(viewer(page)).toHaveAttribute('data-viewer-assets', shapes ? 'partial' : 'solid')
    const L: P3 = [7, 1, 7]
    const around: P3[] = [[7, 1, 8], [6, 1, 8], [6, 1, 7]]
    await page.getByTestId('tool-lever').click()
    await clickCell(page, L)
    await page.getByTestId('tool-repeater').click()
    for (const c of around) await clickCell(page, c)
    await expect.poll(async () => Object.keys(await placedCells(page)).length).toBe(4)
    await page.getByTestId('btn-start').click()
    await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
    // レバーの箱の真ん中 (床から 3/16)。窓口の点はマスの中心 (高さ 1/2) なので、その分だけ下げた座標で読む
    const p = await pointOf(page, [L[0], L[1] + 3 / 16 - 0.5, L[2]])
    await page.mouse.move(p.x, p.y)
    await expect(canvasOf(page)).toHaveCSS('cursor', 'pointer')
    await page.mouse.click(p.x, p.y)
    const run = async () => ({
      lever: propOf(await readCell(page, 'runAt', L), 'powered'),
      turned: (await Promise.all(around.map(c => readCell(page, 'runAt', c)))).filter(s => propOf(s, 'delay') === '2').length,
    })
    await expect.poll(run).toEqual(shapes ? { lever: 'true', turned: 0 } : { lever: 'false', turned: 1 })
    // リピーター自身は、どちらでもマスの中心を押して回せる (奥に押せる物が無ければ、板の上の空中でも当たる)
    const [S] = around
    await clickCell(page, S)
    await expect.poll(async () => Number(propOf(await readCell(page, 'runAt', S), 'delay'))).toBeGreaterThan(1)
  })
}
