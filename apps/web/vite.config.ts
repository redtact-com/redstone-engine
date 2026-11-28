import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// アプリの束 (npm run build:web・npm run dev。どちらも先に npm run build:engine で wasm と状態表の JSON を作る)。
// wasm と状態表の JSON は src/engine.ts が `?url` で取る。小さくても data URL にせず、URL の資産として出す (19 §2.8)
export default defineConfig({
  plugins: [react()],
  build: {
    assetsInlineLimit: file => (/\.(wasm|json)$/.test(file) ? false : undefined),
  },
})
