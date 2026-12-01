# 作りの決まり

設計の元は redtact-com/redstone-sim の docs/research/19 (Rust/WASM のエンジン) と 20 (止めた状態の書き出しと読み込み)。
この文書は、この repo での置き場・依存の向き・機能の足し方を決める。方針の経緯は #1 と #2 のコメントにある。

## 1. 置き場

| 置き場 | 役 | 依存してよい物 |
|---|---|---|
| crates/rse-java | Java の意味論の写し (方向の表・位置の詰め方とハッシュ値・HashSet の順・乱数) | なし |
| crates/rse-core | 骨格 (状態表・世界・書き込みと近隣更新・予約 tick・ブロックイベント・相・入力・信号の問い合わせ・変化の記録・状態コード・状態の要約) | rse-java |
| crates/rse-blocks-* | 素子の族。1 つ目は rse-blocks-redstone (レバー・ボタン・ダスト・ランプ)、2 つ目は rse-blocks-diode (リピーター。後でコンパレーターも入る) | rse-core |
| crates/rse-engine | 組み立て。族を feature で選び、振る舞いの振り分けを持つ | rse-core・rse-blocks-* |
| crates/rse-wasm | wasm の窓口 (C ABI)。unsafe はここだけ | rse-engine |
| crates/rse-cli | native の道具 (fixture の実行器・状態表の書き出し・golden の確かめと書き直し・事象の列の JSON (trace の feature))。serde はここだけ | rse-engine |
| packages/engine-js | wasm の読み込み・世界のハンドル・変化の窓・状態表 (TS)。窓口の決まりは docs/wasm-abi.md | rse-wasm の出力 (wasm)・rse-cli の出力 (状態表の JSON) |
| packages/board | 盤面の型と、盤面の値の操作 (範囲・床・道具と向きから置きたい状態を作る関数・向きの候補・変化の当て方・鍵・名前の一覧)。エンジンに依らない。置く・消すの結果 (ダストの形ほか) と、選んだ向きに支えがあるか (#31) はエンジンの入力が決める。エンジンを呼ぶ編集の流れはアプリが持つ。PR #2 の方針の編集の「置く・消す・選ぶ」のうち、マスを選ぶ操作は今は無い (使う画面が入る時に足す) | なし |
| packages/view-3d | 3D の描画と、押した座標の判定 (redstone-sim の packages/viewer を移した。#11)。窓口は blockstate の文字列の盤面 (`board`) と変化の列 (`applyChanges`) で、押せるかはアプリが `pickRole` で渡す。窓口の型 (盤面・変化・押した時の扱い) は board にあり (#14)、view-3d が書き出す型は描く側の物 (`ApplyResult` ほか) だけ | board の型・deepslate。engine-js には依らない |
| apps/web | アプリ (React + Vite。#15)。機能のパッケージを組み立てる。編集の流れ (src/editor.ts) と再生器 (src/player.ts) も、使い手が apps/web の 1 つの間はここに置く (React を知らない形にし、`subscribe` と `getSnapshot` で画面へ見せる。依存は engine-js と board だけ)。Vite に依る書き方 (`?url`・コードでないファイルの import・`import.meta.env` ほか) は src/engine.ts だけ (packages は Vite に依らない。19 §2.6。tools/browser-typecheck.test.ts が repo の全部の TS で見張る)。e2e が読むテスト用の窓口 (src/testHook.ts の `window.__rseTest`。#19) は読む関数 4 つだけ (描く側の画面の点・設計図・動かす盤面の写し・描く側の盤面) で、置く・壊す・数える口を持たず、時計を読まない。本番の束にも入る。下の「19 から外した所」 | packages/* |
| conformance/fixtures | 正解の fixture。出どころを SOURCES.md に書く | — |
| conformance/golden.tsv | 順序の指紋 (golden。#33)。全 fixture の毎 tick の指紋と状態の要約を 1 つのファイルに持つ (§6)。rse-cli の golden write が書く | — |
| conformance/pending-probes.json | [要実機] の台帳 (§5) | — |

- 名前に minecraft・redsim・mc-tick を入れない (docs/ip-policy.md §3)。
- 生成物 (wasm・状態表の JSON) は追跡しない。ビルドの時に作る。

### apps/web が 19 から外した所 (#15)

| 所 | 19 の形 | apps/web の形 | 理由 |
|---|---|---|---|
| 編集がエンジンを待つか (19 §6.3) | 編集画面は wasm を待たずに盤面を描く。待つのは「開始」だけ | 盤面 (床) は待たずに描く。置く・消すはエンジンの準備を待つ (準備の前は受けず、状態の行に出す)。開始は準備の前に押されたら準備を待つ | 編集の間もエンジンの世界を 1 つ持ち、置く・消すのたびに置く・壊すの入力 (#13) を入れて、ダストの形をエンジンの 1 か所で決めるため。TS はダストの形を書かない。wasm を取れないと編集もできない |
| エディタで組んだ盤面の読み込み (19 §4.2) | 組み直し (Rebuild) | 開始は設計図をそのまま (settled) 新しい世界へ読む | 編集の世界は step をせず、「使う」を入れるのはリピーターだけ (遅延を回す。レバーとボタンには入れない。#28 の決め事 4・#36) なので、設計図はいつも全部切れ。全部切れの盤面は不動点なので、settled で読んでも置いて組んだ世界と同じになる (#13 の試験・apps/web の試験)。常に信号を出す素子や、置いた時に予約を積む素子を入れる時に決め直す。リピーター (#35) は、置いた時に予約を積みうるが、決め直さない (すぐ下) |

- リピーターを入れても全部切れの盤面が不動点のままなのは、次の条件の下である (#35)。崩す素子や操作を入れる時は、編集の世界を決め直す。
  - 置いた後のフックが 1 gt の予約を積むのは、入力がある時だけ (V07 §4.13 の手順 4)。編集の世界に、入った信号源が 1 つも無いこと。
  - 編集で「使う」を入れるのは、リピーターだけにする。遅延を回しても、予約は積まれない (V07 §4.14)。レバーかボタンを使うと全部切れでなくなる。
    編集の流れ (apps/web の editor.ts) は、リピーターの道具で同じ置き方のリピーターを押し始めた時だけ「使う」を入れる (#36)。
  - 盤面は 1 層 (y=1) で、真下は床 (石)、真上は空気。素子は、ダスト・レバー (床置きと壁付き)・ボタン (石と樫。床置きと壁付き・
    押されていない)・ランプ・石・リピーター (4 つの向き・4 つの遅延)。この範囲で、どの順で置く・壊す・使う (リピーターだけ) を入れても予約は 1 つも積まれず、settled で
    読んだ世界と全マスが同じになり、8 tick 変わらないことを、crates/rse-engine/tests/placement.rs の repeaters の性質の試験が
    確かめる。この範囲に無い素子には、この試験は何も言わない。編集に足す時は、試験に足す。
    アプリの設計図でも同じことを、apps/web/src/editor.test.ts の乱数の手の試験が見る (編集の世界と、設計図を settled で読んだ世界が、
    8 tick 変わらず、同じ入力に毎 tick 同じ変化を返す)。
- なぞった時の守り (#36): 描く側は、2D で押したまま動かすと pointermove のたびに、同じマスでも `onBlockClick` を呼ぶ。「使う」は
  同じ入力を重ねると結果が変わるので、1 回の押し (pointerdown から pointerup まで) で入れるのは、押し始めのマスの 1 回だけにする。
  押し始めかは、押したか動かしたかを知っている描く側が `onBlockClick` の 3 つ目の引数 (`start`) で知らせ、編集の流れが使う。
  編集に「使う」を足す時は、この印が真の時だけ入れる。
- 編集の世界と動かす世界は別にする。編集に戻ると動かす世界を dispose して設計図を出す (動かした盤面は残さない。19 §6.3・20 §1.3・§4.3)。
  開始が準備を待つ間も「編集に戻る」で取り消せる。
- trap の後は Engine を読み直し、床と設計図を settled で読んで編集の世界を作り直す。
- 時計は世界の時計 (`RustWorld.gameTime()`) だけ。step と入力の後に、変化を読み切ってから 1 回読む。連続の timer は再生器が 1 つだけ持つ (20 §5.3)。

## 2. 依存の向き

```
rse-java → rse-core → rse-blocks-*  ┐
                    └──────────────→ rse-engine → rse-wasm ─── wasm ───┐
                                                 → rse-cli ─── JSON ───┴→ engine-js ┐
                                                                                    ├→ apps/web
                                     board → view-3d ───────────────────────────────┘
```

- rse-wasm → engine-js は wasm、rse-cli → engine-js は状態表の JSON (どちらもビルドの時に作る生成物。docs/wasm-abi.md §6・§7)。
- 矢印の逆向きの依存を作らない。
- **族どうしは依存しない**。族の間のやり取り (ダストが何に繋がるか・何が信号を出すか・導体か) は、状態表の性質のビットで引く。
  値が要る所 (ダストの power) は、振る舞いの種類と状態表のプロパティで引く (添字が表と合うことを試験で見る)。
- 画面の機能のパッケージどうしも依存しない。共有する型は board に置く。
- view-3d は engine-js に依らない。アプリが engine-js の変化の窓を `StateTable.name` で文字列にして `applyChanges` へ渡し、
  3D で押された座標を `RustWorld.use` へ渡す。view-3d の窓口 (props・命令の口・書き出す型) に deepslate の型を出さないので、
  描画の中身を替えても窓口は変わらない。

## 3. 振る舞いの振り分け

- rse-core が `Rules` という trait を決め、世界を `Level<R: Rules>` として持つ。rse-engine が `Rules` を 1 つだけ実装し、状態表の振る舞いの種類 (`Behavior`) を match して族の関数を呼ぶ。
- 呼び出しはジェネリクスで静的に決まる。19 §2.4 が trait の階層を避けた理由 (素子の再入と借用・間接呼び出しの無さ・match の網羅・共通の処理を set_block の 1 か所に置く) は、どれも崩れない。
- `Behavior` の種類は rse-core の状態表に全部置く (席)。rse-engine の feature で外した族の素子は、19 §2.5 の状態コード UNIMPLEMENTED を返す。黙って動かない形にはしない。
- feature は開発で族を切り離すために使う。**配る版は既定の feature (実装済みの族の全部) だけで組む** (19 §2.8 の「配る版の組み合わせを増やさない」)。
- trace (実行した操作の列と順序の指紋。19 §4.4) も feature で、既定にも配る版にも入れない (#33)。
  - 記録を持つのは rse-core の trace だけ。rse-engine の trace は rse-core の trace を入れるだけ。rse-cli の trace は、下の trace に加えて、
    golden の全部の字の確かめ・golden write・events を組む。rse-wasm には作らない。
  - trace なしで組むと、記録を取る所 (各所の 1 行) は全部消える。配る wasm のコード部は、trace を足す前とバイトまで同じだった (#33)。
  - cargo の feature の合流に気を付ける。1 回のコマンドで組む crate の間では、1 つが入れた feature が全部に効く。
    trace ありは、使う 3 つの crate (rse-core・rse-engine・rse-cli) だけを `-p` で選んで組む。rse-wasm は、組む時に rse-core の trace が
    偽であることを確かめる (`rse_core::TRACE`)。混ざると組めなくなる。

## 4. 機能の足し方

素子の族:

1. `crates/rse-blocks-<族>/` を作る。依存は rse-core だけ。
2. 族の `Behavior` が rse-core の状態表に席としてあることを確かめる (無ければ骨格の PR で足す)。
3. rse-engine に feature と match の腕を足す。`Rules` の口 (近隣更新・形状更新・設置と撤去のフック・予約 tick・使う・信号ほか) に加えて、
   置く入力の 2 つの口にも腕を足す (#13)。
   - 置いた時の状態 (`Rules::placement_state`。Block#getStateForPlacement に当たる。V04 §4.13 の手順 4): 要求の状態と周りから、置く状態を決める。
     要求が運ぶのは、置くブロックと、プレイヤーの操作で決まる値 (レバーとボタンの face と facing・リピーターの facing) だけで、
     周りで決まる値 (ダストの形・ランプの lit・リピーターの locked ほか) と、置く時にいつも同じ値 (レバーとボタンの powered は偽で V09 §3.1・§4.1、
     リピーターの powered も偽で V07 §4.13。リピーターの delay は 1。delay は、26.3 の実機でも 1 だったが、メモにはまだ無い仮置き) は要求から読まない。
     規則がまだ無い要求は `Placement::Unimplemented` を返す (骨格が UNIMPLEMENTED を立て、何も書かない)。黙って要求の状態を置かない。
   - 支え (`Rules::can_survive`。BlockBehaviour#canSurvive に当たる。同じ手順 5): その状態がその位置に居られるか。支えの条件を持たない素子は真。
   - どちらも世界を読むだけ (`&Level`) の関数で、族の crate に置く。腕の無い種類は rse-engine の末尾の腕に落ち、
     置く入力は UNIMPLEMENTED になる (黙って違う状態を置かない)。状態表に行があって腕の無い種類は、今はコンパレーターだけである
     (#47。腕は段 3 の PR 11。それまでの動きは rse-engine の冒頭の注)。
   - 置いた後のフック (`Rules::set_placed_by`。Block#setPlacedBy に当たる。同じ手順 8・9。#32): 書き込みが真を返し、
     読み直した状態が同じ種類のブロックの時だけ、骨格が読み直した状態で呼ぶ。世界を書き換えてよい (ダイオードの設置の予約)。
     持たない素子は、空の腕を足す。
   - ダストとの接続 (V06 §4.1) は、腕ではなく状態表の欄 (`BlockDef` の `wire`) で決める。既定 (信号源なら接続) と違う
     素子だけ、規則を選ぶ。ダストの族は相手の種類を見ない (§2)。
4. 族の fixture を conformance/fixtures に足し、出どころを SOURCES.md に書く。golden write で golden の行を足す (§6)。
5. 予約 tick を積むなら、下の「予約 tick の優先度」の表に、積む所ごとに 1 行を足す。
6. 典拠のメモの節を、コメントと PR の本文に書く。

画面の機能 (3D の操作・回路ファイルの読み書き・状態の書き出し・埋め込みなど):

1. `packages/<機能>/` を作る。依存は board と engine-js まで。
2. apps/web に組み込む。機能を外す時は、apps/web から外すだけで済むようにする。

### 予約 tick の優先度

優先度は、同じ tick に走る予約の順を決める (値が小さいほど先。V02 §2.4・§3.2)。予約を積む所の全部と、その値を次の表に持つ
(26.3 と合わせた確かめは PR #43 のコメント issuecomment-7276814900)。予約を積む素子を足す PR は、積む所ごとに 1 行を足す。

| 予約を積む所 | 優先度 | 場所 | 典拠 | 固める試験 |
|---|---:|---|---|---|
| リピーター: 近隣更新。前の 1 マスが別のダイオード (リピーターかコンパレーター) で、その後ろか側面に入る (ON でも OFF でも) | -3 | rse-blocks-diode の repeater.rs の `check_tick_on_neighbor` と lib.rs の `should_prioritize` | V07 §4.7 | `neighbor_update_schedules_by_the_priority_table`・`priority_depends_on_the_diode_ahead`・`should_prioritize_by_the_relation_of_facings` (自分の向き 4 × 相手の向き 4)。前がコンパレーターの分は `priority_depends_on_the_comparator_ahead` (26.3 の実機の表は #36 のコメント issuecomment-7279109369)。ダイオードがこの 2 つだけであることは、rse-core の `diode_kinds` |
| 同じ所: 上に当たらず、ON → OFF | -2 | 同上 | V07 §4.7 | 同上 |
| 同じ所: 上に当たらず、OFF → ON | -1 | 同上 | V07 §4.7 | 同上 |
| リピーター: 予約 tick の中で積む OFF (前のダイオードを見ない) | -2 | repeater.rs の `scheduled_tick` | V07 §4.10・§5.3 | `self_off_ignores_the_diode_ahead`・`tick_follows_the_four_row_table` |
| リピーター: 置いた後 (遅延 1 gt) | 0 | repeater.rs の `set_placed_by` | V07 §4.13 | `set_placed_by_schedules_one_gt_when_it_should_turn_on`・`placing_on_a_live_input_schedules_one_gt` |
| ランプ: 消灯 | 0 | rse-blocks-redstone の lamp.rs の `neighbor_changed` | V11 §4.1 | golden |
| ボタン: 押した後の戻り (石と樫で同じ) | 0 | rse-blocks-redstone の button.rs の `use_block` | V09 §3.3・§4.2 | `button_is_dispatched` (rse-engine) |

並べ方は骨格 (rse-core の ticks.rs) が持ち、素子の PR では変わらない。

| 並べ方 | 順 | 典拠 | 固める試験 |
|---|---|---|---|
| チャンクの中 | 発火 tick → 優先度 → 予約順 | V02 §2.4 | `same_tick_runs_by_priority_then_schedule_order`・`overdue_goes_first_within_a_chunk` |
| チャンクの間 (各チャンクの先頭どうし) | 優先度 → 予約順 (発火 tick は見ない) | V02 §2.4・§4.3・§5.4 | `merges_across_chunks`・`overdue_head_blocks_its_chunk` |
| 上限で持ち越した予約 | 発火 tick・優先度・予約順は変わらない。次の tick に、チャンクの中では期限切れとして優先度に関係なく先に、チャンクの間では (優先度, 予約順) だけで比べる (先にも後にも回さない) | V02 §4.3・§5.4 | `carried_over_tick_goes_before_a_higher_priority_in_the_same_chunk`・`carried_over_ticks_keep_their_own_trigger`・`carried_over_chunk_competes_by_priority_then_schedule_order`・`carry_over_matches_a_naive_model` |
| 同じ位置と種類の予約 | 先勝ち (後の予約の優先度と発火 tick では上書きしない) | V02 §4.2・§5.3 | `duplicate_is_dropped_first_wins`。素子では rse-blocks-diode の `v07_7_3_7_delay_and_priority_are_fixed_when_scheduled`・`placed_schedule_loses_to_one_from_the_chain` |

## 5. 典拠と書き方

- 挙動の典拠は redstone-sim の docs/vanilla。コメントでは「V06 §4.3」と書く (V01〜V19 は docs/vanilla/01〜19)。クラスとメソッドは、コードのコメントでは「Class.method」、docs では「Class#method」。
- Java の字面を写さない (docs/ip-policy.md)。書く役はデコンパイルの出力を読まない。
- 仮に置いた所は `UNVERIFIED` の印を付け、PR の本文に書く (19 §7.6。#30)。
  - メモの [要実機] を読みで最もありそうな側に倒した所は、注に `UNVERIFIED(V01-§2.4)` の形の印を付け、[要実機] の台帳 (conformance/pending-probes.json) に 1 件 1 行で足す。
    欄は memo (節)・at (印のあるコードのファイル)・item (内容)・interim (仮の実装)・probes (メモのプローブの表の名前のまま。付録の物は付録の表。無ければ空)・answer (答えの fixture。出るまで null)・simCommit (写した時の redstone-sim の commit)。
  - 節は、典拠の書き方 (V01 §2.4) の空白を - にした形。付録は見出しの番号のまま (`V09-§A.7`・`V17-§A.1.5`・`V05-§D`)。
    memo には、仮の実装が倒した主張のある節を書く ([要実機] の字が別の節 (§8 のプローブの表ほか) にあってもよい)。
  - 印と行は、鍵 (memo と at) で引き合う。同じ鍵の印は 1 つのファイルにいくつあってもよい (1 つの [要実機] を何か所かで使う時)。
    同じ節の別の [要実機] は、枝番で分ける (2 つ目から `V09-§5#2`・`V09-§5#3`。印と memo の両方に付ける)。
  - 印の鍵と、答えの出ていない行は 1 対 1。台帳に新しく足すのは、コードに印を付ける [要実機] だけ (#28 の決め事 6)。
    答えが出たら、answer に fixture の道筋を書いて印を消し、行は消さない。メモの [要実機] の直しは、redstone-sim に issue で頼む
    (19 §7.6 の最後の文は同じ PR で直すとするが、メモは別の repo にある)。
  - メモの [要実機] でない仮置き (手元で測る前の見積もりほか) は `UNVERIFIED:` の形で、台帳に入れない。この形の注に、メモの [要実機] (`[要実機]`・`[要実機: §8 P3]` ほか) を書かない。
  - tools/unverified-ledger.test.ts が、印の鍵と行の 1 対 1・節の書き方・印の形・台帳の JSON の形を見る (印を探すのはコードのファイルの注だけ)。
- コメントと docs は日本語で書く。

## 6. ビルドと確かめ方

| 物 | コマンド |
|---|---|
| Rust の整形・lint・テスト | `cargo fmt --all --check`・`cargo clippy --workspace --all-targets -- -D warnings`・`cargo test --workspace` |
| wasm | `cargo build -p rse-wasm --target wasm32-unknown-unknown --release` |
| wasm と状態表の JSON (engine-js が読む生成物) | `npm run build:engine`。`npm test` の前にも走る |
| 依存の木 (#23) | `npm ls --all` (node_modules の版を package.json の要求と比べ、版が合わない invalid・入っていない missing で exit 1。package-lock.json は読まない。CI の js の job で `npm ci` の後に回す) |
| JS のテスト・型 | `npm test`・`npm run typecheck` (ルートの tsconfig.json と、ブラウザの入口の tsconfig.browser.json) |
| アプリ (apps/web) | `npm run build:web` (束を作る。CI でも回す。配らない)・`npm run dev` (手元で開く)。どちらも先に `npm run build:engine` を回す |
| 大きさの報告 | `npm run size` (`npm run build:web` の後なら、アプリの束も載る) |
| trace ありのテスト (#33) | `cargo test -p rse-core -p rse-engine -p rse-cli --features rse-core/trace,rse-engine/trace,rse-cli/trace` (lint も同じ選び方) |
| 順序の指紋 (golden。#33) | `cargo run -p rse-cli --features trace -- golden check conformance/golden.tsv conformance/fixtures/*.json` (全部の字)。`--features trace` を外すと、状態の要約の列だけを比べる。書き直しは `golden write` (同じ引数)。事象の列の JSON は `events conformance/fixtures/<名前>.json` |
| e2e (e2e/。#19) | `npm run e2e` (playwright.config.ts。本番の束を vite preview で立て、chromium の headless shell で回す。CI の e2e の job でも回す)。初めての時と @playwright/test の版を上げた時は `npx playwright install --only-shell chromium`。ポートが使われていたら `E2E_PORT=<番号>` |
| 動作 GIF (tools/demo-gif.mjs。#19) | `npm run demo-gif` (手元だけ。テクスチャが取れてから撮り、`.github/pr-assets/<ブランチ名>/app-flow.gif` に書く。PR の本文に貼る) |

- release の設定は opt-level 3・lto・codegen-units 1・panic abort (19 §2.8)。opt-level z は使わない。
- clippy で標準の HashMap・HashSet を禁じる (clippy.toml)。反復順を Java と合わせる所は rse-java の写しを使う。
- rse-java・rse-core・族・rse-engine は no_std で、`#![forbid(unsafe_code)]` を付ける。
- 大きさ (wasm と JS とアプリの束) は CI で報告する。合否にしない (19 §11 の 3。サイズより正確さと実装量を優先する)。
- アプリは wasm と状態表の JSON を `@redstone-engine/engine-js/generated/…?url` で取る (engine-js の exports の `./generated/*`)。
  どちらも URL の資産として束の外のファイルに出し、最初の JS に入れない (19 §2.8)。
- Node は 22 の 22.12 以上・24・26 以上が要る (ルートの engines。vitest 5 の engines と同じ範囲で、Vite 8 の `^20.19.0 || >=22.12.0` はこれを全部含む。#23)。
- vite はルートの 1 つにまとめ、vitest と apps/web が同じ物を使う (試験の変換と束の vite を食い違わせない。#23)。
  ルートと apps/web の devDependencies の両方に同じ版を書くので、上げる時は一緒に上げる。分かれても `npm ls --all` は通り、tools/browser-typecheck.test.ts の (a) が落とす。
- fixture は毎 tick、領域の全ブロックの blockstate の文字列を期待と比べる。fixture の expect をエンジンに合わせて書き換えない。
- golden (conformance/golden.tsv) は、全 fixture の毎 tick の順序の指紋 (事象の列のハッシュと種類ごとの件数) と状態の要約 (全状態。マス・時刻と予約順のカウンター・
  設定・予約 tick の中身・ブロックイベントの列。中身と並びは crates/rse-core/src/summary.rs の冒頭) を、1 つのファイルに持つ
  (fixture ごとに分けない。1 本 30 ファイルの決まりのため)。事象の選び方・区間の印・ハッシュの作り方は crates/rse-core/src/trace.rs の冒頭にある。
  - **golden を変える PR は挙動の変更として扱い、典拠のメモの節を本文に書く** (19 §4.4)。最適化の PR は golden を変えない。
  - golden は自分の実装の記録で、正しさは保証しない。正しさは fixture の expect で決める。fixture を足した時は、golden も書き直す。
  - 事象の列には、積んだ予約 (`sched`。重複で捨てた物も) が、積んだ瞬間の位置に並ぶ。`be` は BE の tick の席で、出す所はまだ無い (いつも 0)。
  - sched・order の列は自分の記録で、26.3 とは比べない。予約で 26.3 と比べるのは、queue と orderTotal を持つ fixture の、tick の境目の
    予約の列 (残り遅延・優先度・番号の差) と、番号の合計 (エンジンでは、fixture 1 本の sched の合計と同じ) だけである (redstone-sim#461)。
    2 つの欄を読むのは段 3 (#45) の PR 8 の実行器からで、それより前の実行器は断る。A1 は、queue つきの写しに替わった物から。
    連鎖のどこで積んだか (order) は、どちらにも出ない。
  - 状態の要約の書き手は rse-core の summary (`Level::state_summary`) で、trace の feature に依らない。世界の空気でないマスの全部を
    y・z・x の順に回る。世界を読むだけで、変化の列も動かさない。
  - trace あり・なしの組み立てが同じ golden の状態の列と合うことで、2 つの組み立ての全 fixture の毎 tick の状態の要約が同じだと確かめる (19 §4.4)。
- e2e は手元の外への取得を起動の引数 (`--host-resolver-rules`) で全部塞ぎ、いつも簡易表示で描く
  (3D の当たりの 1 本だけ、描く側の JSON の取得に試験用の形を答えて、形のある絵で描く)。盤面の状態はテスト用の窓口から読み、
  画面の確かめは描けたかどうか (pngjs で画素を数える。基準画像は使わない) だけにする。期待は fixture の blocks と expect から作る。
  時計の回数・trap・編集の世界の読み込み (`rse_load`) の例外は、init script で wasm の書き出しを包んで数える・起こす。
  wasm の取得の失敗と、取得を止めるのは page.route。どちらもアプリに数える口や壊す口を足さない。
- 追跡ファイルの 1 つの大きさは、`.github/pr-assets` が 2 MB・crates/ が 128 KB・conformance/ が 512 KB まで (tools/repo-size.test.ts。上限の理由もそこに書いた。#30)。pr-assets は、消すと過去の PR の画像が壊れるので、後から減らせない。

## 7. PR の決まり

- **1 本 30 ファイルまで**。超えそうなら、出す前に割る。ついでの直しは別の PR にする。
- 新しい機能は、空のコミット → draft PR → 方針のコメント → 承認 → 実装、の順で進める。
- crates/ を触る PR は、確認欄 (.github/pull_request_template.md) に答える。
