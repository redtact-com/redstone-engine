# redstone-engine で作業するエージェントへ

レッドストーン回路のシミュレーター。実機 (Java 版 26.3) と同じ挙動を目指す Rust/WASM のエンジンと、Web のアプリを作る。
置き場と依存の向きは docs/architecture.md、著作権の決まりは docs/ip-policy.md にある。

## 必ず守ること

- **Java のコードを写さない**。典拠は redstone-sim の docs/vanilla の節 (「V06 §4.3」) と「Class.method」の名前、それに自分の言葉で書く。
- **書く役はデコンパイルの出力を読まない**。redstone-sim の tools/decompile/out と、ほかのエンジン (Nucleation・mc-tick・redsim) の clone を開かない。メモで足りなければ、実装を止めて redstone-sim に「メモへの質問」の issue を立てる。
- **PR は 1 本 30 ファイルまで**。新しい機能は draft PR で方針の承認をもらってから作る。
- fixture の expect・queue・orderTotal と、place の block (26.3 の記録) を、エンジンに合わせて書き換えない。合わない時は、エンジンかメモを疑う。
- テクスチャ・モデル・第三者のリソースパックを同梱しない。
- 生成物 (wasm・状態表の JSON・target/・dist/) と手元の絶対パスをコミットしない。

## Rust

- 標準の HashMap・HashSet を使わない (clippy.toml)。
- unsafe は rse-wasm だけ。ほかの crate は `#![forbid(unsafe_code)]`。
- 素子の振る舞いは `Behavior` の match で振り分ける。Java のクラスの階層を trait で写さない。
- 族の crate はほかの族に依存しない。族の間のやり取りは状態表の性質のビットで引く。

## 確かめるコマンド

```
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo clippy -p rse-core -p rse-engine -p rse-cli --all-targets --features rse-core/trace,rse-engine/trace,rse-cli/trace -- -D warnings
cargo test -p rse-core -p rse-engine -p rse-cli --features rse-core/trace,rse-engine/trace,rse-cli/trace
cargo run -p rse-cli --features trace -- golden check conformance/golden.tsv conformance/fixtures/*.json
cargo build -p rse-wasm --target wasm32-unknown-unknown --release
npm ls --all
npm test
npm run typecheck
npm run build:web
npm run e2e
```

- trace (事象の記録と順序の指紋) は既定にも配る版にも入れない。trace ありは上の 3 つの crate だけを `-p` で選んで組む (lint もテストも。
  trace の feature の中のコードは、trace なしの clippy では見られない)
  (`--workspace` に trace を入れると、feature の合流で rse-wasm に混ざり、rse-wasm が組めなくなる。docs/architecture.md §3)。
- golden (conformance/golden.tsv) は、全 fixture の毎 tick の順序の指紋と状態の要約。**golden を変える PR は挙動の変更として扱い、典拠のメモの節を PR の本文に書く** (19 §4.4)。
  書き直しは `golden write` (同じ引数)。fixture を足した時も書き直す。`--features trace` を外した `golden check` は状態の要約の列だけを比べる (CI は両方回す)。
  `npm test` も、wasm の世界の状態の要約を、全 fixture の毎 tick で state 列と比べる (**fixture を足したら、`npm test` の前に `golden write`**)。
  事象の列は `cargo run -p rse-cli --features trace -- events conformance/fixtures/<名前>.json` で JSON に出る (取るのは fixture の JSON の道筋)。
- `npm ls --all` は、node_modules に入っている版を package.json (ルートと各依存) の要求と比べ、要求に版が合わない invalid・要求された物が入っていない missing があれば exit 1 になる
  (package-lock.json は読まない。extraneous は印が出るだけで exit 0)。CI の js の job でも `npm ci` の後に回す。
  vite はルートの 1 つ (vitest と apps/web が同じ物を使う)。上げる時は、ルートと apps/web の devDependencies の vite を一緒に上げる (#23)。
  片方だけ上げて 2 つに分かれても `npm ls --all` は通る。落とすのは tools/browser-typecheck.test.ts の (a)。
- `npm test` (vitest 5) は、AI のエージェントの中では minimal の reporter になり、通った時は数の要約だけを出す (落ちた試験は中身まで出る)。ファイルごとの数を見る時は `npm test -- --reporter=default` (pretest で wasm と状態表の JSON を作ってから回る)。
- `npm run build:web` はアプリ (apps/web) の束を作る (先に build:engine)。手元で開くのは `npm run dev`。
- `npm run e2e` は本番の束 (vite preview) を立てて Playwright で回す。初めての時と、@playwright/test の版を上げた時は、`npx playwright install --only-shell chromium` でブラウザを入れる。
  ポート (既定 4330) が使われていたら `E2E_PORT=<番号> npm run e2e` で回す (前に立てたサーバは使わない。reuseExistingServer は true にしない)。
  手元の外への取得は playwright.config.ts の起動の引数で全部塞ぐ (簡易表示。3D の当たりの 1 本だけは、描く側の JSON の取得に試験用の形を答えて、形のある絵で描く)。盤面はテスト用の窓口 (apps/web/src/testHook.ts。読む関数 4 つだけ) から読む。
  時計の回数・trap・編集の世界の読み込み (`rse_load`) の例外は、init script で wasm の書き出しを包んで数える・起こす。wasm の取得の失敗と、取得を止めるのは page.route。
  どちらもアプリに数える口や壊す口を足さない。
- 動作 GIF は `npm run demo-gif` で撮る (手元だけ。CI では回さない)。テクスチャが取れて (`data-viewer-assets` が full) から撮り、
  `.github/pr-assets/<ブランチ名>/app-flow.gif` に書く。PR の本文に raw の URL で貼り、README には載せない。
- アプリは wasm と状態表の JSON を `@redstone-engine/engine-js/generated/…?url` で取る (engine-js の exports の `./generated/*`)。
  Vite に依る書き方 (`?url`・画像や CSS などコードでないファイルの import・`import.meta.env`) は apps/web/src/engine.ts だけに置く。
- 26.3 との乱数の突き合わせ (`rse gen`・`rse gen check`・tools/fuzz の台本) は手元だけで回す (docs/random-circuits.md)。gen と台本の試験は
  `cargo test` と `npm test` に入る。変異は 1 つずつ `ulimit -v 3000000`・`timeout 120` で包み、同時に 2 つまで (wasm は上限の中で起動しないので、変異では回さない)。
  **当て所の字を変えた PR は、同じ PR で tools/fuzz/mutations.json を直す** (tools/fuzz/fuzz.test.ts が見る)。

## 書き方

- コメント・docs・コミットのメッセージ・PR の本文は日本語で書く。
- 仮に置いた所は `UNVERIFIED` の印を付け、PR の本文に書く。
  - メモの [要実機] は `UNVERIFIED(V01-§2.4)` の形にし、conformance/pending-probes.json に 1 行足す (印の鍵と、答えの出ていない行は 1 対 1。答えが出た行は消さない。付録・枝番の書き方は docs/architecture.md §5。tools/unverified-ledger.test.ts が見る)。
  - メモの [要実機] でない仮置き (手元で測る前の見積もりほか) は `UNVERIFIED:` の形で、台帳に入れない。
