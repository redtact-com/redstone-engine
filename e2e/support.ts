/**
 * e2e の共通の手助け (#19)。外の取得の記録・画素の数え方・wasm の書き出しを包む init script・blockToClient で押す・fixture の期待・
 * blockToClient の点からカメラの寄りを逆算する (#24)。
 *
 * - 盤面はテスト用の窓口 (`window.__rseTest`。apps/web/src/testHook.ts) から読む。型もそこから `import type` で読み、
 *   ここでは窓口の型を宣言し直さない (redstone-sim#205)
 * - 時計の回数・trap・読み込みの例外は、init script で wasm の書き出しを包んで起こす。アプリに数える口や壊す口は足さない。
 *   包んだ書き出しが投げる例外は**疑似の失敗**で、wasm の中の本物の trap や読み込みの失敗ではない
 * - 画素は pngjs で screenshot を数える (基準画像は使わない)
 * - 期待は conformance/fixtures の blocks と expect から作り、手で書かない。fixture は readFileSync で読む
 *   (JSON の import は tools/browser-typecheck.test.ts の見張りが拾う)
 */

import { expect, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import { BOARD_BOUNDS } from '@redstone-engine/board'
import type { RseTest } from '../apps/web/src/testHook'
import { VIEWER_FOV_DEG } from '../packages/view-3d/src/camera'

export type P3 = [number, number, number]

// ── fixture ────────────────────────────────────────────────────────────────

export interface Fixture {
  readonly name: string
  readonly ticks: number
  readonly region: { readonly from: P3; readonly to: P3 }
  readonly blocks: readonly { readonly pos: P3; readonly block: string }[]
  /** 入力。place の時は block (26.3 の記録。置く道具と向きを引くのに使う。答えなので、そのまま要求にはしない) */
  readonly inputs: readonly { readonly tick: number; readonly pos: P3; readonly action: string; readonly block?: string }[]
  readonly expect: readonly { readonly tick: number; readonly changes: readonly { readonly pos: P3; readonly block: string }[] }[]
}

const FIXTURES = new URL('../conformance/fixtures/', import.meta.url)

export function readFixture(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf-8')) as Fixture
}

/** 盤面の鍵 (board の cellKey と同じ形) */
export const keyOf = ([x, y, z]: readonly number[]) => `${x},${y},${z}`

/** ブロックの名前 (`[…]` を外した物) */
export const blockName = (state: string) => (state.includes('[') ? state.slice(0, state.indexOf('[')) : state)

/** 置く道具 (画面の道具の棚の data-testid は `tool-<道具>`)。fixture の素子の名前から引く */
const TOOL_OF: Readonly<Record<string, string>> = {
  lever: 'lever', stone_button: 'button', redstone_wire: 'dust', repeater: 'repeater', redstone_lamp: 'lamp', stone: 'stone',
  redstone_block: 'redstone_block',
}

/** blockstate のプロパティの値 (無ければ undefined) */
export const propOf = (state: string | null, key: string): string | undefined =>
  (state === null ? undefined : new RegExp(`[[,]${key}=([^,\\]]+)`).exec(state)?.[1])

/** fixture の素子 1 つの置き方 */
export interface Placement {
  readonly pos: P3
  readonly block: string
  readonly tool: string
  /** 置いてから、同じ道具で押す回数 (リピーターの遅延を fixture の値まで回す。遅延 − 1)。ほかの素子は 0 */
  readonly uses: number
}

/**
 * fixture の素子の段 (y=1) のブロックを、置く道具と一緒に並べる (並びは fixture のまま)。
 * 向きは持たない (どの道具も最初の向きで置く物だけ)。最初の向きで置けないリピーターがあれば投げる
 */
export function placementsOf(f: Fixture): Placement[] {
  return f.blocks.filter(b => b.pos[1] === 1).map(b => {
    const tool = TOOL_OF[blockName(b.block)]
    if (tool === undefined) throw new Error(`道具の無いブロック: ${b.block}`)
    if (tool === 'repeater' && propOf(b.block, 'facing') !== 'west') throw new Error(`最初の向きで置けない: ${b.block}`)
    const uses = tool === 'repeater' ? Number(propOf(b.block, 'delay')) - 1 : 0
    return { pos: b.pos, block: b.block, tool, uses }
  })
}

/**
 * fixture の tick `tick` の入力を、本物のマウスで入れる (#71)。place は棚の道具を押し、向きのある道具は「向き (R)」を押して
 * `data-face`・`data-facing` が記録と合うまで回してから、マスを左クリックする (記録の block は答えなので、道具と向きを引くのにだけ使う)。
 * use は同じ向きを選んだリピーターの道具で左クリック (遅延が回る)。break は右クリック (消しゴム)。押すたびに状態コードが 0 であることを見る
 */
export async function enterInputs(page: Page, f: Fixture, tick: number): Promise<void> {
  const chooseOrientation = async (face: string | undefined, facing: string | undefined) => {
    const button = page.getByTestId('btn-orientation')
    for (let n = 0; n < 6; n++) {
      if ((await button.getAttribute('data-face')) === (face ?? null) && (await button.getAttribute('data-facing')) === (facing ?? null)) return
      await button.click()
    }
    throw new Error(`向きを選べない: face=${face} facing=${facing}`)
  }
  for (const i of f.inputs.filter(x => x.tick === tick)) {
    if (i.action === 'place') {
      const block = i.block as string
      const tool = TOOL_OF[blockName(block)]
      if (tool === undefined) throw new Error(`道具の無いブロック: ${block}`)
      await page.getByTestId(`tool-${tool}`).click()
      if (tool === 'repeater') await chooseOrientation(undefined, propOf(block, 'facing'))
      if (tool === 'lever' || tool === 'button') await chooseOrientation(propOf(block, 'face'), propOf(block, 'facing'))
      await clickCell(page, i.pos)
      await expect.poll(async () => blockName((await readCell(page, 'designAt', i.pos)) ?? 'air'), `place (${i.pos.join(', ')})`).toBe(blockName(block))
    } else if (i.action === 'use') {
      const here = await readCell(page, 'designAt', i.pos)
      if (here === null || blockName(here) !== 'repeater') throw new Error(`use はリピーターだけ: (${i.pos.join(', ')}) は ${here}`)
      await page.getByTestId('tool-repeater').click()
      await chooseOrientation(undefined, propOf(here, 'facing'))
      await clickCell(page, i.pos)
      await expect.poll(() => readCell(page, 'designAt', i.pos), `use (${i.pos.join(', ')})`).not.toBe(here)
    } else if (i.action === 'break') {
      await clickCell(page, i.pos, 'right')
      await expect.poll(() => readCell(page, 'designAt', i.pos), `break (${i.pos.join(', ')})`).toBeNull()
    } else {
      throw new Error(`入れられない入力: ${i.action}`)
    }
    await expect(appRoot(page)).toHaveAttribute('data-engine-status', '0')
  }
}

/** region の全マス (y・z・x の小さい順) */
export function regionCells(f: Fixture): P3[] {
  const out: P3[] = []
  const [a, b] = [f.region.from, f.region.to]
  for (let y = a[1]; y <= b[1]; y++) for (let z = a[2]; z <= b[2]; z++) for (let x = a[0]; x <= b[0]; x++) out.push([x, y, z])
  return out
}

/**
 * tick までの expect を初めの盤面 (blocks) に当てた、region の全マスの文字列 (何も無いマスは null)。
 * tick を -1 にすると初めの盤面だけ
 */
export function expectedAt(f: Fixture, tick: number): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const p of regionCells(f)) out[keyOf(p)] = null
  const put = (pos: P3, block: string) => {
    const k = keyOf(pos)
    if (!(k in out)) throw new Error(`region の外: ${k}`)
    out[k] = blockName(block) === 'air' ? null : block
  }
  for (const b of f.blocks) put(b.pos, b.block)
  for (const e of f.expect) if (e.tick <= tick) for (const c of e.changes) put(c.pos, c.block)
  return out
}

