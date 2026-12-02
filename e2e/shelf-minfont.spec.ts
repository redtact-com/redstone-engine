/**
 * 棚 (#50) の、ブラウザの最小の字の大きさを上げた時。向きの字の段の高さ (1lh) と行の高さの比は、字が最小の大きさに
 * 引き上げられても、ボタンの高さを字に合わせてそろえる (style の font-size を替える仕込みでは、em と lh が一緒に伸びるので、
 * この形は起きない)。
 *
 * - 最小の字の大きさ 20 で開き、幅 1280 で、棚のボタンの高さが 1 通り (30 より大きい)。開始の後の、動かす時の行のボタンも同じ高さ
 * - 起動の引数を広げて足す (設定の引数は残す)。最後に、外の取得が名前を引けずに落ちたことを見る
 */

import { expect, test } from '@playwright/test'
import { appRoot, hostsOf, twoFrames, viewer, watchPage } from './support'

test.use({
  launchOptions: [async ({ launchOptions }, use) => {
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), '--blink-settings=minimumFontSize=20'] })
  }, { scope: 'worker' }],
})

test('最小の字の大きさを 20 にしても、棚のボタンは同じ高さで、動かす時の行も同じ高さ', async ({ page }) => {
  const log = watchPage(page)
  await page.setViewportSize({ width: 1280, height: 780 })
  await page.goto('/')
  await expect(appRoot(page)).toHaveAttribute('data-engine-state', 'ready')
  await expect(viewer(page)).toHaveAttribute('data-viewer-status', 'ready', { timeout: 30_000 })
  /** 見えているボタンの高さ (0.1 px に丸めて、違う物だけ) */
  const heights = () => page.evaluate(() => [...new Set([...document.querySelectorAll('button')]
    .filter(b => b.getBoundingClientRect().width > 0)
    .map(b => Math.round(b.getBoundingClientRect().height * 10) / 10))])
  await page.getByTestId('tool-lever').click()
  await twoFrames(page)
  const edit = await heights()
  expect(edit.length, `棚のボタンの高さ ${edit}`).toBe(1)
  expect(edit[0], '最小の字の大きさが効いている').toBeGreaterThan(30)
  await page.getByTestId('btn-start').click()
  await expect(appRoot(page)).toHaveAttribute('data-player', 'paused')
  await twoFrames(page)
  expect(await heights(), '動かす時の行のボタンの高さ').toEqual(edit)

  expect(log.errors).toEqual([])
  // 外を塞ぐ起動の引数が残っている (このファイルは起動の引数を差し替えるので、広げ忘れると、テクスチャの取得が外へ出る)
  expect(hostsOf(log.outside).length).toBeGreaterThan(0)
  await expect.poll(() => log.outsideFailed.length).toBe(log.outside.length)
  expect([...new Set(log.outsideFailed.map(f => f.error))]).toEqual(['net::ERR_NAME_NOT_RESOLVED'])
  expect(log.outsideResponded).toEqual([])
})
