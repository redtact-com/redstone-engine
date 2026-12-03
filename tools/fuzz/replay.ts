/**
 * 26.3 との突き合わせの束を流して数える (docs/random-circuits.md の「束の流し方」)。手元だけで回す (CI では回さない)。
 *
 * ```text
 * node --experimental-strip-types tools/fuzz/replay.ts <束のフォルダ> [--rse <rse>] [--seed <16 進> --count <型ごとの本数>]
 *     [--to-def <写す道具の命令> --sim <redstone-sim のフォルダ> --lock <flock の道筋> [--batch <本数>]] [--skip-wasm]
 * ```
 *
 * 1. `--seed` があれば、`rse gen` で rest・start・live を `--count` 本ずつ `<束>/P` に出す (無ければ P はもうある物)
 * 2. `--to-def` と `--sim` があれば、写す道具で P を `<束>/defs` に写し、`--batch` 本ずつ redstone-sim の
 *    `tools/gt-oracle/run.sh --dir` で撮って、F を `<束>/F` に集める。`flock <lock>` で包む。EULA の印 (GT_ORACLE_ACCEPT_EULA) は
 *    呼ぶ人の環境から渡す (この台本は書かない)。撮れなかった本の理由の行は、run の出力から拾う ([`reasonsFrom`])。
 *    撮る時は、redstone-sim の work に `<束の名前>-<k>-<時刻>` のフォルダを毎回新しく作る (前の定義を撮らない)
 * 3. `rse gen check <束>/P <束>/F` ((イ) と合計の行)
 * 4. (ア) native は `rse fixture <束>/F/*.json`、wasm は packages/engine-js/test/replay.test.ts。2 つの全文を 1 本ずつ比べる
 * 5. 数を `<束>/report/summary.md` に書く (予約の密度・型ごとの数・混ぜた手・写す道具のファイルの名前と sha256)
 *
 * P と F は同じ束に置いて対で持ち、出し直さない (docs/random-circuits.md)。ほかの台本を import しない (共通の処理は子のプロセスで呼ぶ)。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const ROOT = resolve(dirname(import.meta.filename), '..', '..')
const KINDS = ['rest', 'start', 'live']

interface Options {
  bundle: string
  rse: string
  seed?: string
  count?: number
  toDef?: string[]
  sim?: string
  lock?: string
  batch: number
  skipWasm: boolean
}

function parseArgs(argv: string[]): Options {
  const [bundle, ...rest] = argv
  if (bundle === undefined || bundle.startsWith('--')) usage()
  const o: Options = { bundle: resolve(bundle), rse: join(ROOT, 'target', 'release', 'rse'), batch: 2500, skipWasm: false }
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]
    const value = (): string => {
      const v = rest[++i]
      if (v === undefined) usage()
      return v
    }
    if (key === '--rse') o.rse = resolve(value())
    else if (key === '--seed') o.seed = value()
    else if (key === '--count') o.count = Number(value())
    else if (key === '--to-def') o.toDef = value().split(/\s+/).filter(x => x !== '')
    else if (key === '--sim') o.sim = resolve(value())
    else if (key === '--lock') o.lock = value()
    else if (key === '--batch') o.batch = Number(value())
    else if (key === '--skip-wasm') o.skipWasm = true
    else usage()
  }
  return o
}

function usage(): never {
  console.error(
    '使い方: replay.ts <束のフォルダ> [--rse <rse>] [--seed <16 進> --count <本数>] ' +
      '[--to-def <写す道具> --sim <redstone-sim> --lock <flock の道筋> [--batch <本数>]] [--skip-wasm]',
  )
  process.exit(2)
}

/** 子のプロセスを回す。標準出力と標準エラーと終了コードを返す */
function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, encoding: 'utf-8', maxBuffer: 1 << 30 })
  if (r.error) throw r.error
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status ?? 1 }
}

