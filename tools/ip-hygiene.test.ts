import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createServer, connect, type LookupFunction } from 'node:net'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BLOCKED, connectHost } from './no-network.setup'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

/**
 * 著作権まわりの衛生を見張る (docs/ip-policy.md・redstone-sim の docs/research/19 §9.3)。
 *
 * この repo は挙動を自分の言葉のメモ (redstone-sim の docs/vanilla) から別実装する。
 * 挙動を自分の言葉で書くのは問題にならないが、デコンパイルしたコードの写しは別である。
 * コメント・ドキュメントに Java の字面を貼らない。典拠は「メモの節 + クラス名.メソッド名」で書く。
 *
 * 元は redstone-sim の tools/ip-hygiene.test.ts。Rust と TOML を足し、依存とファイルの種類も見る。
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const SELF = 'tools/ip-hygiene.test.ts'

/**
 * 追跡しているファイルの道筋。`-z` で読み、`\0` で分ける (既定の出力は、ASCII の外の字がある道筋を引用符と
 * エスケープで書くので、置き場や拡張子の絞りに掛からず、開けもしない。#22)。`env` を省くと、このプロセスの環境のまま
 */
function tracked(root = repoRoot, env?: NodeJS.ProcessEnv): string[] {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf-8', env }).split('\0').filter(Boolean)
}

/**
 * 中身を読む追跡ファイル。submodule (gitlink) の中身は親の repo の物でない (作業ツリーではフォルダ (取り出していれば中身もある) か、
 * 無い) ので、読む前に除く
 */
function readable(root = repoRoot, env?: NodeJS.ProcessEnv): string[] {
  const links = new Set(gitlinks(root, env))
  return tracked(root, env).filter(f => !links.has(f))
}

/**
 * 追跡ファイルの中身。バイナリ (NUL を含む物) は null で、見ない。読めない物も null だが、黙って飛ばさず、道筋と理由を
 * 当たりの 1 行として `unreadable` に足す (見張りのほかの当たりを隠さず、一緒に 1 回で出す。#22)
 */
function readText(f: string, unreadable: string[], root = repoRoot): string | null {
  let text: string
  try {
    text = readFileSync(join(root, f), 'utf-8')
  } catch (e) {
    unreadable.push(unreadableHit(f, e))
    return null
  }
  return text.includes('\0') ? null : text   // バイナリは見ない
}

/**
 * 読めない追跡ファイルの当たりの 1 行。作業ツリーで消したが index に残る物のほか、無い所かフォルダを指すシンボリックリンクと、
 * UTF-8 でない名前 (`-z` の出力を UTF-8 として読むので U+FFFD に化け、開けない) も読めない
 */
function unreadableHit(f: string, e: unknown): string {
  const why = (e as NodeJS.ErrnoException).code ?? String(e)
  return `${f} [読めない (${why})。作業ツリーで消したなら git rm するか戻す。` +
    '無い所かフォルダを指すシンボリックリンク・UTF-8 でない名前 (U+FFFD に化ける) なら、指す先か名前を直す]'
}

/**
 * 名前で決めて読む追跡ファイル (.gitmodules・Cargo.lock)。作業ツリーにあっても、追跡していなければ空
 * (追跡していて読めなければ、`unreadable` に当たりを足す)
 */
function readIfTracked(f: string, unreadable: string[], root = repoRoot, env?: NodeJS.ProcessEnv): string {
  return tracked(root, env).includes(f) ? (readText(f, unreadable, root) ?? '') : ''
}

/**
 * GIT_ で始まる環境変数を除いた環境。一時の repo に向ける git に渡す (`git rebase -x 'npm test'` の中や、GIT_DIR だけが
 * 立っている時に、外の repo の index に効かないように。tools/repo-size.test.ts と同じ)
 */
function withoutGitEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
}

