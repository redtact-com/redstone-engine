//! 状態の要約: 世界の全状態 (19 §3.9 のうち、今の骨格にある物) を 1 つの字の列に書いた物と、その FNV-1a (64 ビット)。
//!
//! golden の state 列 (19 §4.4。rse-cli の golden) が、この値である。trace の feature に依らない。世界を読むだけで、
//! 変化の記録 (19 §3.8) も動かさない。tick の境目 (tick の直後か、入力の直後) で読む物である。
//!
//! 入れる物と並び:
//!
//! 1. 空気でないマスの全部 (位置と blockstate の文字列。y・z・x の順)。空気でないマスとは、[`StateId::AIR`](crate::StateId::AIR)
//!    と違うマスである
//! 2. ゲーム時刻・時計・空の暗さ・予約順のカウンター (V01 §2.3・V02 §3.6)。`time` の 1 行
//! 3. 動きを変える設定 (高さの範囲・連鎖の上限・1 tick の予約の上限・ブロックイベントの安全弁)。`config` の 1 行
//! 4. 予約 tick の中身 (位置・種類・発火 tick・優先度・予約順) を、キューの鍵の順で (V02 §2.4・§5.4)
//! 5. ブロックイベントの列 (位置・種類・A・B) を、配る順で (V03 §7.3)
//! 6. BE (位置・BE の種類の名前・値) を、y・z・x の順で。回るのは BE の表で、マスの状態からは引かない
//!    (状態は BE を持たないのに表に残った BE も書く。[`crate::be`])
//!
//! 足し方: 件のある節 (マス・予約・ブロックイベント・BE と、後で足す物) は 1 件 1 行・無ければ 0 行なので、節を足しても、
//! 持たない世界の字は動かない。`time` と `config` はいつも 1 行で、欄を足すと全部の行の state が動く。
//! 世界に 1 つの値を後で足す時は、既定と違う時だけの 1 行にする。
//!
//! 入れない物:
//!
//! - tick の境目で決まった値になる物 (handling_tick は偽・今 tick 分の予約の列と更新器のスタックは空。19 §3.9 の下の表)
//! - 素子が世界ごとに持つ状態 (ダストの「評価中」の印。境目では偽)
//! - 次の L4 を待つ空の暗さの入力。境目で残りうるが、与える口が窓口にも実行器にも無い。口が入る PR で、今の値と違う時だけ
//!   1 行を足す
//! - 読み出しの側に残る物: 取り出していない状態コード・取り出していない変化の列 (19 §3.8)・上限で最初に捨てた更新の座標
//!   ([`Level::first_dropped_update`])・trace の事象の列。世界の続きには効かない
//! - 格子の覆う範囲。書いて消したマスの分も縮まず、枠 (1 辺 256 セクション。エンジンの決めで、実機には無い) を超える書き込みの
//!   成否にだけ効く。入れるか、空のセクションを畳むかは、書き出しと読み込みを入れる段で決める (20 §6.1 の RT0)
//! - 乱数。入る段で足す

use crate::level::Level;
use crate::rules::Rules;
use core::fmt::{self, Write};

/// FNV-1a (64 ビット) の初めの値と掛ける数。
pub(crate) const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// 書いた字を 1 バイトずつ畳む FNV-1a。trace の指紋も使う。
pub(crate) struct Fnv(pub(crate) u64);

impl Write for Fnv {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        for byte in s.bytes() {
            self.0 = (self.0 ^ byte as u64).wrapping_mul(FNV_PRIME);
        }
        Ok(())
    }
}

