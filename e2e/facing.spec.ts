/**
 * 石と、置く前に向きを選ぶレバー (#31。#28 の決め事 5)。簡易表示で回す。
 *
 * 流れ: 石とランプを置く → 棚の「向き」と R キーで向きを回す → 支えの無い向きでは置かれず理由が出る →
 * 石の南に壁付き・南向きのレバーを置く → 設計図の文字列が選んだ向き → 開始 → 3D で押すと powered=true になり、
 * 支え (石) の先のランプが点く (壁付きのレバーが強く入れるのは支えだけ。V09 §3.1・§4.1)。
 *
 * - 3D の既定のカメラは南西の上から見る (南と西が手前)。壁付き・南向きのレバーは石の手前にあり、石に隠れない
 * - 置く・押すは本物のマウス、向きは本物のキーとボタン (Ctrl+R だけはページの中で作る。本物はページを読み直す)。
 *   盤面はテスト用の窓口から読む (アプリに口を足さない)
 */

import { test, expect, type Page } from '@playwright/test'
import { appRoot, clickCell, colorAt, expectTick, openReady, pointOf, readCell, sameHue, solidColor, watchPage, type P3 } from './support'

const STONE: P3 = [7, 1, 7]
/** 石の北 (レバーから見て石の向こう) のランプ */
const LAMP: P3 = [7, 1, 6]
/** 石の南に付ける壁付き・南向きのレバー (支えは北の隣 = 石) */
const LEVER: P3 = [7, 1, 8]
/** 隣に何も無いマス */
const LONELY: P3 = [3, 1, 3]

const lever = (face: string, facing: string, powered: boolean) => `lever[face=${face},facing=${facing},powered=${powered}]`

const orientationButton = (page: Page) => page.getByTestId('btn-orientation')
const statusLine = (page: Page) => page.getByTestId('status-line')

/** 棚の向きが face・facing で、文が text */
async function expectOrientation(page: Page, face: string, facing: string, text: string): Promise<void> {
  const b = orientationButton(page)
  await expect(b).toHaveAttribute('data-face', face)
  await expect(b).toHaveAttribute('data-facing', facing)
  await expect(b).toHaveText(text)
}

