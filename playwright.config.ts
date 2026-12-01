import { defineConfig, devices } from '@playwright/test'

/**
 * e2e (#19)。**本番の束** (`npm run build:web` の後の vite preview) に対して chromium (headless shell) で回す。
 * dev の StrictMode の二重の発火や HMR の揺れを避け、CI と手元で同じ形にするため (redstone-sim の playwright.config.ts と同じ考え)。
 *
 * - WebGL は SwiftShader で描く (起動の引数の 5 つ。redstone-sim と同じ)
 * - **手元の外への取得を全部塞ぐ** (`--host-resolver-rules`。127.0.0.1 のほかの名前は引けない)。全部の test に効く。
 *   テクスチャの取得先に左右されず、簡易表示 (単色) で描く (3D の当たりの 1 本だけは、描く側の JSON の取得に試験用の形を答えて、
 *   形のある絵で描く)。盤面の状態はテスト用の窓口 (apps/web/src/testHook.ts) から読み、
 *   画面の確かめは描けたかどうかだけにする (PR #2 の「3D に伴う決まり」)
 * - baseURL も 127.0.0.1 にする (塞ぐ規則が除くのは 127.0.0.1 だけ)。ポートは E2E_PORT (既定 4330。redstone-sim の e2e の 4320 と別)
 * - 前に立てたサーバは使わない (reuseExistingServer は常に false)。手元の古い束で回さないため
 */

/** preview のポート。E2E_PORT が無い・空の時は 4330 */
const E2E_PORT = portOf(process.env.E2E_PORT, 4330)
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`

/** 手元の外を塞ぐ起動の引数。127.0.0.1 のほかの名前を全部引けなくする */
const BLOCK_OUTSIDE = '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'

function portOf(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError(`E2E_PORT がポートの番号でない: ${raw}`)
  return port
}

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  // CI では 1 回だけ再試行するが、再試行で通った (flaky) 時も job を落とす。tick と状態を決まった形で見るので、
  // flaky はタイミングの不具合の印になる。落ちれば報告 (playwright-report) も残り、再試行で通ったかを報告で見られる
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  timeout: 60_000,
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    launchOptions: {
      args: [
        '--use-gl=angle', '--use-angle=swiftshader',
        '--ignore-gpu-blocklist', '--enable-webgl',
        '--disable-dev-shm-usage',
        BLOCK_OUTSIDE,
      ],
    },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  // 束を作ってから preview で配る。build:web は wasm と状態表の JSON (build:engine) から作るので、起動は長め
  webServer: {
    command: `npm run build:web && npm run preview -w @redstone-engine/web -- --port ${E2E_PORT} --strictPort --host 127.0.0.1`,
    url: BASE_URL,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
})
