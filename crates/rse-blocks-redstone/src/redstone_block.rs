//! レッドストーンブロック (V08 §4.3)。
//!
//! - 弱い信号は、向きに関係なく 15。強い信号は出さない (V08 §4.3.1・§7.4)。
//! - 状態は 1 つで、フックを 1 つも上書きしない。自分では何もしない (V08 §2.4・§4.3.2)。周りへ届くのは、置く・壊す書き込みそのものの
//!   NC と SU だけである。骨格が出すので、ここには無い。
//! - 信号源の印・非導体・面の支え・ダストの接続は、状態表の行にある。
//! - コンパレーターの側面の 15 は、信号の口でなく、骨格の側面の入力が名指しで返す (V05 §4.1)。

use rse_core::signal::MAX_SIGNAL;

/// 弱い信号 (V08 §4.3.1。PoweredBlock.ownSignal)。
pub const fn signal() -> i32 {
    MAX_SIGNAL
}

/// 強い信号 (V08 §4.3.1)。上書きが無いので 0。
pub const fn direct_signal() -> i32 {
    0
}

#[cfg(test)]
mod tests {
    use crate::testing::{Bench, at, level, put, stone};
    use rse_core::state::block;
    use rse_core::{Dir, Input, InputSection, Level, Pos, StateId, UpdateFlags};

    const P: Pos = Pos::new(0, 5, 0);
    const LAMP: &str = "redstone_lamp[lit=false]";
    const LIT: &str = "redstone_lamp[lit=true]";

    fn parse(text: &str) -> StateId {
        StateId::parse(text).unwrap()
    }

    fn rb() -> StateId {
        block::REDSTONE_BLOCK.default_state()
    }

    fn place(lv: &mut Level<Bench>, pos: Pos, text: &str) -> bool {
        let state = parse(text);
        let out = lv.input(InputSection::A, Input::Place { pos, state });
        assert!(out.status.is_ok(), "{text}");
        out.accepted
    }

    // 弱い信号は 6 方向とも 15、強い信号は 6 方向とも 0 (V08 §4.3.1・§7.4 の表)。6 隣のどれもが受電する。
    #[test]
    fn weak_fifteen_everywhere_and_never_strong() {
        let mut lv = level();
        put(&mut lv, P, rb());
        for dir in Dir::ALL {
            assert_eq!(lv.signal(P, dir), 15, "{dir:?}");
            assert_eq!(lv.direct_signal(P, dir), 0, "{dir:?}");
            let reader = P.offset(dir);
            assert!(lv.has_neighbor_signal(reader), "{dir:?}");
            assert_eq!(lv.best_neighbor_signal(reader), 15, "{dir:?}");
            assert_eq!(lv.direct_signal_to(reader), 0, "{dir:?}");
        }
        assert!(!lv.has_neighbor_signal(P));
    }

    // 隣の導体を強く充電しない (V08 §4.3.1)。石の先の読み手は、どの向きでも受電しない。石そのものは受電している。
    #[test]
    fn does_not_charge_conductors() {
        for dir in Dir::ALL {
            let mut lv = level();
            let (near, far) = (P.offset(dir), P.offset(dir).offset(dir));
            put(&mut lv, P, rb());
            put(&mut lv, near, stone());
            assert!(lv.has_neighbor_signal(near), "{dir:?}");
            assert_eq!(lv.signal(near, dir.opposite()), 0, "{dir:?}");
            assert!(!lv.has_neighbor_signal(far), "{dir:?}");
            assert!(place(&mut lv, far, LAMP));
            assert_eq!(at(&lv, far), LAMP, "{dir:?}");
        }
    }

    // ダストは 4 方向からつながり、横・上・下のダストは 15 になる。斜めにはつながらない (V08 §4.3.1・V06 §4.1)。
    #[test]
    fn wires_around_it_take_fifteen() {
        for dir in Dir::ALL {
            let mut lv = level();
            let wire = P.offset(dir);
            put(&mut lv, wire.offset(Dir::Down), stone());
            put(&mut lv, P, rb());
            assert!(place(&mut lv, wire, "redstone_wire"), "{dir:?}");
            let expect = match dir {
                Dir::Down | Dir::Up => {
                    "redstone_wire[east=side,north=side,power=15,south=side,west=side]"
                }
                Dir::North | Dir::South => {
                    "redstone_wire[east=none,north=side,power=15,south=side,west=none]"
                }
                Dir::West | Dir::East => {
                    "redstone_wire[east=side,north=none,power=15,south=none,west=side]"
                }
            };
            assert_eq!(at(&lv, wire), expect, "{dir:?}");
        }
    }