impl<R: Rules> Level<R> {
    /// 状態の要約の字 (冒頭の 1〜6) を書く。
    pub fn write_state_summary(&self, out: &mut impl Write) -> fmt::Result {
        // 1. マス。
        self.world.try_for_each_block(|pos, state| {
            writeln!(out, "{},{},{} {state}", pos.x, pos.y, pos.z)
        })?;
        // 2. 時刻とカウンター。
        writeln!(
            out,
            "time {} clock {} sky {} sub {}",
            self.game_time(),
            self.clock(),
            self.sky_darken(),
            self.sub_tick()
        )?;
        // 3. 設定。
        let config = self.config();
        write!(
            out,
            "config {} {} {} {} ",
            config.min_y, config.height, config.max_chained_updates, config.max_ticks_per_tick
        )?;
        match config.block_event_safety {
            Some(limit) => writeln!(out, "{limit}")?,
            None => writeln!(out, "-")?,
        }
        // 4. 予約 tick。
        for tick in self.scheduled_ticks() {
            writeln!(
                out,
                "tick {},{},{} {} {} {} {}",
                tick.pos.x,
                tick.pos.y,
                tick.pos.z,
                tick.kind.name(),
                tick.trigger,
                tick.priority as i8,
                tick.sub
            )?;
        }
        // 5. ブロックイベント。
        for event in self.block_event_queue() {
            writeln!(
                out,
                "event {},{},{} {} {} {}",
                event.pos.x,
                event.pos.y,
                event.pos.z,
                event.block.name(),
                event.a,
                event.b
            )?;
        }
        // 6. BE。
        for (pos, be) in self.block_entities() {
            write!(out, "be {},{},{} {} ", pos.x, pos.y, pos.z, be.kind_name())?;
            be.write_value(out)?;
            writeln!(out)?;
        }
        Ok(())
    }

