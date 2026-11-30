/**
 * ボタンの流れ (#34)。
 * 1 本目: 置く → 開始 → 3D でボタンを押す → ダストが 15 → 20 tick 後に 0。
 * 2 本目: 置く前に向きを選ぶ (レバーと同じ候補。#28 の決め事 5)。石の南に壁付き・南向きのボタンを置き、3D で押すと支え (石) が強く入り、
 *   石の向こうのランプが点く。ランプはボタンの隣ではない (壁付きのボタンが強く入れるのは支えだけ。V09 §4.1・§4.2)。
 *
 * - 時間割と期待は fixture stone-button の blocks・inputs・expect から作る (t2 に押す・t22 に戻る。V09 §4.2)
 * - 2D で本物のマウスで置き (押す点は窓口の blockToClient)、tick は btn-step で進め、tick-counter の文で見る (連続は使わない)
 * - 押されている間にもう一度押しても、何も変わらず、戻る tick も延びない (V09 §4.2)。fixture の入力には無いので、
 *   ここで足して、毎 tick の盤面が expect のままであることを見る
 * - 手元の外は起動の引数で塞いである (playwright.config.ts)。描く側は簡易表示になる
 */

import { test, expect } from '@playwright/test'
import {
  appRoot, blockName, callsOf, clickCell, expectTick, expectedAt, keyOf, openReady, placementsOf, probeWasm, readCell,
  readCells, readFixture, regionCells, watchPage, type P3,
} from './support'

const FIXTURE = readFixture('stone-button')
const REGION = regionCells(FIXTURE)
const PLACEMENTS = placementsOf(FIXTURE)
/** tick ごとの入力 (使う) */
const INPUT_AT = new Map(FIXTURE.inputs.map(i => [i.tick, i]))
/** 押されている間に、もう一度押す tick (fixture の入力の後・戻る前) */
const AGAIN = 12

