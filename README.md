# redstone-engine

レッドストーン回路のシミュレーター。実機 (Java 版 26.3) と同じ挙動を目指す Rust/WASM のエンジンと、Web のエディタ・ビューアを作り直している。

無料の非公式ツールで、Mojang / Microsoft とは無関係である。LICENSE は redstone-sim と一緒に決める。それまでは、使ってよい範囲を示さない。

## 状態

最小限の構成 (#1) を通した。レバー・ボタン (石・樫)・ダスト・ランプ・リピーター・レッドストーンブロックが Rust で動き、wasm を通して Web のアプリで置いて動かせる (樫のボタンはエンジンだけ。棚には石のボタンを出す)。
e2e (Playwright) が、本番の束で「置く → 開始 → レバー → ランプが点く → 戻す → 4 tick 後に消える」と「置く → 開始 → ボタンを押す → ダストが 15 → 20 tick 後に 0」と
「遅延 2 のリピーターを置く → 開始 → レバー → 4 tick 後に先のダストが 15」と「レッドストーンブロック → ダスト 3 → ランプを置くと、置いた所で点く」を通す。
26.3 で手で組んだ回路 (conformance の hand-*) のうち 3 つも、道具で同じ順に置く・押す・消すと、開始の後の毎 tick が 26.3 の記録と同じになる。これから機能ごとに足す。

## 動かし方

前提:

- Rust 1.94.1 と wasm32 のターゲット (rust-toolchain.toml のとおり。rustup が入れる)
- Node 22 の 22.12 以上・24・26 以上 (23 と 25 は外れる。ルートの engines のとおり)

```
npm ci
npm run dev
```

`npm run dev` は wasm と状態表の JSON を作ってから (`npm run build:engine`)、アプリ (apps/web) を手元で開く。

## 使い方

1. 道具 (レバー・ボタン・ダスト・リピーター・レッドストーンブロック・ランプ・石・消しゴム) を選び、盤面 (真上からの 2D) を左クリックで置く。右クリックで消す。右ドラッグでパンする
   - 棚は 1 行。収まらない道具は、棚を横に動かして出す (指で横になぞる・マウスの縦の wheel・Tab)。続きのある側には「‹」「›」の印が出る。
     狭い画面では、向きのボタンは名前と矢印だけになる (「向き (R): 」が隠れる。名前が長い時は「…」で縮む)
   - レバーとボタンは、置く前に向きを選ぶ。棚の「向き (R)」か R キーで、床置き → 壁付きの北 → 東 → 南 → 西と回る (矢印は 2D での向き。北が上)。
     壁付きは、向きの逆側の隣のブロック (石ほか) に付く。支えの無い向きでは置かれず、理由が状態の行に出る
   - リピーターも、置く前に向きを選ぶ (東 → 南 → 西 → 北)。棚の名前と矢印は信号の流れる向き。
     遅延は、置いたリピーターを同じ道具・同じ向きで押すたびに 1 → 2 → 3 → 4 → 1 と回る (押したまま動かしても、回るのは 1 回だけ)。違う向きで押すと置き直し、遅延は 1 に戻る
   - レッドストーンブロックを置くと、隣のダストとランプはその場で点く。リピーターは点かず、開始の後に動く。点いたランプの電源を消しても、
     編集の間は点いたまま (4 tick 後に消える予約が残る)。残っている予約の数は状態の行に出る (「予約 1 件は、開始の後に動く」)
2. 「開始」で 3D になる。レバーを押すと入る・切れる。石のボタンを押すと入り、20 tick 後に戻る (押されている間に押しても延びない)。リピーターを押すと遅延が回る
3. 「+1 tick」で 1 tick 進める。「連続」で進め続け、「止める」で止める
4. 「編集に戻る」で 2D の設計図に戻る (動かした盤面は残さない)

編集の間は時間が止まっている。置いた順を覚えていて、「開始」は同じ順で新しい世界に置き直してから時間を動かす (置いた順が結果に効く。実機と同じ)。
入力のある所に置いたリピーターは、編集の間は点かず、予約が溜まるだけである。開始の直後に、置いた順に積んだ予約がまとめて動く。
手順は、置く前と全く同じ状態に戻った所で短くなる (何も無い所やダストの中で置いて消した手は残らない。リピーターの入力や点いたランプに届く所では、予約が残るので短くならない)。手順は 20,000 手か、手順で変化したマスの合計 100,000 までで、
達すると編集を受けない (開始はできる。ページを開き直すと最初から)。手順が長いと、開始に数秒かかる (その間は「入れ直している」と出る)。

テクスチャは、実行時に GitHub のリポから取る (取得先は docs/ip-policy.md §2。この repo は同梱しない)。
取れなければ、ブロックごとの単色の立方体で描く。どの状態も同じ立方体なので、ランプの点灯・ダストの強さと形・レバーとボタンの向き・リピーターの向きと遅延は、
2D でも 3D でも絵に出ない。
2D では、置いた石 (y=1) が床の石と同じ絵になり、見分けにくい (テクスチャがあってもなくても)。

## 置き場

| 置き場 | 中身 |
|---|---|
| crates/ | Rust のエンジン (rse-java・rse-core・rse-blocks-*・rse-engine・rse-wasm・rse-cli) |
| packages/ | TS のパッケージ (engine-js・board・view-3d) |
| apps/web | Web のアプリ |
| conformance/ | 正解の fixture と [要実機] の台帳 |
| e2e/ | e2e (Playwright。本番の束に対して回す) |
| tools/ | 見張りの試験 (IP・型・追跡ファイルの大きさ・[要実機] の台帳) と、その手伝い・動作 GIF の道具・26.3 との突き合わせの台本 (fuzz/。手元だけ) |
| docs/ | 作りの決まり (architecture.md)・wasm の窓口 (wasm-abi.md)・著作権の運用 (ip-policy.md)・乱数の回路と 26.3 との突き合わせ (random-circuits.md) |
| .github/pr-assets | PR の本文に貼る画像 (消すと過去の PR の画像が壊れる) |

## 設計の元

- redtact-com/redstone-sim の docs/research/19 (Rust/WASM のエンジン) と 20 (止めた状態の書き出しと読み込み)
- 挙動の典拠は同じ repo の docs/vanilla (26.3 のゲームコードを読んで自分の言葉で書いたメモ)

## 確かめる

```
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo clippy -p rse-core -p rse-engine -p rse-cli --all-targets --features rse-core/trace,rse-engine/trace,rse-cli/trace -- -D warnings
cargo test -p rse-core -p rse-engine -p rse-cli --features rse-core/trace,rse-engine/trace,rse-cli/trace
cargo run -p rse-cli --features trace -- golden check conformance/golden.tsv conformance/fixtures/*.json
cargo build -p rse-wasm --target wasm32-unknown-unknown --release
npm ci
npm ls --all
npm test
npm run typecheck
npm run build:web
npx playwright install --only-shell chromium   # 初めての時と、@playwright/test の版を上げた時
npm run e2e
```

- trace (事象の記録と順序の指紋) は、使う 3 つの crate だけを選んで組む。golden (conformance/golden.tsv) の決まりと書き直し方は CLAUDE.md の「確かめるコマンド」と docs/architecture.md §6 にある。
- e2e は本番の束 (vite preview) を立て、chromium で回す。手元の外への取得は全部塞ぐので、いつも単色の簡易表示で描く
  (3D の当たりの 1 本だけ、描く側の JSON の取得に試験用の形を答えて、形のある絵で描く)。
- e2e のポート (既定 4330) が使われていたら、`E2E_PORT=<番号> npm run e2e` で回す。前に立てたサーバは使わない。
- 動作 GIF の撮り直しは `npm run demo-gif` (手元だけ。テクスチャの取れる所で撮る)。台本は `-- --scenario <名前>` で選ぶ (lamp-off-delay・stone-button・repeater・redstone-block。既定は lamp-off-delay)。GIF は PR の本文に貼る物で、ここには載せない。

## 決まり

- PR は 1 本 30 ファイルまで。新しい機能は draft PR で方針の承認をもらってから作る。
- Java のコードを写さない。典拠はメモの節で書く (docs/ip-policy.md)。