test('石を置き、R と「向き」で向きを選んで壁付きのレバーを置く → 支えの無い向きは置かれない → 開始 → 3D で押すと powered=true で、支えの先のランプが点く', async ({ page }) => {
  const log = watchPage(page)
  await openReady(page)
  const root = appRoot(page)

  // 向きを持たない道具 (最初の道具はダスト) では、棚に向きが無い
  await expect(page.getByTestId('tool-dust')).toHaveAttribute('aria-pressed', 'true')
  await expect(orientationButton(page)).toHaveCount(0)

  // ── 石とランプ ──
  await page.getByTestId('tool-stone').click()
  await expect(orientationButton(page)).toHaveCount(0)
  await clickCell(page, STONE)
  await expect.poll(() => readCell(page, 'designAt', STONE)).toBe('stone')
  expect(await readCell(page, 'drawnAt', STONE)).toBe('stone')
  await expect(statusLine(page)).toContainText('(7, 1, 7) に石を置いた')
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, LAMP)
  await expect.poll(() => readCell(page, 'designAt', LAMP)).toBe('redstone_lamp[lit=false]')

  // ── 向きを回す: r・R・押したまま で 床置き → 北 → 東 → 南 ──
  await page.getByTestId('tool-lever').click()
  await expectOrientation(page, 'floor', 'north', '向き (R): 床置き')
  await page.keyboard.press('r')
  await expectOrientation(page, 'wall', 'north', '向き (R): 壁付き・北向き ↑')
  await page.keyboard.press('R')
  await expectOrientation(page, 'wall', 'east', '向き (R): 壁付き・東向き →')
  // 押したまま: 2 回目の keydown は繰り返し (repeat) なので、1 回目の分だけ進む
  await page.keyboard.down('r')
  await expectOrientation(page, 'wall', 'south', '向き (R): 壁付き・南向き ↓')
  await page.keyboard.down('r')
  await page.keyboard.up('r')
  // Alt・Meta つきは受けない
  await page.keyboard.press('Alt+r')
  await page.keyboard.press('Meta+r')
  // Ctrl つきも受けず、既定の動き (読み直し) を止めない。本物の Ctrl+R はページを読み直すので、これだけページの中で作り、
  // body から浮かせて送る (取り消されなければ dispatchEvent は true)
  const notCanceled = await page.evaluate(() =>
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true })))
  expect(notCanceled).toBe(true)
  // 文字を打つ所 (input・textarea・select・contentEditable) への R は受けない。アプリに文字を打つ所は無いので、
  // ページの中で足してフォーカスし、本物のキーで打つ (アプリに口は足さない)。打ったら外す
  for (const tag of ['input', 'textarea', 'select', 'contenteditable'] as const) {
    await page.evaluate(t => {
      const el = document.createElement(t === 'contenteditable' ? 'div' : t)
      el.id = 'typing-probe'
      if (el instanceof HTMLSelectElement) el.append(new Option('r'), new Option('s'))
      if (t === 'contenteditable') el.contentEditable = 'true'
      document.body.append(el)
      el.focus()
    }, tag)
    await expect(page.locator('#typing-probe'), tag).toBeFocused()
    await page.keyboard.press('r')
    await page.evaluate(() => document.getElementById('typing-probe')?.remove())
  }
  await expectOrientation(page, 'wall', 'south', '向き (R): 壁付き・南向き ↓')
  // 向きは道具ごとに覚える: ダストでは R を受けず (棚に向きが無い)、レバーに戻すと南のまま
  await page.getByTestId('tool-dust').click()
  await page.keyboard.press('r')
  await expect(orientationButton(page)).toHaveCount(0)
  await page.getByTestId('tool-lever').click()
  await expectOrientation(page, 'wall', 'south', '向き (R): 壁付き・南向き ↓')

  // ── 支えの無い向き: 棚のボタンで西にし、隣に何も無いマスを押す → 置かれず、支えの側が出る ──
  await orientationButton(page).click()
  await expectOrientation(page, 'wall', 'west', '向き (R): 壁付き・西向き ←')
  await clickCell(page, LONELY)
  await expect(statusLine(page)).toContainText('(3, 1, 3) には壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (4, 1, 3) に、こちらを向いた頑丈な面が無い')
  expect(await readCell(page, 'designAt', LONELY)).toBeNull()
  expect(await readCell(page, 'drawnAt', LONELY)).toBeNull()
  await expect(root).toHaveAttribute('data-engine-status', '0')
  // 石の南のマス (7,1,8) でも、西向きの支え (東の隣 (8,1,8)) は空なので置かれない
  await clickCell(page, LEVER)
  await expect(statusLine(page)).toContainText('(7, 1, 8) には壁付き・西向きのレバーを置けなかった: 支えにする東の隣 (8, 1, 8)')
  expect(await readCell(page, 'designAt', LEVER)).toBeNull()

  // ── 一回りして南に戻し (西 → 床置き → 北 → 東 → 南)、石の南に置く ──
  for (const [face, facing, text] of [
    ['floor', 'north', '向き (R): 床置き'],
    ['wall', 'north', '向き (R): 壁付き・北向き ↑'],
    ['wall', 'east', '向き (R): 壁付き・東向き →'],
    ['wall', 'south', '向き (R): 壁付き・南向き ↓'],
  ] as const) {
    await page.keyboard.press('r')
    await expectOrientation(page, face, facing, text)
  }
  await clickCell(page, LEVER)
  await expect.poll(() => readCell(page, 'designAt', LEVER)).toBe(lever('wall', 'south', false))
  expect(await readCell(page, 'drawnAt', LEVER)).toBe(lever('wall', 'south', false))
  await expect(statusLine(page)).toContainText('(7, 1, 8) に壁付き・南向きのレバーを置いた')
  await expect(root).toHaveAttribute('data-engine-status', '0')
  // 描けたか: レバーのマスの中心が、簡易表示のレバーの色
  const want = solidColor('lever')
  const p = await pointOf(page, LEVER)
  await expect.poll(async () => sameHue(await colorAt(page, p), want), { message: 'レバーの色' }).toBe(true)

  // ── 開始 (3D) → レバーを押す ──
  await page.getByTestId('btn-start').click()
  await expect(root).toHaveAttribute('data-mode', 'run')
  await expect(root).toHaveAttribute('data-player', 'paused')
  await expectTick(page, 0)
  // 動かす間は棚が無く、R も受けない
  await expect(orientationButton(page)).toHaveCount(0)
  await page.keyboard.press('r')
  expect(await readCell(page, 'runAt', LEVER)).toBe(lever('wall', 'south', false))
  expect(await readCell(page, 'runAt', LAMP)).toBe('redstone_lamp[lit=false]')

  await clickCell(page, LEVER)
  await expect.poll(() => readCell(page, 'runAt', LEVER)).toBe(lever('wall', 'south', true))
  expect(await readCell(page, 'drawnAt', LEVER)).toBe(lever('wall', 'south', true))
  // 支え (石) が強く入り、石の向こうのランプが点く (ランプはレバーの隣ではない)
  await expect.poll(() => readCell(page, 'runAt', LAMP)).toBe('redstone_lamp[lit=true]')
  expect(await readCell(page, 'runAt', STONE)).toBe('stone')
  await expect(root).toHaveAttribute('data-engine-status', '0')
  await expectTick(page, 0)

  // ── 編集に戻る: 設計図は切れたまま、向きは南のまま ──
  await page.getByTestId('btn-edit').click()
  await expect(root).toHaveAttribute('data-mode', 'edit')
  expect(await readCell(page, 'designAt', LEVER)).toBe(lever('wall', 'south', false))
  await expect.poll(() => readCell(page, 'drawnAt', LEVER)).toBe(lever('wall', 'south', false))
  await expectOrientation(page, 'wall', 'south', '向き (R): 壁付き・南向き ↓')
  expect(log.errors).toEqual([])
})