// ── 窓口 ───────────────────────────────────────────────────────────────────

/** 盤面を読む窓口の口 */
export type BoardReader = 'designAt' | 'runAt' | 'drawnAt'

/** 窓口でマスを読む (1 回の evaluate で全部)。鍵 → 文字列 */
export async function readCells(page: Page, reader: BoardReader, cells: readonly P3[]): Promise<Record<string, string | null>> {
  const got = await page.evaluate(([reader, cells]) => {
    const hook = window.__rseTest
    if (hook === undefined) throw new Error('window.__rseTest が無い')
    return cells.map(([x, y, z]) => hook[reader](x, y, z))
  }, [reader, cells] as const)
  return Object.fromEntries(cells.map((p, i) => [keyOf(p), got[i]]))
}

export async function readCell(page: Page, reader: BoardReader, pos: P3): Promise<string | null> {
  return (await readCells(page, reader, [pos]))[keyOf(pos)]
}

/** 窓口の口の顔ぶれ (読む関数 4 つだけか) */
export function hookKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => Object.keys(window.__rseTest ?? {}).sort())
}

/** 描く側の画面の点。null なら null */
function rawPoint(page: Page, pos: P3): Promise<{ x: number; y: number } | null> {
  return page.evaluate(([x, y, z]) => {
    const hook: RseTest | undefined = window.__rseTest
    return hook === undefined ? null : hook.blockToClient(x, y, z)
  }, pos)
}