function jsonNames(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')).sort() : []
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** 写す道具の行: ファイルの名前と sha256 だけ (手元の道筋を書かない)。読めなければそう書いて続ける */
function toolLine(path: string): string {
  try {
    return `${basename(path)} (sha256 ${sha256(path).slice(0, 16)})`
  } catch {
    return `${basename(path)} (sha256 読めない)`
  }
}

/** 1. gen */
function generate(o: Options, P: string): void {
  for (const kind of KINDS) {
    const r = run(o.rse, ['gen', kind, o.seed!, String(o.count), P])
    process.stdout.write(r.out)
    if (r.code !== 0) throw new Error(`rse gen ${kind}: ${r.err}`)
  }
}

/** 2. 写す道具 → オラクル。撮れなかった本の理由 (名前 → 行) を返す */
function capture(o: Options, P: string, defs: string, F: string, logs: string): Map<string, string[]> {
  const [cmd, ...args] = o.toDef!
  const conv = run(cmd, [...args, P, defs])
  writeFileSync(join(logs, 'to-def.log'), conv.out + conv.err)
  if (conv.code === 2) throw new Error(`写す道具の引数の誤り: ${conv.err}`)
  const reasons = new Map<string, string[]>()
  for (const [name, lines] of reasonsFrom(conv.err, jsonNames(P).map(n => n.slice(0, -5)))) {
    reasons.set(name, lines.map(l => `写す道具: ${l}`))
  }
  const names = jsonNames(defs)
  const work = join(o.sim!, 'tools', 'gt-oracle', 'work')
  mkdirSync(F, { recursive: true })
  for (let k = 0; k * o.batch < names.length; k++) {
    // 毎回新しいフォルダ (同じ束の名前で流し直しても、前の定義を撮らない)
    const part = `${basename(o.bundle)}-${k}-${Date.now()}`
    const dir = join(work, part)
    mkdirSync(dir, { recursive: true })
    for (const n of names.slice(k * o.batch, (k + 1) * o.batch)) copyFileSync(join(defs, n), join(dir, n))
    const r = run('flock', [o.lock!, 'tools/gt-oracle/run.sh', '--dir', `tools/gt-oracle/work/${part}`], { cwd: o.sim })
    const text = r.out + r.err
    writeFileSync(join(logs, `oracle-${k}.log`), text)
    const m = /work\/runs\/([0-9-]+)-\*/.exec(text)
    if (m === null) throw new Error(`run の場所が出力に無い (束 ${k}・終了コード ${r.code})`)
    const runs = join(work, 'runs')
    const runDir = readdirSync(runs).find(d => d.startsWith(`${m[1]}-`) && existsSync(join(runs, d, 'fixtures')))
    if (runDir === undefined) throw new Error(`run の fixtures が無い: ${m[1]}`)
    writeFileSync(join(logs, `oracle-${k}.run`), `${runDir}\n`)
    for (const n of jsonNames(join(runs, runDir, 'fixtures'))) copyFileSync(join(runs, runDir, 'fixtures', n), join(F, n))
    const batch = names.slice(k * o.batch, (k + 1) * o.batch).map(n => n.slice(0, -5))
    for (const [name, lines] of reasonsFrom(text, batch)) reasons.set(name, [...(reasons.get(name) ?? []), ...lines])
  }
  return reasons
}

/**
 * 写す道具と run (to-fixture) の出力から、撮れなかった本の理由を拾う。語では選ばない:
 * 「<名前>: 」で始まる行 (「fixture を書いた」の行を除く) と、それに続く 2 字下げの行を、その名前の理由にまとめる。
 * 名前を途中に含む行 (「結果の name が … と違う」) も、その名前の理由にする
 */
export function reasonsFrom(text: string, names: string[]): Map<string, string[]> {
  const known = new Set(names)
  const out = new Map<string, string[]>()
  let current: string | undefined
  const add = (name: string, line: string) => out.set(name, [...(out.get(name) ?? []), line])
  for (const line of text.split('\n')) {
    if (line.startsWith('  ') && current !== undefined) {
      add(current, line.trim())
      continue
    }
    current = undefined
    const at = line.indexOf(': ')
    const head = at < 0 ? '' : line.slice(0, at)
    if (known.has(head)) {
      if (!line.slice(at + 2).startsWith('fixture を書いた')) {
        current = head
        add(head, line.slice(at + 2))
      }
      continue
    }
    // compare の見出し (「### <名前>」) は理由でない
    if (line.startsWith('#')) continue
    const inside = [...line.matchAll(/[a-z]+-[0-9a-z]+-[0-9a-z-]+/g)].map(m => m[0]).filter(n => known.has(n))
    for (const name of new Set(inside)) {
      current = name
      add(name, line.trim())
    }
  }
  return out
}

/** native の `rse fixture` と wasm の replay の試験の全文を、名前ごとに分ける (断りの文の道筋は名前に直す) */
export function byName(text: string): Map<string, string> {
  const out = new Map<string, string>()
  let current: string | undefined
  for (const line of text.split('\n')) {
    if (line === '') continue
    if (line.startsWith('  ') && current !== undefined) {
      out.set(current, `${out.get(current)}\n${line}`)
      continue
    }
    const at = line.indexOf(': ')
    let name = at < 0 ? line : line.slice(0, at)
    if (name.endsWith('.json')) name = basename(name, '.json')
    current = name
    out.set(name, `${name}${at < 0 ? '' : line.slice(at)}`)
  }
  return out
}

/** 4. (ア) の native と wasm */
function nativeAndWasm(o: Options, F: string, report: string): { native: Map<string, string>; wasm?: Map<string, string> } {
  const files = jsonNames(F)
  let text = ''
  for (let i = 0; i < files.length; i += 500) {
    const r = run(o.rse, ['fixture', ...files.slice(i, i + 500).map(n => join(F, n))])
    text += r.out + r.err
  }
  writeFileSync(join(report, 'native.txt'), text)
  const native = byName(text)
  if (o.skipWasm) return { native }
  const build = run('npm', ['run', 'build:engine'], { cwd: ROOT })
  if (build.code !== 0) throw new Error(`build:engine: ${build.err}`)
  const out = join(report, 'wasm.txt')
  const env = { ...process.env, RSE_REPLAY_DIR: F, RSE_REPLAY_OUT: out }
  const r = run('npx', ['vitest', 'run', 'packages/engine-js/test/replay.test.ts'], { cwd: ROOT, env })
  writeFileSync(join(report, 'wasm.log'), r.out + r.err)
  if (r.code !== 0 || !existsSync(out)) throw new Error('wasm の replay の試験が落ちた (report/wasm.log)')
  return { native, wasm: byName(readFileSync(out, 'utf-8')) }
}

interface QueueEntry {
  pos: number[]
}
interface FixtureJson {
  name: string
  queue?: { tick: number; entries: QueueEntry[] }[]
  orderTotal?: number
}

/** 5. 予約の密度 (F から) */
export function density(F: string) {
  let n = 0
  let total = 0
  let empty = 0
  let twoChunks = 0
  for (const name of jsonNames(F)) {
    const f: FixtureJson = JSON.parse(readFileSync(join(F, name), 'utf-8'))
    n++
    total += f.orderTotal ?? 0
    const queue = f.queue ?? []
    if (queue.every(q => q.entries.length === 0)) empty++
    const chunk = (e: QueueEntry) => `${Math.floor(e.pos[0] / 16)},${Math.floor(e.pos[2] / 16)}`
    if (queue.some(q => new Set(q.entries.map(chunk)).size >= 2)) twoChunks++
  }
  return { n, orderTotalMean: n === 0 ? 0 : total / n, empty, twoChunks }
}

function main(): void {
  const o = parseArgs(process.argv.slice(2))
  const P = join(o.bundle, 'P')
  const defs = join(o.bundle, 'defs')
  const F = join(o.bundle, 'F')
  const logs = join(o.bundle, 'logs')
  const report = join(o.bundle, 'report')
  for (const d of [P, defs, F, logs, report]) mkdirSync(d, { recursive: true })
  if (o.seed !== undefined) generate(o, P)
  let reasons = new Map<string, string[]>()
  if (o.toDef !== undefined && o.sim !== undefined) {
    if (o.lock === undefined) usage()
    reasons = capture(o, P, defs, F, logs)
  }
  // 3. (イ) と合計
  const check = run(o.rse, ['gen', 'check', P, F])
  const lines = check.out.split('\n').map(line => {
    const m = /^(\S+): 撮れなかった/.exec(line)
    return m !== null && reasons.has(m[1]) ? `${line}: ${reasons.get(m[1])!.join(' / ')}` : line
  })
  writeFileSync(join(report, 'check.txt'), lines.join('\n'))
  // 4. (ア)
  const { native, wasm } = nativeAndWasm(o, F, report)
  const differ = wasm === undefined ? undefined : [...native.keys()].filter(k => native.get(k) !== wasm.get(k))
  const nativeSame = [...native.values()].filter(v => / 一致 \(/.test(v)).length
  // 5. 数
  const byKind = new Map<string, { n: number; same: number }>()
  for (const line of lines) {
    const m = /^(rest|start|live)-\S+: (一致|合わない|撮れなかった|読めない|対でない)/.exec(line)
    if (m === null) continue
    const k = byKind.get(m[1]) ?? { n: 0, same: 0 }
    k.n++
    if (m[2] === '一致') k.same++
    byKind.set(m[1], k)
  }
  const d = density(F)
  const tally = lines.find(l => l.startsWith('合計: ')) ?? '合計: (無い)'
  const mix = lines.find(l => l.startsWith('混ぜた手: ')) ?? '混ぜた手: (無い)'
  const md = [
    `# 束 ${basename(o.bundle)}`,
    '',
    `- rse gen check: ${tally}`,
    `- ${mix}`,
    `- (ア) native: F ${native.size} 本のうち一致 ${nativeSame}`,
    differ === undefined ? '- (ア) wasm: 回していない' : `- (ア) wasm: native と全文が違う本 ${differ.length}${differ.length > 0 ? ` (${differ.slice(0, 5).join(', ')} …)` : ''}`,
    `- 予約の密度: orderTotal の平均 ${d.orderTotalMean.toFixed(2)}・予約が 1 件も無い本 ${d.empty} / ${d.n}・同じ tick に 2 チャンクの予約がある本 ${d.twoChunks}`,
    `- 型ごと (一致 / 本): ${KINDS.map(k => `${k} ${byKind.get(k)?.same ?? 0} / ${byKind.get(k)?.n ?? 0}`).join('・')}`,
    o.toDef === undefined ? '' : `- 写す道具: ${toolLine(o.toDef[o.toDef.length - 1])}`,
    '',
  ].join('\n')
  writeFileSync(join(report, 'summary.md'), md)
  process.stdout.write(md)
  const ok = check.code === 0 && (differ === undefined || differ.length === 0)
  process.exit(ok ? 0 : 1)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) main()