    // 導体ではない: 下の段のダストの真上に置いても、斜め上の接続を切らない。横にあれば、その真下のダストへ下りで接続する
    // (V08 §4.3.1・V05 §5 の 5・V06 §4.2)。石なら、どちらも切れる。
    #[test]
    fn does_not_cut_diagonal_wires() {
        use crate::wire::{Shape, Side, connection_state};
        for (over, cut) in [(rb(), false), (stone(), true)] {
            let mut lv = level();
            let (low, step) = (Pos::new(0, 1, 0), Pos::new(1, 1, 0));
            let high = step.offset(Dir::Up);
            put(&mut lv, low.offset(Dir::Down), stone());
            put(&mut lv, step, stone());
            put(&mut lv, low, block::REDSTONE_WIRE.default_state());
            put(&mut lv, high, block::REDSTONE_WIRE.default_state());
            put(&mut lv, low.offset(Dir::Up), over);
            let up = connection_state(&lv, low, Shape::DOT).0[1];
            assert_eq!(up, if cut { Side::None } else { Side::Up }, "{over}");
            // 高い方から見た西: 隣はレッドストーンブロック (接続先) か石 (接続先でなく、下りも切れる)。
            let down = connection_state(&lv, high, Shape::DOT).0[3];
            assert_eq!(down, if cut { Side::None } else { Side::Side }, "{over}");
        }
    }

    // 上に載せたダストへは、横のダストから up でつながる (上りの判定が先。上面も側面も頑丈。V06 §4.2)。
    #[test]
    fn wire_climbs_its_side() {
        use crate::wire::{Shape, Side, connection_state};
        for (i, dir) in Dir::HORIZONTAL.into_iter().enumerate() {
            let mut lv = level();
            let (low, high) = (P.offset(dir.opposite()), P.offset(Dir::Up));
            put(&mut lv, low.offset(Dir::Down), stone());
            put(&mut lv, P, rb());
            put(&mut lv, low, block::REDSTONE_WIRE.default_state());
            put(&mut lv, high, block::REDSTONE_WIRE.default_state());
            let shape = connection_state(&lv, low, Shape::DOT);
            assert_eq!(shape.0[i], Side::Up, "{dir:?}");
        }
    }

    // 6 面とも支える (V08 §4.3.1・V05 §4.7.5): 上にダスト、どの面にもレバーとボタンが付く。壊すと一緒に壊れる。
    #[test]
    fn supports_things_on_every_face() {
        for name in ["lever", "stone_button", "oak_button"] {
            for (dir, props) in [
                (Dir::Up, "face=floor,facing=east"),
                (Dir::Down, "face=ceiling,facing=east"),
                (Dir::North, "face=wall,facing=north"),
                (Dir::South, "face=wall,facing=south"),
                (Dir::West, "face=wall,facing=west"),
                (Dir::East, "face=wall,facing=east"),
            ] {
                let mut lv = level();
                put(&mut lv, P, rb());
                let spot = P.offset(dir);
                assert!(
                    place(&mut lv, spot, &format!("{name}[{props}]")),
                    "{name} {dir:?}"
                );
                assert!(lv.remove_block(P, false));
                assert_eq!(at(&lv, spot), "air", "{name} {dir:?}");
            }
        }
        let mut lv = level();
        put(&mut lv, P, rb());
        let wire = P.offset(Dir::Up);
        assert!(place(&mut lv, wire, "redstone_wire"));
        assert!(lv.remove_block(P, false));
        assert_eq!(at(&lv, wire), "air");
    }

