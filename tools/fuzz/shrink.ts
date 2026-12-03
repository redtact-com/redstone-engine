/**
 * 26.3 と食い違った 1 本を縮める (docs/random-circuits.md の「縮め方」)。手元だけで回す (CI では回さない)。
 *
 * ```text
 * node --experimental-strip-types tools/fuzz/shrink.ts <束のフォルダ> <名前> --out <書き出す先> [--rse <rse>]
 *     --to-def <写す道具の命令> --sim <redstone-sim のフォルダ> --lock <flock の道筋> [--rounds 20]
 * ```
 *
 * 1. **P を切る (オラクル無し)**。`rse gen check` の行から、最初に食い違った tick t* を求め、手順の t* より後の手を落とし、
 *    ticks を t* にする ([`firstStage`])。F は切らない (F の orderTotal は全 tick で使った番号の数なので、切ると正しいエンジンでも
 *    合わなくなる)。合わない所に tick が無い本 (番号の合計か基準だけ) は、切らずに 2 段目へ進む
 * 2. **オラクルで縮める** ([`shrinkLoop`])。手を 1 つずつ・半分ずつ・前の回で落とせた手をまとめて落とした候補と、rest なら
 *    初めの盤面のブロックを落とした候補を、まとめて 1 回の `run.sh --dir` で撮る (1 回目は、切った P そのものも撮り直す)。
 *    同じ種類の食い違い ([`signature`]) が残る中で最も小さい物を次の基にする。落とせる物が無くなるか、`--rounds` 回で止める
 * 3. 行き先を shrink.md に出す ((ア) で割れた物は redstone-sim の「埋める出し方」へ、(イ) だけで割れた物はエンジンの単体試験へ)。
 *    F に無い手 (26.3 が断った place) を落とした撮り直しは、手で行う
 *
 * 出す物: `<out>/P.json`・`<out>/F.json`・`<out>/shrink.md` (種類・断られた手を含むか・回数・止まった訳)。
 * 撮れなかった本 (F が無い) は縮められない (終了コード 1)。写す道具の引数の誤り・run の場所や fixtures が無い時は、
 * オラクルの終了コードと出力の末尾を付けて止まる (撮るたびに変わる疑いと取り違えない)。
 * ほかの台本を import しない (共通の処理は子のプロセスで呼ぶ)。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(dirname(import.meta.filename), '..', '..')

export interface Input {
  tick: number
  pos: number[]
  action: string
  block?: string
}
export interface Plan {
  name: string
  description: string
  ticks: number
  region: { from: number[]; to: number[] }
  blocks: { pos: number[]; block: string }[]
  inputs: Input[]
}

/** 撮って、同じ種類の食い違いが残った候補 */
export interface Found {
  plan: Plan
  f: string
  lines: string[]
}

/** 候補を撮って、同じ種類の食い違いが残る物を返す判定 */
export type Judge = (plans: Plan[]) => Found[]

/** `rse gen check` の 1 本分の行から、最初に食い違った tick。番号の合計か基準だけの食い違いなら undefined */
export function firstTick(lines: string[]): number | undefined {
  const ticks: number[] = []
  for (const line of lines) {
    for (const m of line.matchAll(/tick (\d+)/g)) ticks.push(Number(m[1]))
  }
  return ticks.length === 0 ? undefined : Math.min(...ticks)
}

/** 1 行から、食い違った素子の名前を取る。行の形ごとに取る所が違う */
export function elementOf(line: string): string | undefined {
  // 予約の行: 「tick 33 の予約 (13, 1, 10) redstone_lamp: 期待 残り 4・…」
  const queue = /の予約 \(-?\d+, -?\d+, -?\d+\) ([a-z_]+):/.exec(line)
  if (queue !== null) return queue[1]
  // (イ) の手の並びの行: 記録の側の手 (place の素子・use・break・なし)
  if (line.includes('置けた手の並び')) {
    const recorded = line.split('/ 記録 ')[1] ?? ''
    const place = /place ([a-z_]+)/.exec(recorded)
    if (place !== null) return place[1]
    const other = /\) (use|break)/.exec(recorded)
    if (other !== null) return other[1]
    return recorded.startsWith('なし') ? 'なし' : undefined
  }
  // 盤面と (ア) のマス・place の行: 「期待 X / 実際 Y」か「記録 X / 手順 Y」
  return /(?:期待|記録) ([a-z_]+)/.exec(line)?.[1]
}

