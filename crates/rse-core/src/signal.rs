//! 信号の問い合わせ (V05 §2.3・§4.1)。
//!
//! - 信号は 2 系統ある。弱い信号は隣の読み手へ届く。強い信号は隣の導体へ届き、
//!   導体はそれを自分の信号として周りの読み手に見せる (V05 §2.1)。
//! - 向きは「読み手から源へ向かう向き」で渡す (V05 §2.2)。
//! - 問い合わせは世界を書き換えない。順は早期終了の位置にしか効かないが、宣言順に揃える (V05 §7.2)。
//!
//! 信号は 0〜15 だが、型は i32 のまま持つ (素子のフックが返す値を丸めない)。
//!
//! ダイオードの側面の入力 ([`Level::control_input_signal`]) だけは、相手の種類を見る (V05 §4.1)。
//! 種類は状態表の振る舞いの席 ([`Behavior`]) で引くので、骨格は族の crate を知らないままである。

use crate::level::Level;
use crate::rules::Rules;
use crate::state::{Behavior, StateId};
use rse_java::{Dir, Pos};

/// 信号の最大 (V05 §2.1)。
pub const MAX_SIGNAL: i32 = 15;

/// ダストの power の、名前順の添字 (east・north・power・south・west。V05 §3.3)。
const WIRE_POWER: usize = 2;

impl<R: Rules> Level<R> {
    /// 源 `pos` が、読み手へ出す強い信号 (V05 §4.1。SignalGetter.getDirectSignal)。
    pub fn direct_signal(&self, pos: Pos, dir: Dir) -> i32 {
        R::direct_signal(self, pos, self.world.get(pos), dir)
    }

    /// 位置 `pos` が周り 6 マスから受ける強い信号の最大 (V05 §2.3。SignalGetter.getDirectSignalTo)。
    /// 下・上・北・南・西・東の順に見て、15 以上になったらその場で返す。
    /// 6 マスには、問い合わせてきた読み手自身も入る (V05 §5 の 3)。
    pub fn direct_signal_to(&self, pos: Pos) -> i32 {
        let mut best = 0;
        for dir in Dir::ALL {
            best = best.max(self.direct_signal(pos.offset(dir), dir));
            if best >= MAX_SIGNAL {
                return best;
            }
        }
        best
    }

    /// 源 `pos` が、読み手へ見せる信号 (V05 §2.3。SignalGetter.getSignal)。
    /// 源の弱い信号を読み、源が導体なら、源が受けている強い信号との大きい方を返す。減衰は無い。
    pub fn signal(&self, pos: Pos, dir: Dir) -> i32 {
        let state = self.world.get(pos);
        let weak = R::signal(self, pos, state, dir);
        if state.is_conductor() {
            weak.max(self.direct_signal_to(pos))
        } else {
            weak
        }
    }

    /// 源 `pos` が読み手へ信号を見せているか (V05 §4.1。SignalGetter.hasSignal)。
    pub fn has_signal(&self, pos: Pos, dir: Dir) -> bool {
        self.signal(pos, dir) > 0
    }

    /// 位置 `pos` が、6 方向のどれかから信号を受けているか (V05 §4.1。SignalGetter.hasNeighborSignal)。
    /// 下・上・北・南・西・東の順に見て、最初に真になった所で返す。
    pub fn has_neighbor_signal(&self, pos: Pos) -> bool {
        Dir::ALL
            .into_iter()
            .any(|dir| self.signal(pos.offset(dir), dir) > 0)
    }

    /// 位置 `pos` が 6 方向から受ける信号の最大 (V05 §4.1。SignalGetter.getBestNeighborSignal)。
    /// 15 以上が出たら、その場で 15 を返す。
    pub fn best_neighbor_signal(&self, pos: Pos) -> i32 {
        let mut best = 0;
        for dir in Dir::ALL {
            let signal = self.signal(pos.offset(dir), dir);
            if signal >= MAX_SIGNAL {
                return MAX_SIGNAL;
            }
            best = best.max(signal);
        }
        best
    }

