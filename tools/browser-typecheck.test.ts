import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/**
 * ブラウザの入口の型検査 (tsconfig.browser.json。#14) が効いていることの見張り。
 *
 * 効き目は `"types": []` と、対象のファイルが @types/node をたどらないことに乗っている。どちらかが崩れても
 * (`"types": []` を消してルートの `types: ["node"]` を継ぐ・対象のファイルが vite の型を読む) `npm run typecheck` は
 * 黙って通るので、設定を型検査器で読み、(a) 読むファイルに @types/node が無いこと、(b) Node の物を書いた仮のファイルが
 * 落ちること、を見る。
 *
 * ファイルの中の三重スラッシュの指示は、設定の `types` と `lib` では止まらない。`types=node` で @types/node を読み込む形は
 * (a) が読むファイルの一覧で拾い、`lib=esnext` で lib を広げる形は (a) が読む lib の一覧で拾う。
 * board と view-3d は依存の見張りでも拾う。engine-js には依存の見張りが無いので、engine-js で拾うのは (a) だけ。
 *
 * apps/web の src も対象にした (#15)。apps/web/src/engine.ts は `?url` の型のために vite/client を三重スラッシュで読むので、
 * vite の型のうち client の物 (client.d.ts と types/ の下。Node の型を読まない) だけは (a) で通す。
 * Vite に依る書き方 (`?url` ほかの問い付きの import・vite/client の参照・import.meta.env / glob / hot) が
 * engine.ts の外に無いことも見る。
 */

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function configOf(name: string): ts.ParsedCommandLine {
  const path = join(REPO_DIR, name)
  const read = ts.readConfigFile(path, ts.sys.readFile)
  if (read.error) throw new Error(`${name} が読めない: ${ts.flattenDiagnosticMessageText(read.error.messageText, '\n')}`)
  const cfg = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_DIR, undefined, path)
  expect(cfg.errors, name).toEqual([])
  return cfg
}

/** repo からの道筋 (区切りは /) */
const repoPath = (f: string) => relative(REPO_DIR, f).split(sep).join('/')

/** 読むと Node の型の束を持ち込む物 (@types/node と、それを読む vite・vitest の型) */
const NODE_TYPES = /(^|\/)node_modules\/(@types\/node|vite|vitest)\//

/**
 * vite の型のうち、通してよい client の物 (apps/web/src/engine.ts の `/// <reference types="vite/client" />` が読む)。
 * apps/web が入れた vite (8) の物だけ。ルートの vite (vitest の 5) の物は通さない
 */
const VITE_CLIENT = /^apps\/web\/node_modules\/vite\/(client\.d\.ts|types\/[^/]+\.d\.ts)$/

/** Vite に依る書き方を置いてよいファイル (#15 の決め事) */
const VITE_ONLY_FILE = 'apps/web/src/engine.ts'

/**
 * Vite に依る書き方の場所 (行の番号は 1 から)。問い付きの import (`?url`・`?raw` ほか。動的な import も)・
 * vite の型の参照 (`/// <reference types="vite/…" />`)・`import.meta.env` / `glob` / `hot`。注と文字列の中は拾わない
 */
function viteHits(fileName: string, text: string): string[] {
  const hits: string[] = []
  const info = ts.preProcessFile(text, true, true)
  const lineOf = (pos: number) => text.slice(0, pos).split('\n').length
  for (const f of info.importedFiles) if (f.fileName.includes('?')) hits.push(`${fileName}:${lineOf(f.pos)} import '${f.fileName}'`)
  for (const t of info.typeReferenceDirectives) if (/^vite(\/|$)/.test(t.fileName)) hits.push(`${fileName}:${lineOf(t.pos)} types=${t.fileName}`)
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true)
  const walk = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)
      && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && ['env', 'glob', 'hot'].includes(node.name.text)) {
      hits.push(`${fileName}:${lineOf(node.getStart(sf))} import.meta.${node.name.text}`)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return hits
}

/** 仮のファイル (board の src の中にあるとして解く。手元の盤面には置かない) */
const PROBE = join(REPO_DIR, 'packages', 'board', 'src', '__probe__.ts')

