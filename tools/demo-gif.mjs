#!/usr/bin/env node
// ============================================================
// アプリ (apps/web) を台本どおりに操作して、PR の本文に貼る動作 GIF を撮る (#19)。
//
//   npm run demo-gif [-- options]
//
// 流れ: npm run build:web → vite preview → chromium (SwiftShader) → 台本 (data-testid と、テスト用の窓口
// window.__rseTest) → 画面全体のスクリーンショットの列 → gifenc と pngjs で GIF にする。
//
// 写す元は redstone-sim の tools/demo (lib.mjs の encodeGif・waitForServer・startAppPreview・launchBrowser と、
// docs-gif.mjs の台本の撮り方。redstone-sim#70・redstone-sim#326・redstone-sim#434)。この repo の置き場とアプリに合わせて 1 つのファイルにした。
//
// - **テクスチャの取れる手元で撮る**。描く側の取り出しが終わってから撮り始め、data-viewer-assets が full でなければ止める
//   (簡易表示では、ランプの点灯もダストの強さも絵に出ない)。e2e と違い、手元の外を塞がない
// - 台本の中で、盤面を窓口で確かめ、外れたら止める (絵だけ撮って中身が違う GIF を作らない)
// - 台本は `--scenario` で選ぶ (下の SCENARIOS。#34)。待つ tick の数は、どれも fixture の inputs と expect から作る
//   - lamp-off-delay (既定): 石 → 向きを選んだ壁付きのレバー → ダスト 6 → ランプ。入れて点く → 戻す → +1 tick ずつ消えるまで。
//     消えるまでの tick の数は、fixture lamp-off-delay の、レバーを戻した tick からランプが消える tick まで
//   - stone-button: 石のボタン → ダスト 6 → ランプ。押して点く → 押されている間にもう一度押す (延びない) → +1 tick ずつ、
//     ボタンが戻るまで → ランプが消えるまで。ボタンが戻るまでの tick の数は、fixture stone-button の、押した tick からボタンが
//     戻る tick まで。ランプが消えるまでは lamp-off-delay と同じ
//   - repeater (#36): レバー → ダスト → リピーター (棚の向きを R で一回りさせてから東向きに置き、同じ道具でもう一度押して遅延 2) →
//     ダスト 3。レバーを入れて +1 tick ずつ、先のダストが 15 になるまで → 3D でリピーターを押して遅延を 3 → 4 → 1 と回す →
//     レバーを切って +1 tick ずつ、先のダストが 0 になるまで。点くまでの tick の数は fixture repeater-delay-2 の、入れた tick から
//     先のダストが 15 になる tick まで。消えるまでは fixture repeater-delay-1 の、切った tick から先のダストが 0 になる tick まで
//   - redstone-block (#71): レッドストーンブロック → ダスト 3 → ランプ (置いた所で点く。fixture redstone-block-static の盤面) →
//     fixture hand-repeater-ring の入力どおりに輪を組む (レッドストーンブロックを置いて消す。リピーターは点かず、状態の行に予約の数が出る) →
//     開始して +1 tick ずつ、輪が 2 周するまで。1 周の tick の数は hand-repeater-ring の expect から作り (初めて変わる tick の盤面に
//     戻るまで)、毎 tick、輪の region を expect と比べる
// - tick は +1 tick で進め、連続は使わない (同じ機械で撮り直すと、同じ GIF になる)
// - CI では回さない (テクスチャを外から取るため)。GIF は PR の本文に raw の URL で貼る物で、README には載せない
//
// options:
//   --scenario <名前> 台本 (既定 lamp-off-delay)。名前は SCENARIOS の鍵
//   --out <path>     出力先 (既定 .github/pr-assets/<ブランチ名>/app-flow.gif。HEAD が detached の時は渡さないと止める)
//   --port <n>       vite preview のポート (既定 4331。e2e の 4330 と別)。もう何かが答えるポートなら止める (別の束を撮らない)
//   --no-build       今ある apps/web/dist を使う (撮り直しを速くする)。dist が無ければ止める
//   --frames <dir>   各コマの PNG もこのフォルダに残す (目で確かめる用)
// ============================================================