/** Java の**文そのもの**に見えるパターン (説明文には出ない形) */
const VERBATIM: { name: string; re: RegExp }[] = [
  { name: 'java コードフェンス', re: /```java/ },
  // 呼び出し文の写し (末尾セミコロン付き)。Rust の文も `;` で終わるので、コメント行だけを見る
  { name: 'Java の呼び出し文', re: /\b(level|state|this|world)\.[A-Za-z]\w*\([^)]*\)\s*;/ },
  // メソッドシグネチャの写し
  { name: 'Java のメソッドシグネチャ', re: /\b(public|protected|private)\s+(static\s+)?[\w<>[\]]+\s+\w+\s*\([^)]*\)\s*\{/ },
  // record 宣言の写し
  { name: 'Java の record 宣言', re: /\brecord\s+[A-Z]\w*(<[^>]*>)?\s*\(/ },
  // 「型 名前」の並ぶ引数リストの写し。Rust と TS は `name: Type` の順なので、Java の字面にしか出ない
  { name: 'Java の型付き引数リスト', re: /\w\s*\(\s*(final\s+)?([A-Z]\w*(<[^>()]*>)?|int|long|boolean|double|float|byte|short|char)(\[\])?\s+[a-z]\w*\s*[,)]/ },
]

/** 拡張子ごとの「コメント行か」。md は全行を見る */
function isCommentLine(f: string, t: string): boolean {
  if (f.endsWith('.md')) return true
  if (f.endsWith('.toml')) return t.startsWith('#')
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
}

const VERBATIM_EXT = ['.rs', '.toml', '.ts', '.tsx', '.mjs', '.md']
const VERBATIM_SKIP = [SELF, 'docs/ip-policy.md']   // ip-policy は書き方の見本として ✗ 例を載せている

/** 手元の絶対パスの字面 */
const ABSOLUTE: { name: string; re: RegExp }[] = [
  { name: 'エージェントの一時ディレクトリ', re: /\/tmp\/claude-\d+\// },
  { name: 'WSL 経由の Windows パス', re: /\/mnt\/[a-z]\/Users\// },
  { name: 'Windows パス', re: /[A-Za-z]:\\Users\\/ },
  { name: 'ホームディレクトリ', re: /\/(home|Users)\/[A-Za-z0-9._-]+\// },
]

/**
 * repo (`root`) の追跡ファイルの中の、手元の絶対パス (この試験と PR の画像は見ない)。読めない追跡ファイルも当たりに入る。
 * `env` を省くと、このプロセスの環境のまま
 */
function absoluteHits(root = repoRoot, env?: NodeJS.ProcessEnv): string[] {
  const hits: string[] = []
  for (const f of readable(root, env)) {
    if (f === SELF || f.startsWith('.github/pr-assets/')) continue
    const text = readText(f, hits, root)
    if (text === null) continue
    text.split('\n').forEach((line, i) => {
      for (const p of ABSOLUTE) {
        if (p.re.test(line)) hits.push(`${f}:${i + 1} [${p.name}] ${line.trim().slice(0, 100)}`)
      }
    })
  }
  return hits
}

/** ゲーム由来のファイルの名前 (docs/ip-policy.md §1) */
const GAME_FILES: { name: string; re: RegExp }[] = [
  { name: 'jar', re: /\.jar$/ },
  { name: 'class', re: /\.class$/ },
  { name: 'Java のソース', re: /\.java$/ },
  { name: 'mappings', re: /(\.tiny|\.srg|\.tsrg|\.proguard)$|(^|\/)mappings(\/|\.txt$)/ },
  { name: 'データの書き出し (data report)', re: /(^|\/)(reports|generated)\/(blocks|registries)\.json$|(^|\/)blocks\.json$/ },
  { name: 'デコンパイルの作業場所', re: /(^|\/)decompile\// },
]

/** repo (`root`) の追跡ファイルのうち、名前がゲーム由来のファイルに見える物。`env` を省くと、このプロセスの環境のまま */
function gameFileHits(root = repoRoot, env?: NodeJS.ProcessEnv): string[] {
  return tracked(root, env).flatMap(f => GAME_FILES.filter(b => b.re.test(f)).map(b => `${f} [${b.name}]`))
}

describe('著作権まわりの衛生 (docs/ip-policy.md)', () => {
  it('デコンパイルした Java の逐語引用が入っていない', () => {
    const hits: string[] = []
    for (const f of readable()) {
      if (!VERBATIM_EXT.some(e => f.endsWith(e)) || VERBATIM_SKIP.includes(f)) continue
      const text = readText(f, hits)
      if (text === null) continue
      text.split('\n').forEach((line, i) => {
        const t = line.trim()
        if (!isCommentLine(f, t)) return
        for (const p of VERBATIM) {
          if (p.re.test(line)) hits.push(`${f}:${i + 1} [${p.name}] ${t.slice(0, 100)}`)
        }
      })
    }
    expect(hits, `Java の字面を貼らないこと (典拠はメモの節 + クラス名.メソッド名 + 自分の言葉で書く)\n${hits.join('\n')}`)
      .toEqual([])
  })

  it('手元の絶対パスがコミットされていない', () => {
    // 公開の repo なので、手元のユーザ名が読める状態を作らない
    const hits = absoluteHits()
    expect(hits, `絶対パスをコミットしないこと\n${hits.join('\n')}`).toEqual([])
  })

  it('ゲーム由来のファイル (jar・class・Java のソース・mappings・データの書き出し) を追跡していない', () => {
    const hits = gameFileHits()
    expect(hits, `ゲーム由来のファイルはコミットしない (docs/ip-policy.md §1)\n${hits.join('\n')}`).toEqual([])
  })

  it('テクスチャ・モデル・リソースパック・字体・音・ゲームのデータの抜き書きを追跡していない (docs/ip-policy.md §2)', () => {
    const unreadable: string[] = []
    const gitmodules = readIfTracked('.gitmodules', unreadable)
    const hits = [...assetHits(tracked()), ...submoduleHits(gitmodules, gitlinks()), ...unreadable]
    expect(hits, `アセットは同梱しない。実行時に取得先から取る (docs/ip-policy.md §2)\n${hits.join('\n')}`).toEqual([])
  })

  it('アプリの public は許可リストの物だけ (#15。今は空)。Vite の設定は publicDir を替えない (見張る置き場を public のままにする)', () => {
    const hits = publicHits(tracked(), PUBLIC_ALLOW)
    expect(hits, `apps/*/public に置く物は、許可リスト (PUBLIC_ALLOW) に足してから (docs/ip-policy.md §2)\n${hits.join('\n')}`).toEqual([])
    const configs = readable().filter(f => /^apps\/[^/]+\/vite\.config\.[cm]?[jt]s$/.test(f))
    expect(configs).toContain('apps/web/vite.config.ts')
    const unreadable: string[] = []
    const changed = configs.filter(f => setsPublicDir(readText(f, unreadable) ?? ''))
    changed.push(...unreadable)
    expect(changed, `Vite の publicDir を替えると、束へ写す置き場がこの見張りから外れる\n${changed.join('\n')}`).toEqual([])
  })

  it('アプリに非公式の一文がある (docs/ip-policy.md §3)', () => {
    const unreadable: string[] = []
    const files = readable().filter(f => APP_SOURCE.test(f)).map(path => ({ path, text: readText(path, unreadable) ?? '' }))
    expect(files.length).toBeGreaterThan(0)
    const missing = [...missingDisclaimer(files), ...unreadable]
    expect(missing, `画面に「${DISCLAIMER}」を出すこと\n${missing.join('\n')}`).toEqual([])
  })

  // 見張りそのものの確かめ: 置き場の形を拾い、自前の絵・PR の画像・取り方のコードは拾わない
  it('アセットの見張りは、パックとアセットの置き場を拾い、ほかの .png とコードは拾わない', () => {
    for (const path of [
      'apps/web/public/resourcepack/assets/minecraft/textures/block/stone.png',
      'apps/web/public/resourcepack/bundle.json',
      'apps/web/public/resource-packs/x/readme.txt',
      'assets/minecraft/models/block/lever.json',
      'packages/view-3d/test/blockstate-variants.1.21.4.json',
      'packages/view-3d/test/blocks_states.json',
      'packages/view-3d/test/blocks_models.json',
      'pack/pack.mcmeta',
      'x/textures/block/lever.png',
      'x/textures/entity/chest/normal.png',
      'x/models/block/lever.json',
      'x/blockstates/lever.json',
      // zip にしたパック
      'apps/web/public/packs/mk2.zip',
      'vendor/textures.mcpack',
      // PrismarineJS/minecraft-assets (と minecraft-data) の置き方
      'vendor/minecraft-assets/data/1.21.4/blocks/stone.png',
      'data/1.21.4/items/lever.png',
      'data/pc/1.21.4/blocks.json',
      'x/texture_content.json',
      'x/blocks_textures.json',
      // 字体と音 (#15)
      'apps/web/public/fonts/pixel.woff2',
      'apps/web/src/assets/Minecraft.ttf',
      'x/font.otf',
      'x/sounds/click.ogg',
      'apps/web/public/sfx/lever.mp3',
      'x/a.wav',
      // パックの絵と、lang/・font/ の JSON (assets/minecraft/ の外に置いても)
      'pack.png',
      'vendor/mk2/pack.png',
      'x/lang/en_us.json',
      'x/font/default.json',
      'x/font/include/space.json',
      'assets/x/lang/sub/ja_jp.json',
    ]) {
      expect(assetHits([path]).length, path).toBeGreaterThan(0)
    }
    expect(assetHits([
      '.github/pr-assets/11-view-3d/view-3d.png',
      'apps/web/public/icon.png',
      'packages/view-3d/src/renderer/texturePaths.ts',
      'packages/view-3d/src/renderer/mcAssets.ts',
      'packages/view-3d/src/renderer/assetSources.ts',
      'docs/assets.md',
      'conformance/fixtures/lever-wire-lamp.json',
      'packages/engine-js/test/fixture.ts',
      'apps/web/src/language.ts',
      'apps/web/index.html',
      'docs/fonts.md',
      'x/lang/README.md',
      'x/fonts.json',
      'x/backpack.png',
      'x/fontish/a.json',
      'x/language/a.json',
    ])).toEqual([])
  })

  it('public の見張りは、許可リストに無い apps/*/public の物を拾い、ほかの置き場は拾わない', () => {
    expect(publicHits(['apps/web/public/icon.png', 'apps/web/public/a/b.txt'], [])).toHaveLength(2)
    expect(publicHits(['apps/web/public/icon.png'], ['apps/web/public/icon.png'])).toEqual([])
    expect(publicHits(['apps/other/public/x.svg'], ['apps/web/public/x.svg'])).toHaveLength(1)
    expect(publicHits(['apps/web/src/public.ts', 'apps/web/index.html', 'packages/x/public/a.png', 'public/a.png'], [])).toEqual([])
  })

  it('publicDir の見張りは、設定の publicDir の鍵 (値が false も) を拾い、注と文字列は拾わない', () => {
    expect(setsPublicDir("export default defineConfig({ publicDir: 'static' })")).toBe(true)
    expect(setsPublicDir('export default { publicDir: false, build: {} }')).toBe(true)
    expect(setsPublicDir("export default defineConfig({ 'publicDir': 'x' })")).toBe(true)
    expect(setsPublicDir("// publicDir: 'x'\nexport default defineConfig({ plugins: [] })")).toBe(false)
    expect(setsPublicDir("export const a = 'publicDir: x'")).toBe(false)
  })

  it('非公式の一文の見張りは、文が無いアプリを拾う (注にだけある・試験にだけある・崩れた文は数えない)', () => {
    const app = (text: string) => [{ path: 'apps/web/src/App.tsx', text }]
    expect(hasDisclaimer(app(`export const DISCLAIMER = '${DISCLAIMER}'`))).toBe(true)
    expect(hasDisclaimer(app(`<span>${DISCLAIMER}</span>`))).toBe(true)
    expect(hasDisclaimer(app(`// ${DISCLAIMER}\nexport {}`))).toBe(false)
    expect(hasDisclaimer(app(`/* ${DISCLAIMER} */ export {}`))).toBe(false)
    expect(hasDisclaimer(app("export const D = '非公式。Mojang とは無関係'"))).toBe(false)
    expect(hasDisclaimer([{ path: 'apps/web/src/App.test.tsx', text: `export const D = '${DISCLAIMER}'` }])).toBe(false)
    // index.html の HTML の注の中だけにある文は数えない。注の外 (題や本文) にあれば数える
    const html = (body: string) => [{ path: 'apps/web/index.html', text: `<!doctype html>\n<html>\n${body}\n</html>` }]
    expect(hasDisclaimer(html(`<!-- ${DISCLAIMER} -->`))).toBe(false)
    expect(hasDisclaimer(html(`<!--\n  ${DISCLAIMER}\n-->\n<p>x</p>`))).toBe(false)
    expect(hasDisclaimer(html(`<!-- 注 --><p>${DISCLAIMER}</p>`))).toBe(true)
    expect(hasDisclaimer([])).toBe(false)
  })

  it('submodule の見張りは、取得先のリポとパックを submodule にした物を拾う', () => {
    const gitmodules = [
      '[submodule "vendor/mcmeta"]',
      '\tpath = vendor/mcmeta',
      '\turl = https://github.com/misode/mcmeta.git',
      '[submodule "assets"]',
      '\tpath = vendor/x',
      '\turl = https://github.com/PrismarineJS/minecraft-assets',
      '[submodule "tools"]',
      '\tpath = tools/other',
      '\turl = https://github.com/example/linter.git',
    ].join('\n')
    // mcmeta は path と url の両方、minecraft-assets は url で拾う。ほかのリポは拾わない
    expect(submoduleHits(gitmodules, [])).toHaveLength(3)
    expect(submoduleHits(gitmodules, []).some(h => h.includes('linter'))).toBe(false)
    // .gitmodules に書かずに追跡した submodule (gitlink) の名前も見る
    expect(submoduleHits('', ['public/resourcepack', 'vendor/minecraft-data', 'tools/other'])).toHaveLength(2)
    expect(submoduleHits('', [])).toEqual([])
  })

  it('追跡ファイルは -z で読むので、名前に ASCII の外の字がある物も見張る。読めない追跡ファイルは当たりに出し、submodule は読まない (#22)', () => {
    // 一時のフォルダに小さな repo を作る。git には GIT_ で始まる環境変数を渡さないので、この repo にも、
    // 環境の GIT_DIR が指す repo にも何も置かない (tools/repo-size.test.ts の 3 本目と同じ形)
    const root = mkdtempSync(join(tmpdir(), 'ip-hygiene-'))
    try {
      const env = withoutGitEnv()
      const git = (...args: string[]) => execFileSync('git', ['-c', 'core.quotePath=true', ...args], { cwd: root, encoding: 'utf-8', env })
      const put = (path: string, text: string) => {
        mkdirSync(join(root, dirname(path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      const memo = 'docs/手元のメモ.md'
      const jar = 'vendor/ゲーム.jar'
      const line = '写しは /home/someone/work/ に置いた'   // 架空の絶対パス
      put(memo, `${line}\n`)
      put(jar, 'PK\x03\x04\0')
      put('.gitignore', '*.jar\n')
      git('init', '-q')
      // tracked() と gitlinks() は -c を付けないので、一時の repo の設定にも書く (local は global より強い)。
      // 手元の ~/.gitconfig が core.quotePath=false でも、-z を外す形がここで落ちるように
      git('config', 'core.quotePath', 'true')
      git('add', '--', '.gitignore', memo)
      git('add', '-f', '--', jar)   // .gitignore で外した jar も、-f で追跡できる
      // 既定の出力は引用符とエスケープ付きで、拡張子の絞りに掛からない
      const plain = git('ls-files').split('\n').filter(Boolean)
      expect(plain.filter(f => f.startsWith('"'))).toHaveLength(2)
      expect(plain.some(f => f.endsWith('.jar'))).toBe(false)
      // -z なら字のまま返り、絶対パスと jar の見張りが拾う。名前も字のまま出る
      expect(tracked(root, env)).toEqual(['.gitignore', memo, jar])
      expect(absoluteHits(root, env)).toEqual([`${memo}:1 [ホームディレクトリ] ${line}`])
      expect(gameFileHits(root, env)).toEqual([`${jar} [jar]`])
      // submodule (gitlink) は、作業ツリーに無くても読まずに通る。名前に ASCII の外の字があっても除ける
      const link = 'vendor/外の道具'
      const decompiled = 'tools/decompile/外'
      for (const l of [link, decompiled]) git('update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${l}`)
      expect(gitlinks(root, env)).toEqual([decompiled, link])
      expect(absoluteHits(root, env)).toHaveLength(1)
      // gitlink も名前の見張りには掛かり続ける
      expect(gameFileHits(root, env)).toEqual([`${decompiled} [デコンパイルの作業場所]`, `${jar} [jar]`])
      // 名前で決めて読む .gitmodules は、追跡しているかで分ける。無い間と、作業ツリーにあっても追跡していない間は空で、
      // 追跡すれば読む
      const unreadable: string[] = []
      expect(readIfTracked('.gitmodules', unreadable, root, env)).toBe('')
      put('.gitmodules', '[submodule "vendor/mcmeta"]\n\tpath = vendor/mcmeta\n\turl = https://github.com/misode/mcmeta.git\n')
      expect(readIfTracked('.gitmodules', unreadable, root, env)).toBe('')
      git('add', '--', '.gitmodules')
      expect(readIfTracked('.gitmodules', unreadable, root, env)).toContain('mcmeta')
      expect(unreadable).toEqual([])
      // 作業ツリーで消した追跡ファイルは、黙って飛ばさずに当たりの 1 行として出す。ほかの当たりも隠れずに一緒に出る
      const kept = 'docs/残すメモ.md'
      put(kept, `${line}\n`)
      git('add', '--', kept)
      rmSync(join(root, memo))
      const hits = absoluteHits(root, env)
      expect(hits).toHaveLength(2)
      expect(hits[0].startsWith(`${memo} [読めない (ENOENT)。作業ツリーで消したなら git rm するか戻す。`), hits[0]).toBe(true)
      expect(hits[1]).toBe(`${kept}:1 [ホームディレクトリ] ${line}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

/**
 * テクスチャ・モデル・リソースパックと、ゲームのデータの抜き書きの置き場 (#11)。
 * 取り方 (misode/mcmeta・PrismarineJS/minecraft-assets から実行時に取る) は packages/view-3d の renderer にある。
 * 自前の絵と PR の画像 (.github/pr-assets) があるので、.png の全部は禁じない。
 */
const ASSET_PLACES: { name: string; re: RegExp }[] = [
  { name: 'アセットの置き場 (assets/minecraft/)', re: /(^|\/)assets\/minecraft\// },
  { name: 'リソースパックの置き場', re: /(^|\/)resource-?packs?\//i },
  { name: 'パックの束 (bundle.json)', re: /(^|\/)bundle\.json$/ },
  { name: 'パックの説明 (.mcmeta)', re: /\.mcmeta$/ },
  { name: 'blockstates と models の束 (PrismarineJS)', re: /(^|\/)blocks_(states|models)\.json$/ },
  { name: 'blockstates・models・textures の置き場', re: /(^|\/)(blockstates|models\/(block|item)|textures\/(block|item|entity))\// },
  { name: 'variant の表 (ゲームのデータの抜き書き)', re: /(^|\/)blockstate-variants[^/]*$/ },
  { name: 'zip にしたパック', re: /\.(zip|mcpack|mcaddon)$/i },
  // PrismarineJS/minecraft-assets と minecraft-data は data/<版>/ (data/pc/<版>/) の下にブロックと品物の絵や表を置く
  { name: 'PrismarineJS の置き方 (data/<版>/)', re: /(^|\/)data\/(pc\/|bedrock\/)?\d+\.\d+(\.\d+)?[^/]*\// },
  { name: 'PrismarineJS の表 (texture_content.json ほか)', re: /(^|\/)(texture_content|blocks_textures|items_textures)\.json$/ },
  // 字体と音は持ち込まない (外の字体を読まない・ゲームの音を同梱しない。#15)
  { name: '字体', re: /\.(ttf|otf|ttc|woff2?|eot)$/i },
  { name: '音', re: /\.(ogg|oga|opus|mp3|wav|flac|m4a|aac)$/i },
  { name: 'パックの絵 (pack.png)', re: /(^|\/)pack\.png$/ },
  { name: 'lang/ と font/ の JSON (ゲームの文と字体の表。入れ子の font/include/ ほかも)', re: /(^|\/)(lang|font)\/(.+\/)?[^/]+\.json$/ },
]

/**
 * アプリの public (Vite が束へそのまま写す置き場) に置いてよい物 (#15)。6 本目は空。
 * 足す時は、出どころとライセンスを docs/ip-policy.md §2 で確かめてから、ここに道筋を書く
 */
const PUBLIC_ALLOW: readonly string[] = []

/** アプリの public (apps/〈名前〉/public/ の下) の物のうち、許可リストに無い物 */
function publicHits(paths: string[], allow: readonly string[]): string[] {
  return paths.filter(f => /^apps\/[^/]+\/public\//.test(f) && !allow.includes(f)).map(f => `${f} [public の許可リストに無い]`)
}

/** 画面に出す非公式の一文 (docs/ip-policy.md §3。apps/web/src/App.tsx の DISCLAIMER と同じ字面) */
const DISCLAIMER = '非公式。Mojang / Microsoft とは無関係'

/** アプリのソース (試験を除く) */
const APP_SOURCE = /^apps\/web\/(index\.html|src\/(?!.*\.test\.)[^]*\.(ts|tsx))$/

/** アプリのソースのどれかに、注の外で非公式の一文があるか (行の注・塊の注・HTML の注は外して見る。試験は数えない) */
function hasDisclaimer(files: { path: string; text: string }[]): boolean {
  return files.some(({ path, text }) => {
    if (!APP_SOURCE.test(path)) return false
    const code = text
      .replace(/<!--[^]*?-->/g, ' ')
      .replace(/\/\*[^]*?\*\//g, ' ')
      .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    return code.includes(DISCLAIMER)
  })
}

/** Vite の設定が publicDir の鍵を持つか (注と文字列は見ない。型検査器の構文木で、オブジェクトの鍵だけを見る) */
function setsPublicDir(text: string): boolean {
  const sf = ts.createSourceFile('vite.config.ts', text, ts.ScriptTarget.ES2023, true)
  let found = false
  const walk = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name
      if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'publicDir') found = true
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return found
}

/** 文が無ければ、無いアプリの名前 */
function missingDisclaimer(files: { path: string; text: string }[]): string[] {
  return hasDisclaimer(files) ? [] : ['apps/web']
}

/** submodule にしてはいけない物 (取得先のリポ・パック) */
const SUBMODULE_BAD = /mcmeta|minecraft-assets|minecraft-data|resource-?packs?|deepslate|assets\/minecraft/i

/**
 * 追跡している submodule (gitlink。mode 160000) の道筋。tracked() と同じく `-z` で読む (名前を tracked() と合わせ、
 * 中身を読む前に除けるように。#22)。`env` を省くと、このプロセスの環境のまま
 */
function gitlinks(root = repoRoot, env?: NodeJS.ProcessEnv): string[] {
  return execFileSync('git', ['ls-files', '-s', '-z'], { cwd: root, encoding: 'utf-8', env })
    .split('\0').filter(l => l.startsWith('160000 ')).map(l => l.slice(l.indexOf('\t') + 1))
}

/** .gitmodules の path と url、gitlink の道筋のうち、取得先のリポとパックに見える物 */
function submoduleHits(gitmodules: string, links: string[]): string[] {
  const lines = gitmodules.split('\n').map(l => l.trim()).filter(l => /^(path|url)\s*=/.test(l))
  return [
    ...lines.filter(l => SUBMODULE_BAD.test(l)).map(l => `.gitmodules: ${l} [submodule]`),
    ...links.filter(l => SUBMODULE_BAD.test(l)).map(l => `${l} [submodule (gitlink)]`),
  ]
}

function assetHits(paths: string[]): string[] {
  return paths.flatMap(f => ASSET_PLACES.filter(p => p.re.test(f)).map(p => `${f} [${p.name}]`))
}

/** unsafe の置き場 (#9) */
const UNSAFE = {
  scratch: 'crates/rse-wasm/src/scratch.rs',
  exports: 'crates/rse-wasm/src/exports.rs',
  wasmRoot: 'crates/rse-wasm/src/lib.rs',
}

/**
 * Rust の文から、注 (行・塊・入れ子)・文字列 (生の文字列も)・文字の字面を空白に置き換える。改行は残すので行の番号は変わらない。
 * unsafe の見張りは、この「文だけ」の字面に当てる (注や文字列の中の unsafe は拾わず、複数行の文は丸ごと見る)。
 */
function rustCode(text: string): string {
  const blank = (t: string) => t.replace(/[^\n]/g, ' ')
  const raw = /b?r(#*)"/y
  const char = /'(\\u\{[0-9a-fA-F]+\}|\\.|[^\\'\n])'/y
  let out = ''
  let i = 0
  while (i < text.length) {
    const two = text.slice(i, i + 2)
    let end = -1
    if (two === '//') {
      end = text.indexOf('\n', i)
      if (end < 0) end = text.length
    } else if (two === '/*') {
      let depth = 1
      end = i + 2
      while (end < text.length && depth > 0) {
        const t = text.slice(end, end + 2)
        if (t === '/*') (depth++, (end += 2))
        else if (t === '*/') (depth--, (end += 2))
        else end++
      }
    } else if (!/\w/.test(text[i - 1] ?? '') && ((raw.lastIndex = i), raw.test(text))) {
      raw.lastIndex = i
      const m = raw.exec(text) as RegExpExecArray
      const close = text.indexOf(`"${m[1]}`, i + m[0].length)
      end = close < 0 ? text.length : close + 1 + m[1].length
    } else if (text[i] === '"') {
      end = i + 1
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
      end++
    } else if (text[i] === "'" && ((char.lastIndex = i), char.test(text))) {
      end = char.lastIndex
    }
    if (end > i) {
      out += blank(text.slice(i, end))
      i = end
    } else {
      out += text[i]
      i++
    }
  }
  return out
}

/** rustdoc が Rust として組む囲みの言葉 (`,` か空白で区切った全部がこれなら doctest) */
const RUSTDOC_WORD = /^(rust|ignore|should_panic|no_run|compile_fail|standalone_crate|test_harness|edition\d{4}|ignore-[\w-]+|E\d{4})$/

/**
 * 注の中の doctest の行を返す。`///` と `//!` の続きを 1 つの塊として、囲み (``` か ~~~ を 3 つ以上。言葉が無いか、
 * 言葉が全部 rustdoc の印) と、空の行の後の 4 字以上の字下げのコードを拾う。#[doc = "…"] の形は拾わない。
 */
function doctestLines(text: string): number[] {
  const out: number[] = []
  let fence: { mark: string; size: number } | null = null
  let prevBlank = true
  text.split('\n').forEach((line, i) => {
    const doc = /^\s*\/\/[/!](?![/!])(.*)$/.exec(line)
    if (!doc) {
      fence = null
      prevBlank = true
      return
    }
    const body = doc[1].replace(/^ /, '')
    const open = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/.exec(body)
    if (fence) {
      const f = fence as { mark: string; size: number }
      if (open && open[1][0] === f.mark && open[1].length >= f.size && open[2] === '') fence = null
      return
    }
    if (open) {
      const words = open[2].split(/[\s,]+/).filter(Boolean)
      if (words.every(w => RUSTDOC_WORD.test(w))) out.push(i + 1)
      fence = { mark: open[1][0], size: open[1].length }
      prevBlank = false
      return
    }
    if (prevBlank && /^( {4}|\t)\s*\S/.test(body)) out.push(i + 1)
    prevBlank = body.trim() === ''
  })
  return out
}

/** crates の .rs の、unsafe の置き場の決まりに外れた所 */
function unsafeHits(files: { path: string; text: string }[]): string[] {
  const hits: string[] = []
  for (const { path, text } of files) {
    const code = rustCode(text)
    const lines = code.split('\n')
    if (/^crates\/[^/]+\/src\/(lib|main)\.rs$/.test(path)) {
      if (path === UNSAFE.wasmRoot) {
        if (!/^#!\[deny\(unsafe_code\)\]\s*$/m.test(code)) hits.push(`${path}: #![deny(unsafe_code)] が無い`)
      } else if (!path.startsWith('crates/rse-wasm/') && !/^#!\[forbid\(unsafe_code\)\]\s*$/m.test(code)) {
        hits.push(`${path}: #![forbid(unsafe_code)] が無い`)
      }
    }
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/\bunsafe\b/g)) {
        const attr = /^\s*\(/.test(line.slice((m.index ?? 0) + m[0].length))
        // scratch.rs は unsafe のブロックの置き場。exports.rs は unsafe の属性 (#[unsafe(no_mangle)]) だけ
        if (path === UNSAFE.scratch || (path === UNSAFE.exports && attr)) continue
        hits.push(`${path}:${i + 1} unsafe: ${line.trim()}`)
      }
    })
    if (path !== UNSAFE.scratch && path !== UNSAFE.exports) {
      // 文の全体に当てる (rustfmt が折った複数行の属性も拾う)
      for (const m of code.matchAll(/\b(allow|expect|warn)\s*\(([^()]*)\)/g)) {
        if (/\bunsafe_code\b/.test(m[2])) {
          const at = code.slice(0, m.index).split('\n').length
          hits.push(`${path}:${at} unsafe_code を許している: ${m[0].replace(/\s+/g, ' ')}`)
        }
      }
    }
    for (const at of doctestLines(text)) {
      hits.push(`${path}:${at} doctest がある (forbid が効かないので、先に #![doc(test(attr(forbid(unsafe_code))))] を付ける)`)
    }
  }
  return hits
}

describe('Rust の依存の見張り (19 §9.3)', () => {
  /** rse-* 以外で使ってよい外部の crate。足す時は PR で理由を書く */
  const ALLOWED_EXTERNAL: string[] = [
    // rse-cli が fixture の JSON を読むのに使う (#5)。エンジンの crate (rse-cli 以外) には入れない。
    // 下のテスト「エンジンの crate は外部の依存を持たない」が、それを見張る
    'serde_json',
    // serde_json がビルドで引く依存
    'serde_core', 'itoa', 'memchr', 'zmij',
    // ビルドはされないが、Cargo.lock に名前が出る物。serde と serde_derive は serde_json と serde_core が
    // 版を揃えるために挙げていて、残りは serde_derive の依存である。derive は使っていない
    'serde', 'serde_derive', 'proc-macro2', 'quote', 'syn', 'unicode-ident',
  ]
  /** 依存にも写しにもしない物 (redstone-sim の docs/research/16 §5) */
  const FORBIDDEN = /nucleation|mc-?tick|redsim/i

  it('Cargo.lock に許可していない crate が無い', () => {
    const unreadable: string[] = []
    const lock = readIfTracked('Cargo.lock', unreadable)
    // 追跡して消した時に、合わない「追跡すること」を出さないよう、先に見る
    expect(unreadable, unreadable.join('\n')).toEqual([])
    const names = [...lock.matchAll(/^name = "([^"]+)"$/gm)].map(m => m[1])
    expect(names.length, 'Cargo.lock を追跡すること').toBeGreaterThan(0)
    const bad = names.filter(n => FORBIDDEN.test(n) || !(n.startsWith('rse-') || ALLOWED_EXTERNAL.includes(n)))
    expect(bad, `許可リスト (tools/ip-hygiene.test.ts の ALLOWED_EXTERNAL) に無い crate\n${bad.join('\n')}`).toEqual([])
  })

  it('エンジンの crate は外部の依存を持たない (path の依存だけ)', () => {
    // serde などの外部の依存は rse-cli だけで使う
    const ENGINE = readable().filter(f => /^crates\/rse-(?!cli\/)[^/]+\/Cargo\.toml$/.test(f))
    const hits: string[] = []
    for (const f of ENGINE) {
      const text = readText(f, hits) ?? ''
      const deps = text.split(/^\[/m).filter(s => /^(dev-|build-)?dependencies\]/.test(s))
      for (const sec of deps) {
        for (const line of sec.split('\n').slice(1)) {
          const t = line.trim()
          if (t === '' || t.startsWith('#')) continue
          if (!/path\s*=/.test(t)) hits.push(`${f}: ${t}`)
        }
      }
    }
    expect(hits, `エンジンの crate に外部の依存を入れない\n${hits.join('\n')}`).toEqual([])
  })

  // CLAUDE.md の「unsafe は rse-wasm だけ」。rse-wasm の中でも、unsafe のブロックは作業領域の読み書き
  // (scratch.rs) だけに置き、unsafe の属性 (no_mangle) は書き出しの関数 (exports.rs) だけに置く (#9)。
  // unsafe_code を許す (allow・expect・warn) のもこの 2 つだけで、rse-wasm の lib.rs は crate 全体で deny する。
  // doctest の中の unsafe は crate の forbid が効かないので、doctest があれば落とす (doc(test(attr(…))) を付けるまで)
  it('unsafe は rse-wasm の決めたファイルだけで、ほかの crate は forbid(unsafe_code)', () => {
    const unreadable: string[] = []
    const files = readable()
      .filter(f => f.startsWith('crates/') && f.endsWith('.rs'))
      .map(path => ({ path, text: readText(path, unreadable) ?? '' }))
    const hits = [...unsafeHits(files), ...unreadable]
    expect(hits, `unsafe の置き場は ${UNSAFE.scratch} (ブロック) と ${UNSAFE.exports} (no_mangle) だけ\n${hits.join('\n')}`).toEqual([])
  })

  // 見張りそのものの確かめ: すり抜けた形 (2 回目の見直し) を拾い、注と文字列の中は拾わない
  it('unsafe の見張りは、複数行の allow・macro の引数・cfg_attr・いろいろな doctest の囲みを拾う', () => {
    const other = 'crates/rse-core/src/x.rs'
    const hitsOf = (path: string, text: string) => unsafeHits([{ path, text }])
    // 拾う
    expect(hitsOf(other, '#![allow(\n    dead_code,\n    unsafe_code\n)]\n')).toHaveLength(1)
    expect(hitsOf(other, 'm!(unsafe);\n')).toHaveLength(1)
    expect(hitsOf(other, '#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]\n')).toHaveLength(1)
    expect(hitsOf(UNSAFE.exports, 'fn f() { unsafe { g() } }\n')).toHaveLength(1)
    for (const doc of [
      '/// ```\n/// x\n/// ```\n',
      '/// ```rust,no_run\n/// x\n/// ```\n',
      '//! ```edition2024\n//! x\n//! ```\n',
      '/// ````\n/// x\n/// ````\n',
      '/// ~~~\n/// x\n/// ~~~\n',
      '/// 説明。\n///\n///     let x = 1;\n',
    ]) {
      expect(hitsOf(other, doc), doc).toHaveLength(1)
    }
    // 拾わない
    expect(hitsOf(other, '// unsafe { x }\n/* unsafe { */\nlet s = "unsafe { }"; let r = r#"unsafe(x)"#;\n')).toEqual([])
    expect(hitsOf(other, '/// ```text\n/// unsafe { }\n/// ```\n')).toEqual([])
    // 文字の字面の " は文字列を開かない (開くと、後ろの unsafe を読み飛ばす)。lifetime の ' も同じ
    expect(hitsOf(other, "fn f<'a>(x: &'a u8) -> char { '\"' } m!(unsafe);\n")).toHaveLength(1)
    expect(hitsOf(UNSAFE.scratch, 'fn f() { unsafe { g() } }\n#![allow(unsafe_code)]\n')).toEqual([])
    expect(hitsOf(UNSAFE.exports, '#![allow(unsafe_code)]\n#[unsafe(no_mangle)]\npub extern "C" fn f() {}\n')).toEqual([])
    // 置き場の決まり: ほかの crate の lib.rs には forbid、rse-wasm の lib.rs には deny が要る
    expect(hitsOf('crates/rse-core/src/lib.rs', '// #![forbid(unsafe_code)]\n')).toHaveLength(1)
    expect(hitsOf('crates/rse-core/src/lib.rs', '#![forbid(unsafe_code)]\n')).toEqual([])
    expect(hitsOf(UNSAFE.wasmRoot, '#![allow(unsafe_code)]\n')).toHaveLength(2)
  })

  it('include_bytes / include_str は決めたフォルダ (crates/*/data・conformance) の物だけ読む', () => {
    const hits: string[] = []
    for (const f of readable().filter(f => f.endsWith('.rs'))) {
      const text = readText(f, hits) ?? ''
      for (const m of text.matchAll(/include_(bytes|str)!\(\s*"([^"]+)"/g)) {
        if (!/(^|\/)(data|conformance)\//.test(m[2])) hits.push(`${f}: ${m[0]}`)
      }
    }
    expect(hits, `データの持ち込みは決めたフォルダだけ\n${hits.join('\n')}`).toEqual([])
  })
})

/** テストからネットワークに出ない見張り (tools/no-network.setup.ts。#11) */
describe('テストはネットワークに出ない (vitest の setupFiles)', () => {
  it('fetch で手元の外へ出ようとしたら断る', async () => {
    await expect(fetch('https://raw.githubusercontent.com/misode/mcmeta/x.png')).rejects.toThrow(BLOCKED)
    await expect(fetch(new URL('https://cdn.jsdelivr.net/gh/x@y/z.json'))).rejects.toThrow(BLOCKED)
  })

  it('net の接続で手元の外へ出ようとしたら断る (http・undici の下の口)', async () => {
    const err = await new Promise<Error>(done => {
      const s = connect({ host: 'example.invalid', port: 443 })
      s.on('error', done)
    })
    expect(err.message).toContain(BLOCKED)
  })

  it('http.get・https.get で外の名前へ出ようとしたら断る (Agent が path: null を付けて net へ渡す形)', async () => {
    // 見張りが崩れても手元で閉じるよう、名前の解決 (lookup) は 127.0.0.1 の台へ向ける。断れば台には何も届かない
    let reached = 0
    const server = createServer(sock => { reached++; sock.destroy() })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as { port: number }
    const toLocal = ((_host: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) =>
      (opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4))) as unknown as LookupFunction
    const errorOf = (get: typeof httpGet) => new Promise<Error>(done => {
      const req = get({ host: 'example.invalid', port, path: '/x', lookup: toLocal, agent: undefined }, res => res.resume())
      req.on('error', done)
    })
    try {
      expect((await errorOf(httpGet)).message).toContain(BLOCKED)
      expect((await errorOf(httpsGet as unknown as typeof httpGet)).message).toContain(BLOCKED)
      expect(reached).toBe(0)
    } finally {
      await new Promise(done => server.close(done))
    }
  })

  it('pipe の見分けは net と同じ (path が空でない文字列の時だけ。null と空文字は pipe でない)', () => {
    expect(connectHost([{ host: 'example.invalid', port: 80, path: null }])).toBe('example.invalid')
    expect(connectHost([{ host: 'example.invalid', port: 80, path: '' }])).toBe('example.invalid')
    expect(connectHost([{ path: '/tmp/x.sock' }])).toBeNull()
    expect(connectHost([[{ host: 'a.invalid', port: 1 }, () => {}]])).toBe('a.invalid')
    expect(connectHost(['/tmp/x.sock'])).toBeNull()
    expect(connectHost(['80', 'b.invalid'])).toBe('b.invalid')
    expect(connectHost([80])).toBe('localhost')
    expect(connectHost([''])).toBe('localhost')
  })

  it('ネットワークに出ない URL (data:・blob:) の fetch は断らない', async () => {
    expect(await (await fetch('data:text/plain,ok')).text()).toBe('ok')
    const url = URL.createObjectURL(new Blob(['blob-ok']))
    try {
      expect(await (await fetch(url)).text()).toBe('blob-ok')
    } finally {
      URL.revokeObjectURL(url)
    }
  })

  it('127.0.0.1 には出られる (engine-js の試験の台)', async () => {
    const server = createServer(sock => sock.end('ok'))
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as { port: number }
    try {
      const text = await new Promise<string>((done, fail) => {
        const s = connect({ host: '127.0.0.1', port })
        let got = ''
        s.on('data', d => { got += d })
        s.on('end', () => done(got))
        s.on('error', fail)
      })
      expect(text).toBe('ok')
    } finally {
      await new Promise(done => server.close(done))
    }
  })
})
