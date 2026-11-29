import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/**
 * view-3d の wheel の道は、IsometricView の canvas の listener 1 つだけ (#24)。
 *
 * 移す元は、3D の wheel を canvas の listener と React の onWheel (useCamera の 3D 用) の 2 つで受けていた。
 * 1 回の wheel で寄りが 2 回分動き、引ける上限も後から効く React の道の 200 で切られていた。
 * 残すのは canvas の listener (preventDefault・描く予約・引ける上限の zoomLimit を持つ)。
 *
 * 構文木で見る物 (注と文字列は数えない。apps/web/src/player.test.ts の「画面は時計を読まない」と同じ形):
 * - 道の数: JSX の onWheel・onWheelCapture 属性と、wheel・mousewheel・DOMMouseScroll の addEventListener
 *   (`x.addEventListener(…)`・前置きの無い `addEventListener(…)`・`x['addEventListener'](…)`) を数え、1 つだけ
 * - その道の付ける先が canvas で、受ける関数のどこかで preventDefault と requestDraw を呼ぶ (枝ごとには見ない)
 * - 受ける関数の中の `….distance` への代入ごとに、右辺の Math.min の引数に zoomLimit() の呼び出しがあり、
 *   数の字 (200 ほか) を直に置いていない。アプリの盤面 (16 × 16) では zoomLimit も 200 なので、3D の上限を
 *   2D と同じ zoomLimit にそろえたことは e2e に出ない。ここで守る (寄りの量と描き直しは e2e/edges.spec.ts の (8) が見る)
 *
 * 拾わない形: `onwheel` への代入・props を広げて渡す形・名前を変数で渡す addEventListener。
 * zoomLimit() を変数に入れてから Math.min に渡す形は、上限の見張りが落とす (厳しい側に倒す)。
 * ファイルは拡張子で .ts と .tsx を読み分け (packages/board/test/guard.test.ts と同じ)、構文の誤りが無いことも見る
 * (.ts の `<T>(v: T) => v` や `<型>値` を TSX として読むと、その後ろを黙って取りこぼすため)。
 */

const SRC = fileURLToPath(new URL('../src/', import.meta.url))

/** src の下の .ts・.tsx (試験を除く)。道筋は src からの物 (区切りは /) */
function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name)
    if (e.isDirectory()) return sources(path)
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [relative(SRC, path).split(sep).join('/')] : []
  })
}

/** wheel の名前 (今の wheel と、古いブラウザの mousewheel・DOMMouseScroll) */
const WHEEL_EVENTS: ReadonlySet<string> = new Set(['wheel', 'mousewheel', 'DOMMouseScroll'])

/** canvas の listener が受ける関数のどこかで呼ぶ物 (preventDefault・描く予約) */
const LISTENER_CALLS = ['preventDefault', 'requestDraw'] as const

/** 受ける関数の中の `….distance` への代入 1 つと、その上限の問題 (無ければ空) */
interface DistanceLimit {
  /** 行の番号 (1 から) */
  readonly line: number
  readonly problems: readonly string[]
}

/** wheel の道 1 つ。listener なら、付ける先 (前置きが無ければ空の文字列)・名前・受ける関数で呼んでいない物・上限 */
interface WheelPath {
  readonly kind: 'jsx' | 'listener'
  /** 行の番号 (1 から) */
  readonly line: number
  readonly receiver?: string
  readonly event?: string
  readonly missing?: readonly string[]
  readonly limits?: readonly DistanceLimit[]
}

/** 拡張子で .ts と .tsx を読み分ける */
const scriptKindOf = (fileName: string) => (fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

/** 構文の誤り (行の番号と文)。読み分けは拡張子で、型は見ない */
function syntaxErrors(fileName: string, text: string): string[] {
  const out = ts.transpileModule(text, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.Preserve },
  })
  return (out.diagnostics ?? []).map(d => {
    const line = d.file !== undefined && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0
    return `${fileName}:${line} ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`
  })
}

const isFunction = (n: ts.Node | undefined): n is ts.ArrowFunction | ts.FunctionExpression =>
  n !== undefined && (ts.isArrowFunction(n) || ts.isFunctionExpression(n))