test('置く → 開始 → 3D でボタンを押す → ダストが 15 → 20 tick 後に 0 (stone-button の時間割・簡易表示)', async ({ page }) => {
  expect(FIXTURE.inputs.map(i => i.action)).toEqual(['use'])
  const button = PLACEMENTS.find(p => blockName(p.block) === 'stone_button')
  const dust = PLACEMENTS.find(p => blockName(p.block) === 'redstone_wire')
  if (button === undefined || dust === undefined) throw new Error('fixture にボタンとダストが無い')
  const pressedAt = FIXTURE.inputs[0].tick
  // ボタンが戻る tick (expect のうち、ボタンが powered=false に戻る物)
  const released = FIXTURE.expect.find(e => e.tick > pressedAt && e.changes.some(c => c.block === button.block))
  if (released === undefined) throw new Error('fixture にボタンが戻る expect が無い')
  expect(released.tick - pressedAt).toBe(20)
  expect(AGAIN > pressedAt && AGAIN < released.tick).toBe(true)

  const log = watchPage(page)
  await probeWasm(page)
  await openReady(page)
  const root = appRoot(page)

  // ── 2D でマウスで置く (fixture の素子の段のとおり。ボタンは棚の「ボタン」) ──
  await expect(page.getByTestId('tool-button')).toHaveText('ボタン')
  for (const { pos, tool, block } of PLACEMENTS) {
    await page.getByTestId(`tool-${tool}`).click()
    await clickCell(page, pos)
    await expect.poll(async () => blockName((await readCell(page, 'designAt', pos)) ?? 'air')).toBe(blockName(block))
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  // 設計図が、fixture の初めの盤面と文字列まで同じ (region の全マス。ボタンは床置き・north・押されていない)
  const initial = expectedAt(FIXTURE, -1)
  await expect.poll(() => readCells(page, 'designAt', REGION)).toEqual(initial)
  expect(await readCells(page, 'drawnAt', REGION)).toEqual(initial)
  // 編集の間は時計を読まない
  expect(await callsOf(page, 'rse_game_time')).toBe(0)

  // ── 開始 (3D) ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)

  /** tick t の盤面: 動かす盤面の写しと描く側が fixture の expect と合い、状態コードは 0 */
  const expectBoardAt = async (t: number) => {
    const want = expectedAt(FIXTURE, t)
    expect(await readCells(page, 'runAt', REGION), `t${t} の動かす盤面`).toEqual(want)
    expect(await readCells(page, 'drawnAt', REGION), `t${t} の描く盤面`).toEqual(want)
    await expect(root).toHaveAttribute('data-engine-status', '0')
  }
  await expectBoardAt(0)

  for (let t = 1; t <= FIXTURE.ticks; t++) {
    await page.getByTestId('btn-step').click()
    await expectTick(page, t)
    await expect(root).toHaveAttribute('data-engine-status', '0')
    const input = INPUT_AT.get(t)
    if (input !== undefined) {
      // 3D でボタンを押す (tick は進まない)。押した tick に、ボタンの隣のダストが 15 になる
      await clickCell(page, input.pos)
      await expect.poll(() => readCell(page, 'runAt', input.pos)).toBe(expectedAt(FIXTURE, t)[keyOf(input.pos)])
      expect(await readCell(page, 'runAt', dust.pos)).toContain('power=15')
      await expectTick(page, t)
    }
    if (t === AGAIN) {
      // 押されている間にもう一度押す: 何も変わらない (下の expectBoardAt が、この tick と、戻る tick まで見る)
      await clickCell(page, button.pos)
      await expect(root).toHaveAttribute('data-engine-status', '0')
      await expectTick(page, t)
    }
    await expectBoardAt(t)
  }
  // ボタンは t2 に入り、t21 まで押されたまま、t22 に戻る。ダストは同じ tick に 0 へ戻る (fixture の expect のとおり)
  expect(expectedAt(FIXTURE, released.tick - 1)[keyOf(button.pos)]).toContain('powered=true')
  expect(expectedAt(FIXTURE, released.tick)[keyOf(button.pos)]).toBe(button.block)
  expect(expectedAt(FIXTURE, released.tick)[keyOf(dust.pos)]).toContain('power=0')

  // 時計を読んだのは、開始 1・+1 tick 24・入力 2 (fixture の 1 と、押されている間の 1) だけ
  expect(await callsOf(page, 'rse_game_time')).toBe(1 + FIXTURE.ticks + 2)
  expect(await callsOf(page, 'rse_step')).toBe(FIXTURE.ticks)

  // ── 編集に戻る ──
  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  await expect.poll(() => readCells(page, 'drawnAt', REGION)).toEqual(initial)
  expect(await readCells(page, 'designAt', REGION)).toEqual(initial)

  // ── 誤り ──
  expect(log.outsideResponded).toEqual([])
  expect(log.errors).toEqual([])
})

/** 石の南に付ける壁付き・南向きのボタン (支えは北の隣 = 石。V09 §3.1) */
const STONE: P3 = [7, 1, 7]
/** 石の北 (ボタンから見て石の向こう) のランプ */
const FAR_LAMP: P3 = [7, 1, 6]
const WALL_BUTTON: P3 = [7, 1, 8]
const wallButton = (powered: boolean) => `stone_button[face=wall,facing=south,powered=${powered}]`
/** 押してからボタンが戻るまでの tick (fixture stone-button の押した tick から戻る expect の tick まで) */
const stayTicks = (): number => {
  const pressed = FIXTURE.inputs[0].tick
  const released = FIXTURE.expect.find(e => e.tick > pressed && e.changes.some(c => blockName(c.block) === 'stone_button'))
  if (released === undefined) throw new Error('fixture にボタンが戻る expect が無い')
  return released.tick - pressed
}
/** ランプが消えるまでの tick (fixture lamp-off-delay の、最後の入力の tick からランプが消える expect の tick まで) */
const lampDelayTicks = (): number => {
  const f = readFixture('lamp-off-delay')
  const off = Math.max(...f.inputs.map(i => i.tick))
  const lampOff = f.expect.find(e => e.changes.some(c => c.block === 'redstone_lamp[lit=false]'))
  if (lampOff === undefined) throw new Error('lamp-off-delay にランプが消える expect が無い')
  return lampOff.tick - off
}

test('向きを選んで壁付きのボタンを置く → 開始 → 3D で押すと支えの先のランプが点き、20 tick 後に戻って消える (簡易表示)', async ({ page }) => {
  const stay = stayTicks()
  const lampDelay = lampDelayTicks()
  const log = watchPage(page)
  await openReady(page)
  const root = appRoot(page)
  const orientation = page.getByTestId('btn-orientation')
  const read = (pos: P3) => readCell(page, 'runAt', pos)

  // ── 石とランプ ──
  await page.getByTestId('tool-stone').click()
  await clickCell(page, STONE)
  await expect.poll(() => readCell(page, 'designAt', STONE)).toBe('stone')
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, FAR_LAMP)
  await expect.poll(() => readCell(page, 'designAt', FAR_LAMP)).toBe('redstone_lamp[lit=false]')

  // ── 向きは道具ごとに覚える: 先にレバーを北向きにしておく (ボタンの向きに移らず、ボタンを回した後もこのまま) ──
  await page.getByTestId('tool-lever').click()
  await page.keyboard.press('r')
  await expect(orientation).toHaveText('向き (R): 壁付き・北向き ↑')

  // ── ボタンの向き: レバーと同じ候補 (床置き → 壁付きの北 → 東 → 南 → 西)。R で南にし、石の南に置く ──
  await page.getByTestId('tool-button').click()
  await expect(orientation).toHaveText('向き (R): 床置き')
  for (const facing of ['north', 'east', 'south']) {
    await page.keyboard.press('r')
    await expect(orientation).toHaveAttribute('data-face', 'wall')
    await expect(orientation).toHaveAttribute('data-facing', facing)
  }
  await expect(orientation).toHaveText('向き (R): 壁付き・南向き ↓')
  await clickCell(page, WALL_BUTTON)
  await expect.poll(() => readCell(page, 'designAt', WALL_BUTTON)).toBe(wallButton(false))
  expect(await readCell(page, 'drawnAt', WALL_BUTTON)).toBe(wallButton(false))
  await expect(page.getByTestId('status-line')).toContainText('(7, 1, 8) に壁付き・南向きのボタンを置いた')
  await expect(root).toHaveAttribute('data-engine-status', '0')
  // レバーの向きは、ボタンを回して置いた後も北向きのまま
  await page.getByTestId('tool-lever').click()
  await expect(orientation).toHaveText('向き (R): 壁付き・北向き ↑')

  // ── 開始 (3D) → ボタンを押す → 支え (石) の先のランプが点く ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)
  expect(await read(FAR_LAMP)).toBe('redstone_lamp[lit=false]')
  await clickCell(page, WALL_BUTTON)
  await expect.poll(() => read(WALL_BUTTON)).toBe(wallButton(true))
  await expect.poll(() => read(FAR_LAMP)).toBe('redstone_lamp[lit=true]')
  expect(await readCell(page, 'drawnAt', FAR_LAMP)).toBe('redstone_lamp[lit=true]')

  // ── +1 tick ずつ: ちょうど stay tick 後に戻り、ランプは lamp-off-delay と同じだけ遅れて消える ──
  for (let t = 1; t <= stay + lampDelay; t++) {
    await page.getByTestId('btn-step').click()
    await expectTick(page, t)
    await expect.poll(() => read(WALL_BUTTON), `t${t} のボタン`).toBe(wallButton(t < stay))
    const lit = t < stay + lampDelay
    await expect.poll(() => read(FAR_LAMP), `t${t} のランプ`).toBe(`redstone_lamp[lit=${lit}]`)
  }
  await expect(root).toHaveAttribute('data-engine-status', '0')
  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  expect(await readCell(page, 'designAt', WALL_BUTTON)).toBe(wallButton(false))
  expect(log.errors).toEqual([])
})
