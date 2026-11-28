// 大きさの報告 (合否にしない。19 §11 の 3)。
//
// - wasm と状態表の JSON は generated/ の物 (先に npm run build:engine)。
// - JS は src/ のうちブラウザの束に入る物 (node.ts とテストを除く) を、TypeScript で型と注を外して
//   足した大きさ。縮め (minify) はしていない。
// - アプリの束 (apps/web/dist/assets の全部。npm run build:web の後) があれば、ファイルごとに足す (#15)。
//   wasm と状態表の JSON は URL の資産として別のファイルに出るので、JS の行に入っていないことも表で分かる。
// GITHUB_STEP_SUMMARY があれば、表をそこへ足す。
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import ts from 'typescript'

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(pkg, 'src')

const browserFiles = readdirSync(src)
  .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'node.ts')
  .sort()
const js = browserFiles
  .map(f =>
    ts.transpileModule(readFileSync(join(src, f), 'utf-8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, removeComments: true },
    }).outputText,
  )
  .join('\n')

// アプリの束 (npm run build:web が作る。無ければ載せない)
const appAssets = join(pkg, '..', '..', 'apps', 'web', 'dist', 'assets')
const appRows = existsSync(appAssets)
  ? readdirSync(appAssets).sort().map(f => [`アプリの束 apps/web/dist/assets/${f}`, readFileSync(join(appAssets, f))])
  : []

const rows = [
  ['rse_wasm.wasm', readFileSync(join(pkg, 'generated', 'rse_wasm.wasm'))],
  ['states.json', readFileSync(join(pkg, 'generated', 'states.json'))],
  [`engine-js の JS (${browserFiles.join('・')}。型と注を外す・縮めない)`, Buffer.from(js)],
  ...appRows,
].map(([name, bytes]) => {
  const gz = gzipSync(bytes, { level: 9 }).length
  const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length
  return `| ${name} | ${bytes.length} | ${gz} | ${br} |`
})

const note = appRows.length === 0 ? ['', 'アプリの束は無い (npm run build:web の後に載る)'] : []
const table = ['## 大きさ (バイト。合否にしない)', '', '| 物 | 素 | gzip | brotli |', '|---|---:|---:|---:|', ...rows, ...note, ''].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