/** 2 フレーム待つ (描く側の effect とカメラが落ち着くまで。rAF が止まっても 300 ms で戻る) */
export function twoFrames(page: Page): Promise<void> {
  return page.evaluate(() => new Promise<void>(r => {
    const t = setTimeout(r, 300)
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r() }))
  }))
}

/**
 * 押す点 (描く側の `blockToClient`)。null でなくなり、2 フレーム置いて読み直しても同じになるまで待つ
 * (開始で 3D に替わった直後に、2D のカメラの点を押さない)
 */
export async function pointOf(page: Page, pos: P3): Promise<{ x: number; y: number }> {
  let point: { x: number; y: number } | null = null
  await expect.poll(async () => {
    const a = await rawPoint(page, pos)
    await twoFrames(page)
    const b = await rawPoint(page, pos)
    point = a !== null && b !== null && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01 ? b : null
    return point !== null
  }, { message: `blockToClient(${keyOf(pos)}) が null でなく落ち着く` }).toBe(true)
  return point as unknown as { x: number; y: number }
}

// ── カメラの寄り (#24) ─────────────────────────────────────────────────────

/** 描く側の縦の視野角 (deepslate の固定値) から出した係数。画面の点 = 中心 + 係数 × (横, 縦) / 深さ × canvas の高さ / 2 */
const FOCAL = 1 / Math.tan((VIEWER_FOV_DEG * Math.PI) / 180 / 2)

/** 描く側の構造の原点 (盤面の範囲の最小) と大きさ */
const BOARD_MIN: P3 = [BOARD_BOUNDS.x[0], BOARD_BOUNDS.y[0], BOARD_BOUNDS.z[0]]
const BOARD_SIZE: P3 = [
  BOARD_BOUNDS.x[1] - BOARD_BOUNDS.x[0] + 1,
  BOARD_BOUNDS.y[1] - BOARD_BOUNDS.y[0] + 1,
  BOARD_BOUNDS.z[1] - BOARD_BOUNDS.z[0] + 1,
]