import { chromium } from '@playwright/test'
import gifenc from 'gifenc'
import { PNG } from 'pngjs'
import { execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const { GIFEncoder, quantize, applyPalette } = gifenc

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 画面の大きさ (頭の非公式の一文を含む画面全体) */
const WIDTH = 900
const HEIGHT = 720

/**
 * 回路: 壁付きのレバー (ボタンの台本では床置きのボタン) → ダスト 6 → ランプ を、盤面の真ん中の列 (z=7) に置く (#31・#34)。
 * レバーは北の石 (z=6) に付けた南向き (支えは facing の逆の隣。V09 §3.1)。3D の既定のカメラは南西から見るので、
 * 石はレバーの向こうにあり、押す点を隠さない
 */
const Z = 7
const LEVER_X = 3
const LAMP_X = 10
/** レバーの支えの石 */
const STONE = [LEVER_X, 1, Z - 1]
/** レバーの置きたい状態 (棚の向きを R で 3 回回す: 床置き → 北 → 東 → 南) */
const LEVER_FACING = 'south'
const LEVER_OFF = `lever[face=wall,facing=${LEVER_FACING},powered=false]`
/**
 * ボタンの台本の回路は、レバーの台本より 2 マス東 (x=5〜12) に置く。3D で 2 回寄ると、手前の西の端が画面の外へ寄っていくので、
 * 東へずらして収める (床の石の上の石のボタンは小さく、色も床と同じなので、2 回寄らないと見えない)
 */
const BUTTON_X = LEVER_X + 2
const BUTTON_LAMP_X = LAMP_X + 2
/** ボタンの台本の、棚の「ボタン」が置く状態 (packages/board の placeState('button') と同じ。床置きの north で、向きは回さない) */
const BUTTON_OFF = 'stone_button[face=floor,facing=north,powered=false]'
/** ボタンの台本で、押されている間にもう一度押す tick (押した後の tick の数) */
const PRESS_AGAIN_AT = 10
/** リピーターの台本の回路 (x=6〜11): 床置きのレバー・ダスト・リピーター・ダスト 3。3D で 2 回寄っても収まる所に置く */
const REPEATER_LEVER_X = 6
const REPEATER_X = REPEATER_LEVER_X + 2
const REPEATER_END_X = REPEATER_X + 3
/** リピーターの台本で、棚の「レバー」が置く状態 (床置きの north) */
const FLOOR_LEVER_OFF = 'lever[face=floor,facing=north,powered=false]'
/**
 * 棚の向きを R で回した時の data-facing の並び (最初の向きの次から一回り)。棚の名前は信号の流れる向きで、blockstate の facing は
 * 入力側 (その逆。V07 §2.1): 東向き (west) → 南向き (north) → 西向き (east) → 北向き (south) → 東向き (west)
 */
const REPEATER_TURNS = [['north', '南向き ↓'], ['east', '西向き ←'], ['south', '北向き ↑'], ['west', '東向き →']]
const repeaterState = (delay, powered) => `repeater[delay=${delay},facing=west,locked=false,powered=${powered}]`
/**
 * レッドストーンブロックの台本の 2 つの回路のずらし (fixture の座標 + ずらし = 盤面の座標)。redstone-block-static (x=0〜4・z=0) は
 * x=6〜10・z=6 へ、hand-repeater-ring の素子 (x=1〜4・z=2〜3) は x=6〜9・z=8〜9 へ置く。2 つの間は 1 マス空ける (どちらの素子も
 * 隣り合わない)。3D は盤面の真ん中へ寄るので、どちらも真ん中の近くに置く
 */
const STATIC_SHIFT = [6, 0, 6]
const RING_SHIFT = [5, 0, 6]

function parseArgs(argv) {
  const opts = { scenario: 'lamp-off-delay', out: null, port: 4331, build: true, frames: null }
  const rest = argv.slice(2)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--scenario') opts.scenario = rest[++i]
    else if (a === '--out') opts.out = rest[++i]
    else if (a === '--port') opts.port = Number.parseInt(rest[++i], 10)
    else if (a === '--no-build') opts.build = false
    else if (a === '--frames') opts.frames = rest[++i]
    else throw new Error(`知らない引数: ${a}`)
  }
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error('--port はポートの番号')
  if (!Object.hasOwn(SCENARIOS, opts.scenario)) {
    throw new Error(`知らない台本: ${opts.scenario} (${Object.keys(SCENARIOS).join('・')} のどれか)`)
  }
  return opts
}

/** 今のブランチ名 (出力先のフォルダ名。道筋に使えない字は _ にする)。HEAD が detached なら止める (.github/pr-assets/HEAD/ に書かない) */
function branchName() {
  const name = execSync('git rev-parse --abbrev-ref HEAD', { cwd: REPO_ROOT }).toString().trim()
  if (name === 'HEAD') throw new Error('HEAD が detached なので、出力先のフォルダ名 (ブランチ名) が無い。--out <path> を渡す')
  return name.replace(/[^\w.\-/]+/g, '_')
}

/** conformance/fixtures の fixture を読む */
const readFixture = name => JSON.parse(readFileSync(join(REPO_ROOT, 'conformance', 'fixtures', `${name}.json`), 'utf-8'))

/** ランプが消えるまでの tick の数 (fixture lamp-off-delay の、最後の入力の tick から、ランプが消える expect の tick まで) */
function lampOffDelay() {
  const f = readFixture('lamp-off-delay')
  const off = Math.max(...f.inputs.map(i => i.tick))
  const lampOff = f.expect.find(e => e.changes.some(c => c.block === 'redstone_lamp[lit=false]'))
  if (lampOff === undefined) throw new Error('lamp-off-delay にランプが消える expect が無い')
  return lampOff.tick - off
}

/** ボタンが押されたままでいる tick の数 (fixture stone-button の、押した tick から、ボタンが戻る expect の tick まで) */
function buttonStay() {
  const f = readFixture('stone-button')
  if (f.inputs.length !== 1) throw new Error(`stone-button の入力が 1 つでない (${f.inputs.length} 個)`)
  const pressed = f.inputs[0].tick
  const released = f.expect.find(e => e.tick > pressed && e.changes.some(c => c.block === BUTTON_OFF))
  if (released === undefined) throw new Error('stone-button に、ボタンが戻る expect が無い')
  return released.tick - pressed
}

/**
 * リピーターの遅れの tick の数 (fixture repeater-delay-<遅延>): レバーを入れた tick から先のダストが 15 になる expect の tick まで (on) と、
 * 切った tick から 0 になる expect の tick まで (off)。fixture は、レバーを 1 回入れて 1 回切る
 */
function repeaterDelay(delay) {
  const f = readFixture(`repeater-delay-${delay}`)
  if (f.inputs.length !== 2) throw new Error(`${f.name} の入力が 2 つでない (${f.inputs.length} 個)`)
  const repeater = f.blocks.find(b => b.block === repeaterState(delay, false))
  if (repeater === undefined) throw new Error(`${f.name} に遅延 ${delay} のリピーターが無い`)
  // リピーターの東の隣 (facing=west なので、信号は東へ流れる)
  const next = [repeater.pos[0] + 1, repeater.pos[1], repeater.pos[2]].join(',')
  const after = (tick, power) => {
    const e = f.expect.find(e => e.tick > tick && e.changes.some(c => c.pos.join(',') === next && c.block.includes(`power=${power},`)))
    if (e === undefined) throw new Error(`${f.name} に、先のダストが ${power} になる expect が無い`)
    return e.tick - tick
  }
  const [on, off] = f.inputs.map(i => i.tick)
  return { on: after(on, 15), off: after(off, 0) }
}

/** fixture の tick `tick` の盤面 (y=1 のマス。初めの盤面に、tick までの expect を当てる)。鍵 'x,y,z' → 文字列 (空気は null) */
function boardAt(f, tick) {
  const out = new Map()
  const [a, b] = [f.region.from, f.region.to]
  for (let x = a[0]; x <= b[0]; x++) for (let z = a[2]; z <= b[2]; z++) out.set([x, 1, z].join(','), null)
  const put = (pos, block) => {
    if (pos[1] === 1) out.set(pos.join(','), block.split('[')[0] === 'air' ? null : block)
  }
  for (const { pos, block } of f.blocks) put(pos, block)
  for (const e of f.expect) if (e.tick <= tick) for (const c of e.changes) put(c.pos, c.block)
  return out
}