/** 仮のファイル 1 つだけを根にした program */
function probeProgram(cfg: ts.ParsedCommandLine, text: string): { program: ts.Program; sf: ts.SourceFile } {
  const host = ts.createCompilerHost(cfg.options)
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (name, lang, ...rest) =>
    (resolve(name) === PROBE ? ts.createSourceFile(name, text, lang) : getSourceFile(name, lang, ...rest))
  const fileExists = host.fileExists.bind(host)
  host.fileExists = name => resolve(name) === PROBE || fileExists(name)
  const program = ts.createProgram([PROBE], cfg.options, host)
  const sf = program.getSourceFile(PROBE)
  if (!sf) throw new Error('仮のファイルが program に入っていない')
  return { program, sf }
}

/** 仮のファイルを足した program の、仮のファイルの誤りの番号 */
function probeCodes(cfg: ts.ParsedCommandLine, text: string): number[] {
  const { program, sf } = probeProgram(cfg, text)
  return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(d => d.code).sort()
}

/** program が読んだ TS の lib のファイル (lib.es2023.d.ts など) の名前 */
function libsOf(program: ts.Program): string[] {
  return program.getSourceFiles().map(sf => repoPath(sf.fileName))
    .filter(f => /(^|\/)node_modules\/typescript\/lib\/lib\.[^/]*\.d\.ts$/.test(f))
    .map(f => f.slice(f.lastIndexOf('/') + 1))
    .sort()
}

/** Node の型が無い時の誤り (`Buffer`・`process` の名前と、`node:fs` のモジュール。どちらも「Do you need to install type definitions for node?」) */
const NO_NODE_TYPES = 2591