    // 骨格の書き込みの形だけを見る (何もしない腕は、配る版の振り分けで見る。rse-engine の redstone_block_hooks_send_nothing)。
    // 置く・壊すで周りに届くのは、書き込みの NC 6 件 (NC 順。送り元は書き込み前のブロック) と SU 6 件だけ。
    // 設置フックも撤去フックも無く、2 段送信は無い (V08 §4.3.2)。フラグ 1 が無ければ NC は無く、フラグ 16 があれば SU も無い。
    // 支えも要らないので、宙に置ける。
    #[test]
    fn writes_update_the_six_neighbors_only() {
        use block::{AIR, REDSTONE_BLOCK, STONE};
        let around = |src| Dir::NC_ORDER.map(|d| (P.offset(d), src)).to_vec();
        let su: Vec<(Pos, Dir, usize)> = Dir::SU_ORDER
            .map(|d| (P.offset(d), d.opposite(), 6))
            .to_vec();
        let mut lv = level();
        for d in Dir::ALL {
            put(&mut lv, P.offset(d), stone());
        }
        assert!(place(&mut lv, P, "redstone_block"));
        assert_eq!(lv.rules.nc_log, around(AIR));
        assert_eq!(lv.rules.su_log, su);
        let clear = |lv: &mut Level<Bench>| {
            lv.rules.nc_log.clear();
            lv.rules.su_log.clear();
        };
        clear(&mut lv);
        let broke = lv.input(InputSection::A, Input::Break { pos: P });
        assert!(broke.accepted && broke.status.is_ok());
        assert_eq!(lv.rules.nc_log, around(REDSTONE_BLOCK));
        assert_eq!(lv.rules.su_log, su);
        for (flags, nc, shapes) in [(3, 6, 6), (2, 0, 6), (19, 6, 0), (18, 0, 0)] {
            put(&mut lv, P, stone());
            clear(&mut lv);
            assert!(lv.set_block(P, rb(), UpdateFlags(flags)));
            let expect = if nc == 6 { around(STONE) } else { vec![] };
            assert_eq!(lv.rules.nc_log, expect, "フラグ {flags}");
            assert_eq!(lv.rules.su_log.len(), shapes, "フラグ {flags}");
        }
        // 移動 (フラグ 64) で書いても消しても同じ。
        clear(&mut lv);
        assert!(lv.remove_block(P, true));
        assert_eq!(lv.rules.nc_log, around(REDSTONE_BLOCK));
        assert_eq!(lv.scheduled_tick_count(), 0);
        assert!(lv.take_status().is_ok());
    }

    // 置くと、隣のダストとランプがその場で点く。壊すと、ダストはその場で 0、ランプは 4 gt 後に消える (V11 §4.1)。
    // 隣に置いたランプは、点いて置かれる。
    #[test]
    fn turns_neighbors_on_and_off() {
        let mut lv = level();
        for x in 0..=5 {
            put(&mut lv, Pos::new(x, 0, 0), stone());
        }
        let (lamp, block_pos, wires) = (
            Pos::new(0, 1, 0),
            Pos::new(1, 1, 0),
            [2, 3, 4].map(|x| Pos::new(x, 1, 0)),
        );
        let end = Pos::new(5, 1, 0);
        for pos in wires {
            assert!(place(&mut lv, pos, "redstone_wire"));
        }
        assert!(place(&mut lv, lamp, LAMP));
        assert!(place(&mut lv, end, LAMP));
        assert_eq!(at(&lv, lamp), LAMP);
        let powers = |lv: &Level<Bench>| wires.map(|p| crate::wire::power_of(lv.get_state(p)));
        for round in 0..2 {
            assert!(place(&mut lv, block_pos, "redstone_block"));
            assert_eq!(powers(&lv), [15, 14, 13], "{round}");
            assert_eq!((at(&lv, lamp), at(&lv, end)), (LIT.into(), LIT.into()));
            assert_eq!(lv.scheduled_tick_count(), 0, "{round}");
            assert!(
                lv.input(InputSection::A, Input::Break { pos: block_pos })
                    .accepted
            );
            assert_eq!(powers(&lv), [0, 0, 0], "{round}");
            assert_eq!(lv.scheduled_tick_count(), 2, "{round}");
            for _ in 0..3 {
                lv.tick();
                assert_eq!(at(&lv, lamp), LIT);
            }
            lv.tick();
            assert_eq!((at(&lv, lamp), at(&lv, end)), (LAMP.into(), LAMP.into()));
        }
        assert!(place(&mut lv, block_pos, "redstone_block"));
        assert!(place(&mut lv, Pos::new(1, 2, 0), LAMP));
        assert_eq!(at(&lv, Pos::new(1, 2, 0)), LIT);
    }
}
