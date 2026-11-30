/**
 * リピーターの流れ (#36)。簡易表示で回す。
 * 1 本目: 棚で向きを選ぶ (名前と矢印は信号の流れる向き・data-facing は blockstate の facing)。4 向きに置き、設計図の文字列を見る。
 * 2 本目: 遅延 2 のリピーターを組む (置いて、同じ道具でもう一度押す) → 開始 → 3D でレバーを入れる → 4 tick 後に先のダストが 15
 *   (fixture repeater-delay-2 の t2 → t6) → 3D でリピーターを押すと遅延が回る。
 * 3 本目: なぞった時の守り。1 回の押し (pointerdown から pointerup まで) で遅延が回るのは、押し始めのマスの 1 回だけ。
 *
 * - 期待は fixture の blocks・inputs・expect から作る。置く・押す・なぞるは本物のマウスで、盤面はテスト用の窓口から読む
 * - リピーターの facing は入力側で、信号は facing の逆へ流れる (V07 §2.1・§3.1・§7.1)。下の FLOW は、その対応を
 *   アプリの表と別に書いた物
 */

import { test, expect, type Page } from '@playwright/test'
import {
  appRoot, blockName, callsOf, clickCell, colorAt, expectTick, expectedAt, keyOf, openReady, placementsOf, pointOf, probeWasm,
  propOf, readCell, readCells, readFixture, regionCells, sameHue, solidColor, twoFrames, watchPage, type P3,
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
    await clickCell(page, pos)
    await expect.poll(() => design(page, pos)).toBe(repeater(flow.facing, 1))
    expect(await readCell(page, 'drawnAt', pos)).toBe(repeater(flow.facing, 1))
    await expect(statusLine(page)).toContainText(`(${pos.join(', ')}) に${flow.label}のリピーターを置いた (遅延 1。押すたびに回る)`)
    await expect(root).toHaveAttribute('data-engine-status', '0')
    // 描けたか: マスの中心が、簡易表示のリピーターの色
    const p = await pointOf(page, pos)
    await expect.poll(async () => sameHue(await colorAt(page, p), solidColor('repeater'))).toBe(true)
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
