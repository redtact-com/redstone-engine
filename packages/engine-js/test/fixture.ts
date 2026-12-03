/**
 * fixture の実行器 (wasm 版)。native の実行器 (crates/rse-cli/src/fixture.rs) と同じ数え方・同じ断り方にする。
 *
 * - 初めの盤面は tick −1 の状態。t = 0 では step を呼ばず、tick 0 の入力だけを入れて読む。
 *   step を呼ぶのは t ≧ 1 だけ (19 §4.1・conformance/fixtures/SOURCES.md)。
 * - 盤面は更新を出さずに置く (load の settled)。点いていないコンパレーターは、値 0 の BE と一緒に入る。
 * - 初めの盤面の点いたコンパレーターは断る (実行器は新しい世界へ読むので、点いたコンパレーターを含む盤面は必ず断る。書く時点の
 *   状態と同じなら断らない、が効くのは窓口 rse_load の読み直しだけ)。BE の値を運ぶ欄 (comparators) をまだ読まないので、出力値が
 *   決まらない (docs/architecture.md §6)。load が UNIMPLEMENTED を返して 1 つも置かないので、最初の読めないマスを探して、
 *   native と同じ文で断る。今の表で当たるのは、点いたコンパレーターだけ。
 * - 期待は変化のあった tick の差分。差分を積んだ盤面と、領域の全マスを毎 tick 比べる。書いていないマスは空気。
 * - 実際の盤面は、変化の窓 (rse_changes) だけで直した写しである。wasm から 1 マスずつ読む関数は無いので、
 *   変化の列の抜け (書き出さなかった変化) と違う状態は、ここで不一致として出る。余り (変わっていないマスの
 *   書き出し) は写しを変えないので出ない。余りが無いこと (正味の変化) は rse-wasm と rse-core の単体テストが見る。
 * - 状態コードが立ったら不一致と同じに扱う。
 * - 表に無いブロック・知らない入力・読まない欄は、エラーで止める。文は native と同じにする。
 * - skipUntil と skipReason は読む。skipUntil は redstone-sim の TS の CI で it.skip にする印、skipReason はその理由の文で、
 *   単独では飛ばない。どちらも実機の正解ではない。文字列であることだけを確かめ、比べ方は変えない (合わなければ合わないと出す)。
 * - 読む入力は use・place・break で、どれも区間 A。同じ tick の中は書いてある順に当てる。形と断り方は native の冒頭の注のとおり
 *   (V04 §8 と redstone-sim#458)。撮る側の欄 (hand)・setblock・範囲ほかは断る。
 * - place の block は 26.3 の記録 (置いた直後に読み直した状態) で、期待である。エンジンに渡す要求は、block の名前と face・facing だけに
 *   削り (requestOf)、置いた後のマスを block と全部の値で比べる。違えば「記録と違う place」として報告に出し、合わないとする。
 *   窓口は受け付けたか (accepted) を返さないので、place の前後で変化の列を読み切り、そのマスが変わったかを見る。「(マスが変わらない)」の
 *   札が付くのは、断られた時と、受けた物がその入力の連鎖で消えた時 (V04 §4.13)。空気を壊す break は、受けて何もしない。
 * - place と break の座標が領域の外・place の座標が高さの外か格子の枠の外なら、盤面を進める前に断る (runFixture)。
 * - 断る順は「ticks を超える tick → 領域の外の入力 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠」
 *   (native と同じ)。
 * - startGameTime は読むが、持つだけ。世界の時計は 0 から始まるままで、報告も変わらない。
 * - 数は整数の字面だけを読む。JSON.parse は `8.0`・`-0`・`1e1` を 8・0・10 にするので、reviver で字面 (context.source) を見て、
 *   整数の字面でない数を印 (NOT_INTEGER) に替える。印は数でも文字列でもオブジェクトでもないので、どの欄でも native
 *   (serde_json が浮動小数として読み、整数として取り出せない) と同じ文で断られる。
 * - `ticks` を超える tick の入力・期待・予約の列は、回す前に断る (native の Fixture.run と同じ所・同じ文)。
 * - 毎 tick、状態を読む時点 (tick t の相と、tick t の入力の後。native の run_observed と同じ) で `observe` を呼ぶ。状態の
 *   要約を読む試験が使う。変化は読み切ってあるので、窓口を呼んでよい。報告には入らない。
 * - 毎 tick、比べた後に世界の時計 (gameTime) を読んで報告に残す。合否には入れない (native の報告に無い)。
 *   時計を読むと変化の窓が古くなるので、変化を読み切った後に読む。
 * - 初めの盤面の組み方は差し替えられる (既定は blocks を load の settled で置く)。置く入力で組む試験が使う。
 */

import type { Engine } from '../src/engine'
import { ABI_STATUS, ENGINE_STATUS, EngineError, SECTION, type Section, statusNames } from '../src/abi'
import type { RustWorld } from '../src/world'

