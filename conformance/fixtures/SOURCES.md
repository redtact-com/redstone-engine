# fixture の出どころ

ここの fixture は、redtact-com/redstone-sim の実機ハーネス (tools/mc-harness) か、26.3 のオラクル (tools/gt-oracle) が実機から撮った物を、
**中身を変えずに**写した物である。
こちらが測ったデータなので、自由に置ける (docs/ip-policy.md §1)。

| ファイル | 写した元 (redstone-sim) | 元の commit | 撮った版 | 写した時の元の blob | 予約の列 | 見ている所 |
|---|---|---|---|---|---|---|
| lever-wire-lamp.json | packages/sim/test/fixtures/lever-wire-lamp.json | efc4357 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 83d2eaa | なし | レバー → ダスト 3 本 → ランプ。t2 に入れると、同じ tick にダストが 15・14・13 になり、ランプが点く |
| lamp-off-delay.json | packages/sim/test/fixtures/lamp-off-delay.json | b9fea6a | 1.21.1 | cff2be2 | なし | 同じ回路。t2 に入れ、t10 に戻す。ダストは t10 に 0 へ戻り、ランプは 4gt 後の t14 に消える |
| attenuation-15-16.json | packages/sim/test/fixtures/attenuation-15-16.json | efc4357 (追加) | 1.21.1 | 9a74a47 | なし | レバーに続くダスト 16 本。t2 に入れると、同じ tick に x=1〜15 が 15〜1 になり、x=16 は 0 のまま。t8 に戻すと、同じ tick に全部 0 へ戻る |
| instant-wire.json | packages/sim/test/fixtures/instant-wire.json | 1ac0949 (追加) | 1.21.1 | 7b1126e | なし | レバーに続くダスト 15 本。t2 に入れると、同じ tick に全部が最後の値 (15〜1) になる (ダストは予約 tick を使わない)。t8 に戻すと、同じ tick に全部 0 へ戻る |
| stone-button.json | packages/sim/test/fixtures/stone-button.json | b3bbf16 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 34b8261 | なし | 床置きの石のボタン → ダスト 3 本。t2 に押すと、同じ tick にダストが 15・14・13 になる。20 gt 後の予約 tick (t22) でボタンが戻り、同じ tick に全部 0 へ戻る |
| dust-block-repeater.json | packages/sim/test/fixtures/dust-block-repeater.json | efc4357 (追加)・f56ba59 (skipUntil を外した) | 1.21.1 | 98db35a | なし | レバー → ダスト 2 本 → 石 → リピーター (遅延 1) → ダスト。t2 に入れると、ダストが指す石の充電をリピーターが読み、t4 に点く。t10 に戻すと t12 に消える |
| dust-line-powering.json | packages/sim/test/fixtures/dust-line-powering.json | a97c779 | 1.21.1 | cc63d3d | なし | リピーター (遅延 1) の先の、直線のダスト 1 本。延長の端のランプは t4 に点いて t16 に消え、直線の横のランプ 2 つは消えたまま |
| pulse-2gt-repeater-d2.json | packages/sim/test/fixtures/pulse-2gt-repeater-d2.json | 78da522 | 1.21.1 | 5a562a2 | なし | 2 gt のパルス (t2・t4) を遅延 2 (4 gt) のリピーターに入れる。t6 に点き、パルスは遅延と同じ 4 gt に伸びて t10 に消える |
| repeater-chain-off.json | packages/sim/test/fixtures/repeater-chain-off.json | 78da522 | 1.21.1 | 252bc2d | なし | 遅延 1 のリピーター 2 段。t2 に入れると t4・t6 に点き、t10 に戻すと t12・t14 に消える |
| repeater-delay-1.json | packages/sim/test/fixtures/repeater-delay-1.json | efc4357 | 1.21.1 | fc4f203 | なし | レバー → ダスト → リピーター (遅延 1) → ダスト 2 本。t2 に入れ、t10 に戻す。点くのも消えるのも 2 gt 後 (t4・t12) |
| repeater-delay-2.json | packages/sim/test/fixtures/repeater-delay-2.json | efc4357 | 1.21.1 | b975947 | なし | 同じ回路の遅延 2。4 gt 後 (t6・t14) |
| repeater-delay-3.json | packages/sim/test/fixtures/repeater-delay-3.json | efc4357 | 1.21.1 | 70b5eae | なし | 同じ回路の遅延 3。6 gt 後 (t8・t16) |
| repeater-delay-4.json | packages/sim/test/fixtures/repeater-delay-4.json | efc4357 | 1.21.1 | 9221896 | なし | 同じ回路の遅延 4。8 gt 後 (t10・t18)。点くのと、レバーを戻す入力が同じ t10 |
| repeater-lock.json | packages/sim/test/fixtures/repeater-lock.json | e49eac0 | 1.21.1 | 5cdeae9 | なし | 側面の入ったリピーターがロックしている。t2 に入力を入れても動かず、t12 に側面の入力を切ると、t14 に側面が消えてロックが外れ (locked が偽になる)、t16 に点く |
| repeater-lock-memory.json | packages/sim/test/fixtures/repeater-lock-memory.json | 7218316 | 1.21.1 | 1e76964 | なし | ロックで状態を覚える。t8 に側面が点いてロックし (locked が真になる)、t10 に入力を切っても点いたまま。t20 に側面が消えると、t22 に消える |
| repeater-nc-own-tick.json | packages/sim/test/fixtures/repeater-nc-own-tick.json | 87215d9 | 1.21.1 | fa99443 | なし | リピーターの予約が走る t4 に、優先度 -3 のリピーターの前方更新が先に届く。実行待ちの予約がある間は積まないので、二重の予約は残らず、t7 に消える |
| repeater-pulse-train-101.json | packages/sim/test/fixtures/repeater-pulse-train-101.json | 7694c30 | 1.21.1 | c69031e | なし | 背中合わせのリピーター 2 段と 3 段に、2 gt 刻みの 101 (t2・t4・t6・t8) を入れる。優先度 -3 の点灯が、最後の段の自分の OFF (-2) より先に走り、最後の段が 111 に伸びる |
| short-pulse-repeater.json | packages/sim/test/fixtures/short-pulse-repeater.json | efc4357 | 1.21.1 | e14233c | なし | 1 gt のパルス (t2・t3) を遅延 1 のリピーターが 2 gt に整える (t4 に点き、t6 に消える) |
| dust-cross-powering.json | conformance/26.3/dust-cross-powering.json | 9112b2d | 26.3 | 3c6dba8 | なし | レッドストーンブロックの上の十字のダスト (15) と、横のレッドストーンブロックで点いた直線のダスト。横と真下のランプは点き、真上のランプは点かない。入力が無く、事象は 0 件。信号の値は見ない (placement.rs の a1_redstone_block_boards_… が、この blocks を手で組んで見る) |
| redstone-block-static.json | conformance/26.3/redstone-block-static.json | 9112b2d | 26.3 | cfb4bc4 | なし | レッドストーンブロックから伸びたダスト 3 本 (15・14・13) と、点いたままのランプ。入力が無く、事象は 0 件。信号の値は見ない (placement.rs の a1_redstone_block_boards_… が、この blocks を手で組んで見る) |
| priority-face-to-face.json | conformance/26.3/priority-face-to-face.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | 3891ffc | あり | レバー → 北向きのリピーター 2 段 → 向かい合わせの南向きのリピーター。1 段目は前が直列のリピーターなので -3、2 段目は前のリピーターが向かい合わせなので -3 にならず -1・-2 (V07 §4.7)。予約 10 件・番号の合計 8 |
| priority-off-vs-self-off.json | conformance/26.3/priority-off-vs-self-off.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | 388159b | あり | レバー → リピーター 2 連 (遅延 1・2)。近隣更新で積む OFF (-2) と、tick の中で積む OFF (-2 固定。前のダイオードを見ない) が同じ優先度で並び、予約順で決まる (V07 §4.7・§4.10)。予約 20 件・番号の合計 10 |
| priority-on-vs-button.json | conformance/26.3/priority-on-vs-button.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | 7df5dd9 | あり | リピーターの ON (-1) が、石のボタンの戻り (0) より先に走る。ボタンとほかの部品の間に z = 0 のチャンクの境目があり、t27 に走る予約が境目の両側のチャンクに分かれる。予約 32 件・番号の合計 9 |
| priority-on-vs-lamp.json | conformance/26.3/priority-on-vs-lamp.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | f3e2e7b | あり | リピーターの ON (-1) が、ランプの消灯 (0) より先に走る。リピーターとレバーの間に z = -16 のチャンクの境目があるが、予約は全部チャンク (-1, -1) にある。予約 10 件・番号の合計 7 |
| priority-on-vs-self-off-lock.json | conformance/26.3/priority-on-vs-self-off-lock.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | afa35cb | あり | 見本 1 (redstone-sim#461 §1)。側面のリピーターの tick の中の OFF (-2) が、本体の ON (-1) より先に走ってロックを解く。番号 1 と 3 は tick 4 に重複で捨てられる (V02 §3.6)。予約 8 件・番号の合計 5 |
| priority-series-vs-self-off.json | conformance/26.3/priority-series-vs-self-off.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | 41501f7 | あり | リピーター 2 連 (遅延 2・2)。前がダイオードの予約 (-3) が、次段の tick の中の OFF (-2) より先に走る。末尾の OFF の予約は、ON の書き込みの連鎖の後に積まれる (V07 §5.3)。x = 0 のチャンクの境目をまたぎ、t12・t16 に走る予約が両側のチャンクに分かれる。予約 20 件・番号の合計 7 |
| priority-side-lock.json | conformance/26.3/priority-side-lock.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | e421fb9 | あり | 側面に入るリピーターの予約 (-3)。先に積んだ予約の優先度が残る (先勝ち。V02 §5.3)。末尾の OFF の予約は連鎖の後 (V07 §5.3)。予約 12 件・番号の合計 8 |
| repeater-locked-front-update.json | conformance/26.3/repeater-locked-front-update.json | 928e805 (追加)・66d531e (queue と orderTotal。redstone-sim#470) | 26.3 | a1f14e3 | あり | リピーターの locked を外す向き (true → false) だけが変わった時に、前方更新が F と F の下に届く (V07 §4.12)。初めの locked=true は側面と食い違う値 (V07 §5.1)。t6 に側面のランプが消え、その形状更新で locked だけが false になり、F のランプと F の下のランプに t10 の消灯を積ませる (前方更新が無ければ、2 つも側面のランプと同じ t12 に消える)。予約 24 件・番号の合計 12 |
| hand-block-then-repeater.json | conformance/26.3/hand-block-then-repeater.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 65c882d | あり | ランプ → レッドストーンブロック → リピーター (facing=west) を t0 に置く。置いたリピーターが自分で 1 gt の予約を積み、t1 にリピーターとランプが点く (置いた後の予約と、点いて置かない規則)。予約は t0 のリピーター (3,1,3) の 1 件 (残り 1・優先度 0。置いた後の予約)。番号の合計 1 |
| hand-break-lamp-source.json | conformance/26.3/hand-break-lamp-source.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 365aca9 | あり | レッドストーンブロック → ランプ → レッドストーンブロックを壊す (全部 t0)。ランプは点いて置かれ、壊した時の NC で消灯を予約して t4 に消える。予約は t0〜t3 のランプ (3,1,3) の消灯の 1 件 (優先度 0)。番号の合計 1 |
| hand-break-restore.json | conformance/26.3/hand-break-restore.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | eee7a92 | あり | 石を挟んだ 3 列 (壁付きレバー・床のレバーとダスト・レッドストーンブロックとリピーター)。撤去フックの NC だけがランプに届く。壊して t9 に置き直すと、ダストとリピーターの列は点き直す (t9・t10)。t15 の空気の break は盤面を変えない。t19 に壊して t20 に置き直したランプの新しい予約は捨てられ、t22 に消える (壊した時に予約も消える規則なら t25)。撤去フック 3 つ (レバー・ダスト・リピーター)・壁付けの向き・壊すをピストン扱いにする・壊したマスの予約を消す、の誤りは、この 1 本だけが落とす (写した時の 45 本の中で)。予約 18 件・番号の合計 7。t0 と t9 のリピーター (2,1,5) の予約は置いた後の予約 (残り 1・優先度 0)。列に出る番号は 0〜5。t21 にレバーを切った時の、t20 に置き直したランプ (4,1,3) の予約は、捨てられて列に出ず、番号 (7 つ目) だけを使う |
| hand-lamp-off-first-wins.json | conformance/26.3/hand-lamp-off-first-wins.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 10ed2fd | あり | ランプの隣のレッドストーンブロックを置く・壊すを繰り返す (t0・2・3・5・8・10・11・16)。消灯の予約は先勝ち: t6 に消え (後勝ちなら t9)、t8 に点き、t14 は点いたまま (消灯の tick に受電を見る)、t20 に消える (次の立ち下がりから改めて 4 gt)。V11 §5.1 の答え (conformance/pending-probes.json の V11-§5.1)。「消灯の tick で受電を見ない」誤りは、この 1 本だけが落とす (写した時の 45 本の中で)。予約 12 件・番号の合計 4。列の番号は 0・2・3 で、1 は列に出ずに使われた番号。t5 にレッドストーンブロックを壊した時、番号 0 の消灯の予約は残り 1 で列にある (2 つ目の消灯の予約は先勝ちで捨てられ、番号だけを使う) |
| hand-look-sneak.json | conformance/26.3/hand-look-sneak.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | ee963f8 | あり | しゃがんで押して置いた壁付きレバー (facing=south) と天井付きレバー (facing=north)。t4 に天井付きを使うと、真下のダスト (1,1,3) が 15 (レバーの弱い信号) になり、支えの石の上のランプ (1,4,3) が点く (レバーは支えを強く充電する)。壁付きの支えの上のランプ (3,3,2) は消えたまま。天井付けの取り付けの向き・レバーの弱い信号を真下の読み手へ出すこと・ダストが真上を読むこと・天井付きのレバーが支えを強く充電する向きを取り違える誤りは、fixture ではこの 1 本だけが落とす (写した時の 45 本の中で)。断られた手 (しゃがみ・向き・押す面) は fixture に無い (撮る側の試験が見る)。予約は 1 件も無い (queue は `[]` で、毎 tick 0 件と比べる) |
| hand-order-lamp-first.json | conformance/26.3/hand-order-lamp-first.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | e85aa71 | あり | レッドストーンブロック → ダスト → ランプ → リピーター (t0)。リピーターでダストの形が変わっても、ランプへ NC が届かず、点いたまま。hand-order-repeater-first と置く順だけが違う。予約は t0 のリピーター (4,1,3) の 1 件 (残り 1・優先度 0。置いた後の予約)。番号の合計 1 |
| hand-order-repeater-first.json | conformance/26.3/hand-order-repeater-first.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 2da7d75 | あり | レッドストーンブロック → ダスト → リピーター → ランプ (t0)。ダストがランプを指さないので、消えたまま。予約は t0 のリピーター (4,1,3) の 1 件 (残り 1・優先度 0。置いた後の予約)。番号の合計 1 |
| hand-place-order-a.json | conformance/26.3/hand-place-order-a.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 7b0da1d | あり | 1 tick に 1 つ、床のレバー → ダスト 3 つ → ランプ 2 つの順に置く (V04 §8 P10。どれも切れ)。t5 から先は hand-place-order-b と全マス同じ。予約は 1 件も無い (queue は `[]` で、毎 tick 0 件と比べる) |
| hand-place-order-b.json | conformance/26.3/hand-place-order-b.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 3984877 | あり | hand-place-order-a と同じ 6 つを、ランプ → ダスト → ランプ → ダスト → レバー → ダストの順に置く。孤立したダストは十字で置かれる。予約は 1 件も無い (queue は `[]` で、毎 tick 0 件と比べる) |
| hand-repeater-ring.json | conformance/26.3/hand-repeater-ring.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | c219a3d | あり | リピーター 2 つ (遅延を回して 2) とダスト 4 つの輪。最後のダストをレッドストーンブロックの隣に置いて給電し、同じ tick にレッドストーンブロックを壊す。t4 から 8 gt の周期。使っても delay が回らない・壊す書き込みで SU を出さない・レッドストーンブロックの隣に置いたダストの外側の書き込みで NC を出す (V06 §4.14)・書き込みの読み直しを外す・ダストの設置フックの手順 3 を抜く・末尾の OFF の予約を、先に積まれていれば積まない (V07 §5.3)・自分の tick の ON の書き込みの連鎖の中で自分の予約を積まない (V07 §5.3)、の誤りは、この 1 本だけが落とす (写した時の 45 本の中で)。予約 78 件・番号の合計 79。列の番号は t0 の 0 の次が t4 の 19 (間の 18 個は、列に出ずに使われた番号)。t4 から 4 tick ごとに列に出る番号は 2 つで、t4 の列では (3,1,2) の番号 19 が (3,1,3) の 22 より前。番号の合計 79 と見える最大 74 の差は、列の外で使われた分。レッドストーンブロックの隣に置いたダストの外側の書き込みで NC を出す誤り (V06 §4.14) は、t4 から先の番号が 1 ずれる。末尾の OFF の予約を、先に積まれていれば積まない誤り (V07 §5.3) は、t8 から先の番号が 4 tick ごとに 1 ずつ多くずれる。自分の tick の ON の書き込みの連鎖の中で自分の予約を積まない誤り (V07 §5.3) は、t4 の 2 件の番号の順が入れ替わる |
| hand-repeater-then-block.json | conformance/26.3/hand-repeater-then-block.json | c9fbdc2 (追加)・53dd0ab (queue と orderTotal。redstone-sim#475) | 26.3 | 8991a8d | あり | ランプ → リピーター → レッドストーンブロック (t0)。置いた時の予約は無く、レッドストーンブロックの NC で積む 2 gt の予約で t2 に点く。予約は t0〜t1 のリピーター (3,1,3) の 1 件 (残り 2・優先度 -1。レッドストーンブロックの NC で積む)。番号の合計 1 |
| comparator-compare.json | conformance/26.3/comparator-compare.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | 3d8e51b | あり | 比較のコンパレーター。後ろはダストの 13、側面は隣の列のダストの 11。t2 に入れると 2 gt 後の t4 に点き、前のダストが 13・12 になる (出力は減らない)。t10 に戻すと t12 に消える。予約は 2 gt・優先度 0 |
| comparator-subtract.json | conformance/26.3/comparator-subtract.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | 49316fc | あり | 同じ回路の減算。t4 に点き、前のダストは 13 − 11 の 2・1 になる。t12 に消える |
| comparator-side-retime.json | conformance/26.3/comparator-side-retime.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | 9fd21c7 | あり | 比較のコンパレーターの予約が待っている間 (t2 に積んで t4 に走る) に、t4 の入力で側面が 15 になる。入力 15 = 側面 15 なので t4 に点き、15 を出す。t12 に側面を切っても出力値が同じなので予約は積まれず、t16 に入力を切ると t18 に消える |
| comparator-nc-own-tick.json | conformance/26.3/comparator-nc-own-tick.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | a1ee8cd | あり | コンパレーターの予約が走る t4 に、優先度 -1 のリピーターの前方更新が先に届く。実行待ちの予約がある間は積まないので、二重の予約は残らない。t5 に入力を切ると、その時に積んだ予約で t7 に消える |
| pulse-gen.json | conformance/26.3/pulse-gen.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | 91cc769 | あり | 減算のコンパレーターで作るパルス。後ろはレバーからのダスト (15)、側面は遅延 2 のリピーター。t4 に点いて 15 を出し、t6 にリピーターが点くと 15 − 15 = 0 で t8 に消える (幅 4 gt)。リピーターの予約は、前がコンパレーターの側面なので優先度 -3 |
| dust-weak-source-mix.json | conformance/26.3/dust-weak-source-mix.json | 9112b2d (追加)・441d3a6 (queue と orderTotal。redstone-sim#474) | 26.3 | 32afce1 | あり | ダスト 3 本 (15・14・13) の先に、コンパレーターの出力 (12) がつながる。t12 に入れて t14 にコンパレーターが点いても、ダストは 13 > 12 なので 15・14・13 のまま変わらない |

- 写した時の redstone-sim の develop は、lever-wire-lamp と lamp-off-delay が 69cdfc1、attenuation-15-16 と instant-wire が 90454ed (#29)、stone-button も 90454ed (#34)、
  リピーター系の 13 本 (dust-block-repeater から short-pulse-repeater まで) が 72cf4c5 (#35)、dust-cross-powering と redstone-block-static が
  9112b2d (#49)、優先度の 8 本 (priority-* の 7 本と repeater-locked-front-update) が 8541722 (redstone-sim#470・#471・#472 の後)。
  `hand-*` の 11 本は 8541722 (#70。redstone-sim#472 の後で、11 本の字は元の commit c9fbdc2 から変わっていない)、予約の列つきの写しに替えた時は 53dd0ab (#79。redstone-sim#475 の後)。
  コンパレーターの 6 本 (comparator-compare・comparator-subtract・comparator-side-retime・comparator-nc-own-tick・pulse-gen・dust-weak-source-mix) は 441d3a6 (#69。redstone-sim#474 の後)。
  blob の列は、その時の `git rev-parse origin/develop:<path>` の先頭 7 桁である。写しが元と同じかは、`git hash-object <ファイル>` と比べて確かめられる。
- 優先度の 8 本は、26.3 のオラクルで撮った物 (定義は redstone-sim#449 のコメント。928e805) に、redstone-sim#470 (66d531e) で予約の列 (queue と orderTotal) を足した物である。
  仕分けの表 (redstone-sim の conformance/26.3/README.md) では、8 本とも「相手なし」で合否に使える。
- コンパレーターの 6 本は、26.3 のオラクルで撮った物 (redstone-sim#449。9112b2d) に、redstone-sim#474 (441d3a6) で予約の列 (queue と orderTotal) を足した物である。
  仕分けの表 (redstone-sim の conformance/26.3/README.md) では A1 (そのまま使える) に入る。comparator-compare と comparator-subtract の orderTotal (37) は、列に出る番号より大きい
  (重複で捨てた予約も番号を 1 つ使う。同じ README の「予約の列」の節)。
- 1.21.1 の 18 本は、1.21.1 の実機ハーネスで撮った。dust-cross-powering と redstone-block-static は、26.3 のオラクルで撮った
  (redstone-sim#449。1.21.1 の物と、blocks・inputs・expect は同じ)。lever-wire-lamp と lamp-off-delay は、26.3 のオラクル (redstone-sim#440) で撮り直すと、expect は文字列まで同じだった。26.3 の正解として使う。
- `hand-*` の 11 本は、26.3 のオラクルに、プレイヤーの place・break を入れて撮った「同じ境界に手で組む」回路である (redstone-sim#469。採取系 1fc0f9a)。
  入力は use・place・break で、初めの盤面は石の床 (7 × 7) だけ。#70 の写しは予約の列を持たなかった。redstone-sim#475 (53dd0ab。採取系 57c181e) が撮り直して予約の列 (queue と orderTotal) を足し、
  #79 でその字に替えた。inputs・expect・blocks は c9fbdc2 と同じで、変わったのは queue・orderTotal・startGameTime・generated だけ。
  予約の無い 3 本 (hand-look-sneak・hand-place-order-a・hand-place-order-b) は queue が `[]` で、毎 tick 0 件と比べる。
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
- 表の「予約の列」の列は、その写しが queue と orderTotal を持つか (あり・なし)。2 つの実行器の顔ぶれの試験が、JSON の欄の有無と照らす
  (写しから queue と orderTotal が落ちても、ほかの試験と golden は気づかないため)。queue つきの物を写す時は「あり」にする。
- 撮り直しで、盤面は同じで番号の差だけが変わった物は、写さない。順まで緩める形 (redstone-sim#461 §3 の段 1。欄の名前は rank で、orderTotal を持たない) を
  実行器 2 つが読む PR を先に入れ、その後で redstone-sim の docs/research/19 §7.3 を直す。緩めた時は、CU の回数・捨てた予約の回数・BE の書く順で
  26.3 の根拠を失うので、#45 のチェックリストの行 (V04 §4.13 の手順 9) と台帳の行は開いたままにする。今の実行器は rank を読まない欄として断る。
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