/** 名前の関数 (`const 名前 = (…) => …`・`function 名前`)。同じ名前が 2 つ以上あれば決められないので undefined */
function functionNamed(sf: ts.SourceFile, name: string): ts.Node | undefined {
  const found: ts.Node[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && isFunction(node.initializer)) {
      found.push(node.initializer)
    } else if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found.push(node)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return found.length === 1 ? found[0] : undefined
}

/** 関数の中で呼んでいる名前 (`名前(…)` と `….名前(…)`) */
function calledNames(fn: ts.Node): Set<string> {
  const names = new Set<string>()
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isIdentifier(callee)) names.add(callee.text)
      else if (ts.isPropertyAccessExpression(callee)) names.add(callee.name.text)
    }
    ts.forEachChild(node, walk)
  }
  walk(fn)
  return names
}

/** `Math.min(…)` の呼び出しか */
const isMathMin = (n: ts.Node): n is ts.CallExpression =>
  ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
  && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Math' && n.expression.name.text === 'min'

/** 数の字 (`200`・`-1` ほか) */
const isNumberLiteral = (n: ts.Node): boolean =>
  ts.isNumericLiteral(n) || (ts.isPrefixUnaryExpression(n) && ts.isNumericLiteral(n.operand))

/** 引数のない `zoomLimit()` の呼び出しか */
const isZoomLimitCall = (n: ts.Node): boolean =>
  ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'zoomLimit'

/** 受ける関数の中の `….distance` への代入ごとに、上限の問題を挙げる */
function distanceLimits(sf: ts.SourceFile, fn: ts.Node): DistanceLimit[] {
  const out: DistanceLimit[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node)
      && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'distance') {
      const problems: string[] = []
      if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) problems.push(`${node.operatorToken.getText(sf)} で変えている (Math.min で収めない)`)
      const mins: ts.CallExpression[] = []
      const collect = (n: ts.Node): void => {
        if (isMathMin(n)) mins.push(n)
        ts.forEachChild(n, collect)
      }
      collect(node.right)
      if (mins.length === 0) problems.push('Math.min で収めていない')
      for (const m of mins) {
        if (!m.arguments.some(isZoomLimitCall)) problems.push(`${m.getText(sf)} の引数に zoomLimit() が無い`)
        for (const a of m.arguments.filter(isNumberLiteral)) problems.push(`${m.getText(sf)} の引数に数の字 ${a.getText(sf)} を直に置いている`)
      }
      out.push({ line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, problems })
    }
    ts.forEachChild(node, walk)
  }
  walk(fn)
  return out
}

/** addEventListener の呼び出しなら、付ける先 (前置きが無ければ空の文字列)。ほかは null */
function listenerReceiver(sf: ts.SourceFile, call: ts.CallExpression): string | null {
  const callee = call.expression
  if (ts.isIdentifier(callee)) return callee.text === 'addEventListener' ? '' : null
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === 'addEventListener' ? callee.expression.getText(sf) : null
  if (ts.isElementAccessExpression(callee)) {
    const key = callee.argumentExpression
    return ts.isStringLiteralLike(key) && key.text === 'addEventListener' ? callee.expression.getText(sf) : null
  }
  return null
}

/**
 * wheel の道 (構文木で拾う。注と文字列は拾わない):
 * - JSX の `onWheel`・`onWheelCapture` 属性
 * - wheel・mousewheel・DOMMouseScroll の addEventListener (名前は文字列か、置き換えの無いテンプレート)
 */