export interface Pos {
  readonly x: number
  readonly y: number
  readonly z: number
}

export interface Fixture {
  name: string
  mcVersion: string
  ticks: number
  from: Pos
  to: Pos
  blocks: { pos: Pos; state: number }[]
  /** fixture に書いてある並びのまま */
  inputs: FixtureInput[]
  expect: { tick: number; changes: { pos: Pos; block: string }[] }[]
  /** 撮った時の tick 0 の gameTime。持つだけで、何にも使わない (冒頭の注) */
  startGameTime?: number
  /** 予約の列。書いてなければ比べない */
  queue?: Queue
}

/** 予約 1 件の値 (残り遅延・優先度・番号) */
export interface Due {
  delay: number
  priority: number
  order: number
}
/** 1 tick の列。鍵は columnKey の字 */
export type Column = Map<string, { pos: Pos; kind: string } & Due>
/** 読んだ queue と orderTotal */
export interface Queue {
  columns: { tick: number; column: Column }[]
  total: number
}
/** 1 件の違い。どちらかに無ければ undefined */
export interface WrongTick {
  tick: number
  pos: Pos
  kind: string
  expect?: Due
  actual?: Due
}
export interface QueueReport {
  /** 比べた予約の数 (世界の側の、全 tick の合計) */
  compared: number
  wrong: WrongTick[]
  /** 世界の側の基準 − 回し始めのカウンター (記録の側は 0 と決まっている。列が 1 度も出なければ 0) */
  base: number
  total: { expect: number; actual: number }
}

/** 入力 1 件。place の block は、書いてある記録のまま (要求に削るのは回す所の requestOf) */
export type FixtureInput = { tick: number; section: Section; pos: Pos } & (
  | { kind: 'use' }
  | { kind: 'place'; block: number }
  | { kind: 'break' }
)

export interface Mismatch {
  tick: number
  pos: Pos
  expect: string
  actual: string
}

/** 記録と違う結果になった place (冒頭の注) */
export interface PlaceMismatch {
  tick: number
  pos: Pos
  /** 記録 (fixture の block) */
  expect: string
  /** 置いた後のマス */
  actual: string
  /** 置く前と後で、マスが変わらない */
  unchanged: boolean
}

export interface Report {
  name: string
  ticks: number
  /** step を呼んだ回数。t = 0 では呼ばないので、ticks と同じになる */
  stepped: number
  /** 比べたマスの数 (tick ごとの領域の全マスの合計) */
  compared: number
  mismatches: Mismatch[]
  /** 状態コードが立った tick と、その値 */
  statuses: [number, number][]
  /** 記録と違う結果になった place (当てた順) */
  places: PlaceMismatch[]
  /** 予約の列の比べ (queue を持つ fixture だけ) */
  queue?: QueueReport
  /** tick 0〜ticks の各回の、比べた後に読んだ世界の時計 (gameTime) */
  times: number[]
}

/** 初めの盤面を、空の世界に組む。組んだ変化は読まずに残す (実行器が変化の窓で写しを作る) */
export type Build = (world: RustWorld, f: Fixture, engine: Engine) => void

/** 毎 tick、状態を読む時点で呼ぶ関数 (冒頭の注) */
export type Observe = (tick: number, world: RustWorld) => void

export function passed(r: Report): boolean {
  return r.mismatches.length === 0 && r.statuses.length === 0 && r.places.length === 0 && (r.queue === undefined || queuePassed(r.queue))
}

const queuePassed = (q: QueueReport) => q.wrong.length === 0 && q.base === 0 && q.total.expect === q.total.actual
const showDue = (d: Due | undefined) => (d ? `残り ${d.delay}・優先度 ${d.priority}・番号 ${d.order}` : 'なし')

/**
 * native の Report の Display と同じ形で書く。行の並びは、頭の項と同じ (不一致 → 状態コード → place → 予約 → 番号の基準 → 番号の合計)。
 * 頭の 3 つ目からの項は、その違いがある時だけ書く。一致の時は、queue を持つ物だけ、予約の件数と番号の合計も書く
 */
