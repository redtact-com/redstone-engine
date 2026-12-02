# fixture の出どころ

ここの fixture は、redtact-com/redstone-sim の実機ハーネス (tools/mc-harness) か、26.3 のオラクル (tools/gt-oracle) が実機から撮った物を、
**中身を変えずに**写した物である。
こちらが測ったデータなので、自由に置ける (docs/ip-policy.md §1)。

| ファイル | 写した元 (redstone-sim) | 元の commit | 撮った版 | 写した時の元の blob | 見ている所 |
|---|---|---|---|---|---|
| lever-wire-lamp.json | packages/sim/test/fixtures/lever-wire-lamp.json | efc4357 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 83d2eaa | レバー → ダスト 3 本 → ランプ。t2 に入れると、同じ tick にダストが 15・14・13 になり、ランプが点く |
| lamp-off-delay.json | packages/sim/test/fixtures/lamp-off-delay.json | b9fea6a | 1.21.1 | cff2be2 | 同じ回路。t2 に入れ、t10 に戻す。ダストは t10 に 0 へ戻り、ランプは 4gt 後の t14 に消える |
| attenuation-15-16.json | packages/sim/test/fixtures/attenuation-15-16.json | efc4357 (追加) | 1.21.1 | 9a74a47 | レバーに続くダスト 16 本。t2 に入れると、同じ tick に x=1〜15 が 15〜1 になり、x=16 は 0 のまま。t8 に戻すと、同じ tick に全部 0 へ戻る |
| instant-wire.json | packages/sim/test/fixtures/instant-wire.json | 1ac0949 (追加) | 1.21.1 | 7b1126e | レバーに続くダスト 15 本。t2 に入れると、同じ tick に全部が最後の値 (15〜1) になる (ダストは予約 tick を使わない)。t8 に戻すと、同じ tick に全部 0 へ戻る |
| stone-button.json | packages/sim/test/fixtures/stone-button.json | b3bbf16 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 34b8261 | 床置きの石のボタン → ダスト 3 本。t2 に押すと、同じ tick にダストが 15・14・13 になる。20 gt 後の予約 tick (t22) でボタンが戻り、同じ tick に全部 0 へ戻る |
| dust-block-repeater.json | packages/sim/test/fixtures/dust-block-repeater.json | efc4357 (追加)・f56ba59 (skipUntil を外した) | 1.21.1 | 98db35a | レバー → ダスト 2 本 → 石 → リピーター (遅延 1) → ダスト。t2 に入れると、ダストが指す石の充電をリピーターが読み、t4 に点く。t10 に戻すと t12 に消える |
| dust-line-powering.json | packages/sim/test/fixtures/dust-line-powering.json | a97c779 | 1.21.1 | cc63d3d | リピーター (遅延 1) の先の、直線のダスト 1 本。延長の端のランプは t4 に点いて t16 に消え、直線の横のランプ 2 つは消えたまま |
| pulse-2gt-repeater-d2.json | packages/sim/test/fixtures/pulse-2gt-repeater-d2.json | 78da522 | 1.21.1 | 5a562a2 | 2 gt のパルス (t2・t4) を遅延 2 (4 gt) のリピーターに入れる。t6 に点き、パルスは遅延と同じ 4 gt に伸びて t10 に消える |
| repeater-chain-off.json | packages/sim/test/fixtures/repeater-chain-off.json | 78da522 | 1.21.1 | 252bc2d | 遅延 1 のリピーター 2 段。t2 に入れると t4・t6 に点き、t10 に戻すと t12・t14 に消える |
| repeater-delay-1.json | packages/sim/test/fixtures/repeater-delay-1.json | efc4357 | 1.21.1 | fc4f203 | レバー → ダスト → リピーター (遅延 1) → ダスト 2 本。t2 に入れ、t10 に戻す。点くのも消えるのも 2 gt 後 (t4・t12) |
| repeater-delay-2.json | packages/sim/test/fixtures/repeater-delay-2.json | efc4357 | 1.21.1 | b975947 | 同じ回路の遅延 2。4 gt 後 (t6・t14) |
| repeater-delay-3.json | packages/sim/test/fixtures/repeater-delay-3.json | efc4357 | 1.21.1 | 70b5eae | 同じ回路の遅延 3。6 gt 後 (t8・t16) |
| repeater-delay-4.json | packages/sim/test/fixtures/repeater-delay-4.json | efc4357 | 1.21.1 | 9221896 | 同じ回路の遅延 4。8 gt 後 (t10・t18)。点くのと、レバーを戻す入力が同じ t10 |
| repeater-lock.json | packages/sim/test/fixtures/repeater-lock.json | e49eac0 | 1.21.1 | 5cdeae9 | 側面の入ったリピーターがロックしている。t2 に入力を入れても動かず、t12 に側面の入力を切ると、t14 に側面が消えてロックが外れ (locked が偽になる)、t16 に点く |
| repeater-lock-memory.json | packages/sim/test/fixtures/repeater-lock-memory.json | 7218316 | 1.21.1 | 1e76964 | ロックで状態を覚える。t8 に側面が点いてロックし (locked が真になる)、t10 に入力を切っても点いたまま。t20 に側面が消えると、t22 に消える |
| repeater-nc-own-tick.json | packages/sim/test/fixtures/repeater-nc-own-tick.json | 87215d9 | 1.21.1 | fa99443 | リピーターの予約が走る t4 に、優先度 -3 のリピーターの前方更新が先に届く。実行待ちの予約がある間は積まないので、二重の予約は残らず、t7 に消える |
| repeater-pulse-train-101.json | packages/sim/test/fixtures/repeater-pulse-train-101.json | 7694c30 | 1.21.1 | c69031e | 背中合わせのリピーター 2 段と 3 段に、2 gt 刻みの 101 (t2・t4・t6・t8) を入れる。優先度 -3 の点灯が、最後の段の自分の OFF (-2) より先に走り、最後の段が 111 に伸びる |
| short-pulse-repeater.json | packages/sim/test/fixtures/short-pulse-repeater.json | efc4357 | 1.21.1 | e14233c | 1 gt のパルス (t2・t3) を遅延 1 のリピーターが 2 gt に整える (t4 に点き、t6 に消える) |
| dust-cross-powering.json | conformance/26.3/dust-cross-powering.json | 9112b2d | 26.3 | 3c6dba8 | レッドストーンブロックの上の十字のダスト (15) と、横のレッドストーンブロックで点いた直線のダスト。横と真下のランプは点き、真上のランプは点かない。入力が無く、事象は 0 件。信号の値は見ない (placement.rs の a1_redstone_block_boards_… が、この blocks を手で組んで見る) |
| redstone-block-static.json | conformance/26.3/redstone-block-static.json | 9112b2d | 26.3 | cfb4bc4 | レッドストーンブロックから伸びたダスト 3 本 (15・14・13) と、点いたままのランプ。入力が無く、事象は 0 件。信号の値は見ない (placement.rs の a1_redstone_block_boards_… が、この blocks を手で組んで見る) |