/** 窓口の点から逆算した寄り。`each` は点 (2D は 2 点の組) ごとの値で、`distance` はその平均・`spread` は最大と最小の差 */
export interface Zoom {
  readonly distance: number
  readonly spread: number
  readonly each: readonly number[]
}

const zoomOf = (each: number[]): Zoom => ({
  distance: each.reduce((a, b) => a + b, 0) / each.length,
  spread: Math.max(...each) - Math.min(...each),
  each,
})

async function canvasBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await canvasOf(page).boundingBox()
  if (box === null) throw new Error('canvas が無い')
  return box
}

/**
 * 真上の 2D の寄り (distance) を、窓口の `blockToClient` の点から逆算する。`cells` は同じ段のマス (2 つ以上)。
 * 真上のカメラでは同じ段のマスの中心が同じ深さ (distance + 盤面の高さ / 2 − 中心の高さ) にあり、画面の上で縦横が同じ縮尺になる:
 * 2 マスの中心の画面の上の距離 = 世界の距離 × FOCAL × canvas の高さ / (2 × 深さ)。
 * 2 点の差で出すので、パン (wheel の zoom-to-cursor で動く) に依らない。組ごとに出した値を返す
 */
export async function zoom2D(page: Page, cells: readonly P3[]): Promise<Zoom> {
  if (cells.length < 2 || cells.some(c => c[1] !== cells[0][1])) throw new Error('同じ段のマスを 2 つ以上')
  const { height } = await canvasBox(page)
  const points = []
  for (const c of cells) points.push(await pointOf(page, c))
  const centerY = cells[0][1] - BOARD_MIN[1] + 0.5
  const each: number[] = []
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) {
      const world = Math.hypot(cells[i][0] - cells[j][0], cells[i][2] - cells[j][2])
      const screen = Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y)
      each.push((world * FOCAL * height) / (2 * screen) - BOARD_SIZE[1] / 2 + centerY)
    }
  }
  return zoomOf(each)
}

/**
 * 3D の寄り (distance) を、窓口の `blockToClient` の点から逆算する。向きは 45°/45°・パン 0 (開始で置き直したカメラ。
 * useCamera の 3D の既定)。マスの中心から盤面の中心を引き、Y 軸の周りに 45°・X 軸の周りに 45° 回すと、
 * カメラから見た位置 (qx, qy, qz) になる (描く側の viewMatrixOf の回し方)。画面の点は canvas の中心から
 * (FOCAL × qx, −FOCAL × qy) / (distance − qz) × canvas の高さ / 2 ずれるので、ずれの大きい方の軸から distance を出す。
 * 点ごとに出した値を返す (向きかパンが違えば、点ごとに値がばらける)
 */
export async function zoom3D(page: Page, cells: readonly P3[]): Promise<Zoom> {
  const box = await canvasBox(page)
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  const s = Math.SQRT1_2   // sin 45° = cos 45°
  const each: number[] = []
  for (const c of cells) {
    const p = await pointOf(page, c)
    const [ux, uy, uz] = [0, 1, 2].map(i => c[i] - BOARD_MIN[i] + 0.5 - BOARD_SIZE[i] / 2)
    // Y 軸の周り → X 軸の周り
    const ax = s * ux + s * uz
    const az = -s * ux + s * uz
    const [qx, qy, qz] = [ax, s * uy - s * az, s * uy + s * az]
    const dx = p.x - cx
    const dy = p.y - cy
    each.push(Math.abs(dx) >= Math.abs(dy)
      ? qz + (FOCAL * qx * box.height) / (2 * dx)
      : qz - (FOCAL * qy * box.height) / (2 * dy))
  }
  return zoomOf(each)
}

/** マスを本物のマウスで押す (押す点は `blockToClient`) */
export async function clickCell(page: Page, pos: P3, button: 'left' | 'right' = 'left'): Promise<{ x: number; y: number }> {
  const p = await pointOf(page, pos)
  await page.mouse.click(p.x, p.y, { button })
  return p
}

