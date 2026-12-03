/**
 * 変異の一覧 (tools/fuzz/mutations.json) を 1 つずつ写しに当て、試験と記録した束で落ちるかを数える
 * (docs/random-circuits.md の「変異の当て方」)。手元だけで回す (CI では回さない)。
 *
 * ```text
 * node --experimental-strip-types tools/fuzz/mutate.ts --copies <写し>[,<写し>] [--bundle <束のフォルダ>]
 *     [--group <群>] [--only <名前>,...] [--out <結果の JSON>] [--dry-run]
 * ```
 *
 * - 写しは、この repo を git clone した物 (同じ commit)。1 つの写しで 1 つずつ回し、同時に回すのは写しの数 (2 つまで)。
 *   当てる前と後に、写しで `git checkout -- .` をする (写しの外は触らない)。
 * - cargo の target は台本が写しごとに決める (`<写し>/target`。呼ぶ人の CARGO_TARGET_DIR は使わない)。共有すると、2 つの写しが
 *   同じ rse を指し、同時に回すと入れ替わる。記録の段の rse もそこから取る。
 * - 段 (どれも `ulimit -v 3000000`・`timeout 120`・oom_score_adj 1000 で包む):
 *   1. 組む: `cargo test --workspace --no-run`。組めなければ「組めない」(落ちたに入れない)
 *   2. 既定: `cargo test --workspace --no-fail-fast`
 *   3. trace: trace ありの 3 crate (`--no-fail-fast`)。2 が落ちても回す。golden check の段は足さない
 *      (`golden_matches_every_fixture` が 2 と 3 の両方に入っている)
 *   4. 記録 (`--bundle` がある時): `cargo build -p rse-cli` の後、`rse gen check <束>/P <束>/F` で (ア)(イ) を数える。
 *      組めない・終了コードが 0 と 1 のほか・「合計: 」の行が無い時は、行に「記録の段が落ちた (コード N)」と出し、台本も 1 で終わる
 *      (黙って 0 本と数えない。--dry-run も同じ)
 * - 上限で止まった物は「落ちた (上限)」とし、どの上限か (時間・メモリ) を書く。
 * - **wasm (replay の試験・npm test) は回さない**。RLIMIT_AS の上限の中では WebAssembly の Memory が取れず、起動しない
 *   (6 GB でも)。wasm は、変異の無い束で native と全文が同じかを見るのにだけ使う (tools/fuzz/replay.ts)。
 * - `--dry-run` は、変異を当てずに同じ段を 1 回通す (当てる前に、上限で落ちないことを確かめる)。
 * - 落ちた試験は「挙動の試験」と「golden と gen の試験」(golden::・generate::tests::) に分けて数える。
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(dirname(import.meta.filename), '..', '..')
const LIMIT = 'echo 1000 > /proc/self/oom_score_adj; ulimit -v 3000000; exec timeout 120 "$@"'
const TRACE = ['-p', 'rse-core', '-p', 'rse-engine', '-p', 'rse-cli', '--features', 'rse-core/trace,rse-engine/trace,rse-cli/trace']

interface Edit {
  file: string
  before: string
  after: string
}
interface Mutation {
  name: string
  group: string
  source: string
  edits: Edit[]
}
interface Stage {
  code: number
  limit?: '時間' | 'メモリ'
  failed: string[]
}
export interface Result {
  name: string
  group: string
  applied: boolean
  build?: Stage
  plain?: Stage
  trace?: Stage
  records?: { code: number; limit?: string; failed: boolean; tally: string; a: number; b: number; both: number; notSame: number }
}

function usage(): never {
  console.error('使い方: mutate.ts --copies <写し>[,<写し>] [--bundle <束>] [--group <群>] [--only <名前>,...] [--out <JSON>] [--dry-run]')
  process.exit(2)
}

/** 上限つきで回す。出力と終了コードを返す */
function limited(cwd: string, cmd: string, args: string[]): Promise<{ code: number; text: string }> {
  return new Promise(done => {
    const child = spawn('bash', ['-c', LIMIT, '_', cmd, ...args], {
      cwd,
      env: { ...process.env, CARGO_BUILD_JOBS: '4', CARGO_TERM_COLOR: 'never', CARGO_TARGET_DIR: join(cwd, 'target') },
    })
    let text = ''
    child.stdout.on('data', d => (text += d))
    child.stderr.on('data', d => (text += d))
    child.on('close', code => done({ code: code ?? 1, text }))
  })
}

