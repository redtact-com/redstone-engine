/**
 * ボタンの流れ (#34): 置く → 開始 → 3D でボタンを押す → ダストが 15 → 20 tick 後に 0。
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
  readCells, readFixture, regionCells, watchPage,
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