/**
 * 輪の 1 周の tick の数 (fixture hand-repeater-ring): 初めて盤面が変わる tick (first) から後の盤面の列の周期 (period。first から
 * fixture の終わりまで、どの tick の盤面も period 後の盤面と同じになる一番小さい数)。撮るのは first + 2 周 まで (fixture の ticks の中であること)
 */
function ringTiming() {
  const f = readFixture('hand-repeater-ring')
  if (!f.inputs.every(i => i.tick === 0)) throw new Error('hand-repeater-ring の入力が tick 0 だけでない')
  const same = (p, q) => [...p].every(([k, v]) => q.get(k) === v)
  const first = Math.min(...f.expect.filter(e => e.tick > 0).map(e => e.tick))
  const boards = Array.from({ length: f.ticks + 1 }, (_, t) => boardAt(f, t))
  let period = null
  for (let p = 1; first + 2 * p <= f.ticks && period === null; p++) {
    let ok = true
    for (let t = first; t + p <= f.ticks && ok; t++) ok = same(boards[t], boards[t + p])
    if (ok) period = p
  }
  if (period === null) throw new Error('hand-repeater-ring の盤面が、fixture の中で 2 周しない')
  return { first, period, ticks: first + 2 * period }
}

// ── GIF (redstone-sim の tools/demo/lib.mjs の encodeGif。redstone-sim#326) ──

/**
 * 全部のコマで 1 つのパレットを使い、前のコマと同じ画素を透過にする (dispose 1 で前の絵を残す)。
 * コマごとに色を数え直すと、同じ背景でも色の番号が揺れて差分が効かない。透過に 1 色使うので、色は 255 にする。
 * gifenc の writeFrame は左上をいつも 0,0 に書くので、変わった所だけの小さいコマは置けない (全画面のまま書く)
 */
function encodeGif(pngs, delays) {
  const { width, height } = pngs[0]
  const rgbas = pngs.map(p => new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.length))
  // パレットは等間隔に 8 枚までを標本にして作る
  const step = Math.max(1, Math.ceil(rgbas.length / 8))
  const sample = rgbas.filter((_, i) => i % step === 0)
  const merged = new Uint8Array(sample.reduce((n, a) => n + a.length, 0))
  let off = 0
  for (const a of sample) {
    merged.set(a, off)
    off += a.length
  }
  const palette = quantize(merged, 255, { format: 'rgb444' })
  const transparentIndex = palette.length
  palette.push([0, 0, 0])

  const gif = GIFEncoder()
  let prev = null
  for (let i = 0; i < rgbas.length; i++) {
    const cur = applyPalette(rgbas[i], palette, 'rgb444')
    if (prev === null) {
      gif.writeFrame(cur, width, height, { palette, delay: delays[i], repeat: 0 })
      prev = cur
      continue
    }
    // 透過で潰す前に、次の比べに使う控えを取る
    const shown = Uint8Array.from(cur)
    for (let j = 0; j < cur.length; j++) if (cur[j] === prev[j]) cur[j] = transparentIndex
    gif.writeFrame(cur, width, height, { palette, delay: delays[i], transparent: true, transparentIndex, dispose: 1 })
    prev = shown
  }
  gif.finish()
  return gif.bytes()
}

// ── preview とブラウザ (redstone-sim の tools/demo/lib.mjs の waitForServer・startAppPreview・launchBrowser) ──

/** その URL が答えるか (1 回だけ叩く。2 秒で答えなければ答えないとみなす) */
function answers(url) {
  return new Promise(res => {
    const req = get(url, r => {
      r.destroy()
      res(true)
    })
    req.on('error', () => res(false))
    req.setTimeout(2000, () => {
      req.destroy()
      res(false)
    })
  })
}

/**
 * preview が答えるまで待つ。preview が答える前に終わったら (ポートの取り合い・特権のポートほか)、その stderr を付けて失敗にする。
 * dist が無い時の vite preview は終わらずに立ち、404 で答えるので、ここには掛からない (main が先に dist を確かめる)
 */
function waitForServer(url, preview, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((res, rej) => {
    const tick = async () => {
      const gone = preview.exited()
      if (gone !== null) {
        rej(new Error(`preview が答える前に終わった (${gone.code ?? gone.signal}): ${gone.stderr.trim() || '(stderr は空)'}`))
        return
      }
      if (await answers(url)) res()
      else if (Date.now() > deadline) rej(new Error(`preview が立たない: ${url}`))
      else setTimeout(tick, 200)
    }
    tick()
  })
}

/**
 * apps/web の vite preview を立てる。npm の孫 (vite) が残ってポートを塞がないよう、別のプロセスの組にして組ごと止める。
 * 返す shutdown は何度呼んでもよい。SIGINT・SIGTERM・SIGHUP と、node の終わりで、同じ後片付けをする
 * (ブラウザを立てる前に止められても preview を残さない)
 */
function startPreview(port) {
  const preview = spawn(
    'npm',
    ['run', 'preview', '-w', '@redstone-engine/web', '--', '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: REPO_ROOT, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  )
  let stderr = ''
  preview.stderr.on('data', d => {
    stderr = (stderr + d).slice(-4000)
  })
  let exited = null
  preview.on('exit', (code, signal) => {
    exited = { code, signal }
  })
  let done = false
  const shutdown = () => {
    if (done) return
    done = true
    try {
      process.kill(-preview.pid, 'SIGTERM')
    } catch {
      // もう止まっている
    }
    preview.stderr.destroy()
  }
  process.on('exit', shutdown)
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => {
      shutdown()
      process.exit(code)
    })
  }
  return {
    baseUrl: `http://127.0.0.1:${port}/`,
    shutdown,
    exited: () => (exited === null ? null : { ...exited, stderr }),
  }
}

/** chromium (headless・SwiftShader の WebGL。e2e と同じ 5 つの引数。手元の外は塞がない) */
function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--ignore-gpu-blocklist', '--enable-webgl', '--disable-dev-shm-usage'],
  })
}

// ── 台本 ─────────────────────────────────────────────────────────────────

/** 窓口でマスを読む (designAt・runAt・drawnAt) */
const read = (page, reader, pos) => page.evaluate(([r, p]) => window.__rseTest[r](...p), [reader, pos])