function plain(cwd: string, cmd: string, args: string[]): Promise<number> {
  return new Promise(done => spawn(cmd, args, { cwd, stdio: 'ignore' }).on('close', code => done(code ?? 1)))
}

/** 上限に当たったか (124 = timeout。メモリは確保の失敗の文) */
function limitOf(code: number, text: string): Stage['limit'] {
  if (code === 124) return '時間'
  if (/memory allocation of \d+ bytes failed|out of memory|Cannot allocate memory/i.test(text)) return 'メモリ'
  return undefined
}

/** cargo test の出力から、落ちた試験の名前 (crate::試験) を集める */
export function failedTests(text: string): string[] {
  const out: string[] = []
  let crate = '?'
  for (const line of text.split('\n')) {
    // 道筋の頭は問わない (CARGO_TARGET_DIR が絶対の道筋の時も読む)
    const running = /Running (?:unittests )?\S+ \(.*\/deps\/([a-z_0-9]+)-[0-9a-f]+\)/.exec(line)
    if (running !== null) crate = running[1]
    const failed = /^test (\S+) \.\.\. FAILED$/.exec(line.trim())
    if (failed !== null) out.push(`${crate}::${failed[1]}`)
  }
  return out
}

/** golden と gen の試験か (挙動を名指ししない試験) */
export function isGoldenOrGen(test: string): boolean {
  return /golden|generate::tests::/.test(test)
}

/** 試験の段の並び: 組む (--no-run) → 既定 (--no-fail-fast) → trace ありの 3 crate (--no-fail-fast)。既定が落ちても trace を回す */
export function stages(): { name: 'build' | 'plain' | 'trace'; args: string[] }[] {
  return [
    { name: 'build', args: ['test', '--workspace', '--no-run'] },
    { name: 'plain', args: ['test', '--workspace', '--no-fail-fast'] },
    { name: 'trace', args: ['test', ...TRACE, '--no-fail-fast'] },
  ]
}

/** 記録の段の結果を読む。落ちた (組めない・終了コードが 0 と 1 のほか・合計の行が無い) なら failed */
export function recordsOf(built: number, code: number, text: string): NonNullable<Result['records']> {
  const count = (re: RegExp) => text.split('\n').filter(l => re.test(l)).length
  const tally = text.split('\n').find(l => l.startsWith('合計: ')) ?? ''
  return {
    code: built === 0 ? code : built,
    limit: limitOf(code, text),
    failed: built !== 0 || (code !== 0 && code !== 1) || tally === '',
    tally,
    a: count(/: 合わない \(ア\)$/),
    b: count(/: 合わない \(イ\)$/),
    both: count(/: 合わない \(ア\)・\(イ\)$/),
    notSame: count(/^\S+: (合わない|撮れなかった|読めない|対でない)/),
  }
}

async function stage(cwd: string, args: string[]): Promise<Stage> {
  const r = await limited(cwd, 'cargo', args)
  return { code: r.code, limit: limitOf(r.code, r.text), failed: failedTests(r.text) }
}

function apply(copy: string, m: Mutation): boolean {
  for (const e of m.edits) {
    const path = join(copy, e.file)
    const text = readFileSync(path, 'utf-8').replace(/\r\n/g, '\n')
    if (text.split(e.before).length !== 2) return false
    writeFileSync(path, text.replace(e.before, () => e.after))
  }
  return true
}

