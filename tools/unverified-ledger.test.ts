import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { trackedUnder } from './git-helpers'

/**
 * [要実機] の台帳 (conformance/pending-probes.json) と、コードの UNVERIFIED の印の見張り (#30。redstone-sim の docs/research/19 §7.6)。
 *
 * 印は 2 つの形がある。
 * - `UNVERIFIED(V01-§2.4)`: メモ (redstone-sim の docs/vanilla) の [要実機] を、読みで最もありそうな側に倒して仮に置いた所。
 *   台帳に 1 行を持つ。印と行は、鍵 (節 (memo) と、印の場所 (at。ファイルの道筋)) で引き合う
 * - `UNVERIFIED:`: メモの [要実機] でない仮置き (手元で測る前の見積もりほか)。台帳に入れず、PR の本文に書く。
 *   メモの [要実機] をこの形で書かない (注の塊に `[要実機]` があれば落とす)
 *
 * 印の鍵と、答えの出ていない行 (answer が null) は 1 対 1。答えが出たら、answer に答えの fixture の道筋を書いて印を消し、
 * 行は消さない (19 §7.6)。台帳に新しく足すのは、コードに印を付ける [要実機] だけ (#28 の決め事 6。メモの 211 件の
 * 消し込みは redstone-sim の側で数える)。
 *
 * 見る物:
 * 1. 台帳の形: JSON の配列で、1 件 1 行。欄は FIELDS の 7 つだけで、型が合う。鍵の重なりが無い
 * 2. 節の書き方 (MEMO): `V01-§2.4` の形。印の中と、台帳の memo の両方
 *    - V01〜V19 が docs/vanilla/01〜19。節の番号は数を . で繋ぎ、頭に 0 を付けない
 *    - 付録は見出しの番号のまま、大文字 1 字から始める (`V09-§A.7`・`V17-§A.1.5`・`V05-§D`)
 *    - 同じ節の別の [要実機] は枝番で分ける (枝番の無い物が 1 つ目で、2 つ目から `V09-§5#2`・`V09-§5#3`)
 * 3. 印の形: 次の物は印のつもりとみなし、`UNVERIFIED(<節>)` でなければ落とす
 *    - UNVERIFIED のすぐ後 (空白・ハイフンを挟んでも) の開き括弧の類 (`(`・`（`・`[`・`「`・`【`)。ただし、メモの [要実機] の形の
 *      角括弧の後に「でない」が続く物 (`UNVERIFIED [要実機] でない仮置き`) は除き、4 の前の形で見る (「[要実機] でない」の除外が効く)。
 *      ほかの `UNVERIFIED [要実機] …`・`UNVERIFIED [要実機(P3)]` は、塊に印があっても無くても、崩れた印として落とす
 *    - コロン (全角も) の後の開き括弧の類で、括弧の中がハイフンでつないだ節の形 (`V01-§`。小文字の v も) で始まる物。
 *      コロンの後の括弧で典拠や言葉を書く物 (`UNVERIFIED: (V07 §3.3 の値から)`・`UNVERIFIED: 「速い」側`) は落とさない
 *    - 括弧の無い、ハイフンでつないだ節の形 (空白・コロン・ハイフンを挟んでも)
 *    空白の典拠 (「V07 §3.3」) やほかの字が続く物 (「UNVERIFIED の印」ほか) は、仮置きか、言葉を挙げただけとみなす
 * 4. 前の形: メモの [要実機] (`[要実機]` と、メモの `[要実機: §8 P3]`・`[要実機 PG1]` の形。「[要実機] でない」は除く) を、
 *    印でない UNVERIFIED の注に書いた物を落とす
 *    - 印の無い注の塊 (空の行か、注でない行の手前まで): 印でない UNVERIFIED があり、塊のどこかに [要実機] があれば落とす
 *      (塊は行をつないで見るので、括弧の中で 2 行に折った `[要実機: …]` も拾う)。
 *      区切りの字 (コロン・空白・句点ほか) は問わない
 *    - 印のある塊: UNVERIFIED の後がコロン (全角も) で、その行に [要実機] がある物だけを落とす。ほかの字が続く言及
 *      (「答えが出たら UNVERIFIED の印を消す」ほか) は、塊の [要実機] をその印の物とみなして落とさない
 * 5. 1 対 1: 答えの出ていない行は、印の場所を追跡していて、同じ鍵の印がある (1 つのファイルに同じ鍵の印が何個あってもよい)。
 *    答えの出た行は、同じ鍵の印を持たず、答えの fixture を追跡している (印の場所の追跡は求めない。ファイルを割る・名前を
 *    変えると、昔の行の場所は無くなる)
 *
 * 印を探すのは、追跡しているコードのファイル (CODE_EXT) の注 (`//`・`///`・`//!`・`/*` で開いて閉じるまで・toml の `#`。行の後ろの注も) だけ。
 * `/*` の中にいるかは行をまたいで持つ (行の頭に `*` の無い行も注)。注の始まりは、行の頭か、空白・`;`・`,`・`=`・括弧の類の後
 * (`f();//` と、.tsx の `{` のすぐ後の `/*` も)。文字列や識別子の中の字は見ない。docs と .md は、形の説明に印の字面を書くので見ない。
 * この試験は、わざと崩した印を字面に持つので、自分を見ない。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = 'tools/unverified-ledger.test.ts'
const LEDGER = 'conformance/pending-probes.json'

/** 印を探すファイルの拡張子 (台帳の at もこのどれか) */
const CODE_EXT = ['.rs', '.toml', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']

/** 台帳の欄 (19 §7.6 の 5 つに、印の場所 (at) と写した時の redstone-sim の commit (simCommit) を足した) */
const FIELDS = ['memo', 'at', 'item', 'interim', 'probes', 'answer', 'simCommit'] as const

/** 台帳の 1 行 */
interface Row {
  /** メモの節 (`V01-§2.4`。付録は `V09-§A.7`、同じ節の 2 つ目からは枝番 `V09-§5#2`) */
  memo: string
  /** 印の場所 (コードのファイルの道筋) */
  at: string
  /** 内容 (メモの [要実機] を自分の言葉で) */
  item: string
  /** 仮の実装 (読みで最もありそうな側に倒した、今のコードの振る舞い) */
  interim: string
  /** プローブ名 (メモのプローブの表の名前のまま。付録の物は付録の表。P14・P-3・V-1・F1-P1・stone-button-arrow-ignored ほか。表に無ければ空) */
  probes: string[]
  /** 答えの fixture の道筋 (conformance/fixtures/ の下の .json)。答えが出るまで null */
  answer: string | null
  /** 写した時の redstone-sim の commit (develop の 7〜40 桁) */
  simCommit: string
}

/** 節の書き方 */
const MEMO = /^V(0[1-9]|1[0-9])-§(0|[1-9]\d*|[A-Z])(\.(0|[1-9]\d*))*(#([2-9]|[1-9]\d+))?$/

/** 答えの fixture の置き場 */
const ANSWER = /^conformance\/fixtures\/.+\.json$/

/** 見つけた印 */
interface Mark {
  memo: string
  at: string
  line: number
}

const isCode = (f: string) => CODE_EXT.some(e => f.endsWith(e))

/**
 * 行ごとの注の部分 (無ければ null)。full は、行に注の外の字が無いか (注の塊は、full の行が続く所で作る)。
 * `/*` の中にいるかを行をまたいで持つ。toml は `#` から後ろ (行の頭か空白の後)
 */
function notesOf(path: string, lines: readonly string[]): ({ text: string; full: boolean } | null)[] {
  const toml = path.endsWith('.toml')
  let open = false
  return lines.map(line => {
    if (toml) {
      const m = /(^|\s)#/.exec(line)
      return m === null ? null : { text: line.slice(m.index), full: line.slice(0, m.index).trim() === '' }
    }
    let text = ''
    let code = ''
    let i = 0
    while (i < line.length) {
      if (open) {
        const end = line.indexOf('*/', i)
        const stop = end < 0 ? line.length : end + 2
        text += line.slice(i, stop)
        i = stop
        if (end >= 0) open = false
        continue
      }
      // 注の始まり: 行の頭・閉じた注のすぐ後・空白と区切りの字の後の // か /*
      let at = -1
      for (let j = i; j < line.length - 1; j++) {
        if (line[j] === '/' && (line[j + 1] === '/' || line[j + 1] === '*') && (j === 0 || j === i || /[\s;,=(){}[\]]/.test(line[j - 1]))) {
          at = j
          break
        }
      }
      if (at < 0) {
        code += line.slice(i)
        break
      }
      code += line.slice(i, at)
      if (line[at + 1] === '/') {
        text += line.slice(at)
        break
      }
      open = true
      text += '/*'
      i = at + 2
    }
    return text === '' ? null : { text, full: code.trim() === '' }
  })
}

/**
 * メモの [要実機] を挙げた所があるか。`[要実機]` と、メモの `[要実機: §8 P3]`・`[要実機 PG1]` の形
 * (「[要実機] でない」は挙げたとみなさない)
 */
const citesProbe = (text: string) => /\[要実機(?:[:：\s][^\]]*)?\](?!\s*でない)/.test(text)

/** 印のつもりの崩れた形 (3 の見分け方。`(` で始まる物は、先に印として読む) */
const BROKEN = [
  // すぐ後 (空白・ハイフンを挟んでも) の開き括弧の類。メモの [要実機] の形の角括弧に「でない」が続く物は除く
  /^[\s-]*(?:[(（「【]|\[(?!要実機(?:[:：\s][^\]]*)?\]\s*でない))/,
  // コロンの後の開き括弧の類で、中が節の形で始まる物
  /^[\s-]*[:：]\s*[(（[「【]\s*[Vv]\d{1,2}-§/,
  // 括弧の無い節の形
  /^[\s:：-]*[Vv]\d{1,2}-§/,
]

/** コードのファイルの注の中の印。形の崩れた印・節の書き方の誤り・[要実機] のある塊の `UNVERIFIED:` は当たりに出す */
function scanMarks(files: readonly { path: string; text: string }[]): { marks: Mark[]; hits: string[] } {
  const marks: Mark[] = []
  const hits: string[] = []
  for (const { path, text } of files) {
    const lines = text.split('\n')
    const notes = notesOf(path, lines)
    // 注の塊: 行の全部が注の行が続く所 (空の行か、注でない行の手前まで)。行の後ろの注は 1 行で 1 つの塊
    for (let from = 0; from < lines.length; ) {
      const head = notes[from]
      if (head === null) {
        from++
        continue
      }
      let to = from + 1
      if (head.full) while (to < lines.length && notes[to]?.full === true && lines[to].trim() !== '') to++
      let marked = false
      const plain: number[] = []
      // コロンで続く仮置きの、その行に [要実機] がある物 (印のある塊でも落とす)
      const colon: number[] = []
      for (let i = from; i < to; i++) {
        const note = notes[i] as { text: string }
        const where = `${path}:${i + 1}`
        const shown = lines[i].trim().slice(0, 120)
        for (const m of note.text.matchAll(/(?<!\w)UNVERIFIED(?!\w)/g)) {
          const rest = note.text.slice((m.index ?? 0) + m[0].length)
          if (rest.startsWith('(')) {
            const inner = /^\(([^()\n]*)\)/.exec(rest)
            if (inner === null) hits.push(`${where} [印の形が崩れている (括弧が閉じていない)] ${shown}`)
            else if (!MEMO.test(inner[1])) hits.push(`${where} [節の書き方が違う (V01-§2.4 の形): ${inner[1]}] ${shown}`)
            else {
              marks.push({ memo: inner[1], at: path, line: i + 1 })
              marked = true
            }
          } else if (BROKEN.some(re => re.test(rest))) {
            hits.push(`${where} [印の形が崩れている (UNVERIFIED(V01-§2.4) の形)] ${shown}`)
          } else {
            plain.push(i)
            if (/^\s*[:：]/.test(rest) && citesProbe(note.text) && !colon.includes(i)) colon.push(i)
          }
        }
      }
      const block = notes.slice(from, to).map(n => (n as { text: string }).text).join('\n')
      const old = (i: number) => `${path}:${i + 1} [メモの [要実機] の仮置きは UNVERIFIED(V01-§2.4) の形にし、台帳に載せる] ${lines[i].trim().slice(0, 120)}`
      if (!marked) {
        if (plain.length > 0 && citesProbe(block)) hits.push(old(plain[0]))
      } else {
        for (const i of colon) hits.push(old(i))
      }
      from = to
    }
  }
  return { marks, hits }
}

/** 台帳を読み、形を確かめる。形の合わない行は rows に入れない (照らし合わせない) */
function parseLedger(text: string): { rows: { row: Row; line: number }[]; hits: string[] } {
  const hits: string[] = []
  const at = (line: number, what: string) => hits.push(`${LEDGER}:${line} [${what}]`)
  let all: unknown
  try {
    all = JSON.parse(text)
  } catch (e) {
    at(1, `JSON として読めない: ${(e as Error).message}`)
    return { rows: [], hits }
  }
  if (!Array.isArray(all)) {
    at(1, 'JSON の配列でない')
    return { rows: [], hits }
  }
  // 1 件 1 行: 「[」の行と「]」の行の間の 1 行が、ちょうど 1 件
  const lines = text.replace(/\n$/, '').split('\n')
  if (all.length === 0) {
    if (text.trim() !== '[]') at(1, '空の台帳は [] の 1 行で書く')
    return { rows: [], hits }
  }
  if (lines[0].trim() !== '[' || lines[lines.length - 1].trim() !== ']') at(1, '1 行目を [、最後の行を ] だけにする (1 件 1 行)')
  // 1 行が 1 つの JSON の値として読めるか (1 件の形は rowProblems が見る)。全部の行が読めれば、行の数と件数は合う
  lines.slice(1, -1).forEach((l, i) => {
    try {
      JSON.parse(l.trim().replace(/,$/, ''))
    } catch {
      at(i + 2, '1 行に 1 件ずつ書く (1 件を割らない・2 件を並べない・空の行を挟まない)')
    }
  })
  const rows: { row: Row; line: number }[] = []
  const seen = new Map<string, number>()
  all.forEach((r: unknown, i) => {
    const line = i + 2
    const bad = rowProblems(r)
    if (bad.length > 0) {
      for (const b of bad) at(line, b)
      return
    }
    const row = r as Row
    const key = `${row.memo}\0${row.at}`
    const first = seen.get(key)
    if (first !== undefined) at(line, `${first} 行目と同じ鍵 (${row.memo}・${row.at})`)
    else seen.set(key, line)
    rows.push({ row, line })
  })
  return { rows, hits }
}

/** 1 件の形の誤り */
function rowProblems(r: unknown): string[] {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return ['1 件は JSON のオブジェクト']
  const o = r as Record<string, unknown>
  const out: string[] = []
  const missing = FIELDS.filter(k => !(k in o))
  const extra = Object.keys(o).filter(k => !(FIELDS as readonly string[]).includes(k))
  if (missing.length > 0) out.push(`欄が無い: ${missing.join('・')}`)
  if (extra.length > 0) out.push(`決めていない欄: ${extra.join('・')}`)
  const text = (k: string) => typeof o[k] === 'string' && (o[k] as string).trim() !== ''
  if ('memo' in o && !(typeof o.memo === 'string' && MEMO.test(o.memo))) out.push(`節の書き方が違う (V01-§2.4 の形): ${JSON.stringify(o.memo)}`)
  if ('at' in o && !(text('at') && isCode(o.at as string))) out.push(`at はコードのファイル (${CODE_EXT.join('・')}) の道筋`)
  for (const k of ['item', 'interim'] as const) {
    if (k in o && !text(k)) out.push(`${k} は空でない文字列`)
  }
  if ('probes' in o) {
    const p = o.probes
    if (!Array.isArray(p) || !p.every(x => typeof x === 'string' && x !== '' && !/\s/.test(x)) || new Set(p).size !== p.length) {
      out.push('probes はメモのプローブの表の名前 (空でなく、空白を含まない) の重ならない配列 (無ければ [])')
    }
  }
  if ('answer' in o && o.answer !== null && !(typeof o.answer === 'string' && ANSWER.test(o.answer))) {
    out.push('answer は null か、答えの fixture (conformance/fixtures/ の下の .json) の道筋')
  }
  if ('simCommit' in o && !(typeof o.simCommit === 'string' && /^[0-9a-f]{7,40}$/.test(o.simCommit))) {
    out.push('simCommit は写した時の redstone-sim の commit (16 進の 7〜40 桁)')
  }
  return out
}

/** 台帳と印を照らし合わせた当たり (形の当たりも入る)。`tracked` は追跡ファイルの道筋 */
function ledgerHits(ledgerText: string, files: readonly { path: string; text: string }[], tracked: ReadonlySet<string>): string[] {
  const { rows, hits } = parseLedger(ledgerText)
  const scanned = scanMarks(files)
  hits.push(...scanned.hits)
  const marks = new Map<string, Mark[]>()
  for (const m of scanned.marks) {
    const key = `${m.memo}\0${m.at}`
    marks.set(key, [...(marks.get(key) ?? []), m])
  }
  const keys = new Set<string>()
  for (const { row, line } of rows) {
    const key = `${row.memo}\0${row.at}`
    keys.add(key)
    const where = `${LEDGER}:${line}`
    const found = marks.get(key) ?? []
    if (row.answer === null) {
      if (!tracked.has(row.at)) hits.push(`${where} [印の場所 (at) を追跡していない: ${row.at}]`)
      else if (found.length === 0) hits.push(`${where} [印の無い仮の実装の行: ${row.at} に UNVERIFIED(${row.memo}) が無い]`)
    } else {
      if (found.length > 0) hits.push(`${where} [答えの出た行の印が残っている: ${row.at}:${found.map(m => m.line).join('・')} の印を消す]`)
      if (!tracked.has(row.answer)) hits.push(`${where} [答えの fixture を追跡していない: ${row.answer}]`)
    }
  }
  for (const m of scanned.marks) {
    if (!keys.has(`${m.memo}\0${m.at}`)) hits.push(`${m.at}:${m.line} [台帳に無い印: UNVERIFIED(${m.memo})。${LEDGER} に 1 行足す]`)
  }
  return hits
}

/** 追跡ファイルの中身。読めない物は、黙って飛ばさずに当たりへ足す。バイナリ (NUL を含む物) は見ない */
function readText(f: string, unreadable: string[]): string | null {
  try {
    const text = readFileSync(join(repoRoot, f), 'utf-8')
    return text.includes('\0') ? null : text
  } catch (e) {
    unreadable.push(`${f} [読めない (${(e as NodeJS.ErrnoException).code ?? String(e)})]`)
    return null
  }
}

describe('[要実機] の台帳と UNVERIFIED の印 (19 §7.6)', () => {
  it('印の鍵と答えの出ていない行が 1 対 1 で、台帳の形・節の書き方・印の形が合う', () => {
    const tracked = new Set(trackedUnder(repoRoot, '.'))
    expect(tracked.has(LEDGER), `${LEDGER} を追跡すること`).toBe(true)
    const unreadable: string[] = []
    const ledger = readText(LEDGER, unreadable) ?? ''
    const files = [...tracked]
      .filter(f => f !== SELF && isCode(f))
      .map(path => ({ path, text: readText(path, unreadable) ?? '' }))
    const hits = [...ledgerHits(ledger, files, tracked), ...unreadable]
    expect(hits, `メモの [要実機] の仮置きは UNVERIFIED(V01-§2.4) の印と台帳の 1 行を持つ (docs/architecture.md §5)\n${hits.join('\n')}`)
      .toEqual([])
    // 見張りが空回りしていない (Rust と TS のファイルを読んだ)。印の数では見ない (答えが全部出て、印が無くなる時がある)。
    // 当たりの後に見るので、印を消した・崩した時も、当たりのほうが先に出る
    expect(files.some(f => f.path.endsWith('.rs')) && files.some(f => f.path.endsWith('.ts'))).toBe(true)
  })
})

// 見張りそのものの確かめ: わざと入れた違反を、それぞれ落とす
describe('台帳の見張りは、わざと入れた違反を落とす', () => {
  const FILE = 'crates/x/src/a.rs'
  const FIXTURE = 'conformance/fixtures/answer.json'
  const TRACKED = new Set([FILE, FIXTURE])
  const ROW: Row = { memo: 'V01-§2.4', at: FILE, item: '内容', interim: '仮の実装', probes: ['P14', 'P17'], answer: null, simCommit: '90454ed' }
  const ledgerOf = (...rows: unknown[]) => (rows.length === 0 ? '[]\n' : `[\n${rows.map(r => `  ${JSON.stringify(r)}`).join(',\n')}\n]\n`)
  const code = (text: string, path = FILE) => [{ path, text }]
  const MARKED = code('/// UNVERIFIED(V01-§2.4): 仮に C を先にする。\nfn f() {}\n')

  it('違反の無い形は通る (行と印・答えの出た行・UNVERIFIED: の仮置き・言葉を挙げただけの物・注の外の字)', () => {
    expect(ledgerHits(ledgerOf(ROW), MARKED, TRACKED)).toEqual([])
    expect(scanMarks(MARKED).marks).toEqual([{ memo: 'V01-§2.4', at: FILE, line: 1 }])
    // 同じ鍵の印は、1 つのファイルにいくつあってもよい (1 行と引き合う)。行の後ろの注の印も数える
    const twice = code('// UNVERIFIED(V01-§2.4): 仮\nfn f() {}\nfn g() {} // UNVERIFIED(V01-§2.4): 同じ仮置き\n')
    expect(scanMarks(twice).marks.map(m => m.line)).toEqual([1, 3])
    expect(ledgerHits(ledgerOf(ROW), twice, TRACKED)).toEqual([])
    // 枝番で、同じ節の別の [要実機] を分ける
    const branched = code('// UNVERIFIED(V01-§2.4): 1 つ目\n// UNVERIFIED(V01-§2.4#2): 2 つ目\n')
    expect(ledgerHits(ledgerOf(ROW, { ...ROW, memo: 'V01-§2.4#2' }), branched, TRACKED)).toEqual([])
    // 答えの出た行は印を持たない。印の場所はもう無くてもよい (ファイルを割った・名前を変えた)
    expect(ledgerHits(ledgerOf({ ...ROW, answer: FIXTURE }), code('fn f() {}\n'), TRACKED)).toEqual([])
    expect(ledgerHits(ledgerOf({ ...ROW, answer: FIXTURE, at: 'crates/x/src/old.rs' }), code(''), TRACKED)).toEqual([])
    // プローブ名は、メモの表の名前のまま
    const names = ['P14', 'P-3', 'V-1', 'F1-P1', 'G1', 'PG1', 'stone-button-arrow-ignored']
    expect(ledgerHits(ledgerOf({ ...ROW, probes: names }), MARKED, TRACKED)).toEqual([])
    expect(ledgerHits(ledgerOf({ ...ROW, probes: [] }), MARKED, TRACKED)).toEqual([])
    // メモの [要実機] でない仮置きと、言葉を挙げただけの物は、印として数えない
    const other = code([
      '// UNVERIFIED: 手元の計測ではなく見積もり (V07 §3.3 の値から。大きい盤面で測って決め直す)。',
      '// UNVERIFIED V07 §3.3 の値を元にした見積もり。',
      '// UNVERIFIED: メモの [要実機] でない仮置き。要実機 の字だけは挙げてよい。',
      '',
      '// UNVERIFIED: (V07 §3.3 の値から) 見積もり。',
      '// UNVERIFIED: 「速い」側に倒した見積もり。UNVERIFIED：（手元で測る前）',
      '// UNVERIFIED [要実機] でない仮置き (すぐ後の角括弧でも、印のつもりとみなさない)。',
      '',
      '// 仮に置いた所は UNVERIFIED の印を付ける。PR の本文の UNVERIFIED に書く。',
      'const UNVERIFIED_LIMIT = 64; // NOT_UNVERIFIED(V01-§2.4) は識別子',
      'const s = "UNVERIFIED(V01-§2.4)"; const t = `UNVERIFIED (x) [要実機]`;',
      'let u = UNVERIFIED(V01 §2.4);',
    ].join('\n'))
    expect(scanMarks(other)).toEqual({ marks: [], hits: [] })
    expect(ledgerHits('[]\n', other, TRACKED)).toEqual([])
    // 注の塊の外の [要実機] は数えない (空の行・注でない行で切れる)。印のある塊の [要実機] は、その印の物
    for (const text of [
      '// UNVERIFIED: 見積もり\n\n// [要実機] の話\n',
      '// UNVERIFIED: 見積もり\nconst x = 1\n// [要実機] の話\n',
      '/// UNVERIFIED(V01-§2.4): [要実機] のまま。\n/// 答えが出たら UNVERIFIED の印を消す。\n',
      '/// UNVERIFIED(V01-§2.4): [要実機] のまま。\n/// 答えが出たら UNVERIFIED の印を消す ([要実機] の答え)。\n',
      '/// UNVERIFIED(V01-§2.4): [要実機] のまま。\n/// UNVERIFIED: こちらは見積もり (メモの [要実機] でない)。\n',
    ]) {
      expect(scanMarks(code(text)).hits, text).toEqual([])
    }
    // 節の書き方: 0 の節・3 段の節・付録・枝番
    const memos = ['V19-§0', 'V06-§4.14.1', 'V09-§A.7', 'V17-§A.1.5', 'V05-§D', 'V09-§5#2', 'V09-§A.7#12']
    expect(scanMarks(code(memos.map(m => `// UNVERIFIED(${m})`).join('\n'))).marks.map(m => m.memo)).toEqual(memos)
    // toml の注も見る
    expect(scanMarks(code('# UNVERIFIED(V01-§2.4): 仮\nx = 1\n', 'crates/x/Cargo.toml')).marks).toHaveLength(1)
  })

  it('台帳に無い印を落とす', () => {
    const hits = ledgerHits('[]\n', MARKED, TRACKED)
    expect(hits).toEqual([`${FILE}:1 [台帳に無い印: UNVERIFIED(V01-§2.4)。${LEDGER} に 1 行足す]`])
    // 行と違うファイルにある印も、台帳に無い印 (行のほうは印の無い行)
    const moved = ledgerHits(ledgerOf(ROW), code('// UNVERIFIED(V01-§2.4)\n', 'crates/x/src/b.rs'), new Set([...TRACKED, 'crates/x/src/b.rs']))
    expect(moved).toEqual([
      `${LEDGER}:2 [印の無い仮の実装の行: ${FILE} に UNVERIFIED(V01-§2.4) が無い]`,
      `crates/x/src/b.rs:1 [台帳に無い印: UNVERIFIED(V01-§2.4)。${LEDGER} に 1 行足す]`,
    ])
    // 枝番の印は、枝番の行が要る
    const branched = ledgerHits(ledgerOf(ROW), code('// UNVERIFIED(V01-§2.4): 1 つ目\n// UNVERIFIED(V01-§2.4#2): 2 つ目\n'), TRACKED)
    expect(branched).toEqual([`${FILE}:2 [台帳に無い印: UNVERIFIED(V01-§2.4#2)。${LEDGER} に 1 行足す]`])
    // 注の見分け: /* の中の、行の頭に * の無い行・.tsx の {/* … */}・空白の無い f();//・閉じた注の後の注
    for (const [text, line, path] of [
      ['/*\n  説明。\n  UNVERIFIED(V01-§2.4): 仮\n*/\nfn f() {}\n', 3, FILE],
      ['const v = (\n  <div>{/* UNVERIFIED(V01-§2.4): 仮 */}</div>\n)\n', 2, 'apps/x/src/a.tsx'],
      ['f();// UNVERIFIED(V01-§2.4): 仮\n', 1, FILE],
      ['let x = 1; /* a */// UNVERIFIED(V01-§2.4): 仮\n', 1, FILE],
    ] as const) {
      expect(ledgerHits('[]\n', code(text, path), TRACKED), text).toEqual([`${path}:${line} [台帳に無い印: UNVERIFIED(V01-§2.4)。${LEDGER} に 1 行足す]`])
    }
    // 閉じた /* の後と、文字列の中の // と /* は注にしない (URL・glob)
    expect(scanMarks(code("/* a */ const u = 'https://x/UNVERIFIED(V01-§2.4)'\nconst g = 'src/**/*.ts UNVERIFIED(V01-§2.4)'\n")).marks).toEqual([])
  })

  it('印の無い仮の実装の行を落とす (答えの出た行に印が残る・答えの fixture が無い・場所を追跡していない、も)', () => {
    expect(ledgerHits(ledgerOf(ROW), code('fn f() {}\n'), TRACKED))
      .toEqual([`${LEDGER}:2 [印の無い仮の実装の行: ${FILE} に UNVERIFIED(V01-§2.4) が無い]`])
    expect(ledgerHits(ledgerOf({ ...ROW, answer: FIXTURE }), code('// UNVERIFIED(V01-§2.4)\nfn f() {} // UNVERIFIED(V01-§2.4)\n'), TRACKED))
      .toEqual([`${LEDGER}:2 [答えの出た行の印が残っている: ${FILE}:1・2 の印を消す]`])
    expect(ledgerHits(ledgerOf({ ...ROW, answer: 'conformance/fixtures/none.json' }), code(''), TRACKED))
      .toEqual([`${LEDGER}:2 [答えの fixture を追跡していない: conformance/fixtures/none.json]`])
    expect(ledgerHits(ledgerOf(ROW), MARKED, new Set([FIXTURE])))
      .toEqual([`${LEDGER}:2 [印の場所 (at) を追跡していない: ${FILE}]`])
  })

  it('形の崩れた印を落とす (前の形の UNVERIFIED: に [要実機] を書いた物も。注の塊の 2 行目・全角のコロン・ほかの区切り)', () => {
    for (const text of [
      '/// UNVERIFIED (V01-§2.4): 仮',
      '/// UNVERIFIED V01-§2.4: 仮',
      '/// UNVERIFIED v01-§2.4: 仮',
      '/// UNVERIFIED v1-§2.4: 仮',
      '/// UNVERIFIED-V01-§2.4: 仮',
      '/// UNVERIFIED(V01-§2.4: 仮',
      '/// UNVERIFIED（V01-§2.4）: 仮',
      '/// UNVERIFIED[V01-§2.4]: 仮',
      '/// UNVERIFIED「V01-§2.4」: 仮',
      '/// UNVERIFIED【V01-§2.4】: 仮',
      '/// UNVERIFIED:(V01-§2.4) 仮',
      '/// UNVERIFIED：(V01-§2.4) 仮',
      '/// UNVERIFIED: (V01-§2.4) 仮',
      '/// UNVERIFIED: [V01-§2.4] 仮',
      '/// UNVERIFIED: (v01-§2.4) 仮',
      '/// UNVERIFIED [要実機] のまま。',
      '/// UNVERIFIED [要実機(P3)] のまま。',
      '/// UNVERIFIED [要実機、§8 P3] のまま。',
      '/// UNVERIFIED: V01-§2.4 の仮置き',
      '/// UNVERIFIED：V01-§2.4 の仮置き',
      '/// UNVERIFIED: コマンドと操作の前後は [要実機] のまま (19 §4.1)。',
      '/// UNVERIFIED：コマンドと操作の前後は [要実機] のまま。',
      '/// UNVERIFIED コマンドと操作の前後は [要実機] のまま。',
      '/// UNVERIFIED。コマンドと操作の前後は [要実機] のまま。',
      '/// UNVERIFIED: コマンドと操作の前後は\n/// [要実機] のまま (19 §4.1)。\nfn f() {}',
      '/// UNVERIFIED: 前後は [要実機: §8 P3] のまま。',
      '/// UNVERIFIED: 前後は [要実機 PG1] のまま。',
      '/// UNVERIFIED：前後は\n/// [要実機：§8 P-3] のまま。',
      '/// UNVERIFIED: 前後は [要実機: 区間 C と区間 A の前後。§8 の P14 と\n/// P17 で確かめる] のまま。',
      '/** UNVERIFIED: 前後は\n *\n * [要実機] のまま。\n */',
      '/* UNVERIFIED: 前後は\n   [要実機] のまま。 */',
      'fn f() {} // UNVERIFIED: [要実機] のまま',
    ]) {
      const hits = ledgerHits('[]\n', code(text), TRACKED)
      expect(hits, text).toHaveLength(1)
      expect(hits[0], text).toMatch(/^crates\/x\/src\/a\.rs:1 \[(印の形が崩れている|メモの \[要実機\] の仮置きは)/)
    }
    // toml の注でも
    expect(ledgerHits('[]\n', code('# UNVERIFIED: 前後は\n# [要実機] のまま\n', 'crates/x/Cargo.toml'), TRACKED)).toHaveLength(1)
    // 印のある塊でも、コロンで続く仮置きの行に [要実機] があれば落とす (1 つ目を印にし、2 つ目を前の形のまま書いた物)
    const two = '/// UNVERIFIED(V01-§2.4): 1 つ目は [要実機] のまま。\n/// UNVERIFIED: 2 つ目も [要実機] のまま。\n/// UNVERIFIED：3 つ目は [要実機: §8 P3]。\nfn f() {}\n'
    expect(ledgerHits(ledgerOf(ROW), code(two), TRACKED)).toEqual([2, 3].map(i =>
      `${FILE}:${i} [メモの [要実機] の仮置きは UNVERIFIED(V01-§2.4) の形にし、台帳に載せる] ${two.split('\n')[i - 1]}`))
    // 印のある塊の、すぐ後に [要実機] を書いた 2 つ目も落とす (崩れた印)
    const bracket = '/// UNVERIFIED(V01-§2.4): 1 つ目は [要実機] のまま。\n/// UNVERIFIED [要実機] 2 つ目のまま。\nfn f() {}\n'
    expect(ledgerHits(ledgerOf(ROW), code(bracket), TRACKED))
      .toEqual([`${FILE}:2 [印の形が崩れている (UNVERIFIED(V01-§2.4) の形)] ${bracket.split('\n')[1]}`])
  })

  it('節の書き方の誤りを落とす (印の中と、台帳の memo)', () => {
    for (const memo of [
      'V1-§2.4', 'V01-2.4', 'V01 §2.4', 'V01§2.4', 'v01-§2.4', 'V20-§1', 'V00-§1', 'V01-§2.04', 'V01-§02.4',
      'V01-§2.4.', 'V01-§', '19 §4.1', 'V01-§2.4・V01-§4.10', 'V01-§2.4 の P14',
      'V09-§a.7', 'V09-§AB.1', 'V09-§A7', 'V09-§付録A.7', 'V01-§2.4#1', 'V01-§2.4#', 'V01-§2.4#02', 'V01-§#2', 'V01-§2.4#2#3',
    ]) {
      const hits = ledgerHits('[]\n', code(`// UNVERIFIED(${memo}): 仮`), TRACKED)
      expect(hits, memo).toEqual([`${FILE}:1 [節の書き方が違う (V01-§2.4 の形): ${memo}] // UNVERIFIED(${memo}): 仮`])
      const row = ledgerHits(ledgerOf({ ...ROW, memo }), code(''), TRACKED)
      expect(row, memo).toEqual([`${LEDGER}:2 [節の書き方が違う (V01-§2.4 の形): ${JSON.stringify(memo)}]`])
    }
  })

  it('台帳の JSON の形の崩れを落とす (読めない・配列でない・1 件 1 行でない・欄と型・重なり)', () => {
    const one = (ledger: string) => ledgerHits(ledger, MARKED, TRACKED)
    const ok = `  ${JSON.stringify(ROW)}`
    expect(one('[\n' + ok + ',\n]\n')[0]).toMatch(/JSON として読めない/)
    expect(one(JSON.stringify({ probes: [ROW] }) + '\n')[0]).toMatch(/JSON の配列でない/)
    expect(one('[ ]\n\n')).toHaveLength(2)   // 空の台帳の形と、印が台帳に無い
    // 2 件を 1 行に並べる・1 件を 2 行に割る・「[」の行に 1 件目を書く
    const other = { ...ROW, at: 'crates/x/src/b.rs' }
    const tracked = new Set([...TRACKED, other.at])
    const files = [...MARKED, ...code('// UNVERIFIED(V01-§2.4)\n', other.at)]
    expect(ledgerHits(ledgerOf(ROW, other), files, tracked)).toEqual([])
    expect(ledgerHits(`[\n${ok}, ${JSON.stringify(other)}\n]\n`, files, tracked).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    const split = JSON.stringify(ROW).replace('"item"', '\n  "item"')
    expect(one(`[\n  ${split}\n]\n`).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    expect(one(`[${JSON.stringify(ROW)}\n]\n`).some(h => h.includes('1 行目を ['))).toBe(true)
    expect(one(`[\n${ok}\n\n]\n`).some(h => h.includes('1 行に 1 件ずつ'))).toBe(true)
    // 欄が無い・決めていない欄・型の誤り。形の合わない行は照らし合わせない (印のほうは台帳に無い印になる)
    const { answer: _a, ...noAnswer } = ROW
    for (const [bad, what] of [
      [noAnswer, '欄が無い: answer'],
      [{ ...ROW, line: 119 }, '決めていない欄: line'],
      [{ ...ROW, item: '' }, 'item は空でない文字列'],
      [{ ...ROW, at: 3 }, 'at はコードのファイル'],
      [{ ...ROW, at: 'docs/x.md' }, 'at はコードのファイル'],
      [{ ...ROW, probes: 'P14' }, 'probes は'],
      [{ ...ROW, probes: ['P14', 'P14'] }, 'probes は'],
      [{ ...ROW, probes: ['P 14'] }, 'probes は'],
      [{ ...ROW, probes: [''] }, 'probes は'],
      [{ ...ROW, probes: [14] }, 'probes は'],
      [{ ...ROW, answer: '' }, 'answer は null か'],
      [{ ...ROW, answer: 1 }, 'answer は null か'],
      [{ ...ROW, answer: 'packages/x/answer.json' }, 'answer は null か'],
      [{ ...ROW, answer: 'conformance/fixtures/answer.txt' }, 'answer は null か'],
      [{ ...ROW, answer: 'conformance/pending-probes.json' }, 'answer は null か'],
      [{ ...ROW, simCommit: 'develop' }, 'simCommit は'],
      [{ ...ROW, simCommit: '90454E' }, 'simCommit は'],
      ['V01-§2.4', '1 件は JSON のオブジェクト'],
    ] as const) {
      const hits = one(ledgerOf(bad))
      expect(hits, what).toHaveLength(2)
      expect(hits[0], what).toContain(`${LEDGER}:2 [${what}`)
      expect(hits[1], what).toContain('台帳に無い印')
    }
    // 同じ鍵の行が 2 つ
    expect(one(ledgerOf(ROW, { ...ROW, item: '別の内容' }))).toEqual([`${LEDGER}:3 [2 行目と同じ鍵 (V01-§2.4・${FILE})]`])
  })
})
