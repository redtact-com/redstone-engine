# fixture の出どころ

ここの fixture は、redtact-com/redstone-sim の実機ハーネス (tools/mc-harness) が実機から撮った物を、**中身を変えずに**写した物である。
こちらが測ったデータなので、自由に置ける (docs/ip-policy.md §1)。

| ファイル | 写した元 (redstone-sim) | 元の commit | 撮った版 | 写した時の元の blob | 見ている所 |
|---|---|---|---|---|---|
| lever-wire-lamp.json | packages/sim/test/fixtures/lever-wire-lamp.json | efc4357 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 83d2eaa | レバー → ダスト 3 本 → ランプ。t2 に入れると、同じ tick にダストが 15・14・13 になり、ランプが点く |
| lamp-off-delay.json | packages/sim/test/fixtures/lamp-off-delay.json | b9fea6a | 1.21.1 | cff2be2 | 同じ回路。t2 に入れ、t10 に戻す。ダストは t10 に 0 へ戻り、ランプは 4gt 後の t14 に消える |
| attenuation-15-16.json | packages/sim/test/fixtures/attenuation-15-16.json | efc4357 (追加) | 1.21.1 | 9a74a47 | レバーに続くダスト 16 本。t2 に入れると、同じ tick に x=1〜15 が 15〜1 になり、x=16 は 0 のまま。t8 に戻すと、同じ tick に全部 0 へ戻る |
| instant-wire.json | packages/sim/test/fixtures/instant-wire.json | 1ac0949 (追加) | 1.21.1 | 7b1126e | レバーに続くダスト 15 本。t2 に入れると、同じ tick に全部が最後の値 (15〜1) になる (ダストは予約 tick を使わない)。t8 に戻すと、同じ tick に全部 0 へ戻る |
| stone-button.json | packages/sim/test/fixtures/stone-button.json | b3bbf16 (追加)・b9fea6a (説明文の直し) | 1.21.1 | 34b8261 | 床置きの石のボタン → ダスト 3 本。t2 に押すと、同じ tick にダストが 15・14・13 になる。20 gt 後の予約 tick (t22) でボタンが戻り、同じ tick に全部 0 へ戻る |

- 写した時の redstone-sim の develop は、lever-wire-lamp と lamp-off-delay が 69cdfc1、attenuation-15-16 と instant-wire が 90454ed (#29)、
  stone-button も 90454ed (#34)。
  blob の列は、その時の `git rev-parse origin/develop:<path>` の先頭 7 桁である。写しが元と同じかは、`git hash-object <ファイル>` と比べて確かめられる。
- 5 本とも 1.21.1 の実機で撮った。lever-wire-lamp と lamp-off-delay は、26.3 のオラクル (redstone-sim#440) で撮り直すと、expect は文字列まで同じだった。26.3 の正解として使う。
- attenuation-15-16・instant-wire・stone-button は、26.3 で撮り直していない。redstone-sim の docs/vanilla の V19 §6.6 で「そのまま使える」群 (A1) に入っているので、
  #28 の決め事 3 のとおり、1.21.1 の写しで合否を決める。同じ名前の 26.3 の写し (redstone-sim のオラクル O3) が入ったら替える (#28 の PR 9)。

## 決まり

- **expect をエンジンに合わせて書き換えない**。合わない時は、エンジンかメモ (redstone-sim の docs/vanilla) を疑う (docs/architecture.md §6)。
- 形式は redstone-sim の tools/mc-harness/README.md のとおり。`expect` は変化のあった tick の差分で、tick 0 から `ticks` までを撮ってある。
  規約は「state[t] は tick t の全相の後、tick t の入力の直後」(同じ README の「tick 規約」)。
  初めの盤面は tick −1 の状態で、tick 0 は「tick を進めずに tick 0 の入力を入れた直後」である
  (redstone-sim の tools/gt-oracle の Driver と、packages/sim/src/fixture-driver.ts の runFixtureOnSim の数え方)。
- 実行器は、読まない欄 (trustAuthored・scheduled・comparators・cooldowns・blocks の items ほか) を持つ fixture を断る。
  そういう fixture を足す時は、先に実行器がその欄を読めるようにする。
- skipUntil と skipReason は読む。skipUntil は redstone-sim の TS の CI でその fixture を it.skip にする印で、skipReason はその理由の文である
  (単独では飛ばない)。どちらも実機の正解ではなく、比べ方は変えない (tick 0 から `ticks` までの毎回、領域の全マス。合わなければ合わないと出す)。
  文字列であることだけを確かめる。dust-block-repeater の skipReason は、skipUntil を外した後に残った、前の TS の不一致の記録である。
- 数は整数の字面だけを読む (`8.0`・`-0`・`1e1` は断る)。`ticks` を超える tick の入力と期待も、読み飛ばさずに断る。
- 実行器 (crates/rse-cli の fixture) は、毎 tick、`region` の全マスの blockstate の文字列を比べる。`cargo test -p rse-cli` が、このフォルダの全部 (`*.json`) を試験の時に読んで回し、
  読んだ顔ぶれがこの表の 1 列目と同じかも確かめる。手で回す時は `cargo run -p rse-cli -- fixture conformance/fixtures/*.json`。
- ここの全部を、wasm でも回す (packages/engine-js/test/fixture.test.ts。`npm test` で回る)。数え方と断り方は native の実行器と同じで、
  実際の盤面は変化の列 (rse_changes) だけで直した写しを比べる。native の実行器に全部を渡し、報告の文 (合わない時の全文と、断る時の文も) が同じになることも確かめる。
- 1.21.1 で撮った fixture の、同じ tick の入力は、`inputs` に書いてある並びのまま適用する (redstone-sim の docs/vanilla の V01 §2.4)。
- fixture を足す時は、この表に 1 行足す (書き忘れると、native と wasm の試験が落ちる)。