/** 食い違いの種類: (ア)・(イ)・両方と、最初の食い違いの素子と、番号の合計か基準だけか */
export function signature(lines: string[]): string {
  const head = lines[0] ?? ''
  const which = /合わない (\S+)$/.exec(head)?.[1] ?? head.replace(/^\S+: /, '')
  const cell = lines
    .flatMap(l => l.split('\n'))
    .map(elementOf)
    .find(x => x !== undefined)
  const totals = firstTick(lines) === undefined && lines.some(l => /番号の(合計|基準)/.test(l))
  return `${which}|${cell ?? '-'}|${totals ? '番号だけ' : '盤面か列'}`
}

/** 手順と ticks を t で切る (F は切らない) */
export function cutPlan(plan: Plan, t: number): Plan {
  return { ...plan, ticks: t, inputs: plan.inputs.filter(i => i.tick <= t) }
}

/** 1 段目: tick のある食い違いは t* で切り、番号の合計か基準だけの食い違いは切らずに返す */
export function firstStage(plan: Plan, lines: string[]): { plan: Plan; cut: number | undefined } {
  const t = firstTick(lines)
  return t === undefined ? { plan, cut: undefined } : { plan: cutPlan(plan, t), cut: t }
}

/** 2 段目の候補 (決まった順)。`removable` は前の回で落とせた手の、この基での添字 */
export function candidates(plan: Plan, removable: number[], rest: boolean): { label: string; plan: Plan }[] {
  const n = plan.inputs.length
  const drop = (keep: (i: number) => boolean) => plan.inputs.filter((_, i) => keep(i))
  const out: { label: string; plan: Plan }[] = []
  if (removable.length > 1) out.push({ label: `前の回で落とせた ${removable.length} 手`, plan: { ...plan, inputs: drop(i => !removable.includes(i)) } })
  if (n >= 2) {
    const half = Math.floor(n / 2)
    out.push({ label: '前半を落とす', plan: { ...plan, inputs: drop(i => i >= half) } })
    out.push({ label: '後半を落とす', plan: { ...plan, inputs: drop(i => i < half) } })
  }
  for (let i = 0; i < n; i++) out.push({ label: `手 ${i} を落とす`, plan: { ...plan, inputs: drop(j => j !== i) } })
  if (rest) {
    plan.blocks.forEach((b, i) => {
      if (b.pos[1] >= 1) out.push({ label: `盤面 ${i} を落とす`, plan: { ...plan, blocks: plan.blocks.filter((_, j) => j !== i) } })
    })
  }
  return out
}

/** 大きさ (手と、床でないブロックの数) */
export function sizeOf(plan: Plan): number {
  return plan.inputs.length + plan.blocks.filter(b => b.pos[1] >= 1).length
}

/**
 * 2 段目の輪。基を替えた時は、落とせた手の添字を新しい基の添字に持ち直す (候補は filter で作るので、手は参照で引ける)。
 * 戻り値の `capped` は、`rounds` 回で止まった (まだ縮むかもしれない) か
 */
export function shrinkLoop(start: Found, judge: Judge, rounds: number, rest: boolean, name: string) {
  let best = start
  let removable: number[] = []
  const log: string[] = []
  let round = 0
  for (; round < rounds; round++) {
    const cands = candidates(best.plan, removable, rest).map((c, i) => ({ ...c, plan: { ...c.plan, name: `${name}-r${round}-${i}` } }))
    if (cands.length === 0) break
    const ok = judge(cands.map(c => c.plan))
    if (ok.length === 0) break
    const okNames = new Set(ok.map(x => x.plan.name))
    const dropped = cands.filter(c => okNames.has(c.plan.name) && c.label.startsWith('手 ')).map(c => Number(/手 (\d+)/.exec(c.label)![1]))
    ok.sort((a, b) => sizeOf(a.plan) - sizeOf(b.plan))
    if (sizeOf(ok[0].plan) >= sizeOf(best.plan)) break
    const prev = best.plan.inputs
    best = ok[0]
    removable = dropped.map(i => best.plan.inputs.indexOf(prev[i])).filter(i => i >= 0)
    log.push(`- ${round + 1} 回目: 大きさ ${sizeOf(best.plan)} (手 ${best.plan.inputs.length})`)
  }
  return { best, rounds: round, capped: round === rounds, log }
}