// ── 開く ───────────────────────────────────────────────────────────────────

/** アプリの根 (data-mode・data-player・data-engine-state・data-engine-status を持つ) */
export const appRoot = (page: Page) => page.locator('[data-engine-state]')
/** 描く側の根 (data-viewer-status・data-viewer-assets を持つ) */
export const viewer = (page: Page) => page.locator('[data-viewer-status]')
export const canvasOf = (page: Page) => viewer(page).locator('canvas')

/** 開いて、エンジンと描く側の準備を待つ */
export async function openReady(page: Page): Promise<void> {
  await page.goto('/')
  await expect(appRoot(page)).toHaveAttribute('data-engine-state', 'ready')
  await expect(viewer(page)).toHaveAttribute('data-viewer-status', 'ready', { timeout: 30_000 })
}

/** tick の表示が n になるまで待つ */
export async function expectTick(page: Page, n: number): Promise<void> {
  await expect(page.getByTestId('tick-counter')).toHaveText(`tick ${n}`)
}

// ── ページの記録 (外の取得・誤り) ──────────────────────────────────────────

/** 出てよい先 (手元だけ) */
export const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])$/i

const isLoopback = (url: string) => {
  try {
    const u = new URL(url)
    return !/^(https?|wss?):$/.test(u.protocol) || LOOPBACK.test(u.hostname)
  } catch {
    return true
  }
}

export interface PageLog {
  /** 手元の外へ出ようとした要求の URL (request の順) */
  readonly outside: string[]
  /** そのうち、失敗した要求の host と理由 (requestfailed) */
  readonly outsideFailed: { host: string; error: string }[]
  /** 手元の外から応答が来た URL (塞げていれば空) */
  readonly outsideResponded: string[]
  /** 手元の要求の道筋 (wasm と状態表の JSON を数える) */
  readonly local: string[]
  /** pageerror と console.error (塞いだ外の取得の物のほか) */
  readonly errors: string[]
}

/**
 * 外の取得と誤りを記録する。goto の前に呼ぶ。
 * console.error のうち、手元の外の取得の失敗 (Failed to load resource・その URL が外) だけは数えない
 */
export function watchPage(page: Page, opts: { allowLocalLoadErrors?: boolean } = {}): PageLog {
  const log: PageLog = { outside: [], outsideFailed: [], outsideResponded: [], local: [], errors: [] }
  page.on('request', r => {
    if (isLoopback(r.url())) log.local.push(new URL(r.url()).pathname)
    else log.outside.push(r.url())
  })
  page.on('requestfailed', r => {
    if (!isLoopback(r.url())) log.outsideFailed.push({ host: new URL(r.url()).hostname, error: r.failure()?.errorText ?? '' })
  })
  page.on('response', r => {
    if (!isLoopback(r.url())) log.outsideResponded.push(r.url())
  })
  page.on('pageerror', e => log.errors.push(`pageerror: ${e.message}`))
  page.on('console', m => {
    if (m.type() !== 'error') return
    const at = m.location().url
    if (/^Failed to load resource/.test(m.text()) && at !== '' && (!isLoopback(at) || opts.allowLocalLoadErrors === true)) return
    log.errors.push(`console.error: ${m.text()} @ ${at}`)
  })
  return log
}

/** 外へ出ようとした先の host の一覧 (重ねず、名前順) */
export const hostsOf = (urls: readonly string[]) => [...new Set(urls.map(u => new URL(u).hostname))].sort()

// ── 画素 ───────────────────────────────────────────────────────────────────

export type RGB = readonly [number, number, number]

/** 描く側の背景 (IsometricView の clearColor 0.1・0.1・0.12) */
export const BACKGROUND: RGB = [26, 26, 31]

export const readPng = (buf: Buffer) => PNG.sync.read(buf)