/** 外れたら止める */
async function check(page, what, reader, pos, test) {
  const got = await read(page, reader, pos)
  if (!test(got)) throw new Error(`${what}: ${reader}(${pos.join(',')}) が ${got}`)
}

/** 押す点 (窓口の blockToClient)。null でなく、2 フレーム置いても同じになるまで待つ */
async function pointOf(page, pos) {
  for (let i = 0; i < 50; i++) {
    const a = await page.evaluate(p => window.__rseTest.blockToClient(...p), pos)
    await twoFrames(page)
    const b = await page.evaluate(p => window.__rseTest.blockToClient(...p), pos)
    if (a !== null && b !== null && Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01) return b
  }
  throw new Error(`blockToClient(${pos.join(',')}) が落ち着かない`)
}

/** 描き終わりを 2 フレーム待つ (rAF が止まっても 300 ms で戻る) */
const twoFrames = page => page.evaluate(() => new Promise(r => {
  const t = setTimeout(r, 300)
  requestAnimationFrame(() => requestAnimationFrame(() => {
    clearTimeout(t)
    r()
  }))
}))

async function clickCell(page, pos, button = 'left') {
  const p = await pointOf(page, pos)
  await page.mouse.click(p.x, p.y, { button })
}

/** 窓口でマスをまとめて読む (1 回の evaluate)。鍵 'x,y,z' → 文字列 */
async function readMany(page, reader, cells) {
  const got = await page.evaluate(([r, ps]) => ps.map(p => window.__rseTest[r](...p)), [reader, cells])
  return new Map(cells.map((c, i) => [c.join(','), got[i]]))
}

/** fixture の盤面 (鍵は fixture の座標) と、ずらして置いた盤面を比べる。外れたら止める */
async function checkBoard(page, what, reader, want, shift) {
  const at = key => key.split(',').map((n, i) => Number(n) + shift[i])
  const cells = [...want.keys()].map(at)
  const got = await readMany(page, reader, cells)
  const wrong = [...want].filter(([k, v]) => got.get(at(k).join(',')) !== v).map(([k, v]) => `(${at(k).join(',')}) は ${got.get(at(k).join(','))} (${v} のはず)`)
  if (wrong.length > 0) throw new Error(`${what}: ${reader} が違う: ${wrong.join(' / ')}`)
}

/**
 * 回路のマス (cells) に寄る。マスの点の真ん中にマウスを置き、wheel を 1 回ずつ回す。`share` を渡せば、マスの点の幅が canvas の幅の
 * share を超えるまで回し (2D。寄りの中心がマウスの所なので、回路は画面の中に残る)、`steps` を渡せば、その回数だけ回す
 * (3D。盤面の真ん中へ寄り、手前の西の端の回路が外へ寄っていくので、回数で決める)。
 * 寄った後に、全部のマスが canvas の中 (縁から `margin` px の内) に描かれていなければ止める (回路の切れた GIF を作らない)
 */
async function zoomTo(page, cells, { deltaY, share = null, steps = 30, margin = 24 }) {
  const box = await page.locator('canvas').boundingBox()
  if (box === null) throw new Error('canvas が無い')
  const points = () => Promise.all(cells.map(c => pointOf(page, c)))
  const spanOf = ps => Math.max(...ps.map(p => p.x)) - Math.min(...ps.map(p => p.x))
  const short = ps => share !== null && spanOf(ps) < box.width * share
  let ps = await points()
  await page.mouse.move(ps.reduce((n, p) => n + p.x, 0) / ps.length, ps.reduce((n, p) => n + p.y, 0) / ps.length)
  for (let i = 0; i < steps && (share === null || short(ps)); i++) {
    await page.mouse.wheel(0, deltaY)
    ps = await points()
  }
  if (short(ps)) throw new Error(`寄り切れない (幅 ${spanOf(ps).toFixed(0)} px)`)
  const out = cells.filter((_, i) => {
    const p = ps[i]
    return p.x < box.x + margin || p.x > box.x + box.width - margin || p.y < box.y + margin || p.y > box.y + box.height - margin
  })
  if (out.length > 0) throw new Error(`寄ると canvas からはみ出る: ${out.map(c => `(${c.join(',')})`).join(' ')}`)
}