function run(cmd: string, args: string[], cwd?: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf-8', maxBuffer: 1 << 30 })
  if (r.error) throw r.error
  return { out: r.stdout ?? '', err: r.stderr ?? '', code: r.status ?? 1 }
}

interface Options {
  bundle: string
  name: string
  out: string
  rse: string
  toDef: string[]
  sim: string
  lock: string
  rounds: number
}

/** `rse gen check` を回して、名前ごとの行に分ける */
function checkLines(o: Options, P: string, F: string): Map<string, string[]> {
  const r = run(o.rse, ['gen', 'check', P, F])
  const out = new Map<string, string[]>()
  let current: string | undefined
  for (const line of r.out.split('\n')) {
    const m = /^([a-z]+-[0-9a-f]+-\d+(?:-[a-z0-9-]+)?): /.exec(line)
    if (m !== null) current = m[1]
    if (current !== undefined && !line.startsWith('合計: ') && !line.startsWith('混ぜた手: ')) out.set(current, [...(out.get(current) ?? []), line])
  }
  return out
}

function tail(text: string): string {
  return text.trim().split('\n').slice(-8).join('\n')
}

/** 候補をまとめて写して撮り、名前 → F の道筋を返す。写す道具の引数の誤り・run の場所か fixtures が無い時は投げる */
function captureAll(o: Options, plans: Plan[], work: string): Map<string, string> {
  const P = join(work, 'P')
  const defs = join(work, 'defs')
  for (const d of [P, defs]) mkdirSync(d, { recursive: true })
  for (const p of plans) writeFileSync(join(P, `${p.name}.json`), `${JSON.stringify(p, null, 1)}\n`)
  const [cmd, ...args] = o.toDef
  const conv = run(cmd, [...args, P, defs])
  if (conv.code === 2) throw new Error(`写す道具の引数の誤り (終了コード 2): ${tail(conv.err)}`)
  const part = `shrink-${o.name}-${Date.now()}`
  const dir = join(o.sim, 'tools', 'gt-oracle', 'work', part)
  mkdirSync(dir, { recursive: true })
  for (const n of readdirSync(defs)) copyFileSync(join(defs, n), join(dir, n))
  const r = run('flock', [o.lock, 'tools/gt-oracle/run.sh', '--dir', `tools/gt-oracle/work/${part}`], o.sim)
  const text = r.out + r.err
  const m = /work\/runs\/([0-9-]+)-\*/.exec(text)
  if (m === null) throw new Error(`run の場所がオラクルの出力に無い (終了コード ${r.code}):\n${tail(text)}`)
  const runs = join(o.sim, 'tools', 'gt-oracle', 'work', 'runs')
  const runDir = existsSync(runs) ? readdirSync(runs).find(d => d.startsWith(`${m[1]}-`) && existsSync(join(runs, d, 'fixtures'))) : undefined
  if (runDir === undefined) throw new Error(`run の fixtures が無い (${m[1]}・終了コード ${r.code}):\n${tail(text)}`)
  const out = new Map<string, string>()
  for (const n of readdirSync(join(runs, runDir, 'fixtures'))) out.set(n.slice(0, -5), join(runs, runDir, 'fixtures', n))
  return out
}