/** 背景でない画素の数 (各チャネルの差の和が `tolerance` を超える物) */
export function countNotBackground(png: PNG, tolerance = 6): number {
  let n = 0
  for (let i = 0; i < png.data.length; i += 4) {
    const d = Math.abs(png.data[i] - BACKGROUND[0]) + Math.abs(png.data[i + 1] - BACKGROUND[1]) + Math.abs(png.data[i + 2] - BACKGROUND[2])
    if (d > tolerance) n++
  }
  return n
}

/** 違う画素の数 (同じ大きさの 2 枚) */
export function diffPixels(a: PNG, b: PNG): number {
  if (a.width !== b.width || a.height !== b.height) throw new Error('大きさが違う')
  let n = 0
  for (let i = 0; i < a.data.length; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) n++
  }
  return n
}

/** 画面の点の周り (1 辺 2r の正方形) を撮る */
export async function grab(page: Page, p: { x: number; y: number }, r: number): Promise<PNG> {
  return readPng(await page.screenshot({ clip: { x: Math.round(p.x) - r, y: Math.round(p.y) - r, width: 2 * r, height: 2 * r } }))
}

/** 画面の点の色 (その点を中心に 2 × 2 を撮った左上の画素の右下 = 点そのもの) */
export async function colorAt(page: Page, p: { x: number; y: number }): Promise<RGB> {
  const png = await grab(page, p, 1)
  const i = (1 * png.width + 1) * 4
  return [png.data[i], png.data[i + 1], png.data[i + 2]]
}

/**
 * 簡易表示の自前の色 (packages/view-3d/src/renderer/solidResources.ts の色の表)。手で書き写さず、その表から読む
 */