/** 最初の画面 → 2D を回路の範囲に寄せる → 石を置き、向きを選んで壁付きのレバーを置く → ダスト・ランプ → 開始 (3D) → 寄る → レバーを入れて点く → 戻す → +1 tick ずつ消えるまで */
async function scenario({ page, shot, delay }) {
  const lever = [LEVER_X, 1, Z]
  const lamp = [LAMP_X, 1, Z]
  const dusts = []
  for (let x = LEVER_X + 1; x < LAMP_X; x++) dusts.push([x, 1, Z])

  await shot('最初の画面', 1000)
  // 2D を回路の範囲 (支えの石・レバー・ダスト 6・ランプ。x=3〜10) に寄せる。wheel の 1 回は寄りが 0.9 倍
  await zoomTo(page, [STONE, lever, ...dusts, lamp], { deltaY: -100, share: 0.4 })

  await page.getByTestId('tool-stone').click()
  await clickCell(page, STONE)
  await check(page, '石を置く', 'designAt', STONE, s => s === 'stone')
  await shot('石', 600)
  await page.getByTestId('tool-lever').click()
  await shot('レバー (床置き)', 700)
  for (const facing of ['north', 'east', 'south']) {
    await page.keyboard.press('r')
    const got = await page.getByTestId('btn-orientation').getAttribute('data-facing')
    if (got !== facing) throw new Error(`R で回した向き: ${got} (${facing} のはず)`)
    await shot(`向き ${facing}`, facing === LEVER_FACING ? 900 : 500)
  }
  await clickCell(page, lever)
  await check(page, 'レバーを置く', 'designAt', lever, s => s === LEVER_OFF)
  await shot('レバー', 700)
  await page.getByTestId('tool-dust').click()
  for (const pos of dusts) {
    await clickCell(page, pos)
    await check(page, 'ダストを置く', 'designAt', pos, s => s?.startsWith('redstone_wire[') === true && s?.includes('power=0') === true)
    await shot(`ダスト ${pos[0]}`, 180)
  }
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, lamp)
  await check(page, 'ランプを置く', 'designAt', lamp, s => s === 'redstone_lamp[lit=false]')
  // 線の向き: 間のダストは東西に繋がる
  for (const pos of dusts) await check(page, 'ダストの形', 'designAt', pos, s => s?.includes('east=side') === true && s?.includes('west=side') === true)
  await shot('ランプ', 1000)

  await page.getByTestId('btn-start').click()
  await page.locator('[data-mode="run"]').waitFor()
  await page.getByTestId('tick-counter').filter({ hasText: /^tick 0$/ }).waitFor()
  await check(page, '開始', 'runAt', lamp, s => s === 'redstone_lamp[lit=false]')
  await shot('開始 (3D)', 800)
  // 3D も少し寄る (wheel の deltaY -30 の 1 回で、距離が 1.5 縮む)。開始の 3D は 2D の距離を引き継ぐ (view-3d の useCamera) ので、
  // 2D をもっと寄せると 3D も近くなり、手前の西の端 (石とレバー) が外に出る (zoomTo が止める)
  await zoomTo(page, [STONE, lever, ...dusts, lamp], { deltaY: -30, steps: 1 })
  await shot('寄る (3D)', 900)

  await clickCell(page, lever)
  await check(page, 'レバーを入れる', 'runAt', lever, s => s === LEVER_OFF.replace('powered=false', 'powered=true'))
  await check(page, 'ランプが点く', 'runAt', lamp, s => s === 'redstone_lamp[lit=true]')
  await check(page, 'ランプが点く (描く側)', 'drawnAt', lamp, s => s === 'redstone_lamp[lit=true]')
  await check(page, 'レバーの隣のダスト', 'runAt', dusts[0], s => s?.includes('power=15') === true)
  await shot('レバーを入れる → ランプが点く', 1600)

  await clickCell(page, lever)
  await check(page, 'レバーを戻す', 'runAt', lever, s => s === LEVER_OFF)
  await check(page, 'レバーを戻した直後', 'runAt', lamp, s => s === 'redstone_lamp[lit=true]')
  await shot('レバーを戻す', 900)

  for (let t = 1; t <= delay; t++) {
    await page.getByTestId('btn-step').click()
    await page.getByTestId('tick-counter').filter({ hasText: new RegExp(`^tick ${t}$`) }).waitFor()
    const lit = t < delay
    await check(page, `+1 tick (${t})`, 'runAt', lamp, s => s === `redstone_lamp[lit=${lit}]`)
    await check(page, `+1 tick (${t}・描く側)`, 'drawnAt', lamp, s => s === `redstone_lamp[lit=${lit}]`)
    await shot(`+1 tick (${t})`, t === delay ? 2000 : 500)
  }
}

/**
 * 最初の画面 → 2D を回路の範囲に寄せる → 石のボタン・ダスト・ランプを置く → 開始 (3D) → 寄る → ボタンを押して点く →
 * 押されている間にもう一度押す (延びない) →
 * +1 tick ずつ、ボタンが戻るまで → ランプが消えるまで (#34)
 */
async function buttonScenario({ page, shot, delay, stay }) {
  const button = [BUTTON_X, 1, Z]
  const lamp = [BUTTON_LAMP_X, 1, Z]
  const dusts = []
  for (let x = BUTTON_X + 1; x < BUTTON_LAMP_X; x++) dusts.push([x, 1, Z])
  const pressedText = BUTTON_OFF.replace('powered=false', 'powered=true')

  await shot('最初の画面', 1000)
  // 2D を回路の範囲 (ボタン・ダスト 6・ランプ。x=5〜12) に寄せる。wheel の 1 回は寄りが 0.9 倍 (#31 の台本と同じ寄せ方)
  await zoomTo(page, [button, ...dusts, lamp], { deltaY: -100, share: 0.4 })

  await page.getByTestId('tool-button').click()
  await clickCell(page, button)
  await check(page, 'ボタンを置く', 'designAt', button, s => s === BUTTON_OFF)
  await shot('ボタン', 600)
  await page.getByTestId('tool-dust').click()
  for (const pos of dusts) {
    await clickCell(page, pos)
    await check(page, 'ダストを置く', 'designAt', pos, s => s?.startsWith('redstone_wire[') === true && s?.includes('power=0') === true)
    await shot(`ダスト ${pos[0]}`, 180)
  }
  await page.getByTestId('tool-lamp').click()
  await clickCell(page, lamp)
  await check(page, 'ランプを置く', 'designAt', lamp, s => s === 'redstone_lamp[lit=false]')
  for (const pos of dusts) await check(page, 'ダストの形', 'designAt', pos, s => s?.includes('east=side') === true && s?.includes('west=side') === true)
  await shot('ランプ', 1000)

  await page.getByTestId('btn-start').click()
  await page.locator('[data-mode="run"]').waitFor()
  await page.getByTestId('tick-counter').filter({ hasText: /^tick 0$/ }).waitFor()
  await check(page, '開始', 'runAt', lamp, s => s === 'redstone_lamp[lit=false]')
  await shot('開始 (3D)', 800)
  // 3D も寄る (wheel の deltaY -30 の 1 回で、距離が 1.5 縮む。開始の 3D は 2D の距離を引き継ぐ)
  await zoomTo(page, [button, ...dusts, lamp], { deltaY: -30, steps: 2 })
  await shot('寄る (3D)', 900)

  await clickCell(page, button)
  await check(page, 'ボタンを押す', 'runAt', button, s => s === pressedText)
  await check(page, 'ランプが点く', 'runAt', lamp, s => s === 'redstone_lamp[lit=true]')
  await check(page, 'ランプが点く (描く側)', 'drawnAt', lamp, s => s === 'redstone_lamp[lit=true]')
  await check(page, 'ボタンの隣のダスト', 'runAt', dusts[0], s => s?.includes('power=15') === true)
  await shot('ボタンを押す → ランプが点く', 1600)

  for (let t = 1; t <= stay; t++) {
    await page.getByTestId('btn-step').click()
    await page.getByTestId('tick-counter').filter({ hasText: new RegExp(`^tick ${t}$`) }).waitFor()
    if (t === PRESS_AGAIN_AT) {
      await clickCell(page, button)
      await check(page, `押されている間に押す (${t})`, 'runAt', button, s => s === pressedText)
    }
    const back = t === stay
    await check(page, `+1 tick (${t}・ボタン)`, 'runAt', button, s => s === (back ? BUTTON_OFF : pressedText))
    await check(page, `+1 tick (${t}・ダスト)`, 'runAt', dusts[0], s => s?.includes(back ? 'power=0' : 'power=15') === true)
    await check(page, `+1 tick (${t}・ランプ)`, 'drawnAt', lamp, s => s === 'redstone_lamp[lit=true]')
    const label = back ? `+1 tick (${t}) → ボタンが戻る` : t === PRESS_AGAIN_AT ? `+1 tick (${t})・もう一度押す (延びない)` : `+1 tick (${t})`
    await shot(label, back ? 1800 : t === PRESS_AGAIN_AT ? 1200 : 250)
  }
  for (let t = 1; t <= delay; t++) {
    await page.getByTestId('btn-step').click()
    await page.getByTestId('tick-counter').filter({ hasText: new RegExp(`^tick ${stay + t}$`) }).waitFor()
    const lit = t < delay
    await check(page, `+1 tick (${stay + t})`, 'runAt', lamp, s => s === `redstone_lamp[lit=${lit}]`)
    await check(page, `+1 tick (${stay + t}・描く側)`, 'drawnAt', lamp, s => s === `redstone_lamp[lit=${lit}]`)
    await shot(`+1 tick (${stay + t})`, t === delay ? 2000 : 500)
  }
}