    /// 状態の要約。[`Level::write_state_summary`] の字の FNV-1a (64 ビット)。
    pub fn state_summary(&self) -> u64 {
        let mut hash = Fnv(FNV_OFFSET);
        // Fnv の書き込みは失敗しない。
        let _ = self.write_state_summary(&mut hash);
        hash.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::level::Config;
    use crate::state::block::{REDSTONE_LAMP, STONE};
    use crate::state::{STATE_COUNT, StateId};
    use crate::testing::{Probe, level, level_with, lit_lamp};
    use crate::ticks::TickPriority;
    use rse_java::Pos;

    fn text(lv: &Level<Probe>) -> String {
        let mut out = String::new();
        lv.write_state_summary(&mut out).unwrap();
        out
    }

    /// 字を FNV-1a に掛けた値。
    fn hash_of(text: &str) -> u64 {
        let mut h = Fnv(FNV_OFFSET);
        h.write_str(text).unwrap();
        h.0
    }

    // 何も無い世界でも書ける。件のある節は 0 行。
    #[test]
    fn empty_world_has_no_cells() {
        assert_eq!(
            text(&level()),
            "time 0 clock 0 sky 0 sub 0\nconfig -64 384 1000000 65536 -\n"
        );
    }

    // 字は、マス・時刻とカウンター・設定・予約 tick の中身 (キューの鍵の順)・ブロックイベントの列 (配る順) を持つ。
    // 値の口は、その字を畳んだ物。
    #[test]
    fn text_holds_the_whole_state() {
        let mut lv = level_with(Config {
            min_y: -32,
            height: 64,
            max_chained_updates: 9,
            max_ticks_per_tick: 7,
            block_event_safety: Some(3),
        });
        // 欄の取り違えが出るように、x・y・z が全部違う 3 点にする (c は全部負)。
        let (a, b, c) = (Pos::new(1, 2, -3), Pos::new(2, 0, 4), Pos::new(-5, -3, -6));
        lv.set_state_raw(a, lit_lamp());
        lv.set_state_raw(b, STONE.default_state());
        lv.set_state_raw(c, STONE.default_state());
        lv.set_sky_darken(4);
        lv.tick();
        // 今の相の表では時計とゲーム時刻がいつも同じ値なので、違う値を入れて見分ける。
        lv.clock = 8;
        lv.schedule_tick(a, REDSTONE_LAMP, 4, TickPriority::Normal);
        lv.schedule_tick(b, REDSTONE_LAMP, 2, TickPriority::High);
        // 期限切れ (発火 tick がゲーム時刻以下) の予約も書く。
        lv.schedule_tick(c, REDSTONE_LAMP, -3, TickPriority::Low);
        // 配る順 (積んだ順)。x・y・z・A・B のどの昇順とも違い、同じ位置の 2 件も両方書く。
        lv.block_event(a, REDSTONE_LAMP, 1, 2);
        lv.block_event(a, REDSTONE_LAMP, -1, 7);
        lv.block_event(b, REDSTONE_LAMP, 0, -5);
        lv.block_event(c, STONE, 1, 2);
        // 次の L4 を待つ入力は書かない (冒頭の「入れない物」)。
        lv.set_sky_darken(9);
        let whole = text(&lv);
        assert_eq!(
            whole,
            "-5,-3,-6 stone\n\
             2,0,4 stone\n\
             1,2,-3 redstone_lamp[lit=true]\n\
             time 1 clock 8 sky 4 sub 3\n\
             config -32 64 9 7 3\n\
             tick -5,-3,-6 redstone_lamp -2 1 2\n\
             tick 2,0,4 redstone_lamp 3 -1 1\n\
             tick 1,2,-3 redstone_lamp 5 0 0\n\
             event 1,2,-3 redstone_lamp 1 2\n\
             event 1,2,-3 redstone_lamp -1 7\n\
             event 2,0,4 redstone_lamp 0 -5\n\
             event -5,-3,-6 stone 1 2\n"
        );
        assert_eq!(lv.state_summary(), hash_of(&whole));
        // 重複で捨てた予約も予約順のカウンターを進める (V02 §3.6)。予約の中身が同じでも、要約が変わる。
        assert!(!lv.schedule_tick(a, REDSTONE_LAMP, 4, TickPriority::Normal));
        assert_ne!(lv.state_summary(), hash_of(&whole));
    }

    // BE の節: 位置・BE の種類の名前・値を、y・z・x の順に、末尾に書く。回るのは表で、マスの状態からは引かない:
    // 「状態は石・表に BE」の行は出て、「状態はコンパレーター・表に無し」の行は出ない。入れた順には依らない。
    #[test]
    fn be_section_lists_position_kind_and_value() {
        use crate::be::BlockEntity;
        use crate::state::block::COMPARATOR;
        let mut lv = level();
        let comparator = COMPARATOR.default_state();
        let (a, b, c, d) = (
            Pos::new(1, 2, -3),
            Pos::new(-4, 2, -3),
            Pos::new(9, -1, 5),
            Pos::new(0, 2, -4),
        );
        // y・z・x の順は c → d → b → a。入れる順はそれと違う。
        for pos in [a, c, b] {
            lv.set_state_raw(pos, comparator);
        }
        *lv.block_entity_mut(b).unwrap() = BlockEntity::Comparator { output: -2 };
        // 状態は石で、表に BE が残った形。
        lv.set_state_raw(d, STONE.default_state());
        lv.block_entities
            .insert(d, BlockEntity::Comparator { output: 7 });
        // 状態はコンパレーターで、表に無い形。
        lv.block_entities.remove(c);
        lv.block_event(a, REDSTONE_LAMP, 1, 2);
        let whole = text(&lv);
        assert_eq!(
            whole,
            "9,-1,5 comparator[facing=north,mode=compare,powered=false]\n\
             0,2,-4 stone\n\
             -4,2,-3 comparator[facing=north,mode=compare,powered=false]\n\
             1,2,-3 comparator[facing=north,mode=compare,powered=false]\n\
             time 0 clock 0 sky 0 sub 0\n\
             config -64 384 1000000 65536 -\n\
             event 1,2,-3 redstone_lamp 1 2\n\
             be 0,2,-4 comparator 7\n\
             be -4,2,-3 comparator -2\n\
             be 1,2,-3 comparator 0\n"
        );
        assert_eq!(lv.state_summary(), hash_of(&whole));
        // BE の値が変われば、要約が変わる。
        *lv.block_entity_mut(a).unwrap() = BlockEntity::Comparator { output: 1 };
        assert_ne!(lv.state_summary(), hash_of(&whole));
    }

    // 読んでも、世界も変化の列も動かない。
    #[test]
    fn reading_changes_nothing() {
        let mut lv = level();
        lv.set_state_raw(Pos::new(0, 0, 0), lit_lamp());
        let first = lv.state_summary();
        assert_eq!(lv.state_summary(), first);
        assert_eq!(lv.drain_changes().len(), 1);
        assert_eq!(lv.state_summary(), first);
    }

    // 空気でないマスを StateId::AIR との比べで決めている前提: 表で空気の印を持つ状態は、StateId::AIR だけ。
    // 増えたら落ちる。その時に、要約に書くかを決め直す。
    #[test]
    fn air_is_the_only_state_marked_as_air() {
        let marked: Vec<StateId> = (0..STATE_COUNT)
            .map(|i| StateId(i as u16))
            .filter(|s| s.is_air())
            .collect();
        assert_eq!(marked, [StateId::AIR]);
    }

    /// `left` 回目の書き込みだけ失敗し、ほかは通す書き手。書けた回数と、失敗の後に来た回数も数える。
    struct FailOnce {
        left: usize,
        failed: bool,
        wrote: usize,
        after: usize,
    }

    impl Write for FailOnce {
        fn write_str(&mut self, _: &str) -> fmt::Result {
            if self.failed {
                self.after += 1;
                return Ok(());
            }
            if self.wrote == self.left {
                self.failed = true;
                return Err(fmt::Error);
            }
            self.wrote += 1;
            Ok(())
        }
    }

    // 書き手が途中で 1 回だけ失敗したら、どこで失敗しても Err が返り、その後は 1 字も書かない。初めから終わりまで失敗し続ける
    // 書き手では、握りつぶした節があっても、次の節でまた失敗して Err が返るので見えない。
    // 件のある節 (マス・予約・ブロックイベント・BE) は、この世界に件が無いと 1 回も書かれない。節を足す PR は、この世界にその節の件を
    // 1 つ以上足す。BE は 2 つ入れる (1 件は頭・値・改行の 3 回で書くので、どの回を握りつぶしても、後の回か次の件が書かれて見える)。
    #[test]
    fn a_failing_writer_stops_with_an_error() {
        for safety in [None, Some(3)] {
            let mut lv = level_with(Config {
                block_event_safety: safety,
                ..Config::default()
            });
            let (a, b) = (Pos::new(1, 2, -3), Pos::new(2, 0, 4));
            lv.set_state_raw(a, lit_lamp());
            lv.set_state_raw(b, STONE.default_state());
            for p in [a, b] {
                lv.schedule_tick(p, REDSTONE_LAMP, 4, TickPriority::Normal);
                lv.block_event(p, REDSTONE_LAMP, 1, 2);
            }
            let comparator = crate::state::block::COMPARATOR.default_state();
            for p in [Pos::new(0, 5, 0), Pos::new(3, 5, 0)] {
                lv.set_state_raw(p, comparator);
            }
            assert_eq!(lv.block_entities().count(), 2);
            let write = |left| {
                let mut out = FailOnce {
                    left,
                    failed: false,
                    wrote: 0,
                    after: 0,
                };
                (lv.write_state_summary(&mut out), out)
            };
            let (whole, out) = write(usize::MAX);
            assert_eq!(whole, Ok(()));
            let total = out.wrote;
            assert!(total > 8, "{total}");
            for k in 0..total {
                let (result, out) = write(k);
                assert_eq!(
                    (result, out.after),
                    (Err(fmt::Error), 0),
                    "{k} 回目の書き込み"
                );
            }
        }
    }

    // FNV-1a (64 ビット) の公開の試験値 (「a」の 1 字)。
    #[test]
    fn hash_is_fnv1a_64() {
        assert_eq!(hash_of("a"), 0xaf63_dc4c_8601_ec8c);
        assert_eq!(hash_of(""), FNV_OFFSET);
    }
}