/** 撮った候補のうち、同じ種類の食い違いが残る物を返す */
function stillDiffers(o: Options, plans: Plan[], want: string): Found[] {
  const work = mkdtempSync(join(tmpdir(), 'rse-shrink-'))
  try {
    const fs = captureAll(o, plans, work)
    const F = join(work, 'F')
    mkdirSync(F, { recursive: true })
    for (const [name, path] of fs) copyFileSync(path, join(F, `${name}.json`))
    const lines = checkLines(o, join(work, 'P'), F)
    return plans
      .filter(p => fs.has(p.name) && signature(lines.get(p.name) ?? []) === want)
      .map(p => ({ plan: p, f: readFileSync(fs.get(p.name)!, 'utf-8'), lines: lines.get(p.name) ?? [] }))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function main(): void {
  const args = process.argv.slice(2)
  const get = (key: string) => {
    const i = args.indexOf(key)
    return i < 0 ? undefined : args[i + 1]
  }
  const [bundle, name] = args
  const o: Options = {
    bundle: resolve(bundle ?? ''),
    name: name ?? '',
    out: resolve(get('--out') ?? ''),
    rse: resolve(get('--rse') ?? join(ROOT, 'target', 'release', 'rse')),
    toDef: (get('--to-def') ?? '').split(/\s+/).filter(x => x !== ''),
    sim: resolve(get('--sim') ?? ''),
    lock: get('--lock') ?? '',
    rounds: Number(get('--rounds') ?? 20),
  }
  if (bundle === undefined || name === undefined || get('--out') === undefined || o.toDef.length === 0 || get('--sim') === undefined || o.lock === '') {
    console.error('使い方: shrink.ts <束> <名前> --out <書き出す先> --to-def <写す道具> --sim <redstone-sim> --lock <flock の道筋> [--rse <rse>] [--rounds 20]')
    process.exit(2)
  }
  const plan: Plan = JSON.parse(readFileSync(join(o.bundle, 'P', `${name}.json`), 'utf-8'))
  const lines = checkLines(o, join(o.bundle, 'P'), join(o.bundle, 'F')).get(name) ?? []
  if (lines.length === 0 || / 一致 \(/.test(lines[0])) {
    console.error(`${name}: 食い違っていない`)
    process.exit(1)
  }
  if (/: 撮れなかった/.test(lines[0])) {
    console.error(`${name}: 縮められない (F が無い。束の logs の理由を見る)`)
    process.exit(1)
  }
  const want = signature(lines)
  const first = firstStage(plan, lines)
  const log = [
    `# ${name} を縮める`,
    '',
    `- 食い違いの種類: ${want}`,
    `- 1 段目: ${first.cut === undefined ? 'tick の無い食い違いなので切らない' : `tick ${first.cut} で切った (手 ${plan.inputs.length} → ${first.plan.inputs.length})`}`,
  ]
  const judge: Judge = plans => stillDiffers(o, plans, want)
  let start = judge([{ ...first.plan, name: `${name}-cut` }])[0]
  if (start === undefined && first.cut !== undefined) {
    log.push('- 切った P を撮り直すと、同じ食い違いが出ない。切らずに縮める')
    start = judge([{ ...plan, name: `${name}-full` }])[0]
  }
  if (start === undefined) {
    log.push('- 元の P を撮り直しても同じ食い違いが出ない (撮るたびに変わる疑い)。止めた')
    finish(o, log, undefined)
    process.exit(1)
  }
  const loop = shrinkLoop(start, judge, o.rounds, name.startsWith('rest-'), name)
  log.push(...loop.log)
  if (loop.capped) log.push(`- ${o.rounds} 回で止めた (まだ縮むかもしれない)`)
  finish(o, log, loop.best)
}

function finish(o: Options, log: string[], best: Found | undefined): void {
  mkdirSync(o.out, { recursive: true })
  if (best !== undefined) {
    const f = JSON.parse(best.f) as { inputs: Input[] }
    const placed = f.inputs.filter(i => i.action === 'place').length
    const asked = best.plan.inputs.filter(i => i.action === 'place').length
    const kind = best.lines[0] ?? ''
    log.push(`- 縮めた大きさ: ${sizeOf(best.plan)} (手 ${best.plan.inputs.length}・床でないブロック ${best.plan.blocks.filter(b => b.pos[1] >= 1).length})`)
    log.push(`- 断られた手を含むか: ${asked > placed ? `含む (${asked - placed} 手)` : '含まない'}`)
    log.push(
      /\(ア\)/.test(kind)
        ? '- 行き先: (ア) で割れた。F に無い手を落として撮り直し (手で行う)、同じ食い違いを確かめてから、redstone-sim の「埋める出し方」へ渡す'
        : '- 行き先: (イ) だけで割れた。fixture にしない。エンジンの単体試験 (V04 §4.13 の手順 5 の形) にし、撮った run を本文に残す',
    )
    log.push('', '```text', ...best.lines, '```')
    writeFileSync(join(o.out, 'P.json'), `${JSON.stringify(best.plan, null, 1)}\n`)
    writeFileSync(join(o.out, 'F.json'), best.f)
  }
  writeFileSync(join(o.out, 'shrink.md'), `${log.join('\n')}\n`)
  console.log(log.join('\n'))
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) main()