/**
 * 最初の画面 → 2D を回路の範囲に寄せる → レバー・ダスト → リピーター (棚の向きを R で一回り → 東向きに置く → 同じ道具で押して遅延 2) →
 * ダスト 3 → 開始 (3D) → 寄る → レバーを入れる → +1 tick ずつ、先のダストが 15 になるまで → リピーターを押して遅延を 3 → 4 → 1 →
 * レバーを切る → +1 tick ずつ、先のダストが 0 になるまで (#36)
 */
async function repeaterScenario({ page, shot, on, off }) {
  const lever = [REPEATER_LEVER_X, 1, Z]
  const repeater = [REPEATER_X, 1, Z]
  const before = [REPEATER_LEVER_X + 1, 1, Z]
  const dusts = []
  for (let x = REPEATER_X + 1; x <= REPEATER_END_X; x++) dusts.push([x, 1, Z])
  const circuit = [lever, before, repeater, ...dusts]
  const isDust = power => s => s?.startsWith('redstone_wire[') === true && s.includes(`power=${power},`)
  const placeDust = async pos => {
    await clickCell(page, pos)
    await check(page, 'ダストを置く', 'designAt', pos, isDust(0))
    await shot(`ダスト ${pos[0]}`, 250)
  }
  const orientation = page.getByTestId('btn-orientation')

  await shot('最初の画面', 1000)
  await zoomTo(page, circuit, { deltaY: -100, share: 0.4 })
  await page.getByTestId('tool-lever').click()
  await clickCell(page, lever)
  await check(page, 'レバーを置く', 'designAt', lever, s => s === FLOOR_LEVER_OFF)
  await shot('レバー', 500)
  await page.getByTestId('tool-dust').click()
  await placeDust(before)

  await page.getByTestId('tool-repeater').click()
  await shot('リピーター (東向き)', 900)
  for (const [facing, text] of REPEATER_TURNS) {
    await page.keyboard.press('r')
    const got = [await orientation.getAttribute('data-facing'), await orientation.textContent()]
    if (got[0] !== facing || got[1] !== `向き (R): ${text}`) throw new Error(`R で回した向き: ${got.join(' ')} (${facing} ${text} のはず)`)
    await shot(`向き ${text}`, 450)
  }
  await clickCell(page, repeater)
  await check(page, 'リピーターを置く', 'designAt', repeater, s => s === repeaterState(1, false))
  await shot('リピーター (遅延 1)', 1000)
  await clickCell(page, repeater)
  await check(page, '同じ道具でもう一度押す', 'designAt', repeater, s => s === repeaterState(2, false))
  await shot('もう一度押す → 遅延 2', 1400)
  await page.getByTestId('tool-dust').click()
  for (const pos of dusts) await placeDust(pos)
  await shot('回路ができた', 800)

  await page.getByTestId('btn-start').click()
  await page.locator('[data-mode="run"]').waitFor()
  await page.getByTestId('tick-counter').filter({ hasText: /^tick 0$/ }).waitFor()
  await check(page, '開始', 'runAt', repeater, s => s === repeaterState(2, false))
  await shot('開始 (3D)', 800)
  // 3D も寄る (開始の 3D は 2D の距離を引き継ぐ。wheel の deltaY -30 の 1 回で、距離が 1.5 縮む)
  await zoomTo(page, circuit, { deltaY: -30, steps: 2 })
  await shot('寄る (3D)', 900)

  let tick = 0
  const step = async () => {
    tick++
    await page.getByTestId('btn-step').click()
    await page.getByTestId('tick-counter').filter({ hasText: new RegExp(`^tick ${tick}$`) }).waitFor()
  }
  await clickCell(page, lever)
  await check(page, 'レバーを入れる', 'runAt', before, isDust(15))
  await shot('レバーを入れる', 1200)
  for (let t = 1; t <= on; t++) {
    await step()
    const lit = t === on
    await check(page, `+1 tick (${t})`, 'runAt', dusts[0], isDust(lit ? 15 : 0))
    await check(page, `+1 tick (${t}・描く側)`, 'drawnAt', repeater, s => s === repeaterState(2, lit))
    await shot(`+1 tick (${t})${lit ? ' → 先のダストが 15' : ''}`, lit ? 1800 : 600)
  }
  for (const delay of [3, 4, 1]) {
    await clickCell(page, repeater)
    await check(page, `リピーターを押す (遅延 ${delay})`, 'runAt', repeater, s => s === repeaterState(delay, true))
    await check(page, `リピーターを押す (遅延 ${delay}・描く側)`, 'drawnAt', repeater, s => s === repeaterState(delay, true))
    await shot(`3D でリピーターを押す → 遅延 ${delay}`, 1000)
  }
  await clickCell(page, lever)
  await check(page, 'レバーを切る', 'runAt', before, isDust(0))
  await shot('レバーを切る', 900)
  for (let t = 1; t <= off; t++) {
    await step()
    const dark = t === off
    await check(page, `+1 tick (${tick})`, 'runAt', dusts[0], isDust(dark ? 0 : 15))
    await shot(`+1 tick (${tick})${dark ? ' → 先のダストが 0' : ''}`, dark ? 2000 : 600)
  }
}