function wheelPaths(fileName: string, text: string): WheelPath[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true, scriptKindOf(fileName))
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const out: WheelPath[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && /^onWheel(Capture)?$/.test(node.name.text)) {
      out.push({ kind: 'jsx', line: lineOf(node) })
    }
    if (ts.isCallExpression(node)) {
      const receiver = listenerReceiver(sf, node)
      const [type, handler] = node.arguments
      if (receiver !== null && type !== undefined && ts.isStringLiteralLike(type) && WHEEL_EVENTS.has(type.text)) {
        const fn = isFunction(handler) ? handler
          : handler !== undefined && ts.isIdentifier(handler) ? functionNamed(sf, handler.text) : undefined
        const called = fn === undefined ? new Set<string>() : calledNames(fn)
        out.push({
          kind: 'listener',
          line: lineOf(node),
          receiver,
          event: type.text,
          missing: LISTENER_CALLS.filter(c => !called.has(c)),
          limits: fn === undefined ? [] : distanceLimits(sf, fn),
        })
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return out
}

describe('wheel の道 (#24)', () => {
  it('packages/view-3d/src の wheel の道は、IsometricView の canvas の listener 1 つだけ。受ける関数は preventDefault と requestDraw を呼び、寄りの代入 (3D の枝と 2D の枝) はどちらも zoomLimit() で収める', () => {
    const files = sources()
    expect(files).toContain('IsometricView.tsx')
    expect(files).toContain('renderer/useCamera.ts')
    const texts = files.map(f => ({ file: f, text: readFileSync(join(SRC, f), 'utf-8') }))
    expect(texts.flatMap(({ file, text }) => syntaxErrors(file, text)), '構文の誤り (見張りが取りこぼす)').toEqual([])
    const paths = texts.flatMap(({ file, text }) => wheelPaths(file, text).map(p => ({ file, ...p })))
    const where = paths.map(p => `${p.file}:${p.line} (${p.kind})`).join('\n')
    expect(paths.map(p => ({ file: p.file, kind: p.kind })), `wheel の道が 1 つでない\n${where}`)
      .toEqual([{ file: 'IsometricView.tsx', kind: 'listener' }])
    const [path] = paths
    expect(path).toMatchObject({ receiver: 'canvas', event: 'wheel' })
    expect(path.missing, '受ける関数で呼んでいない物').toEqual([])
    const limits = path.limits ?? []
    expect(limits.filter(l => l.problems.length > 0), '寄りの代入の上限 (IsometricView.tsx の行と問題)').toEqual([])
    expect(limits, '寄りの代入は 3D の枝と 2D の枝の 2 つ').toHaveLength(2)
  })

  it('見張りが効くこと: JSX の 2 つの属性と、3 つの名前・3 つの呼び方の addEventListener を拾い、注・文字列・ほかの種類は拾わない', () => {
    const kinds = (text: string) => wheelPaths('x.tsx', text).map(p => p.kind)
    expect(kinds('const a = <canvas onWheel={f} />\nconst b = <div onWheelCapture={g}>x</div>')).toEqual(['jsx', 'jsx'])
    const listeners = wheelPaths('x.tsx', [
      "el.addEventListener('wheel', f, { passive: false })",
      'window.addEventListener(`wheel`, g)',
      "addEventListener('wheel', h)",
      "el['addEventListener']('wheel', h)",
      "el?.addEventListener('mousewheel', h)",
      "doc.body.addEventListener('DOMMouseScroll', h)",
    ].join('\n'))
    expect(listeners.map(p => [p.kind, p.receiver, p.event])).toEqual([
      ['listener', 'el', 'wheel'],
      ['listener', 'window', 'wheel'],
      ['listener', '', 'wheel'],
      ['listener', 'el', 'wheel'],
      ['listener', 'el', 'mousewheel'],
      ['listener', 'doc.body', 'DOMMouseScroll'],
    ])
    expect(kinds([
      "// canvas.addEventListener('wheel', f)",
      '/* <canvas onWheel={f} /> */',
      "const s = '<canvas onWheel={f} />'",
      "const t = \"x.addEventListener('wheel', f)\"",
      "el.addEventListener('pointerdown', f)",
      "el.removeEventListener('wheel', f)",
      "el['removeEventListener']('mousewheel', f)",
      'const c = <canvas onPointerDown={f} onScroll={g} />',
    ].join('\n'))).toEqual([])
  })

  it('見張りが効くこと: .ts は TS として読む (`<T>(v: T) => v`・`<型>値` の後ろも拾う)。同じ文を .tsx として読むと構文の誤りになる', () => {
    for (const text of [
      "const id = <T>(v: T) => v\nel.addEventListener('wheel', h)",
      "const n = <number>v\nel.addEventListener('wheel', h)",
    ]) {
      expect(syntaxErrors('x.ts', text), text).toEqual([])
      expect(wheelPaths('x.ts', text).map(p => p.kind), text).toEqual(['listener'])
      expect(syntaxErrors('x.tsx', text).length, text).toBeGreaterThan(0)
    }
  })

  it('見張りが効くこと: listener の付ける先と、受ける関数 (名前で渡しても、その場で書いても) で呼んでいない物を拾う', () => {
    const one = (text: string) => {
      const paths = wheelPaths('x.tsx', text)
      expect(paths).toHaveLength(1)
      return paths[0]
    }
    const full = 'const h = (e: WheelEvent) => { e.preventDefault(); requestDraw(); d.distance = Math.min(zoomLimit(), d.distance) }\n'
    expect(one(`${full}canvas.addEventListener('wheel', h)`)).toMatchObject({ receiver: 'canvas', missing: [] })
    expect(one("canvas.addEventListener('wheel', function (e) { e.preventDefault() })").missing).toEqual(['requestDraw'])
    expect(one("const h = () => { d = 1 }\nwindow.addEventListener('wheel', h)"))
      .toMatchObject({ receiver: 'window', missing: ['preventDefault', 'requestDraw'] })
    // 受ける関数が見つからない (同じ名前が 2 つ・外から来た関数) 時は、全部を呼んでいないとみなし、代入も見ない
    expect(one(`${full}${full}canvas.addEventListener('wheel', h)`)).toMatchObject({ missing: [...LISTENER_CALLS], limits: [] })
    expect(one("canvas.addEventListener('wheel', props.onWheel)")).toMatchObject({ missing: [...LISTENER_CALLS], limits: [] })
  })

  it('見張りが効くこと: 寄りの代入ごとに、Math.min の引数の zoomLimit() と数の字を見る (3D の枝だけ 200・zoomLimit() と 200 を並べる形を拾う)', () => {
    /** IsometricView の受ける関数と同じ形 (3D の枝と 2D の枝)。`d3`・`d2` は Math.min の引数 */
    const handler = (d3: string, d2: string) => [
      'const h = (e: WheelEvent) => {',
      '  e.preventDefault()',
      '  requestDraw()',
      '  if (!topDown) {',
      `    cam.distance = Math.max(3, Math.min(${d3}, cam.distance + e.deltaY * 0.05))`,
      '    return',
      '  }',
      `  cam.distance = Math.max(3, Math.min(${d2}, oldDist * factor))`,
      '}',
      "canvas.addEventListener('wheel', h)",
    ].join('\n')
    const problems = (text: string) => wheelPaths('x.tsx', text)[0].limits?.map(l => [l.line, l.problems])
    expect(problems(handler('zoomLimit()', 'zoomLimit()'))).toEqual([[5, []], [8, []]])
    // 3D の枝だけ 200 (直す前の React の道と同じ上限)
    expect(problems(handler('200', 'zoomLimit()'))).toEqual([[5, [
      'Math.min(200, cam.distance + e.deltaY * 0.05) の引数に zoomLimit() が無い',
      'Math.min(200, cam.distance + e.deltaY * 0.05) の引数に数の字 200 を直に置いている',
    ]], [8, []]])
    // zoomLimit() と並べて 200 で切る
    expect(problems(handler('zoomLimit(), 200', 'zoomLimit()'))).toEqual([[5, [
      'Math.min(zoomLimit(), 200, cam.distance + e.deltaY * 0.05) の引数に数の字 200 を直に置いている',
    ]], [8, []]])
    // Math.min で収めない形
    expect(problems("const h = (e: WheelEvent) => { cam.distance += e.deltaY }\ncanvas.addEventListener('wheel', h)"))
      .toEqual([[1, ['+= で変えている (Math.min で収めない)', 'Math.min で収めていない']]])
    expect(problems("const h = (e: WheelEvent) => { cam.distance = Math.max(3, cam.distance + e.deltaY) }\ncanvas.addEventListener('wheel', h)"))
      .toEqual([[1, ['Math.min で収めていない']]])
  })
})