    /// ダイオードの側面の入力 (V05 §4.1 の「getControlInputSignal の手順」。SignalGetter.getControlInputSignal)。
    /// `pos` はダイオードの左右の隣で、`dir` はダイオードからそこへ向かう向き (読み手から源へ向かう向き。V05 §2.2)。
    ///
    /// - `diodes_only` が真 (リピーターのロック。V07 §4.3): 相手がダイオード (リピーターかコンパレーター) の時だけ、
    ///   その強い信号を読む。ほかは、ダストでも信号源でも 0。
    /// - 偽 (コンパレーターの側面): レッドストーンブロックは 15。ダストは power をそのまま読み、形も接続の向きも見ない
    ///   (ダストの信号の口を通らないので、点でも、評価中でも読める)。ほかは、信号源なら強い信号、でなければ 0。
    ///
    /// 信号源は強い信号でしか読まない (手順 4) ので、横に置いたレバーやトーチは入力にならない。導体は信号源でないので、
    /// 強充電されていても 0 である (導体越しには読まない)。
    pub fn control_input_signal(&self, pos: Pos, dir: Dir, diodes_only: bool) -> i32 {
        let state = self.world.get(pos);
        let kind = state.behavior();
        if diodes_only {
            return if kind.is_diode() {
                self.direct_signal(pos, dir)
            } else {
                0
            };
        }
        match kind {
            Behavior::RedstoneBlock => MAX_SIGNAL,
            Behavior::Wire => state.value(WIRE_POWER) as i32,
            _ if self.is_signal_source(state) => self.direct_signal(pos, dir),
            _ => 0,
        }
    }

    /// 導体か (V05 §4.4)。
    pub fn is_conductor(&self, pos: Pos) -> bool {
        self.world.get(pos).is_conductor()
    }