export function formatReport(r: Report): string {
  const q = r.queue
  if (passed(r)) {
    const queue = q ? `・予約 ${q.compared} 件・番号の合計 ${q.total.actual}` : ''
    return `${r.name}: 一致 (tick 0〜${r.ticks}・${r.compared} マス${queue})`
  }
  const places = r.places.length > 0 ? `・記録と違う place ${r.places.length} 件` : ''
  const wrong = q && q.wrong.length > 0 ? `・合わない予約 ${q.wrong.length} 件` : ''
  const base = q && q.base !== 0 ? '・番号の基準が違う' : ''
  const total = q && q.total.expect !== q.total.actual ? '・番号の合計が違う' : ''
  const lines = [`${r.name}: 不一致 ${r.mismatches.length} マス・状態コード ${r.statuses.length} 件${places}${wrong}${base}${total}`]
  for (const m of r.mismatches) {
    lines.push(`  tick ${m.tick} (${m.pos.x}, ${m.pos.y}, ${m.pos.z}): 期待 ${m.expect} / 実際 ${m.actual}`)
  }
  for (const [tick, status] of r.statuses) lines.push(`  tick ${tick}: 状態コード ${statusNames(status).join(' | ')}`)
  for (const p of r.places) {
    const mark = p.unchanged ? ' (マスが変わらない)' : ''
    lines.push(`  tick ${p.tick} の place (${p.pos.x}, ${p.pos.y}, ${p.pos.z})${mark}: 期待 ${p.expect} / 実際 ${p.actual}`)
  }
  for (const w of q?.wrong ?? []) {
    const at = `(${w.pos.x}, ${w.pos.y}, ${w.pos.z}) ${w.kind}`
    lines.push(`  tick ${w.tick} の予約 ${at}: 期待 ${showDue(w.expect)} / 実際 ${showDue(w.actual)}`)
  }
  if (base !== '') lines.push(`  番号の基準: 期待 0 / 実際 ${q?.base}`)
  if (total !== '') lines.push(`  番号の合計: 期待 ${q?.total.expect} / 実際 ${q?.total.actual}`)
  return lines.join('\n')
}

const ROOT_KEYS = ['name', 'description', 'mcVersion', 'skipUntil', 'skipReason', 'ticks', 'region', 'blocks', 'inputs', 'expect', 'queue', 'orderTotal', 'startGameTime', 'generated']
const REGION_KEYS = ['from', 'to']
const BLOCK_KEYS = ['pos', 'block']
const USE_INPUT_KEYS = ['tick', 'pos', 'action']
/** 撮る側の欄 (hand) は読まない */
const PLACE_INPUT_KEYS = ['tick', 'pos', 'action', 'block']
const BREAK_INPUT_KEYS = ['tick', 'pos', 'action']
const EXPECT_KEYS = ['tick', 'changes']
const CHANGE_KEYS = ['pos', 'block']
const COLUMN_KEYS = ['tick', 'entries']
const ENTRY_KEYS = ['pos', 'block', 'fluid', 'delay', 'priority', 'order']

type Json = Record<string, unknown>

/** 整数の字面。serde_json は、これに当たる字面 (`-0` を除く) だけを整数として読む */
const INTEGER_LITERAL = /^-?(?:0|[1-9][0-9]*)$/
/** 整数の字面でない数 (`8.0`・`-0`・`1e1` ほか) の代わりに置く印。どの型の確かめにも通らない */
const NOT_INTEGER = Symbol('整数の字面でない数')

/**
 * JSON を読む。整数の字面でない数は NOT_INTEGER にする (冒頭の注)。
 * f64 に収まらない数 (1e400・2e308・309 桁の整数ほか) は、JSON.parse が ±Infinity にする。native の serde_json は、
 * どの欄の数でも JSON を読む所で断る (読まない欄の description・generated でも) ので、ここで JSON の読めない物として断る。
 * 文の頭の「JSON が読めない:」は native と同じで、後ろは違う (native は serde_json の文と位置
 * 「number out of range at line 5 column 16」、こちらは「数が f64 に収まらない (字面)」)。
 * 下に 0 へ潰れる数 (1e-400) は、両方とも読める (整数の字面でないので、読む欄では断る)
 */
function parseJson(json: string): unknown {
  return JSON.parse(json, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    const source = context?.source
    if (!Number.isFinite(value)) throw new Error(`数が f64 に収まらない (${source ?? value})`)
    // 字面を渡さない JSON.parse では、整数の字面かを見分けられない。黙って通さない。
    if (source === undefined) throw new Error('数の字面を読めない (JSON.parse の reviver に source が来ない)')
    return INTEGER_LITERAL.test(source) && source !== '-0' ? value : NOT_INTEGER
  })
}

