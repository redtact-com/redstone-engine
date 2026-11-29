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
 * アプリの盤面 (16 × 16) では zoomLimit も 200 なので、上限の違いは e2e に出ない。上限は
 * 「道は zoomLimit を読む canvas の listener 1 つ」をここで見て守る (寄りの量と描き直しは e2e/edges.spec.ts の (8) が見る)。
 * 道は構文木で数え、注と文字列は数えない (apps/web/src/player.test.ts の「画面は時計を読まない」と同じ形)。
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

/** wheel の道 1 つ。listener なら、付ける先 (`canvas` ほか) と、受ける関数で呼んでいない物 */
interface WheelPath {
  readonly kind: 'jsx' | 'listener'
  /** 行の番号 (1 から) */
  readonly line: number
  readonly receiver?: string
  readonly missing?: readonly string[]
}

/** canvas の listener が受ける関数で呼ぶ物 (preventDefault・描く予約・引ける上限) */
const LISTENER_CALLS = ['preventDefault', 'requestDraw', 'zoomLimit'] as const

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

/**
 * wheel の道 (構文木で拾う。注と文字列は拾わない):
 * - JSX の `onWheel`・`onWheelCapture` 属性
 * - `….addEventListener('wheel', …)` (名前は文字列か、置き換えの無いテンプレート)
 */
function wheelPaths(fileName: string, text: string): WheelPath[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX)
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const out: WheelPath[] = []
  const walk = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && /^onWheel(Capture)?$/.test(node.name.text)) {
      out.push({ kind: 'jsx', line: lineOf(node) })
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'addEventListener') {
      const [type, handler] = node.arguments
      if (type !== undefined && ts.isStringLiteralLike(type) && type.text === 'wheel') {
        const fn = isFunction(handler) ? handler
          : handler !== undefined && ts.isIdentifier(handler) ? functionNamed(sf, handler.text) : undefined
        const called = fn === undefined ? new Set<string>() : calledNames(fn)
        out.push({
          kind: 'listener',
          line: lineOf(node),
          receiver: node.expression.expression.getText(sf),
          missing: LISTENER_CALLS.filter(c => !called.has(c)),
        })
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return out
}

describe('wheel の道 (#24)', () => {
  it('packages/view-3d/src の wheel の道は、IsometricView の canvas の listener 1 つだけ (preventDefault・requestDraw・zoomLimit を呼ぶ)', () => {
    const files = sources()
    expect(files).toContain('IsometricView.tsx')
    expect(files).toContain('renderer/useCamera.ts')
    const paths = files.flatMap(f => wheelPaths(f, readFileSync(join(SRC, f), 'utf-8')).map(p => ({ file: f, ...p })))
    const where = paths.map(p => `${p.file}:${p.line} (${p.kind})`).join('\n')
    expect(paths.map(p => ({ file: p.file, kind: p.kind })), `wheel の道が 1 つでない\n${where}`)
      .toEqual([{ file: 'IsometricView.tsx', kind: 'listener' }])
    expect(paths[0].receiver).toBe('canvas')
    expect(paths[0].missing, '受ける関数で呼んでいない物').toEqual([])
  })

  it('見張りが効くこと: JSX の onWheel・onWheelCapture と addEventListener の wheel を拾い、注・文字列・ほかの種類は拾わない', () => {
    const kinds = (text: string) => wheelPaths('x.tsx', text).map(p => p.kind)
    expect(kinds('const a = <canvas onWheel={f} />\nconst b = <div onWheelCapture={g}>x</div>')).toEqual(['jsx', 'jsx'])
    expect(kinds("el.addEventListener('wheel', f, { passive: false })\nwindow.addEventListener(`wheel`, g)"))
      .toEqual(['listener', 'listener'])
    expect(kinds([
      "// canvas.addEventListener('wheel', f)",
      '/* <canvas onWheel={f} /> */',
      "const s = '<canvas onWheel={f} />'",
      "const t = \"x.addEventListener('wheel', f)\"",
      "el.addEventListener('pointerdown', f)",
      "el.removeEventListener('wheel', f)",
      'const c = <canvas onPointerDown={f} onScroll={g} />',
    ].join('\n'))).toEqual([])
  })

  it('見張りが効くこと: listener の付ける先と、受ける関数 (名前で渡しても、その場で書いても) で呼んでいない物を拾う', () => {
    const one = (text: string) => {
      const paths = wheelPaths('x.tsx', text)
      expect(paths).toHaveLength(1)
      return paths[0]
    }
    const full = 'const h = (e: WheelEvent) => { e.preventDefault(); requestDraw(); d = Math.min(zoomLimit(), d) }\n'
    expect(one(`${full}canvas.addEventListener('wheel', h)`)).toMatchObject({ receiver: 'canvas', missing: [] })
    expect(one("canvas.addEventListener('wheel', function (e) { e.preventDefault(); requestDraw() })").missing)
      .toEqual(['zoomLimit'])
    expect(one("const h = () => { d = Math.min(200, d) }\nwindow.addEventListener('wheel', h)"))
      .toMatchObject({ receiver: 'window', missing: ['preventDefault', 'requestDraw', 'zoomLimit'] })
    // 受ける関数が見つからない (同じ名前が 2 つ・外から来た関数) 時は、全部を呼んでいないとみなす
    expect(one(`${full}${full}canvas.addEventListener('wheel', h)`).missing).toEqual([...LISTENER_CALLS])
    expect(one("canvas.addEventListener('wheel', props.onWheel)").missing).toEqual([...LISTENER_CALLS])
  })
})