    /// 信号源の印 (V05 §2.1)。ダストは評価中だけ偽になるので、表を直に引かずに Rules を通す (V05 §7.2)。
    pub fn is_signal_source(&self, state: StateId) -> bool {
        R::is_signal_source(self, state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::block;
    use crate::testing::{
        COMPARATOR_STRONG, COMPARATOR_WEAK, comparators, level, powered_lever, powered_repeater,
        wire_with_power,
    };
    use rse_java::Dir::*;

    // テスト用の Rules の信号 (crate::testing):
    // - 入ったレバー: 弱い信号 15 を全方向、強い信号 15 を真下の読み手にだけ (床に置いたレバーの形)
    // - ダスト: 弱い信号 = power を全方向、強い信号は無し
    // - 入ったリピーター: 弱い信号と強い信号 15 を、問われた向きが facing と同じ時だけ
    // - 入ったコンパレーター: 同じ向きにだけ、強い信号 7・弱い信号 9
    const ORIGIN: Pos = Pos::new(0, 0, 0);

    // 弱い信号は隣の読み手へ届く。非導体は中継しない。
    #[test]
    fn weak_signal_reaches_neighbors_only() {
        let mut lv = level();
        let lever = ORIGIN.offset(Up);
        lv.set_state_raw(lever, powered_lever());
        // 読み手がレバーの東にいる: 読み手から源への向きは西。
        assert_eq!(lv.signal(lever, West), 15);
        assert!(lv.has_signal(lever, West));
        assert!(lv.has_neighbor_signal(lever.offset(East)));
        assert_eq!(lv.best_neighbor_signal(lever.offset(East)), 15);
        // 2 マス離れた所へは届かない (間は空気)。
        assert!(!lv.has_neighbor_signal(lever.offset(East).offset(East)));
        // 入っていないレバーは 0。
        lv.set_state_raw(lever, block::LEVER.default_state());
        assert_eq!(lv.signal(lever, West), 0);
        assert!(!lv.has_neighbor_signal(lever.offset(East)));
    }

    // 導体は、受けている強い信号を周りの読み手に見せる。減衰は無い (V05 §2.3)。
    #[test]
    fn conductor_relays_strong_signal() {
        let mut lv = level();
        let stone = ORIGIN;
        let lever = stone.offset(Up);
        lv.set_state_raw(stone, block::STONE.default_state());
        lv.set_state_raw(lever, powered_lever());
        // レバーは真下の石を強充電する。
        assert_eq!(lv.direct_signal(lever, Up), 15);
        assert_eq!(lv.direct_signal_to(stone), 15);
        // 石の横の読み手は、石越しに 15 を読む。
        for dir in Dir::HORIZONTAL {
            assert_eq!(lv.signal(stone, dir.opposite()), 15);
            assert!(lv.has_neighbor_signal(stone.offset(dir)));
        }
        // 石の下の読み手も同じ。
        assert!(lv.has_neighbor_signal(stone.offset(Down)));
    }

    // 強い信号は向きが合う時だけ出る。横のレバーは石を強充電しないので、石は中継しない (V05 §4.3 の裏づけの形)。
    #[test]
    fn strong_signal_is_directional() {
        let mut lv = level();
        let stone = ORIGIN;
        let lever = stone.offset(West);
        lv.set_state_raw(stone, block::STONE.default_state());
        lv.set_state_raw(lever, powered_lever());
        assert_eq!(lv.direct_signal(lever, West), 0);
        assert_eq!(lv.direct_signal_to(stone), 0);
        assert_eq!(lv.signal(stone, West), 0);
        assert!(!lv.has_neighbor_signal(stone.offset(East)));
        // 石そのものは、隣のレバーの弱い信号を受けている。
        assert!(lv.has_neighbor_signal(stone));
    }

    // 中継は 1 段だけ。強充電された導体は、隣の導体を充電しない (V05 §5 の 2)。
    #[test]
    fn relay_is_one_level_deep() {
        let mut lv = level();
        let first = ORIGIN;
        let second = first.offset(East);
        lv.set_state_raw(first, block::STONE.default_state());
        lv.set_state_raw(second, block::STONE.default_state());
        lv.set_state_raw(first.offset(Up), powered_lever());
        assert_eq!(lv.signal(first, West), 15);
        assert_eq!(lv.direct_signal_to(second), 0);
        assert_eq!(lv.signal(second, West), 0);
        assert!(!lv.has_neighbor_signal(second.offset(East)));
    }

    // 導体は弱い信号では充電されない。ダストの隣の石は、その先へ何も見せない (V05 §2.1)。
    #[test]
    fn weak_signal_does_not_charge_conductor() {
        let mut lv = level();
        let stone = ORIGIN;
        lv.set_state_raw(stone, block::STONE.default_state());
        lv.set_state_raw(stone.offset(West), wire_with_power(12));
        assert_eq!(lv.signal(stone.offset(West), West), 12);
        assert_eq!(lv.signal(stone, West), 0);
    }

    // 最大を返す。15 に届かなければ、6 方向を全部見る (V05 §4.1)。
    #[test]
    fn best_neighbor_signal_takes_the_max() {
        let mut lv = level();
        lv.set_state_raw(ORIGIN.offset(West), wire_with_power(4));
        lv.set_state_raw(ORIGIN.offset(South), wire_with_power(9));
        lv.set_state_raw(ORIGIN.offset(Up), wire_with_power(7));
        assert_eq!(lv.best_neighbor_signal(ORIGIN), 9);
        lv.set_state_raw(ORIGIN.offset(Down), powered_lever());
        assert_eq!(lv.best_neighbor_signal(ORIGIN), 15);
    }

    // 高さの外は空気として読む。信号 0・非導体 (V05 §5 の 17)。
    #[test]
    fn out_of_height_reads_as_nothing() {
        let lv = level();
        let top = Pos::new(0, 319, 0);
        assert_eq!(lv.signal(top.offset(Up), Down), 0);
        assert!(!lv.is_conductor(top.offset(Up)));
        assert!(!lv.has_neighbor_signal(top));
    }

    // 側面の入力の試験では、ダイオードが ORIGIN にいて、東の隣 (SIDE) を読むとする。向きは東。

    const SIDE: Pos = Pos::new(1, 0, 0);

    // 側面の入力は強い信号しか読まない (V05 §4.1 の手順 4)。横に置いたレバーは、信号源で弱い信号を出していても 0。
    // 強い信号の向きが合う時 (読み手がレバーの取り付け先の側) だけ読める。
    #[test]
    fn control_input_ignores_a_lever_beside() {
        let mut lv = level();
        lv.set_state_raw(SIDE, powered_lever());
        assert!(lv.is_signal_source(lv.get_state(SIDE)));
        assert_eq!(lv.signal(SIDE, East), 15);
        assert_eq!(lv.control_input_signal(SIDE, East, false), 0);
        for dir in Dir::HORIZONTAL {
            assert_eq!(lv.control_input_signal(SIDE, dir, false), 0, "{dir:?}");
        }
        assert_eq!(lv.control_input_signal(SIDE, Up, false), 15);
        // 切れたレバーは、向きが合っても 0。
        lv.set_state_raw(SIDE, block::LEVER.default_state());
        assert_eq!(lv.control_input_signal(SIDE, Up, false), 0);
    }

    // 導体は信号源でないので 0 (V05 §4.1 の手順 4)。強充電されていて、ふつうの読み手には 15 を見せていても読まない。
    #[test]
    fn control_input_ignores_conductors() {
        let mut lv = level();
        lv.set_state_raw(SIDE, block::STONE.default_state());
        lv.set_state_raw(SIDE.offset(Up), powered_lever());
        assert_eq!(lv.direct_signal_to(SIDE), 15);
        assert_eq!(lv.signal(SIDE, East), 15);
        assert_eq!(lv.control_input_signal(SIDE, East, false), 0);
        assert_eq!(lv.control_input_signal(SIDE, East, true), 0);
        // 空気と、高さの外も 0。
        assert_eq!(lv.control_input_signal(ORIGIN.offset(West), West, false), 0);
        assert_eq!(lv.control_input_signal(Pos::new(0, 320, 0), Up, false), 0);
    }

    // ダストは power をそのまま読む (V05 §4.1 の手順 3)。形が点でも、どの向きから問うても同じ。
    // テスト用の Rules のダストは強い信号を出さないので、読めているのは信号の口ではなく状態の power である。
    #[test]
    fn control_input_reads_wire_power_directly() {
        assert_eq!(block::REDSTONE_WIRE.prop("power"), Some(WIRE_POWER));
        assert_eq!(block::REDSTONE_WIRE.behavior(), Behavior::Wire);
        let mut lv = level();
        for power in [0, 1, 9, 15] {
            // 既定の形は点 (四方 none)。
            let dot = wire_with_power(power);
            assert!(dot.to_string().contains("east=none,north=none"));
            lv.set_state_raw(SIDE, dot);
            assert_eq!(lv.direct_signal(SIDE, East), 0);
            for dir in Dir::ALL {
                assert_eq!(
                    lv.control_input_signal(SIDE, dir, false),
                    power as i32,
                    "power {power} {dir:?}"
                );
            }
        }
    }

    // ダイオード限定 (リピーターのロック。V05 §4.1 の手順 1・V07 §4.3): ダイオードでない物は、ダストでも、
    // 強い信号の向きが合うレバーでも 0。限定しない時は、同じ物が読める。
    #[test]
    fn diodes_only_ignores_everything_but_diodes() {
        let mut lv = level();
        lv.set_state_raw(SIDE, wire_with_power(15));
        assert_eq!(lv.control_input_signal(SIDE, East, false), 15);
        assert_eq!(lv.control_input_signal(SIDE, East, true), 0);
        lv.set_state_raw(SIDE, powered_lever());
        assert_eq!(lv.control_input_signal(SIDE, Up, false), 15);
        assert_eq!(lv.control_input_signal(SIDE, Up, true), 0);
    }

    // ダイオード限定で読めるのは、出力がこちらを向いた、入ったダイオードだけ (V07 §4.3 の表)。
    // 東の隣のリピーターの出力が西 (ORIGIN) を向くのは、その facing が東 (読む向きと同じ) の時。
    #[test]
    fn diodes_only_reads_a_diode_facing_this_way() {
        let mut lv = level();
        for facing in ["north", "south", "west", "east"] {
            lv.set_state_raw(SIDE, powered_repeater(facing));
            let expect = if facing == "east" { 15 } else { 0 };
            assert_eq!(
                lv.control_input_signal(SIDE, East, true),
                expect,
                "{facing}"
            );
            // 限定しない時 (コンパレーターの側面) も、リピーターは信号源なので同じ値になる (手順 4)。
            assert_eq!(
                lv.control_input_signal(SIDE, East, false),
                expect,
                "{facing}"
            );
        }
        // 入っていないリピーターは 0。
        lv.set_state_raw(SIDE, StateId::parse("repeater[facing=east]").unwrap());
        assert_eq!(lv.control_input_signal(SIDE, East, true), 0);
    }

    // コンパレーターは、ダイオード限定でも (V05 §4.1 の手順 1)、限定しない時でも (信号源なので手順 4)、出力がこちらを向いた
    // 入った物だけが読める。読むのは強い信号で、その値をそのまま返す (15 に丸めない。V07 §4.3・§4.5)。
    // 16 状態を、ORIGIN の 4 つの隣のどれでも。モードは効かない。
    #[test]
    fn control_input_reads_a_comparator_facing_this_way() {
        let comparator = block::COMPARATOR;
        let (facing, powered) = (
            comparator.prop("facing").unwrap(),
            comparator.prop("powered").unwrap(),
        );
        for dir in Dir::HORIZONTAL {
            let name = format!("{dir:?}").to_lowercase();
            let mut read = 0;
            for state in comparators() {
                let mut lv = level();
                let side = ORIGIN.offset(dir);
                lv.set_state_raw(side, state);
                let hit = state.value_name(facing) == name && state.value_name(powered) == "true";
                let expect = if hit { COMPARATOR_STRONG } else { 0 };
                for diodes_only in [true, false] {
                    assert_eq!(
                        lv.control_input_signal(side, dir, diodes_only),
                        expect,
                        "{state} {dir:?} 限定 {diodes_only}"
                    );
                }
                // 弱い信号は別の数 (試験用の Rules の決め) なので、どちらを読んだかが分かれる。
                assert_eq!(lv.signal(side, dir), if hit { COMPARATOR_WEAK } else { 0 });
                read += usize::from(hit);
            }
            assert_eq!(read, 2, "{dir:?}");
        }
    }

    // レッドストーンブロックは、限定しない時 (コンパレーターの側面) だけ、名指しで 15 (V05 §4.1 の手順 2)。試験用の Rules では
    // 信号の口が弱も強も 0 を返すので、読めているのは名指しの 15 である。どの向きでも同じ。ダイオード限定では 0 (手順 1)。
    // 導体越しには読まない。
    #[test]
    fn control_input_names_the_redstone_block() {
        let block = block::REDSTONE_BLOCK.default_state();
        for dir in Dir::ALL {
            let mut lv = level();
            let side = ORIGIN.offset(dir);
            lv.set_state_raw(side, block);
            assert_eq!((lv.signal(side, dir), lv.direct_signal(side, dir)), (0, 0));
            assert_eq!(lv.control_input_signal(side, dir, false), 15, "{dir:?}");
            assert_eq!(lv.control_input_signal(side, dir, true), 0, "{dir:?}");
            lv.set_state_raw(side, block::STONE.default_state());
            lv.set_state_raw(side.offset(dir), block);
            assert_eq!(lv.control_input_signal(side, dir, false), 0, "{dir:?}");
        }
    }

    // レッドストーンブロックは導体ではないので、強充電されても周りへ見せない (V08 §4.3.1)。試験用の Rules の信号は 0 なので、
    // 0 でなければ中継である。
    #[test]
    fn redstone_block_does_not_relay() {
        let mut lv = level();
        lv.set_state_raw(ORIGIN, block::REDSTONE_BLOCK.default_state());
        lv.set_state_raw(ORIGIN.offset(Up), powered_lever());
        assert_eq!(lv.direct_signal_to(ORIGIN), 15);
        for dir in Dir::ALL {
            assert_eq!(lv.signal(ORIGIN, dir), 0, "{dir:?}");
        }
        assert!(!lv.is_conductor(ORIGIN));
    }

    #[test]
    fn conductor_and_source_flags() {
        let mut lv = level();
        lv.set_state_raw(ORIGIN, block::STONE.default_state());
        assert!(lv.is_conductor(ORIGIN));
        assert!(!lv.is_conductor(ORIGIN.offset(Up)));
        assert!(lv.is_signal_source(block::LEVER.default_state()));
        assert!(lv.is_signal_source(block::REDSTONE_WIRE.default_state()));
        assert!(!lv.is_signal_source(block::STONE.default_state()));
        assert!(!lv.is_signal_source(block::REDSTONE_LAMP.default_state()));
        // リピーターは、入っていなくても信号源 (V07 §4.1)。非導体。
        lv.set_state_raw(ORIGIN, block::REPEATER.default_state());
        assert!(lv.is_signal_source(block::REPEATER.default_state()));
        assert!(!lv.is_conductor(ORIGIN));
    }
}