function onlyKnown(value: unknown, place: string, known: string[]): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${place} がオブジェクトでない`)
  // native (serde_json の Map) と同じく、名前の UTF-8 のバイト順に並べて出す (sort() の既定は UTF-16 の順で、BMP の外の字で逆になる)。
  const extra = Object.keys(value)
    .filter(k => !known.includes(k))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  if (extra.length > 0) throw new Error(`${place} に読まない欄がある: ${extra.join(', ')}`)
  return value as Json
}

/** オブジェクトでない値も「欄が無い」と読む (native の serde_json の Value::get と同じ) */
function field(value: unknown, name: string): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, name)) {
    throw new Error(`欄 ${name} が無い`)
  }
  return (value as Json)[name]
}

function text(value: unknown, name: string): string {
  const v = field(value, name)
  if (typeof v !== 'string') throw new Error(`欄 ${name} が文字列でない`)
  return v
}

/** 書いてなくてもよい文字列の欄。書いてあれば文字列であること (中身は使わない。native の optional_text と同じ) */
function optionalText(value: Json, name: string): void {
  if (Object.hasOwn(value, name)) text(value, name)
}

function list(value: unknown, name: string): unknown[] {
  const v = field(value, name)
  if (!Array.isArray(v)) throw new Error(`欄 ${name} が配列でない`)
  return v
}

function tickOf(value: unknown, name: string): number {
  const v = field(value, name)
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new Error(`欄 ${name} が 0 以上の整数でない`)
  return v
}

/**
 * 書いてなくてもよい時刻の欄。書いてあれば、0 以上の整数の字面であること (null も断る。native の optional_game_time と同じ)。
 * 上限は、f64 がどの整数も字面のとおりに持てる 2^53 − 1
 */
function optionalGameTime(value: Json, name: string): number | undefined {
  if (!Object.hasOwn(value, name)) return undefined
  const v = value[name]
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`欄 ${name} が 0 以上の整数でない`)
  return v
}

function posOf(value: unknown, name: string): Pos {
  const v = field(value, name)
  const ok = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= -0x80000000 && n <= 0x7fffffff
  if (!Array.isArray(v) || v.length !== 3 || !v.every(ok)) throw new Error(`欄 ${name} が整数 3 つの配列でない`)
  return { x: v[0], y: v[1], z: v[2] }
}

function integer(value: unknown, name: string, min: number, max: number, what: string): number {
  const v = field(value, name)
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`欄 ${name} が ${what}でない`)
  return v
}

const columnKey = (p: Pos, kind: string) => `${p.x},${p.y},${p.z} ${kind}`

/** 最上位の queue と orderTotal (1 組) を読む。どちらも無ければ undefined (native の Queue::read と同じ) */
function readQueue(root: Json, engine: Engine): Queue | undefined {
  const [has, hasTotal] = ['queue', 'orderTotal'].map(k => Object.hasOwn(root, k))
  if (!has && !hasTotal) return undefined
  if (!hasTotal) throw new Error('queue があるのに orderTotal が無い')
  if (!has) throw new Error('orderTotal があるのに queue が無い')
  const columns: Queue['columns'] = []
  const unknown: string[] = []
  const fluids: string[] = []
  for (const item of list(root, 'queue')) {
    onlyKnown(item, 'queue の項目', COLUMN_KEYS)
    const tick = integer(item, 'tick', -0x80000000, 0xffffffff, '0 以上の整数')
    if (tick < 0) throw new Error('queue に負の tick がある (初めの盤面に残る予約は、実行器が作れない)')
    const last = columns.at(-1)
    if (last && last.tick >= tick) throw new Error(`queue の tick ${tick} が、前の ${last.tick} より大きくない`)
    const entries = list(item, 'entries')
    if (entries.length === 0) throw new Error(`queue の tick ${tick} の entries が空 (0 件の tick は書かない)`)
    const column: Column = new Map()
    // 重なりを見る鍵には、block か fluid かの別も入れる (同じ位置に block の water と fluid の water が並ぶのは正しい記録)。
    const seen = new Set<string>()
    for (const entry of entries) {
      const e = onlyKnown(entry, 'queue の予約', ENTRY_KEYS)
      const pos = posOf(e, 'pos')
      const isBlock = Object.hasOwn(e, 'block')
      if (isBlock === Object.hasOwn(e, 'fluid')) throw new Error('queue の予約が block か fluid の一方だけを持っていない')
      const kind = text(e, isBlock ? 'block' : 'fluid')
      const got = isBlock ? engine.tryResolve(kind) : undefined
      const known = got?.ok === true && engine.states.block(got.state).name === kind
      const names = isBlock ? unknown : fluids
      if (!known && !names.includes(kind)) names.push(kind)
      const delay = integer(e, 'delay', 1, 0x7fffffff, '1 以上の整数')
      const priority = integer(e, 'priority', -3, 3, '-3〜3 の整数')
      const order = integer(e, 'order', 0, Number.MAX_SAFE_INTEGER, '0 以上の整数')
      const k = columnKey(pos, kind)
      const id = `${isBlock ? 'block' : 'fluid'} ${k}`
      if (seen.has(id)) throw new Error(`queue の tick ${tick} に、(${pos.x}, ${pos.y}, ${pos.z}) の ${kind} の予約が 2 つある`)
      seen.add(id)
      column.set(k, { pos, kind, delay, priority, order })
    }
    columns.push({ tick, column })
  }
  if (fluids.length > 0) throw new Error(`queue に流体の予約がある: ${fluids.join(', ')}`)
  if (unknown.length > 0) throw new Error(`queue に状態表に無いブロック: ${unknown.join(', ')}`)
  return { columns, total: integer(root, 'orderTotal', 0, Number.MAX_SAFE_INTEGER, '0 以上の整数') }
}

type Entry = { pos: Pos; kind: string } & Due
type Ticks = ReturnType<RustWorld['scheduledTicks']>['ticks']

/**
 * 世界に残っている予約の一覧 (キューの並び) を、列にする。番号は引く前の値 (native の column_of と同じ)。
 * 1 つの世界で鍵は重ならない (V02 §4.2) が、それも比べる規則なので、鍵ごとに一覧の 1 件目を列に入れ、重なった 2 件目からは別に返す (畳まない)
 */
function columnOf(ticks: Ticks, now: number, engine: Engine): [Column, Entry[]] {
  const column: Column = new Map()
  const doubled: Entry[] = []
  for (const { x, y, z, block, priority, trigger, order } of ticks) {
    const kind = engine.states.block(block).name
    const pos = { x, y, z }
    const entry = { pos, kind, delay: trigger - now, priority, order }
    const k = columnKey(pos, kind)
    if (column.has(k)) doubled.push(entry)
    else column.set(k, entry)
  }
  return [column, doubled]
}

const baseOf = (column: Column) => Math.min(...[...column.values()].map(d => d.order))

/** 鍵の順: y・z・x・種類の名前 (native の BTreeMap と同じ。名前は ASCII だけ) */
const byKey = (a: { pos: Pos; kind: string }, b: { pos: Pos; kind: string }) =>
  a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.pos.x - b.pos.x || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)

/** 回しながら比べる所 (native の Watch と同じ) */
class Watch {
  readonly #queue: Queue
  readonly #start: number
  readonly #engine: Engine
  #base: number | undefined
  readonly #report: QueueReport

  /** 初めの盤面を組んだ後・tick 0 の入力の前に作る */
  constructor(queue: Queue, world: RustWorld, engine: Engine) {
    this.#queue = queue
    this.#engine = engine
    this.#start = world.scheduledTicks().nextOrder
    this.#report = { compared: 0, wrong: [], base: 0, total: { expect: queue.total, actual: 0 } }
  }

  tick(tick: number, world: RustWorld): void {
    this.#compare(tick, world.scheduledTicks().ticks, world.gameTime())
  }

  /** 予約の一覧 (キューの並び: 発火 tick・優先度・番号) と、その時の gameTime を、書いてある列と比べる */
  #compare(tick: number, ticks: Ticks, now: number): void {
    // 基準は、畳む前の全部から取る。
    if (this.#base === undefined && ticks.length > 0) this.#base = Math.min(...ticks.map(t => t.order))
    const [got, doubled] = columnOf(ticks, now, this.#engine)
    const [first] = this.#queue.columns
    const wantBase = first ? baseOf(first.column) : 0
    this.#report.compared += ticks.length
    const want: Column = this.#queue.columns.find(c => c.tick === tick)?.column ?? new Map()
    const due = (d: Due | undefined, base: number): Due | undefined =>
      d && { delay: d.delay, priority: d.priority, order: d.order - base }
    const all = [...new Map([...want, ...got]).values()].sort(byKey)
    for (const { pos, kind } of all) {
      const k = columnKey(pos, kind)
      const [expect, actual] = [due(want.get(k), wantBase), due(got.get(k), this.#base ?? 0)]
      if (showDue(expect) !== showDue(actual)) this.#report.wrong.push({ tick, pos, kind, expect, actual })
      for (const d of doubled.filter(d => columnKey(d.pos, d.kind) === k)) {
        this.#report.wrong.push({ tick, pos, kind, expect: undefined, actual: due(d, this.#base ?? 0) })
      }
    }
  }

  finish(world: RustWorld): QueueReport {
    this.#report.base = this.#base === undefined ? 0 : this.#base - this.#start
    this.#report.total.actual = world.scheduledTicks().nextOrder - this.#start
    return this.#report
  }
}

/** fixture の JSON を読む。名前は wasm (rse_resolve) で解決する */
export function parseFixture(json: string, engine: Engine): Fixture {
  let parsed: unknown
  try {
    parsed = parseJson(json)
  } catch (e) {
    throw new Error(`JSON が読めない: ${(e as Error).message}`)
  }
  const root = onlyKnown(parsed, 'fixture', ROOT_KEYS)
  const region = onlyKnown(field(root, 'region'), 'region', REGION_KEYS)
  const [a, b] = [posOf(region, 'from'), posOf(region, 'to')]

  // 表に無いブロックは、全部集めてから断る (19 §3.1 の「未知」の段)。
  const blocks: Fixture['blocks'] = []
  const unknown: string[] = []
  for (const entry of list(root, 'blocks')) {
    const e = onlyKnown(entry, 'blocks の項目', BLOCK_KEYS)
    const name = text(e, 'block')
    const got = engine.tryResolve(name)
    if (got.ok) blocks.push({ pos: posOf(e, 'pos'), state: got.state })
    else if (!unknown.includes(name)) unknown.push(name)
  }
  if (unknown.length > 0) throw new Error(`状態表に無いブロック: ${unknown.join(', ')}`)

  // use (右クリック)・place・break は、どれもプレイヤーの操作 (区間 A。19 §4.1)。
  // place の表に無いブロックは、blocks と同じく、全部の入力を読んでから断る (expect を読む前)。
  const inputs: Fixture['inputs'] = []
  for (const e of list(root, 'inputs')) {
    const pos = posOf(e, 'pos')
    const action = text(e, 'action')
    if (action === 'use') {
      onlyKnown(e, 'inputs の項目 (use)', USE_INPUT_KEYS)
      inputs.push({ tick: tickOf(e, 'tick'), section: 'A', pos, kind: 'use' })
    } else if (action === 'place') {
      onlyKnown(e, 'inputs の項目 (place)', PLACE_INPUT_KEYS)
      const name = text(e, 'block')
      const got = engine.tryResolve(name)
      if (got.ok && engine.states.has(got.state, 'AIR')) throw new Error('inputs の place の block が空気')
      if (!got.ok && !unknown.includes(name)) unknown.push(name)
      const tick = tickOf(e, 'tick')
      if (got.ok) inputs.push({ tick, section: 'A', pos, kind: 'place', block: got.state })
    } else if (action === 'break') {
      onlyKnown(e, 'inputs の項目 (break)', BREAK_INPUT_KEYS)
      inputs.push({ tick: tickOf(e, 'tick'), section: 'A', pos, kind: 'break' })
    } else {
      throw new Error(`対応していない入力: ${action}`)
    }
  }
  if (unknown.length > 0) throw new Error(`inputs の place に状態表に無いブロック: ${unknown.join(', ')}`)

  const expect: Fixture['expect'] = []
  for (const entry of list(root, 'expect')) {
    const e = onlyKnown(entry, 'expect の項目', EXPECT_KEYS)
    const changes = list(e, 'changes').map(c => {
      const change = onlyKnown(c, 'changes の項目', CHANGE_KEYS)
      return { pos: posOf(change, 'pos'), block: text(change, 'block') }
    })
    expect.push({ tick: tickOf(e, 'tick'), changes })
  }

  const queue = readQueue(root, engine)

  // 読む順は native と同じにする (どちらの欄も崩れている時に、同じ文で断るため)。
  const name = text(root, 'name')
  const mcVersion = text(root, 'mcVersion')
  const ticks = tickOf(root, 'ticks')
  // TS の CI の飛ばす印と、その理由の文。中身は使わず、比べ方を変えない (冒頭の注)。
  optionalText(root, 'skipUntil')
  optionalText(root, 'skipReason')
  const startGameTime = optionalGameTime(root, 'startGameTime')
  return {
    name,
    mcVersion,
    ticks,
    from: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    to: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
    blocks,
    inputs,
    expect,
    startGameTime,
    queue,
  }
}

/**
 * tick `t` の入力を、適用する順で返す。1.21.1 で撮った fixture は書いてある並びのまま、
 * それ以外は区間の順 (C → A ほか) に安定に並べる (native の inputs_at と同じ。V01 §2.4)。
 */
function inputsAt(f: Fixture, t: number): Fixture['inputs'] {
  const now = f.inputs.filter(i => i.tick === t)
  if (!f.mcVersion.startsWith('1.21')) now.sort((p, q) => SECTION[p.section] - SECTION[q.section])
  return now
}

const key = (p: Pos) => `${p.x},${p.y},${p.z}`

function* region(f: Fixture): Generator<Pos> {
  for (let y = f.from.y; y <= f.to.y; y++) {
    for (let z = f.from.z; z <= f.to.z; z++) {
      for (let x = f.from.x; x <= f.to.x; x++) yield { x, y, z }
    }
  }
}

/**
 * fixture の並びで 1 マスずつ置き、最初に置けないマス (高さの外・格子の枠の外) を返す (native の check_blocks のアと同じマス)。
 * 枠は箱の広さだけで決まるので、空気でないマスは、決まった 1 つ (石) にして置く (checkRoom と同じ)。元の状態のまま置くと、
 * 点いたコンパレーターは断られて試しの世界に入らず、格子が広がらないので、その先の枠の外を見失う。
 * 空気は空気のまま置く (何も無い所の空気は格子を広げない。石にすると、置けるはずのマスを置けないと言う)
 */
function firstUnplaceable(f: Fixture, engine: Engine): Pos | undefined {
  const stone = engine.resolve('stone')
  const probe = engine.createWorld()
  try {
    for (const b of f.blocks) {
      try {
        probe.load([{ ...b.pos, state: engine.states.has(b.state, 'AIR') ? b.state : stone }])
      } catch (e) {
        if (e instanceof EngineError && e.status & ABI_STATUS.OUT_OF_WORLD) return b.pos
        throw e
      }
    }
    return undefined
  } finally {
    probe.dispose()
  }
}

/**
 * fixture の並びで、元の状態のまま 1 マスずつ読み込み、最初に読めないマス (load が UNIMPLEMENTED を返す件) を返す
 * (native の check_blocks のイと同じマス)。前の件は試しの世界に入っているので、比べる相手は、その件を書く時点の状態になる。
 * 全部が置けると分かった後 (load が OUT_OF_WORLD を投げなかった後) にだけ呼ぶ
 */
function firstUnloadable(f: Fixture, engine: Engine): Pos | undefined {
  const probe = engine.createWorld()
  try {
    return f.blocks.find(b => (probe.load([{ ...b.pos, state: b.state }]) & ENGINE_STATUS.UNIMPLEMENTED) !== 0)?.pos
  } finally {
    probe.dispose()
  }
}

/** 既定の組み方: fixture の blocks を、更新を出さずに置く (load の settled)。置けないマス → 読めないマスの順に断る */
export const loadBlocks: Build = (world, f, engine) => {
  let status: number
  try {
    status = world.load(f.blocks.map(b => ({ ...b.pos, state: b.state })))
  } catch (e) {
    // load は全部か無しかなので、native と同じ文 (最初に置けないマスの座標) のために、1 マスずつ置き直して探す。
    const at = e instanceof EngineError && e.status & ABI_STATUS.OUT_OF_WORLD ? firstUnplaceable(f, engine) : undefined
    if (at === undefined) throw e
    throw new Error(`(${at.x}, ${at.y}, ${at.z}) に置けない (高さか格子の枠の外)`)
  }
  if (status & ENGINE_STATUS.UNIMPLEMENTED) {
    // 1 つも置かれていない。最初の読めないマスを探す。
    const at = firstUnloadable(f, engine)
    if (at !== undefined) throw new Error(`(${at.x}, ${at.y}, ${at.z}) の点いたコンパレーターを読み込めない (BE の値を運ぶ欄がまだ無い)`)
  }
  if (status !== 0) throw new Error(`置いた時に状態コード ${statusNames(status).join(' | ')}`)
}

/** `ticks` を超える tick の入力・期待・予約の列を断る。入力・期待・予約の列の順に見て、最初の 1 つを出す (native の check_ticks と同じ) */
function checkTicks(f: Fixture): void {
  const input = f.inputs.find(i => i.tick > f.ticks)
  if (input !== undefined) throw new Error(`inputs の tick ${input.tick} が ticks (${f.ticks}) を超える`)
  const expected = f.expect.find(e => e.tick > f.ticks)
  if (expected !== undefined) throw new Error(`expect の tick ${expected.tick} が ticks (${f.ticks}) を超える`)
  const column = f.queue?.columns.find(c => c.tick > f.ticks)
  if (column !== undefined) throw new Error(`queue の tick ${column.tick} が ticks (${f.ticks}) を超える`)
}

/** 領域の外の place と break を断る。書いてある順に見て、最初の 1 つを出す (native の check_region と同じ) */
function checkRegion(f: Fixture): void {
  for (const { kind, pos } of f.inputs) {
    if (kind === 'use') continue
    const inside = (['x', 'y', 'z'] as const).every(a => f.from[a] <= pos[a] && pos[a] <= f.to[a])
    if (!inside) throw new Error(`inputs の ${kind} (${pos.x}, ${pos.y}, ${pos.z}) が領域の外にある`)
  }
}

/**
 * 高さの外・格子の枠の外の place を断る。書いてある順に見て、最初の 1 つを出す (native の check_room と同じ)。
 * 窓口に「置けるか」を聞く口は無いので、試しの世界に、初めの盤面と place のマスを 1 マスずつ読み込んで見る。
 * 枠は箱の広さだけで決まるので、どのマスも、空気でない決まった 1 つ (石) にする
 */
function checkRoom(f: Fixture, engine: Engine): void {
  const places = f.inputs.filter(i => i.kind === 'place')
  if (places.length === 0) return
  const stone = engine.resolve('stone')
  const probe = engine.createWorld()
  try {
    probe.load(f.blocks.filter(b => !engine.states.has(b.state, 'AIR')).map(b => ({ ...b.pos, state: stone })))
    for (const { pos } of places) {
      try {
        probe.load([{ ...pos, state: stone }])
      } catch (e) {
        if (!(e instanceof EngineError && e.status & ABI_STATUS.OUT_OF_WORLD)) throw e
        throw new Error(`inputs の place (${pos.x}, ${pos.y}, ${pos.z}) に置けない (高さか格子の枠の外)`)
      }
    }
  } finally {
    probe.dispose()
  }
}

/**
 * place の記録 (置いた直後に読み直した状態) から、エンジンに渡す要求を作る。native の request_of と同じ。
 * 残すのは、ブロックと、プレイヤーの操作で決まる値 (面に付く素子の face と facing・リピーターの facing。V09 §4.1・V07 §4.13) だけで、
 * ほかは既定の値にする。操作で決まる値がほかにある素子を入れる時に、ここへ足す (足し忘れると、置いた後のマスが記録と合わない)
 */
export function requestOf(record: number, engine: Engine): number {
  const [block, props = ''] = engine.states.name(record).replace(/\]$/, '').split('[')
  const kept = props.split(',').filter(p => p.startsWith('face=') || p.startsWith('facing='))
  return engine.resolve(kept.length > 0 ? `${block}[${kept.join(',')}]` : block)
}

/**
 * wasm の世界で回して、毎 tick の領域の全マスを期待と比べる。初めの盤面は `build` で組む。
 * `ticks` を超える tick・領域の外の place と break・初めの盤面の置けないマスと点いたコンパレーター・高さか格子の枠の外の place は、
 * 読んだ時でなく、ここで盤面を進める前に断る
 * (ticks → 領域 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠の順。読んだ後に写しを変えた試験でも、黙って残さない)
 */
export function runFixture(f: Fixture, engine: Engine, build: Build = loadBlocks, observe: Observe = () => {}): Report {
  checkTicks(f)
  checkRegion(f)
  const air = engine.states.name(0)
  const board = new Map<string, string>()
  for (const pos of region(f)) board.set(key(pos), air)
  for (const b of f.blocks) {
    // 領域の外のブロックは置くだけで、比べない。
    if (board.has(key(b.pos))) board.set(key(b.pos), engine.states.name(b.state))
  }

  const world = engine.createWorld()
  try {
    // 実際の盤面の写し。変化の窓だけで直す。
    const actual = new Map<string, number>()
    const sync = () => {
      const w = world.changes()
      for (let i = 0; i < w.count; i++) actual.set(`${w.x(i)},${w.y(i)},${w.z(i)}`, w.state(i))
    }
    const at = (pos: Pos) => actual.get(key(pos)) ?? 0
    build(world, f, engine)
    sync()
    checkRoom(f, engine)

    const report: Report = { name: f.name, ticks: f.ticks, stepped: 0, compared: 0, mismatches: [], statuses: [], places: [], times: [] }
    /** 入力 1 件を世界に当て、立った状態コードを返す (native の apply と同じ) */
    const apply = (tick: number, input: FixtureInput): number => {
      const { section, pos } = input
      if (input.kind === 'use') return world.use(pos.x, pos.y, pos.z, section)
      if (input.kind === 'break') return world.breakBlock(pos.x, pos.y, pos.z, section)
      // 前の入力までの変化を読み切ってから置き、置いた分の変化を読む (冒頭の注)。
      sync()
      const before = at(pos)
      const status = world.place(pos.x, pos.y, pos.z, requestOf(input.block, engine), section)
      sync()
      const after = at(pos)
      const unchanged = after === before
      if (unchanged || after !== input.block) {
        report.places.push({ tick, pos, expect: engine.states.name(input.block), actual: engine.states.name(after), unchanged })
      }
      return status
    }
    const watch = f.queue && new Watch(f.queue, world, engine)
    for (let t = 0; t <= f.ticks; t++) {
      // 初めの盤面は tick −1 の状態。t = 0 では進めず、tick 0 の入力だけを入れる。
      let status = 0
      if (t > 0) {
        status |= world.step(1)
        report.stepped++
      }
      for (const input of inputsAt(f, t)) status |= apply(t, input)
      if (status !== 0) report.statuses.push([t, status])
      sync()
      observe(t, world)
      watch?.tick(t, world)
      for (const e of f.expect) {
        if (e.tick !== t) continue
        for (const c of e.changes) {
          if (!board.has(key(c.pos))) throw new Error(`tick ${t} の期待 (${c.pos.x}, ${c.pos.y}, ${c.pos.z}) が領域の外にある`)
          board.set(key(c.pos), c.block)
        }
      }
      for (const pos of region(f)) {
        const expect = board.get(key(pos)) as string
        const got = engine.states.name(at(pos))
        report.compared++
        if (expect !== got) report.mismatches.push({ tick: t, pos, expect, actual: got })
      }
      // 変化は上の sync で読み切った。時計を読むと窓は古くなるが、もう使わない。
      report.times.push(world.gameTime())
    }
    if (watch) report.queue = watch.finish(world)
    return report
  } finally {
    world.dispose()
  }
}

export function runFixtureJson(json: string, engine: Engine): Report {
  return runFixture(parseFixture(json, engine), engine)
}