export function solidColor(name: string): RGB {
  const text = readFileSync(new URL('../packages/view-3d/src/renderer/solidResources.ts', import.meta.url), 'utf-8')
  const m = new RegExp(`^\\s*${name}: '#([0-9a-f]{6})',`, 'm').exec(text)
  if (m === null) throw new Error(`簡易表示の色の表に無い: ${name}`)
  const v = parseInt(m[1], 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

/**
 * 色が、ある色を明るさだけ変えた物か (面の陰で明るさは変わるので、比で比べる)。
 * 一番明るいチャネルで割った比が、どのチャネルも `tolerance` の内にあれば true。`got` の一番明るいチャネルが 0 (黒) なら false
 */
export function sameHue(got: RGB, want: RGB, tolerance = 0.08): boolean {
  const g = Math.max(...got)
  const w = Math.max(...want)
  if (g === 0) return false
  return got.every((c, i) => Math.abs(c / g - want[i] / w) <= tolerance)
}

// ── wasm の書き出しを包む (init script) ────────────────────────────────────

/** 包んだ書き出しに起こさせる疑似の失敗 (呼ばれた時、本物を呼ばずに投げる。1 回で消える) */
export interface WasmFault {
  /** 書き出しの関数の名前 (`rse_step` ほか) */
  readonly name: string
  /** trap は `WebAssembly.RuntimeError`、error は trap でない例外 */
  readonly kind: 'trap' | 'error'
}

/** 包んだ書き出しの記録 (ページの中の `window.__rseWasmProbe`) */
export interface WasmProbe {
  /** 読んだインスタンスの数 */
  instances: number
  /** 関数ごとの呼ばれた回数 (全部のインスタンスの合計) */
  calls: Record<string, number>
  /** 待っている疑似の失敗 */
  faults: WasmFault[]
}

declare global {
  interface Window {
    /** e2e の init script が付ける、wasm の書き出しの記録 (e2e/support.ts。アプリには無い) */
    __rseWasmProbe?: WasmProbe
  }
}

/** ページの中で走る。WebAssembly の読み込みを包み、書き出しの関数を数えて、待っている疑似の失敗を投げる */
function wasmProbeScript(faults: readonly WasmFault[]): void {
  const probe: WasmProbe = { instances: 0, calls: {}, faults: [...faults] }
  window.__rseWasmProbe = probe
  const wrap = (instance: WebAssembly.Instance): WebAssembly.Instance => {
    probe.instances++
    const out: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(instance.exports)) {
      if (typeof value !== 'function') {
        out[name] = value
        continue
      }
      const real = value as (...args: unknown[]) => unknown
      out[name] = (...args: unknown[]) => {
        probe.calls[name] = (probe.calls[name] ?? 0) + 1
        const i = probe.faults.findIndex(f => f.name === name)
        if (i >= 0) {
          const [fault] = probe.faults.splice(i, 1)
          const message = `e2e が起こした疑似の${fault.kind === 'trap' ? ' trap' : '失敗'} (${name})`
          throw fault.kind === 'trap' ? new WebAssembly.RuntimeError(message) : new Error(message)
        }
        return real(...args)
      }
    }
    return { exports: Object.freeze(out) } as unknown as WebAssembly.Instance
  }
  const streaming = WebAssembly.instantiateStreaming.bind(WebAssembly)
  WebAssembly.instantiateStreaming = async (source, imports) => {
    const r = await streaming(source, imports)
    return { module: r.module, instance: wrap(r.instance) }
  }
  const instantiate = WebAssembly.instantiate.bind(WebAssembly) as (s: unknown, i?: WebAssembly.Imports) => Promise<unknown>
  WebAssembly.instantiate = (async (source: unknown, imports?: WebAssembly.Imports) => {
    const r = await instantiate(source, imports)
    if (r instanceof WebAssembly.Instance) return wrap(r)
    const s = r as WebAssembly.WebAssemblyInstantiatedSource
    return { module: s.module, instance: wrap(s.instance) }
  }) as typeof WebAssembly.instantiate
}

/** goto の前に、wasm の書き出しを包む。`faults` は起動の時から待たせる疑似の失敗 */
export async function probeWasm(page: Page, faults: readonly WasmFault[] = []): Promise<void> {
  await page.addInitScript(wasmProbeScript, faults)
}

/** 包んだ書き出しの記録を読む */
export async function wasmProbe(page: Page): Promise<WasmProbe> {
  const probe = await page.evaluate(() => window.__rseWasmProbe)
  if (probe === undefined) throw new Error('wasm の書き出しを包んでいない (probeWasm を goto の前に呼ぶ)')
  return probe
}

/** 関数の呼ばれた回数 */
export async function callsOf(page: Page, name: string): Promise<number> {
  return (await wasmProbe(page)).calls[name] ?? 0
}

/** 動いているページで、次に呼ばれた時に投げる疑似の失敗を待たせる */
export async function armFault(page: Page, fault: WasmFault): Promise<void> {
  await page.evaluate(f => {
    const probe = window.__rseWasmProbe
    if (probe === undefined) throw new Error('wasm の書き出しを包んでいない')
    probe.faults.push(f)
  }, fault)
}

// ── wasm の取得を止める・塞ぐ ──────────────────────────────────────────────

/** wasm の取得 (手元の `*.wasm`) を、`open` を呼ぶまで止める。止めた要求の数を返す口も持つ */
export async function holdWasm(page: Page): Promise<{ open: () => void; held: () => number }> {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let held = 0
  let opened = false
  await page.route('**/*.wasm', async route => {
    if (!opened) {
      held++
      await gate
    }
    await route.fallback()
  })
  return { open: () => { opened = true; release() }, held: () => held }
}

/** wasm の取得を、`open` を呼ぶまで失敗させる */
export async function failWasm(page: Page): Promise<{ open: () => void; failed: () => number }> {
  let failed = 0
  let opened = false
  await page.route('**/*.wasm', async route => {
    if (opened) return route.fallback()
    failed++
    return route.abort('connectionfailed')
  })
  return { open: () => { opened = true }, failed: () => failed }
}
