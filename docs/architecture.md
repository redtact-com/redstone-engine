# 作りの決まり

設計の元は redtact-com/redstone-sim の docs/research/19 (Rust/WASM のエンジン) と 20 (止めた状態の書き出しと読み込み)。
この文書は、この repo での置き場・依存の向き・機能の足し方を決める。方針の経緯は #1 と #2 のコメントにある。

## 1. 置き場

| 置き場 | 役 | 依存してよい物 |
|---|---|---|
| crates/rse-java | Java の意味論の写し (方向の表・位置の詰め方とハッシュ値・HashSet の順・乱数) | なし |
| crates/rse-core | 骨格 (状態表・世界・書き込みと近隣更新・予約 tick・ブロックイベント・相・入力・信号の問い合わせ・BlockEntity の表・変化の記録・状態コード・状態の要約) | rse-java |
| crates/rse-blocks-* | 素子の族。1 つ目は rse-blocks-redstone (レバー・ボタン・ダスト・ランプ・レッドストーンブロック)、2 つ目は rse-blocks-diode (リピーター・コンパレーター) | rse-core |
| crates/rse-engine | 組み立て。族を feature で選び、振る舞いの振り分けを持つ | rse-core・rse-blocks-* |
| crates/rse-wasm | wasm の窓口 (C ABI)。unsafe はここだけ | rse-engine |
| crates/rse-cli | native の道具 (fixture の実行器・状態表の書き出し・golden の確かめと書き直し・事象の列の JSON (trace の feature)・乱数の回路と手順を出す `gen` と、26.3 の記録との対を比べる `gen check` (docs/random-circuits.md))。serde はここだけ | rse-engine |
| packages/engine-js | wasm の読み込み・世界のハンドル・変化の窓・状態表 (TS)。窓口の決まりは docs/wasm-abi.md | rse-wasm の出力 (wasm)・rse-cli の出力 (状態表の JSON) |
| packages/board | 盤面の型と、盤面の値の操作 (範囲・床・道具と向きから置きたい状態を作る関数・向きの候補・変化の当て方・鍵・名前の一覧)。エンジンに依らない。置く・消すの結果 (ダストの形ほか) と、選んだ向きに支えがあるか (#31) はエンジンの入力が決める。エンジンを呼ぶ編集の流れはアプリが持つ。PR #2 の方針の編集の「置く・消す・選ぶ」のうち、マスを選ぶ操作は今は無い (使う画面が入る時に足す) | なし |
| packages/view-3d | 3D の描画と、押した座標の判定 (redstone-sim の packages/viewer を移した。#11)。窓口は blockstate の文字列の盤面 (`board`) と変化の列 (`applyChanges`) で、押せるかはアプリが `pickRole` で渡す。窓口の型 (盤面・変化・押した時の扱い) は board にあり (#14)、view-3d が書き出す型は描く側の物 (`ApplyResult` ほか) だけ | board の型・deepslate。engine-js には依らない |
| apps/web | アプリ (React + Vite。#15)。機能のパッケージを組み立てる。設計図 (手の列と盤面。src/design.ts)・編集の流れ (src/editor.ts)・再生器 (src/player.ts) も、使い手が apps/web の 1 つの間はここに置く (React を知らない形にし、`subscribe` と `getSnapshot` で画面へ見せる。依存は engine-js と board だけ)。Vite に依る書き方 (`?url`・コードでないファイルの import・`import.meta.env` ほか) は src/engine.ts だけ (packages は Vite に依らない。19 §2.6。tools/browser-typecheck.test.ts が repo の全部の TS で見張る)。e2e が読むテスト用の窓口 (src/testHook.ts の `window.__rseTest`。#19) は読む関数 4 つだけ (描く側の画面の点・設計図・動かす盤面の写し・描く側の盤面) で、置く・壊す・数える口を持たず、時計を読まない。本番の束にも入る。下の「19 から外した所」 | packages/* |
| conformance/fixtures | 正解の fixture。出どころを SOURCES.md に書く | — |
| conformance/golden.tsv | 順序の指紋 (golden。#33)。全 fixture の毎 tick の指紋と状態の要約を 1 つのファイルに持つ (§6)。rse-cli の golden write が書く | — |
| conformance/pending-probes.json | [要実機] の台帳 (§5) | — |
| tools/fuzz | 26.3 との突き合わせの束を流す・縮める・変異を当てる台本と変異の一覧 (手元だけで回す。docs/random-circuits.md) | — |

- 名前に minecraft・redsim・mc-tick を入れない (docs/ip-policy.md §3)。
- 生成物 (wasm・状態表の JSON) は追跡しない。ビルドの時に作る。

### apps/web が 19 から外した所 (#15)

| 所 | 19 の形 | apps/web の形 | 理由 |
|---|---|---|---|
| 編集がエンジンを待つか (19 §6.3) | 編集画面は wasm を待たずに盤面を描く。待つのは「開始」だけ | 盤面 (床) は待たずに描く。置く・消すはエンジンの準備を待つ (準備の前は受けず、状態の行に出す)。開始は準備の前に押されたら準備を待つ | 編集の間もエンジンの世界を 1 つ持ち、置く・消すのたびに置く・壊すの入力 (#13) を入れて、ダストの形をエンジンの 1 か所で決めるため。TS はダストの形を書かない。wasm を取れないと編集もできない |
| エディタで組んだ盤面の読み込み (19 §4.2) | 組み直し (Rebuild) | 開始は、設計図の手の列を、新しい世界へ同じ順で入れ直す (src/design.ts の `buildWorld`)。組み直しは席だけ | 編集の間に溜まった予約と予約順は、盤面を「そのまま」読んでも「組み直し」ても出来ない。給電中の盤面は置く順でも割れる。同じ境界に同じ入力を同じ順で入れ直せば、編集の世界と全部が同じ世界になる (crates/rse-engine/tests/placement.rs の R1)。#48 で決め直した (前は settled。常に信号を出す素子を入れる前に替えた) |
| 設計図の形 (20 §1.3・§2.3) | blocks (と大きさ・取り込みの印) | 手の列 (place・break・use) と、そこから出た盤面 | 盤面だけでは予約と予約順が決まらない (輪の回路に信号源を置いて消すと、盤面は 1 字も変わらず、予約が残る)。保存と共有は、手の列か状態を持つ形になる (段 4 で決める) |

### 編集の世界と開始 (#48)

編集の世界は「床を settled で読んだ新しい世界へ、手を順に入れた世界」で、時計を進めない。実機の言葉では、tick N と N+1 の間の
同じ境界に、区間 A の入力 (プレイヤーの設置・破壊・右クリック) を順に入れた世界である (19 §4.1・V01 §2.4)。開始は、同じ手を新しい世界へ
入れ直してから step する。この定義の 26.3 の合否は、conformance の `hand-*` のうち入力が全部 tick 0 の 6 本を手の列にして `buildWorld` で回し、
毎 tick expect と比べる試験である (apps/web/src/design.test.ts。#70)。同じ 6 本は、棚の道具で同じ順に組んで開始しても毎 tick expect と同じになる
(apps/web/src/player.test.ts。うち 3 本は e2e/power.spec.ts で本物のマウスで組む。#71)。`hand-*` の 11 本の予約の列 (queue と orderTotal) は、
fixture の実行器 2 つが毎 tick 比べる (#79。design.test と player.test は盤面だけを比べる)。手の列は、前と全く同じ状態 (状態の要約が同じ) に戻った所で畳む (#71)。
だから列は、通った手の全部ではなく、「この世界を作る、通った手の列」である。

| 編集の操作 | 入れる手 | 実機の手 | 典拠 | 印 |
|---|---|---|---|---|
| 床 (y=0 の石 256 マス) | 手ではない。世界を作る時に settled で読む | 初めからある地面 | 19 §4.2 の「そのまま」 | — |
| 置く (空のマス) | place (置きたい状態) | ブロックのアイテムで設置 (区間 A) | V04 §4.13・V01 §4.10 | — |
| 消す | break | 破壊 (区間 A) | V04 §4.14 | — |
| 置き換え (違うブロック) | break → place の 2 手。壊したが置けなかった時は break だけが残る | 壊してから置く | 同上 | — |
| 向き替え (同じブロックの違う向き) | break → place の 2 手。置けなければ 2 手とも列に足さず、元の状態を置き直し、要約が塊の前と同じならそのまま終わる (#71)。戻らなければ (予約を持つリピーターか、点いたままのランプの隣で、予約順のカウンターが進む)、列から世界を作り直す (壊さなかったことにする)。入力が投げた時と、変化を読めなかった時は、置き換えと同じ扱い (それまでに入った分が残る) | 壊してから置く。置けない向きを、初めから試さなかったことにするのはアプリの決め (#31。下の行) | 同上・V09 §4.1 | — |
| リピーターを同じ向きで押す (押し始めだけ) | use | 右クリック (遅延を回す。予約は積み直さない) | V07 §4.14 | — |
| 支えの無い向きの壁付きのレバーとボタン | 列に足さない (断る。向き替えなら 2 手とも足さない) | 同じ手は無い。支えのマスが空なら押す面が無い。ダスト・リピーター・レバー・ボタンなら「使う」が先に起き、しゃがんで押せば、ほかの候補の向き (床ほか) に付く。断るのはアプリの決め (#31) で、実機と違う (行き先は redstone-sim#458) | V04 §4.13 の入口の 1・V09 §4.1 の「置いた時の状態」 | — |
| ほかの断られた手・何も変えなかった手 | 列に足さない (変化の列が空だった手。世界のほかの物も動かさない) | 何も起きない | V04 §4.13 の「偽の時」。placement.rs の R1 | — |
| 手の順 | 列の順 (通った順) | 区間 A の中は、キューに入った順 | V01 §2.4 | — |
| その場で配り切る物 (ダストの形と power・ランプの点灯) | 手の中で、エンジンが配り切る。編集の 2D にその場で出る (レッドストーンブロックの隣のダストとランプも) | 設置・破壊の書き込みの連鎖 | V04 §4.13・V08 §4.3.2・V11 §4.1 | — |
| 置いただけのダイオード | 予約が溜まるだけ (下) | 同じ境界の中では、予約は発火しない | V01 §2.4・V07 §4.13 | — |
| 時計 | 進めない (0 のまま)。予約は「0 + 遅延」で溜まる | 境界の中では gameTime は動かない | V01 §2.4 | — |
| 開始 | 新しい世界へ床を読み、同じ手を順に入れ直してから step する。編集の世界は残す | 時間が動き出す | 19 §4.1・§4.2 (外した所) | — |
| 編集に戻る | 動かす世界を捨て、設計図 (手の列と盤面) を出す。動かす間の入力は設計図に入らない | — | 19 §6.3・20 §1.3 | — |
| trap の後 | Engine を読み直し、手の列から編集の世界を作り直す。trap を起こした塊は列に無い | — | docs/wasm-abi.md §4 | — |
| 「時間を凍結した中で、手で組むのと同じ」 | (合否にしない読み) | /tick freeze の中の設置・破壊・右クリック | V01 §4.8 | `UNVERIFIED:` (読解。「同じ境界に手を順に入れてから進める」ことは、`hand-*` の tick 0 の 6 本で 26.3 の合否になった (design.test.ts)。凍結の中で組むことそのものは撮っていない。#45 のチェックリスト) |

- 入力のある所に置いたダイオードは、編集の間は点かない (予約が溜まるだけ。V01 §4.8 の読み)。置いた時に積まれる予約は 1 gt で遅延に依らず
  (V07 §4.13 の手順 4)、後から入力が入った時は delay × 2 gt (V07 §4.7。コンパレーターは 2 gt)。同じマスに先の予約があればそれが残り
  (V07 §4.13・V02 §5.3)、予約は、入力を切っても壊して置き直しても消えず、置き直した物に当たる (V02 §4.6)。だから開始の後、入力が無くても
  一度点いて消えることがあり (V07 §4.10)、側面でロックされていれば点かない。
- レッドストーンブロック (#71) を置くと、編集の間に信号を出す物ができ、予約が溜まる (隣のリピーターは点かずに予約を持ち、点いたランプは
  電源を消しても消灯の予約を持ったまま点いている)。だから編集の世界は、設計図の盤面を settled で読んだ世界と同じにならない (その一致を
  見ていた editor.test の it は #71 で外した)。編集の世界の定義は変わらない。状態の行は、手を入れた後に残っている予約の数を出す。
- 盤面の文字列だけでは世界は決まらない。名指しの例を placement.rs に置いた: 盤面が同じで予約が割れる 2 手順 (R2)、置く順で盤面が割れる
  4 マス (R3)、全部切れでも順に依る点のダスト (R4)。レッドストーンブロックを使うと、使う手が無く予約が 0 でも、置く順で盤面が割れる
  (R3 のレッドストーンブロック版)。
- 手をエンジンへ入れるのは src/design.ts の `applyMove` の 1 か所だけ (editor.ts は世界の入力の口を直に呼ばない。試験がソースを読む)。
  列に足すのは通った手 (変化の列が空でなかった手) だけ。この決まりは「変化の空だった手は、予約・予約順のカウンター・族の状態も動かさない」に
  依る (R1 が 1 手ごとに見る)。断られても副作用の残る素子 (V04 §4.15)・状態を変えずに予約か BE だけを動かす use・置いた連鎖の中で消える
  素子を入れる時に、決め直す。
- `buildWorld` は毎回、入れ直した盤面を設計図の盤面と全マス・文字列まで比べ、設計図が要約を持てば要約の値も比べる (#71)。違った時は、
  入れ直した世界を正にして、設計図の盤面を直し、状態の行で知らせる (開始で違った時は、再生器が `onDiffers` で知らせ、編集の流れが列から
  作り直す)。要約の文は、盤面が同じで要約だけが違った時に出す (要約は空気でないマスを全部含むので、盤面が違えば要約も違う)。
  要約は保存せず、同じ Engine の世界とだけ比べる。編集の流れは、編集の世界が変わって終わる出口の全部で要約を読み直す。
- 畳みが安全な理由 (#71): 要約に入らない物 (crates/rse-core/src/summary.rs の冒頭) のうち、格子の覆う範囲は枠 (1 辺 256 セクション) を
  超える書き込みにだけ効き、盤面 (16 × 16 × 2 段) は枠に届かない。読み出しの側に残る物は、編集の流れが毎手読み切る。乱数はまだ無い。
  残るのは、要約が 64 ビットの値で、別の世界が同じ値になりうることだけ。予約順のカウンターは重複で捨てる予約でも進み、要約に入るので、
  予約を積む素子に届く盤面では畳まれない (控えめな側に倒れる)。
- 置けなかった (マス, 置きたい状態) は、手の列が変わるか、入れ直した盤面で設計図を直すまで、エンジンへ入れ直さない (失敗の覚え。世界は手の列だけで決まる)。
  2D で押したまま動かすと同じマスも押し直されるので、覚えが無いと、置けない向きでなぞるだけで世界を何十回も作り直す。
  向き替えの失敗は、元の状態の置き直しで戻れば世界を作らない (#71。戻らない時だけ、マスごとに 1 回作り直す)。
- 手の列の上限は 2 つ (src/design.ts。塊の前で 1 回見る): 手の数 20,000 (`MAX_MOVES`) と、手順で変化したマスの数の和 100,000
  (`MAX_CHANGES`。畳んだ分は引く)。入れ直しの時間は手の数でなく変化したマスの数にほぼ比例し (#71 の測り直しで 1 マス 4〜23 µs)、
  レッドストーンブロックの置く・壊すは 1 手で 200 マス余りを変える。和の上限の手前の開始は、速い PC で約 2 秒・CPU が 4 倍遅い機械で約 7.5 秒
  (ユーザが決めた値)。どちらかに達したら列を伸ばす編集を受けない (開始はでき、ページを開き直すと最初から)。盤面からの作り直しは無い
  (一般には同じ世界にならない)。変化したマスの和が 20,000 を超える重い手順の開始は、再生器が 1 フレーム譲って「入れ直している」を描いてから
  入れ直す (apps/web/src/player.ts の `YIELD_AT_CHANGES`)。
- なぞった時の守り (#36): 描く側は、2D で押したまま動かすと pointermove のたびに、同じマスでも `onBlockClick` を呼ぶ。「使う」は
  同じ入力を重ねると結果が変わるので、1 回の押し (pointerdown から pointerup まで) で入れるのは、押し始めのマスの 1 回だけにする。
  押し始めかは、押したか動かしたかを知っている描く側が `onBlockClick` の 3 つ目の引数 (`start`) で知らせ、編集の流れが使う。
  編集に「使う」を足す時は、この印が真の時だけ入れる。
- 編集の世界と動かす世界は別にする。編集に戻ると動かす世界を dispose して設計図を出す (動かした盤面は残さない。19 §6.3・20 §1.3・§4.3)。
  開始が準備を待つ間も「編集に戻る」で取り消せる。
- trap の後は Engine を読み直し、手の列から編集の世界を作り直す (上の表)。読み直した Engine でも作れなければ、failed で止まる (自分からは 2 回読み直さない)。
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
     リピーターの powered も偽で、delay はいつも既定の 1。どちらも V07 §4.13 の手順 1) は要求から読まない。
     規則がまだ無い要求は `Placement::Unimplemented` を返す (骨格が UNIMPLEMENTED を立て、何も書かない)。黙って要求の状態を置かない。
   - 支え (`Rules::can_survive`。BlockBehaviour#canSurvive に当たる。同じ手順 5): その状態がその位置に居られるか。支えの条件を持たない素子は真。
   - どちらも世界を読むだけ (`&Level`) の関数で、族の crate に置く。腕の無い種類は rse-engine の末尾の腕に落ち、
     置く入力は UNIMPLEMENTED になる (黙って違う状態を置かない)。今の表に、行があって腕の無い種類は無い (コンパレーターの腕は #69。
     族を外した組み立てでは、その族の素子が末尾の腕に落ちる。rse-engine の冒頭の注)。
   - 置いた後のフック (`Rules::set_placed_by`。Block#setPlacedBy に当たる。同じ手順 8・9。#32): 書き込みが真を返し、
     読み直した状態が同じ種類のブロックの時だけ、骨格が読み直した状態で呼ぶ。世界を書き換えてよい (ダイオードの設置の予約)。
     持たない素子は、空の腕を足す。その位置に BE があれば、先に「BE が変わった」の CU が 1 回出る (V04 §4.13 の手順 9。骨格が出す)。
   - 何もしない口も、末尾の「未実装」の腕に落とさず、腕を書く (レッドストーンブロックは信号の 2 つのほかは何もしないが、#49 の時の 13 の口の全部に腕がある)。
   - BE を持つ素子 (状態表の行に BE の印がある種類) は、BE の口の腕も足す (#60)。値の種類は rse-core の `BlockEntity` に足す。
     - 作る (`Rules::new_block_entity`。V04 §4.2 の手順 10): 既定の値の BE を返す。腕の無い種類は「規則が無い」を返し、骨格が
       UNIMPLEMENTED を立てて BE を入れない。この腕には feature の条件を付けない (rse-engine の冒頭の注)。
     - 受け付けるか (`Rules::block_entity_fits`。V01 §4.7)・引き継ぐか (`Rules::keeps_block_entity`)・外す前
       (`Rules::pre_remove_side_effects`)・アナログ値 (`Rules::analog_output_signal`。V14 §4.10。向きは、源から読み手へ)。
     - BE を入れる・外すのは骨格だけ (書き込みの手順 6・10 と、更新を出さない書き込み)。素子は `Level::block_entity_mut` で値を書き、
       隣へ知らせる時は `Level::block_entity_changed` を呼ぶ (渡す状態は、BE が覚えている状態)。
     - ticker の列は、まだ無い。最初の使い手の段 (段 4 以降) で足す。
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
| コンパレーター: 近隣更新 (遅延 2 gt)。前の 1 マスが別のダイオードで、その後ろか側面に入る (点ける時も消す時も、値だけが変わる時も) | -1 | rse-blocks-diode の comparator.rs の `check_tick_on_neighbor` と lib.rs の `should_prioritize` | V07 §4.8 | `neighbor_update_schedules_high_or_normal` (comparator.rs)・`high_runs_before_normal_in_the_same_tick` (rse-engine の tests/comparator.rs) |
| 同じ所: 上に当たらない | 0 | 同上 | V07 §4.8 | 同上 |
| コンパレーター: 置いた後 (遅延 1 gt。前のダイオードを見ない) | 0 | comparator.rs の `set_placed_by` | V07 §4.13 | `set_placed_by_schedules_one_gt_when_it_should_turn_on` (comparator.rs)・`placed_on_a_live_input_turns_on_one_tick_later` (tests/comparator.rs) |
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
| 26.3 との突き合わせ (#61) | `rse gen`・`rse gen check` と tools/fuzz の台本 (docs/random-circuits.md)。手元だけで回す (オラクルは EULA と手元の環境が要る)。CI は gen と台本の試験だけを回す |

- release の設定は opt-level 3・lto・codegen-units 1・panic abort (19 §2.8)。opt-level z は使わない。
- clippy で標準の HashMap・HashSet を禁じる (clippy.toml)。反復順を Java と合わせる所は rse-java の写しを使う。
- rse-java・rse-core・族・rse-engine は no_std で、`#![forbid(unsafe_code)]` を付ける。
- 大きさ (wasm と JS とアプリの束) は CI で報告する。合否にしない (19 §11 の 3。サイズより正確さと実装量を優先する)。
- アプリは wasm と状態表の JSON を `@redstone-engine/engine-js/generated/…?url` で取る (engine-js の exports の `./generated/*`)。
  どちらも URL の資産として束の外のファイルに出し、最初の JS に入れない (19 §2.8)。
- Node は 22 の 22.12 以上・24・26 以上が要る (ルートの engines。vitest 5 の engines と同じ範囲で、Vite 8 の `^20.19.0 || >=22.12.0` はこれを全部含む。#23)。
- vite はルートの 1 つにまとめ、vitest と apps/web が同じ物を使う (試験の変換と束の vite を食い違わせない。#23)。
  ルートと apps/web の devDependencies の両方に同じ版を書くので、上げる時は一緒に上げる。分かれても `npm ls --all` は通り、tools/browser-typecheck.test.ts の (a) が落とす。
- fixture は毎 tick、領域の全ブロックの blockstate の文字列を期待と比べる。queue を持つ fixture は、予約の列と番号の合計も比べる。fixture の expect・queue・orderTotal と、place の block (26.3 の記録) を、エンジンに合わせて書き換えない。
- 実行器が読む入力は use・place・break で、どれも区間 A。同じ tick の中は書いてある順に当てる。setblock・strict・範囲ほかの入力と、
  撮る側の欄 (hand) は断る。形は `{tick, pos, action: "place", block}` と `{tick, pos, action: "break"}` (V04 §8 と redstone-sim#458)。
  - place の block は 26.3 の記録 (置いた直後に読み直した状態)。エンジンに渡すのは名前と face・facing だけにし、置いた後のマスを block と
    全部の値で比べる。操作で決まる値がほかにある素子を足す時は、2 つの実行器の要求の関数 (rse-cli の `request_of`・engine-js の `requestOf`) に足す。
  - 置く前と後でマスが変わらない place は、block と同じでも合わないとする。空気を壊す break は、受けて何もしない。
  - 領域の外の place と break・高さの外か格子の枠の外の place は、盤面を進める前に断る。
  - **初めの盤面の点いたコンパレーターは断る** (settled の読み込み。窓口の `rse_load` は UNIMPLEMENTED を返して 1 つも置かず、2 つの実行器は
    同じ文で断る。#60)。理由: 19 §4.2 は「BE の値が無ければ、今の入力から求める」、V07 §4.13・§5.6 は「読み込みは正規化しない
    (出力値は 0 のまま)」で、食い違う。どちらに倒しても、点いたコンパレーターの出力が変わる。決めるのは、fixture の comparators の欄を
    読む段 4 で、それまで、黙ってどちらかにしない。同じ状態の上に書く件は断らない (同じ盤面の読み直しは、BE の値も動かさない)。
    - 点いていない物は、入力があっても値 0 で入る (19 §4.2 からは外れる)。落ち着いた盤面ではどちらも 0 で (V07 §4.5)、割れるのは、
      点くべき入力があるのに点いていない盤面だけ。同じ種類の別の状態を上に読んだ時も、古い値を保たずに既定へ戻す。
  - 断る順は、2 つの実行器で同じ: `ticks` を超える tick → 領域の外の入力 → 初めの盤面 (置けないマス → 点いたコンパレーター) →
    place の高さと枠。
  - startGameTime (撮った時の tick 0 の gameTime) は持つだけで、時計は 0 から始まる。
  - queue (予約の列) と orderTotal (番号の合計) は 1 組で、形の正は redstone-sim#461 の conformance/26.3/README.md「予約の列」。書いてなければ比べない。
    毎 tick、expect と同じ境目に、世界に残っている予約の全部 (領域の外も) を、鍵 (位置, 種類) の集合で比べる (残り遅延・優先度・番号)。書いていない tick は 0 件。
    番号は、両側とも初めて空でなくなった列の最小の番号を引く (世界の側のその番号は、回し始めのカウンターでもある。違えば「番号の基準が違う」として合わないとする)。番号の合計は、回し終えと回し始めのカウンターの差。
    負の tick・流体の予約・表に無い種類・鍵か tick の重なり・片方だけの欄は、読む所で断る。世界の側の鍵の重なり (V02 §4.2) は、畳まずに合わないとする。
- golden (conformance/golden.tsv) は、全 fixture の毎 tick の順序の指紋 (事象の列のハッシュと種類ごとの件数) と状態の要約 (全状態。マス・時刻と予約順のカウンター・
  設定・予約 tick の中身・ブロックイベントの列・BE。中身と並びは crates/rse-core/src/summary.rs の冒頭) を、1 つのファイルに持つ
  (fixture ごとに分けない。1 本 30 ファイルの決まりのため)。事象の選び方・区間の印・ハッシュの作り方は crates/rse-core/src/trace.rs の冒頭にある。
  - **golden を変える PR は挙動の変更として扱い、典拠のメモの節を本文に書く** (19 §4.4)。最適化の PR は golden を変えない。
  - golden は自分の実装の記録で、正しさは保証しない。正しさは fixture の expect・queue・orderTotal と、place の block (26.3 の記録) で決める。fixture を足した時は、golden も書き直す。
  - 事象の列には、積んだ予約 (`sched`。重複で捨てた物も) が、積んだ瞬間の位置に並ぶ。`be` は BE の tick の席で、出す所はまだ無い (いつも 0)。
  - sched・order の列は自分の記録で、26.3 とは比べない。予約で 26.3 と比べるのは、queue と orderTotal を持つ fixture の、tick の境目の
    予約の列 (残り遅延・優先度・番号の差) と、番号の合計 (エンジンでは、fixture 1 本の sched の合計と同じ) だけである (redstone-sim#461)。
    2 つの欄は、実行器 2 つが読む (書いてなければ比べない)。queue つきは、優先度の 8 本 (#72) と、コンパレーターの 6 本 (#69) から。
    手で組む 11 本 (`hand-*`) は #79 から。A1 は、queue つきの写しに替わった物から。
    連鎖のどこで積んだか (order) は、どちらにも出ない。
  - 状態の要約の書き手は rse-core の summary (`Level::state_summary`) で、trace の feature に依らない。世界の空気でないマスの全部を
    y・z・x の順に回る。世界を読むだけで、変化の列も動かさない。BE の節は末尾にあり、BE の表を y・z・x の順に回る
    (BE の無い世界では 0 行。今の fixture の行は動かない)。
  - `npm test` が、全 fixture の毎 tick の wasm の要約 (窓口の版 3 の `rse_state_summary`) を state 列と比べる (19 §7.1 の層 6)。
  - trace あり・なしの組み立てが同じ golden の状態の列と合うことで、2 つの組み立ての全 fixture の毎 tick の状態の要約が同じだと確かめる (19 §4.4)。
- 乱数の回路の道具 (docs/random-circuits.md):
  - `rse gen` の出す物はエンジンの挙動に依る (手を出すかと rest の盤面をエンジンで決める)。置く・使う・形の挙動を変える PR は、
    gen の試験 D4 (字の要約の定数) を書き直して本文に書く。突き合わせの束は P と F を対で持ち、出し直さない。
  - 変異は tools/fuzz/mutate.ts で 1 つずつ当てる。native は `ulimit -v 3000000`・`timeout 120`・oom_score_adj 1000 で包み、同時に 2 つまで。
    wasm は RLIMIT_AS の上限の中で起動しないので、変異では回さない。
  - **当て所の字を変えた PR は、同じ PR で tools/fuzz/mutations.json を直す** (変異の意味が変わるなら一覧から外し、本文の表に書く)。
    tools/fuzz/fuzz.test.ts が、前の字が今の木に 1 回ずつあることを見る。
- e2e は手元の外への取得を起動の引数 (`--host-resolver-rules`) で全部塞ぎ、いつも簡易表示で描く
  (3D の当たりの 1 本だけ、描く側の JSON の取得に試験用の形を答えて、形のある絵で描く)。盤面の状態はテスト用の窓口から読み、
  画面の確かめは、配置と当たりの確かめ (下) のほかは、描けたかどうか (pngjs で画素を数える。基準画像は使わない) だけにする。期待は fixture の blocks と expect から作る。
  時計の回数・trap・編集の世界の読み込み (`rse_load`) の例外は、init script で wasm の書き出しを包んで数える・起こす。
  wasm の取得の失敗と、取得を止めるのは page.route。どちらもアプリに数える口や壊す口を足さない。
  配置と当たりの確かめ (repeater.spec.ts と shelf.spec.ts の、canvas の場所・ボタンの場所と押しの当たり) は、画面の点と大きさを読んで見る。
  棚の端のぼかしは印を隠した絵と、続きの印は覆いと印を隠した絵と、同じ頁で比べて見る (基準画像は使わない)。
- 編集の棚 (#50) は折り返さない 1 行で、高さは道具・向き・書体に依らない。e2e/shelf.spec.ts は、道具と向きの数と並びを board の
  `TOOLS` と `ORIENTATIONS` から作るので、道具を足す PR は試験を直さなくてよい。道具のボタンの幅 (名前の字 + 余白と枠 22) が、
  Android の書体で 132 px (名前の字なら 110 px。幅 320 の、道具の箱の覆いの内側) までなら、選んだ時に全部見える。
  レッドストーンブロック (#71) は 164 px でこれを外れ、幅 320〜351 で選ぶと端が切れる (名前を縮めないユーザの決め。見た目の調整はしない)。
  起動の引数を替える試験は 2 本ある。shelf.spec.ts はスクロールバーを隠さない起動で、shelf-minfont.spec.ts はブラウザの最小の字の大きさを
  20 にした起動で回す (どちらも設定の起動の引数は広げて残し、外の取得が名前を引けずに落ちたことを最後に見る)。shelf-minfont.spec.ts は、
  向きの字の段の高さ (1lh) と行の高さの比で、最小の字の大きさを上げても、棚と動かす時の行のボタンが同じ高さになることを見る
- 追跡ファイルの 1 つの大きさは、`.github/pr-assets` が 2 MB・crates/ が 128 KB・conformance/ が 512 KB まで (tools/repo-size.test.ts。上限の理由もそこに書いた。#30)。pr-assets は、消すと過去の PR の画像が壊れるので、後から減らせない。

## 7. PR の決まり

- **1 本 30 ファイルまで**。超えそうなら、出す前に割る。ついでの直しは別の PR にする。
- 新しい機能は、空のコミット → draft PR → 方針のコメント → 承認 → 実装、の順で進める。
- crates/ を触る PR は、確認欄 (.github/pull_request_template.md) に答える。