- 写した時の redstone-sim の develop は、lever-wire-lamp と lamp-off-delay が 69cdfc1、attenuation-15-16 と instant-wire が 90454ed (#29)、stone-button も 90454ed (#34)、
  リピーター系の 13 本 (dust-block-repeater から short-pulse-repeater まで) が 72cf4c5 (#35)、dust-cross-powering と redstone-block-static が
  9112b2d (#49)。
  blob の列は、その時の `git rev-parse origin/develop:<path>` の先頭 7 桁である。写しが元と同じかは、`git hash-object <ファイル>` と比べて確かめられる。
- 1.21.1 の 18 本は、1.21.1 の実機ハーネスで撮った。dust-cross-powering と redstone-block-static は、26.3 のオラクルで撮った
  (redstone-sim#449。1.21.1 の物と、blocks・inputs・expect は同じ)。lever-wire-lamp と lamp-off-delay は、26.3 のオラクル (redstone-sim#440) で撮り直すと、expect は文字列まで同じだった。26.3 の正解として使う。
- attenuation-15-16・instant-wire・stone-button と、リピーター系の 13 本は、1.21.1 の写しのままである。redstone-sim の docs/vanilla の V19 §6.6 で「そのまま使える」群 (A1) に入っているので、
  #28 の決め事 3 のとおり、1.21.1 の写しで合否を決める。同じ名前の 26.3 の写しは redstone-sim の conformance/26.3 にあり (9112b2d。1.21.1 との差は 16 本とも 0)、#28 の PR 9 で替える。

## 決まり

- **expect・queue・orderTotal と、place の block (26.3 の記録) を、エンジンに合わせて書き換えない**。合わない時は、エンジンかメモ (redstone-sim の docs/vanilla) を疑う (docs/architecture.md §6)。
- 形式は redstone-sim の tools/mc-harness/README.md のとおり。`expect` は変化のあった tick の差分で、tick 0 から `ticks` までを撮ってある。
  規約は「state[t] は tick t の全相の後、tick t の入力の直後」(同じ README の「tick 規約」)。
  初めの盤面は tick −1 の状態で、tick 0 は「tick を進めずに tick 0 の入力を入れた直後」である
  (redstone-sim の tools/gt-oracle の Driver と、packages/sim/src/fixture-driver.ts の runFixtureOnSim の数え方)。
- 実行器は、読まない欄 (trustAuthored・scheduled・comparators・cooldowns・blocks の items ほか) を持つ fixture を断る。
  そういう fixture を足す時は、先に実行器がその欄を読めるようにする。読まない欄は、名前の UTF-8 のバイト順に並べて出す。
- 読む入力は use・place・break。place は `{tick, pos, action: "place", block}` (pos は置いた先のマス、block は 26.3 で置いた直後に読み直した状態)、
  break は `{tick, pos, action: "break"}` で、クリエイティブの偽プレイヤーで壊した記録である (redstone-sim の docs/vanilla の V04 §8 と redstone-sim#458)。撮る側の欄 (hand) と、断られた place は書かない。
  place の block は期待で、エンジンには名前と face・facing だけを渡し、置いた後のマスを全部の値で比べる (docs/architecture.md §6)。
- queue (予約の列) と orderTotal (番号の合計) は 1 組。形の正は redstone-sim#461 の conformance/26.3/README.md「予約の列」。書いてなければ、予約を比べない。
- startGameTime (撮った時の tick 0 の gameTime。書いてなくてもよい) は、0 以上 2^53 − 1 以下の整数の字面であることだけを確かめて、持つだけ。時計は 0 から始まり、比べ方は変わらない。
- skipUntil と skipReason は読む。skipUntil は redstone-sim の TS の CI でその fixture を it.skip にする印で、skipReason はその理由の文である
  (単独では飛ばない)。どちらも実機の正解ではなく、比べ方は変えない (tick 0 から `ticks` までの毎回、領域の全マス。合わなければ合わないと出す)。
  文字列であることだけを確かめる。dust-block-repeater の skipReason は、skipUntil を外した後に残った、前の TS の不一致の記録である。
- 数は整数の字面だけを読む (`8.0`・`-0`・`1e1` は断る)。`ticks` を超える tick の入力・期待・予約の列も、読み飛ばさずに断る。
- 実行器 (crates/rse-cli の fixture) は、毎 tick、`region` の全マスの blockstate の文字列を比べる。`cargo test -p rse-cli` が、このフォルダの全部 (`*.json`) を試験の時に読んで回し、
  読んだ顔ぶれがこの表の 1 列目と同じかも確かめる。手で回す時は `cargo run -p rse-cli -- fixture conformance/fixtures/*.json`。
- ここの全部を、wasm でも回す (packages/engine-js/test/fixture.test.ts。`npm test` で回る)。数え方と断り方は native の実行器と同じで、
  実際の盤面は変化の列 (rse_changes) だけで直した写しを比べる。native の実行器に全部を渡し、報告の文 (合わない時の全文と、断る時の文も) が同じになることも確かめる。
  毎 tick の状態の要約も、golden (conformance/golden.tsv) の state 列と比べる。fixture を足したら、表の 1 行と golden write。
- 1.21.1 で撮った fixture の、同じ tick の入力は、`inputs` に書いてある並びのまま適用する (redstone-sim の docs/vanilla の V01 §2.4)。
- fixture を足す時は、この表に 1 行足す (書き忘れると、native と wasm の試験が落ちる)。
- 26.3 の物は、redstone-sim の conformance/26.3/README.md の表で「合否に使える」物だけを、`git show` で取り出した字のまま写す (queue と orderTotal も 1 字も変えず、整形し直さない)。
  判定はここに写さない (向こうの表が正)。撮り直した物 (queue を足した物も) は、commit と blob の列を書き換える。