describe('ブラウザの入口の型検査 (tsconfig.browser.json)', () => {
  it('設定: types は空・lib は ES2023・DOM・DOM.Iterable。対象は 3 つのパッケージと apps/web の src で、node.ts と試験は入らない', () => {
    const cfg = configOf('tsconfig.browser.json')
    expect(cfg.options.types).toEqual([])
    expect(cfg.options.lib).toEqual(['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'])
    const files = cfg.fileNames.map(repoPath)
    for (const dir of ['packages/engine-js/src/', 'packages/board/src/', 'packages/view-3d/src/', 'apps/web/src/']) {
      expect(files.some(f => f.startsWith(dir)), dir).toBe(true)
    }
    expect(files).toContain('packages/engine-js/src/index.ts')
    expect(files).toContain('packages/view-3d/src/IsometricView.tsx')
    expect(files).toContain('apps/web/src/main.tsx')
    expect(files).toContain(VITE_ONLY_FILE)
    expect(files).not.toContain('packages/engine-js/src/node.ts')
    expect(files.filter(f => /\.test\.[cm]?tsx?$/.test(f) || !/^(packages|apps)\/[^/]+\/src\//.test(f))).toEqual([])
  })

  it('npm run typecheck は、ルートの設定とブラウザの設定の両方を回す', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_DIR, 'package.json'), 'utf-8')) as { scripts: Record<string, string> }
    expect(pkg.scripts.typecheck).toContain('tsc -p tsconfig.json')
    expect(pkg.scripts.typecheck).toContain('tsc -p tsconfig.browser.json')
  })

  it('(a) 読むファイルに @types/node (と vite・vitest の型。vite の client の型のほか) が無く、lib は設定の lib から広がらない', () => {
    const cfg = configOf('tsconfig.browser.json')
    const program = ts.createProgram(cfg.fileNames, cfg.options)
    const files = program.getSourceFiles().map(sf => repoPath(sf.fileName))
    expect(files.length).toBeGreaterThan(cfg.fileNames.length)   // lib と依存の型も読んでいる
    expect(files.filter(f => NODE_TYPES.test(f) && !VITE_CLIENT.test(f))).toEqual([])
    // 通すのは apps/web/src/engine.ts が読む vite/client の物で、実際に読んでいる (見張りが空回りしていない)
    expect(files).toContain('apps/web/node_modules/vite/client.d.ts')
    // lib は、何も書かない仮のファイル 1 つの program と同じ (どこかの `/// <reference lib=… />` で広がっていない)
    const libs = libsOf(probeProgram(cfg, 'export {}').program)
    expect(libs).toContain('lib.es2023.d.ts')
    expect(libs).not.toContain('lib.esnext.d.ts')
    expect(libsOf(program)).toEqual(libs)
    // 見張りが効くこと: ルートの設定 (types: ["node"]) では @types/node を読む
    const root = configOf('tsconfig.json')
    const rootFiles = ts.createProgram(cfg.fileNames, root.options).getSourceFiles().map(sf => repoPath(sf.fileName))
    expect(rootFiles.some(f => NODE_TYPES.test(f))).toBe(true)
  }, 60_000)

  it('(b) Buffer・process・node:fs を書いた仮のファイルは、ブラウザの設定だけで落ちる', () => {
    const browser = configOf('tsconfig.browser.json')
    const root = configOf('tsconfig.json')
    const probes = {
      Buffer: 'export const a = Buffer.alloc(1)',
      process: 'export const b = process.env.X',
      'node:fs': "import { readFileSync } from 'node:fs'\nexport const c = readFileSync",
    }
    expect(probeCodes(browser, probes.Buffer)).toEqual([NO_NODE_TYPES])
    expect(probeCodes(browser, probes.process)).toEqual([NO_NODE_TYPES])
    expect(probeCodes(browser, probes['node:fs'])).toEqual([NO_NODE_TYPES])
    for (const [name, text] of Object.entries(probes)) expect(probeCodes(root, text), name).toEqual([])
    // 何も Node の物を書かなければ、ブラウザの設定でも通る
    expect(probeCodes(browser, 'export const d: Uint8Array = new TextEncoder().encode("x")')).toEqual([])
  }, 60_000)

  it('ファイルの中の三重スラッシュの指示 (types=node・lib=esnext) は設定をすり抜ける (だから (a) が一覧で拾う。engine-js には依存の見張りが無い)', () => {
    const browser = configOf('tsconfig.browser.json')
    expect(probeCodes(browser, '/// <reference types="node" />\nexport const a = Buffer.alloc(1)')).toEqual([])
    // ES2023 に無い API (Set の union) は落ちるが、lib=esnext の指示があると通る
    const union = 'export const u = new Set([1]).union(new Set([2]))'
    expect(probeCodes(browser, union)).toEqual([2550])
    expect(probeCodes(browser, `/// <reference lib="esnext" />\n${union}`)).toEqual([])
    // その時は、読む lib の一覧が広がる ((a) が拾う)
    expect(libsOf(probeProgram(browser, `/// <reference lib="esnext" />\n${union}`).program)).toContain('lib.esnext.d.ts')
  }, 60_000)
  it('Vite に依る書き方 (問い付きの import・vite の型の参照・import.meta.env / glob / hot) は apps/web/src/engine.ts だけ', () => {
    const cfg = configOf('tsconfig.browser.json')
    const hits = cfg.fileNames.map(repoPath).filter(f => f !== VITE_ONLY_FILE)
      .flatMap(f => viteHits(f, readFileSync(join(REPO_DIR, f), 'utf-8')))
    expect(hits).toEqual([])
    // engine.ts には、wasm と状態表の JSON の `?url` と vite/client の参照がある
    const own = viteHits(VITE_ONLY_FILE, readFileSync(join(REPO_DIR, VITE_ONLY_FILE), 'utf-8'))
    expect(own.filter(h => h.includes('?url'))).toHaveLength(2)
    expect(own.some(h => h.includes('types=vite/client'))).toBe(true)
  })

  it('Vite の書き方の見張りは、問い付きの import (動的も)・vite の型の参照・import.meta.env を拾い、注と文字列は拾わない', () => {
    // 三重スラッシュの指示は、ファイルの頭 (文の前) にある時だけ効く
    const text = [
      '/// <reference types="vite/client" />',
      "import a from './a.png?url'",
      "const b = import('./b.svg?raw')",
      'const c = import.meta.env.MODE',
      'const d = import.meta.hot',
      "// import e from './e.wasm?url' と import.meta.env は注",
      "const f = 'import.meta.glob と ?url は文字列'",
      "import g from './g'",
      'const h = import.meta.url',
    ].join('\n')
    expect(viteHits('x.ts', text)).toEqual([
      "x.ts:2 import './a.png?url'",
      "x.ts:3 import './b.svg?raw'",
      'x.ts:1 types=vite/client',
      'x.ts:4 import.meta.env',
      'x.ts:5 import.meta.hot',
    ])
  })
})