/**
 * 最初の画面 → 2D を 2 つの回路の範囲に寄せる → レッドストーンブロック → ダスト 3 → ランプ (置いた所で点く) → 輪を hand-repeater-ring の
 * 入力どおりに組む (リピーターは棚の向きを R で選び、同じ道具で押して遅延 2。レッドストーンブロックを置いてダストを足し、右クリックで消す) →
 * 開始 (3D。寄らない) → +1 tick ずつ、輪が 2 周するまで (#71)
 */
async function redstoneBlockScenario({ page, shot, first, period, ticks }) {
  const stat = readFixture('redstone-block-static')
  const ring = readFixture('hand-repeater-ring')
  const move = (pos, shift) => pos.map((n, i) => n + shift[i])
  const statCells = stat.blocks.filter(b => b.pos[1] === 1).map(b => ({ pos: move(b.pos, STATIC_SHIFT), block: b.block }))
  const ringCells = [...new Set(ring.inputs.map(i => i.pos.join(',')))].map(k => move(k.split(',').map(Number), RING_SHIFT))
  const statWant = boardAt(stat, 0)
  // 輪の region (7 × 7) は、空けた行で redstone-block-static の列に重なる。重なるマスは redstone-block-static の側で比べる
  const statKeys = new Set(statCells.map(c => c.pos.join(',')))
  const ringAt = t => new Map([...boardAt(ring, t)].filter(([k]) => !statKeys.has(move(k.split(',').map(Number), RING_SHIFT).join(','))))
  const nameOf = block => block.split('[')[0]
  const TOOL = { redstone_block: 'redstone_block', redstone_wire: 'dust', redstone_lamp: 'lamp', repeater: 'repeater' }
  const LABEL = { redstone_block: 'レッドストーンブロック', redstone_wire: 'ダスト', redstone_lamp: 'ランプ', repeater: 'リピーター' }
  const orientation = page.getByTestId('btn-orientation')
  const chooseFacing = async facing => {
    for (let n = 0; n < 5 && (await orientation.getAttribute('data-facing')) !== facing; n++) await page.keyboard.press('r')
    if ((await orientation.getAttribute('data-facing')) !== facing) throw new Error(`リピーターの向き ${facing} を選べない`)
  }

  await shot('最初の画面', 1000)
  await zoomTo(page, [...statCells.map(c => c.pos), ...ringCells], { deltaY: -100, share: 0.4 })

  // 1. レッドストーンブロック → ダスト 3 → ランプ (x の小さい順。fixture redstone-block-static の盤面)。置いた所で点く
  for (const { pos, block } of [...statCells].sort((p, q) => p.pos[0] - q.pos[0])) {
    await page.getByTestId(`tool-${TOOL[nameOf(block)]}`).click()
    await clickCell(page, pos)
    const lit = nameOf(block) === 'redstone_wire' ? `${LABEL.redstone_wire} (強さ ${/power=(\d+)/.exec(block)[1]})` : nameOf(block) === 'redstone_lamp' ? 'ランプ (点く)' : LABEL[nameOf(block)]
    await check(page, `${LABEL[nameOf(block)]}を置く`, 'designAt', pos, s => s === block)
    await shot(lit, nameOf(block) === 'redstone_lamp' ? 1600 : 600)
  }
  await checkBoard(page, 'redstone-block-static', 'designAt', statWant, STATIC_SHIFT)

  // 2. 輪を hand-repeater-ring の入力どおりに組む (記録の block は、道具と向きを引くのにだけ使う)
  for (const i of ring.inputs) {
    const pos = move(i.pos, RING_SHIFT)
    if (i.action === 'place') {
      const name = nameOf(i.block)
      await page.getByTestId(`tool-${TOOL[name]}`).click()
      if (name === 'repeater') await chooseFacing(/facing=(\w+)/.exec(i.block)[1])
      await clickCell(page, pos)
      await check(page, `${LABEL[name]}を置く`, 'designAt', pos, s => s !== null && nameOf(s) === name)
      await shot(name === 'redstone_block' ? 'レッドストーンブロックを置く' : LABEL[name], name === 'redstone_block' ? 1200 : 400)
    } else if (i.action === 'use') {
      const here = await read(page, 'designAt', pos)
      if (here === null || nameOf(here) !== 'repeater') throw new Error(`use はリピーターだけ: (${pos.join(',')}) は ${here}`)
      await page.getByTestId('tool-repeater').click()
      await chooseFacing(/facing=(\w+)/.exec(here)[1])
      await clickCell(page, pos)
      await check(page, '同じ道具でもう一度押す', 'designAt', pos, s => s !== here && s?.includes('delay=2,') === true)
      await shot('同じ道具で押す → 遅延 2', 700)
    } else if (i.action === 'break') {
      await clickCell(page, pos, 'right')
      await check(page, '右クリックで消す', 'designAt', pos, s => s === null)
      const status = await page.getByTestId('status-message').textContent()
      if (!/予約 \d+ 件は、開始の後に動く/.test(status ?? '')) throw new Error(`状態の行に予約の数が出ない: ${status}`)
      await shot('レッドストーンブロックを消す → リピーターは点かず、予約が残る', 2600)
    } else {
      throw new Error(`入れられない入力: ${i.action}`)
    }
  }
  await checkBoard(page, 'hand-repeater-ring の tick 0', 'designAt', ringAt(0), RING_SHIFT)

  // 3. 開始 → 3D → +1 tick ずつ、輪が 2 周するまで。毎 tick、輪の region を expect と比べる
  await page.getByTestId('btn-start').click()
  await page.locator('[data-mode="run"]').waitFor()
  await page.getByTestId('tick-counter').filter({ hasText: /^tick 0$/ }).waitFor()
  await checkBoard(page, '開始', 'runAt', statWant, STATIC_SHIFT)
  await checkBoard(page, '開始', 'runAt', ringAt(0), RING_SHIFT)
  // 3D は寄らない (2 つの回路が 2D の寄りを引き継いだ距離で収まり、寄るとレッドストーンブロックが画面の端で切れる)。収まっていることだけ見る
  await zoomTo(page, [...statCells.map(c => c.pos), ...ringCells], { deltaY: -30, steps: 0 })
  await shot('開始 (3D)', 1200)
  const repeaters = ring.inputs.filter(i => i.action === 'place' && nameOf(i.block) === 'repeater').map(i => move(i.pos, RING_SHIFT))
  for (let t = 1; t <= ticks; t++) {
    await page.getByTestId('btn-step').click()
    await page.getByTestId('tick-counter').filter({ hasText: new RegExp(`^tick ${t}$`) }).waitFor()
    const want = ringAt(t)
    await checkBoard(page, `+1 tick (${t})`, 'runAt', want, RING_SHIFT)
    for (const pos of repeaters) {
      const k = pos.map((n, j) => n - RING_SHIFT[j]).join(',')
      await check(page, `+1 tick (${t}・描く側)`, 'drawnAt', pos, s => s === want.get(k))
    }
    const changed = ring.expect.some(e => e.tick === t)
    const lap = t >= first && (t - first) % period === 0 ? ` (${(t - first) / period + 1} 周目の始め)` : ''
    await shot(`+1 tick (${t})${lap}`, changed ? 900 : 300)
  }
  await checkBoard(page, `tick ${ticks}`, 'runAt', statWant, STATIC_SHIFT)
}