async function one(copy: string, m: Mutation | undefined, bundle: string | undefined): Promise<Result> {
  await plain(copy, 'git', ['checkout', '--', '.'])
  const r: Result = { name: m?.name ?? '(変異なし)', group: m?.group ?? '-', applied: true }
  if (m !== undefined && !apply(copy, m)) {
    r.applied = false
    await plain(copy, 'git', ['checkout', '--', '.'])
    return r
  }
  const [build, plainStage, traceStage] = stages()
  r.build = await stage(copy, build.args)
  if (r.build.code === 0) {
    r.plain = await stage(copy, plainStage.args)
    r.trace = await stage(copy, traceStage.args)
    if (bundle !== undefined) {
      const built = await limited(copy, 'cargo', ['build', '-p', 'rse-cli'])
      const rse = join(copy, 'target', 'debug', 'rse')
      const c = built.code === 0 ? await limited(copy, rse, ['gen', 'check', join(bundle, 'P'), join(bundle, 'F')]) : built
      r.records = recordsOf(built.code, c.code, c.text)
    }
  }
  await plain(copy, 'git', ['checkout', '--', '.'])
  return r
}

/** 結果の表の 1 行 */
export function row(r: Result): string {
  if (!r.applied) return `| ${r.name} | ${r.group} | 当たらない | | | |`
  const fails = [...(r.plain?.failed ?? []), ...(r.trace?.failed ?? [])]
  const behave = new Set(fails.filter(t => !isGoldenOrGen(t)))
  const golden = new Set(fails.filter(isGoldenOrGen))
  const lim = [r.build, r.plain, r.trace].find(s => s?.limit !== undefined)?.limit
  const build = r.build?.code === 0 ? '' : r.build?.limit !== undefined ? `上限 (${r.build.limit})` : '組めない'
  const rec =
    r.records === undefined
      ? '-'
      : r.records.failed
        ? `記録の段が落ちた (コード ${r.records.code})`
        : `${r.records.notSame} ((ア) ${r.records.a}・(イ) ${r.records.b}・両方 ${r.records.both})${r.records.limit ? ` 上限 (${r.records.limit})` : ''}`
  return `| ${r.name} | ${r.group} | ${build}${lim !== undefined && build === '' ? `落ちた (上限: ${lim})` : ''} | ${behave.size} | ${golden.size} | ${rec} |`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const get = (key: string) => {
    const i = args.indexOf(key)
    return i < 0 ? undefined : args[i + 1]
  }
  const copies = get('--copies')?.split(',').map(c => resolve(c))
  if (copies === undefined || copies.length === 0 || copies.length > 2) usage()
  const bundle = get('--bundle') === undefined ? undefined : resolve(get('--bundle')!)
  const list: Mutation[] = JSON.parse(readFileSync(join(ROOT, 'tools', 'fuzz', 'mutations.json'), 'utf-8')).mutations
  const only = get('--only')?.split(',')
  const group = get('--group')
  const todo = args.includes('--dry-run')
    ? [undefined]
    : list.filter(m => (only === undefined || only.includes(m.name)) && (group === undefined || m.group === group))
  const results: Result[] = []
  let next = 0
  await Promise.all(
    copies.map(async copy => {
      while (next < todo.length) {
        const m = todo[next++]
        const r = await one(copy, m, bundle)
        results.push(r)
        console.log(row(r))
      }
    }),
  )
  const order = new Map(todo.map((m, i) => [m?.name ?? '(変異なし)', i]))
  results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0))
  const out = get('--out')
  if (out !== undefined) writeFileSync(out, JSON.stringify(results, null, 1))
  console.log(['', '| 変異 | 群 | 組めない・上限 | 挙動の試験 | golden と gen の試験 | 記録で割れた本 |', '|---|---|---|---:|---:|---|', ...results.map(row)].join('\n'))
  // 記録の段が落ちた物があれば 1 で終わる (黙って 0 本と数えない)
  if (results.some(r => r.records?.failed === true)) process.exit(1)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) await main()