/**
 * 台本の一覧 (`--scenario` の名前 → 待つ tick の数を作る関数・撮る関数・撮り終わりの報告)。
 * 待つ tick の数は fixture から作り、選んだ台本が使う fixture だけを読む (delay はランプが消えるまで・stay はボタンが戻るまで・
 * on はリピーターの先が点くまで・off は消えるまで)。
 * 撮る関数は `{ page, shot }` と、その台本の待つ tick の数を受ける
 */
const SCENARIOS = {
  'lamp-off-delay': {
    timing: () => ({ delay: lampOffDelay() }),
    run: scenario,
    done: ({ delay }) => `ランプは ${delay} tick 後に消えた`,
  },
  'stone-button': {
    timing: () => ({ delay: lampOffDelay(), stay: buttonStay() }),
    run: buttonScenario,
    done: ({ delay, stay }) => `ボタンは ${stay} tick 後に戻り、ランプはその ${delay} tick 後に消えた`,
  },
  repeater: {
    timing: () => ({ on: repeaterDelay(2).on, off: repeaterDelay(1).off }),
    run: repeaterScenario,
    done: ({ on, off }) => `先のダストは、遅延 2 で ${on} tick 後に 15、遅延 1 で ${off} tick 後に 0 になった`,
  },
  'redstone-block': {
    timing: ringTiming,
    run: redstoneBlockScenario,
    done: ({ first, period, ticks }) => `輪は ${first} tick 目に動き出し、${period} tick で 1 周して、${ticks} tick で 2 周した`,
  },
}

async function main() {
  const opts = parseArgs(process.argv)
  const outPath = opts.out ? resolve(REPO_ROOT, opts.out) : join(REPO_ROOT, '.github', 'pr-assets', branchName(), 'app-flow.gif')
  const plan = SCENARIOS[opts.scenario]
  const timing = plan.timing()

  if (opts.build) {
    console.log('[demo-gif] npm run build:web ...')
    execSync('npm run build:web', { cwd: REPO_ROOT, stdio: 'inherit' })
  } else if (!existsSync(join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html'))) {
    // vite preview は dist が無くても立ち、404 で答える (撮る所まで進んでから、準備を待って止まる)
    throw new Error('--no-build だが apps/web/dist/index.html が無い。先に npm run build:web を回す')
  }
  // 前からそのポートで答えるサーバがあれば止める (自分の preview は strictPort で黙って終わり、別の束を撮ってしまう)
  const url = `http://127.0.0.1:${opts.port}/`
  if (await answers(url)) throw new Error(`ポート ${opts.port} は使われている (別のサーバの束を撮らない)。止めるか、--port で別のポートを渡す`)
  console.log(`[demo-gif] vite preview (:${opts.port}) ...`)
  const preview = startPreview(opts.port)
  const { baseUrl, shutdown } = preview
  let browser
  try {
    await waitForServer(baseUrl, preview)
    browser = await launchBrowser()
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, reducedMotion: 'reduce' })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))

    await page.goto(baseUrl, { waitUntil: 'load' })
    await page.locator('[data-engine-state="ready"]').waitFor({ timeout: 30_000 })
    await page.locator('[data-viewer-status="ready"]').waitFor({ timeout: 60_000 })
    // 描く側の取り出し (blockstates・models・テクスチャ) が終わってから撮る
    await page.waitForLoadState('networkidle')
    const assets = await page.locator('[data-viewer-status]').getAttribute('data-viewer-assets')
    if (assets !== 'full') {
      throw new Error(`テクスチャが取れていない (data-viewer-assets=${assets})。テクスチャの取れる手元で撮る`)
    }

    /** @type {{ png: Buffer, ms: number, label: string }[]} */
    const frames = []
    const shot = async (label, ms) => {
      await twoFrames(page)
      frames.push({ png: await page.screenshot({ type: 'png' }), ms, label })
    }
    await plan.run({ page, shot, ...timing })
    if (errors.length > 0) throw new Error(`ページの誤り: ${errors.join(' / ')}`)

    if (opts.frames) {
      const dir = resolve(opts.frames)
      mkdirSync(dir, { recursive: true })
      frames.forEach((f, i) => writeFileSync(join(dir, `${String(i).padStart(2, '0')}.png`), f.png))
    }
    const bytes = encodeGif(frames.map(f => PNG.sync.read(f.png)), frames.map(f => f.ms))
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, bytes)
    const seconds = (frames.reduce((n, f) => n + f.ms, 0) / 1000).toFixed(1)
    console.log(`[demo-gif] ${outPath} (${opts.scenario}・${WIDTH}x${HEIGHT}・${frames.length} コマ・${seconds} 秒・${bytes.length} バイト・${plan.done(timing)})`)
  } finally {
    if (browser) await browser.close()
    shutdown()
  }
}

main().catch(e => {
  console.error('[demo-gif] 止めた:', e.message)
  process.exitCode = 1
})
