//! 素子の族: ダイオード (V07)。今あるのはリピーターで、コンパレーターは後の PR で足す。
//!
//! 骨格 (rse-core) の公開の関数だけを使う。ほかの族には依存しない。族の間のやり取りは、状態表で引く
//! (docs/architecture.md §2)。値が要るダストの power (V07 §4.2) は、振る舞いの種類 (`Behavior::Wire`) と、状態表の
//! プロパティの添字で読む。添字が表と合うことは、試験で見る。
//!
//! この lib.rs には、リピーターとコンパレーターに共通の所を関数で置く。関数の切り方は V07 §7.2 の表のとおりで、
//! 振り分けは持たない (rse-engine が `Behavior` の match で決める。docs/architecture.md §3)。
//!
//! | 所 | 中身 | 典拠 |
//! |---|---|---|
//! | [`input_signal`] | 後ろの入力 | V07 §4.2 |
//! | [`alternate_signal`] | 側面の値 (2 つの大きい方) | V07 §4.3・§4.5 |
//! | [`should_prioritize`] | 前のダイオードの向きを見る優先 | V07 §4.7 |
//! | [`update_neighbors_in_front`] | 前方更新 (1 件と 5 件) | V07 §4.12 |
//! | [`can_survive_on`]・[`can_survive`] | 足場 | V07 §3.3・§5.10 |
//! | [`survives_neighbor_update`] | NC を受けた時の、種類と足場の確かめ | V07 §4.6 |
//! | [`repeater`] | リピーター (予約・tick・ロック・置く・使う・形状更新・信号) | V07 §4 |
//!
//! 向きの名前は V07 §2.1 のとおり。blockstate の facing は**入力の側** (後ろ) の向きで、出力はその逆に出る。
#![cfg_attr(not(test), no_std)]
#![forbid(unsafe_code)]
// doctest には crate の forbid が効かないので、doctest にも付ける (docs/wasm-abi.md §5)。今は doctest が無い。
#![doc(test(attr(forbid(unsafe_code))))]

pub mod repeater;

#[cfg(test)]
mod testing;

use rse_core::signal::MAX_SIGNAL;
use rse_core::{Behavior, BlockId, Dir, Level, Pos, Rules, StateId, SupportType};

/// ダストの power の、名前順の添字 (east・north・power・south・west。V05 §3.3)。
const WIRE_POWER: usize = 2;

/// 水平の向きの値 (添字) が表す方向。値の並びは 北・南・西・東 (V05 §3.2)。
pub(crate) fn horizontal(value: u8) -> Dir {
    match value {
        0 => Dir::North,
        1 => Dir::South,
        2 => Dir::West,
        _ => Dir::East,
    }
}

/// 左右の向き (V07 §2.1 の S1・S2)。facing を時計回りに 90° 回した向きと、反時計回りに回した向き。
/// 時計回りは 北 → 東 → 南 → 西 の順 ([`Dir::HORIZONTAL`])。facing が垂直なら None (ダイオードには無い)。
fn sides(facing: Dir) -> Option<[Dir; 2]> {
    let at = Dir::HORIZONTAL.iter().position(|d| *d == facing)?;
    let turned = |by: usize| Dir::HORIZONTAL[(at + by) % Dir::HORIZONTAL.len()];
    Some([turned(1), turned(3)])
}

/// ダイオードの状態が持つ facing。桁の位置はブロックごとに違う (V07 §3.1) ので、名前で引く。
fn facing_of(diode: StateId) -> Option<Dir> {
    let prop = diode.block().prop("facing")?;
    Some(horizontal(diode.value(prop)))
}

/// 後ろの入力 (V07 §4.2。DiodeBlock.getInputSignal)。読むのは後ろの 1 マスだけ。
///
/// 1. 後ろのマスの信号を、facing の向きで読む。導体なら、受けている強い信号との大きい方になる (骨格の信号の問い合わせ)。
/// 2. 15 以上なら、それを返す。
/// 3. 後ろがダストなら、その power との大きい方。信号の口を通さずに状態から読むので、ダストの形と向きは条件にならない。
///
/// [実機 fixture dust-block-repeater: ダストが指す石の弱い充電を、石越しに読む]
pub fn input_signal<R: Rules>(lv: &Level<R>, pos: Pos, facing: Dir) -> i32 {
    let back = pos.offset(facing);
    let signal = lv.signal(back, facing);
    if signal >= MAX_SIGNAL {
        return signal;
    }
    let state = lv.get_state(back);
    if state.behavior() == Behavior::Wire {
        signal.max(state.value(WIRE_POWER) as i32)
    } else {
        signal
    }
}

/// 側面の値 (V07 §4.3。DiodeBlock.getAlternateSignal)。左右の 2 マスを側面の入力
/// ([`Level::control_input_signal`]) で読み、大きい方を返す。リピーターはダイオードだけを読む (`diodes_only` が真)。
pub fn alternate_signal<R: Rules>(lv: &Level<R>, pos: Pos, facing: Dir, diodes_only: bool) -> i32 {
    sides(facing).map_or(0, |pair| {
        let [a, b] = pair.map(|side| lv.control_input_signal(pos.offset(side), side, diodes_only));
        a.max(b)
    })
}

/// 優先の条件 (V07 §4.7 の表。DiodeBlock.shouldPrioritize)。前の 1 マスがダイオードで、その facing が
/// 「ここから前へ向かう向き」と違う時に真。直列の次段 (後ろに入る) と、側面に入る時に真で、向かい合わせの時は偽。
/// 前のダイオードの powered・locked・種類は見ない。前が導体で、その先にダイオードがあっても偽。
pub fn should_prioritize<R: Rules>(lv: &Level<R>, pos: Pos, facing: Dir) -> bool {
    let ahead = facing.opposite();
    let state = lv.get_state(pos.offset(ahead));
    state.behavior().is_diode() && facing_of(state) != Some(ahead)
}

/// 前方更新 (V07 §4.12。DiodeBlock.updateNeighborsInFront)。F は前の 1 マス。
///
/// 1. F へ NC を 1 件。
/// 2. F を中心に、ここへ戻る向き (facing) を除く 5 方向へ NC。並びは NC の 6 方向の順のまま 1 つ抜いた物。
///
/// 更新器へは、この 2 つを別々に渡す (V07 §7.3 の 2)。最外で呼ばれた時は、1 が連鎖ごと走り切ってから 2 が始まる。
/// 更新の中で呼ばれた時は、2 つとも「この層で足した分」に積まれ、積んだ順に走る (V04 §2.2)。
/// 送り元は `src` (自分のブロック)。Orientation は実験の世界だけの物で、ここでは付けない (V07 §5.14)。
pub fn update_neighbors_in_front<R: Rules>(lv: &mut Level<R>, pos: Pos, facing: Dir, src: BlockId) {
    let front = pos.offset(facing.opposite());
    lv.neighbor_changed(front, src, None);
    lv.update_neighbors_at_except(front, src, facing, None);
}

/// 真下の状態が足場になるか (V07 §3.3・§5.10。DiodeBlock.canSurviveOn)。上面が RIGID で支えること。導体かは関係ない。
pub fn can_survive_on(below: StateId) -> bool {
    below.is_face_sturdy(Dir::Up, SupportType::Rigid)
}

/// 世界の今の真下が足場になるか (V07 §3.3。DiodeBlock.canSurvive)。
pub fn can_survive<R: Rules>(lv: &Level<R>, pos: Pos) -> bool {
    can_survive_on(lv.get_state(pos.offset(Dir::Down)))
}

/// NC を受けた時の、種類と足場の確かめ (V07 §4.6 の手順 1〜3。DiodeBlock.neighborChanged)。
/// 真なら、呼び手は予約の判定 (§4.7・§4.8) へ進む。
///
/// 1. その位置の今のブロックが自分 (`state`) と同じ種類でなければ、何もしない。種類は世界から読み直す。
/// 2. 世界の今の真下が足場なら、真を返す。
/// 3. 足場が無ければ壊れる: 空気をフラグ 3 で書き (この中で撤去フックが走る)、6 方向 (下・上・北・南・西・東) の隣の
///    それぞれを中心に、6 方向の NC を出す (6 × 6 件)。アイテムは持たない。
///
/// UNVERIFIED: 手順 3 の 6 × 6 件の送り元は、メモに無い (V07 §4.6 は件数と順だけを書く)。前方更新 (§4.12 の手順 3) や、
/// 撤去フックで出す更新 (V15 §5.5) と同じく、自分のブロックとした。送り元を見る受け手は、今の表に無い (V04 §5.4)。
pub fn survives_neighbor_update<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) -> bool {
    let own = state.block();
    if lv.get_state(pos).block() != own {
        return false;
    }
    if can_survive(lv, pos) {
        return true;
    }
    lv.remove_block(pos, false);
    for dir in Dir::ALL {
        lv.update_neighbors_at(pos.offset(dir), own, None);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::*;
    use rse_core::state::{STATE_COUNT, block};
    use rse_core::{Config, Status, TickPriority, UpdateFlags};

    const REPEATER: BlockId = block::REPEATER;

    // ダストの power の添字が、状態表と合っている。水平の向きの値は、状態表の並びのとおり。
    #[test]
    fn property_slots_match_the_table() {
        assert_eq!(block::REDSTONE_WIRE.prop("power"), Some(WIRE_POWER));
        for (name, dir) in [
            ("north", Dir::North),
            ("south", Dir::South),
            ("west", Dir::West),
            ("east", Dir::East),
        ] {
            let state = parse(&format!("repeater[facing={name}]"));
            assert_eq!(facing_of(state), Some(dir));
            assert_eq!(repeater::facing(state), dir);
        }
    }

    // 左右の向き (V07 §2.1)。時計回りは 北 → 東 → 南 → 西。
    #[test]
    fn sides_are_clockwise_then_counterclockwise() {
        use Dir::*;
        assert_eq!(sides(North), Some([East, West]));
        assert_eq!(sides(East), Some([South, North]));
        assert_eq!(sides(South), Some([West, East]));
        assert_eq!(sides(West), Some([North, South]));
        assert_eq!(sides(Up), None);
    }

    // 後ろの入力 (V07 §4.2): 信号源・強充電された導体・ダストの power。読むのは後ろの 1 マスだけ。
    #[test]
    fn input_reads_only_the_block_behind() {
        let mut lv = floored();
        let input = |lv: &World| input_signal(lv, P, Dir::North);
        assert_eq!(input(&lv), 0);
        // 後ろのレバー。
        put(&mut lv, BACK, lever(true));
        assert_eq!(input(&lv), 15);
        put(&mut lv, BACK, lever(false));
        assert_eq!(input(&lv), 0);
        // 後ろの石。上のレバーが強充電していれば 15。横のレバーは弱い信号なので、石越しには届かない。
        put(&mut lv, BACK, stone());
        put(&mut lv, BACK.offset(Dir::Up), lever(true));
        assert_eq!(input(&lv), 15);
        put(&mut lv, BACK.offset(Dir::Up), StateId::AIR);
        put(&mut lv, BACK.offset(Dir::West), lever(true));
        assert_eq!(input(&lv), 0);
        // 後ろでない所のレバーは読まない (左右・前・上)。
        let mut lv = floored();
        for pos in [EAST, WEST, FRONT, P.offset(Dir::Up)] {
            put(&mut lv, pos, lever(true));
        }
        assert_eq!(input(&lv), 0);
        // 後ろの上と下のダストは読まない。
        let dust = parse("redstone_wire[power=15]");
        put(&mut lv, BACK.offset(Dir::Up), dust);
        put(&mut lv, BACK.offset(Dir::Down), dust);
        assert_eq!(input(&lv), 0);
    }

    // 後ろのダストは、power をそのまま読む (V07 §4.2 の手順 3)。台のダストは信号の口では 0 なので、
    // 読めているのは状態の power である。形 (点・こちらへ伸びていない直線) は条件にならない。
    #[test]
    fn input_reads_the_wire_power_directly() {
        for shape in [
            "east=none,north=none,south=none,west=none",
            "east=side,north=none,south=none,west=side",
            "east=none,north=side,south=side,west=none",
        ] {
            for power in [0, 1, 9, 15] {
                let mut lv = floored();
                put(
                    &mut lv,
                    BACK,
                    parse(&format!("redstone_wire[{shape},power={power}]")),
                );
                assert_eq!(lv.signal(BACK, Dir::North), 0);
                assert_eq!(input_signal(&lv, P, Dir::North), power, "{shape} {power}");
            }
        }
    }

    // 側面の値 (V07 §4.3) は、左右の 2 つの大きい方。後ろと前のダイオードは数えない。
    #[test]
    fn alternate_takes_the_larger_of_two_sides() {
        let side = |lv: &World| alternate_signal(lv, P, Dir::North, true);
        // 東の隣で出力が西 (P) を向くのは facing=east、西の隣で東を向くのは facing=west。
        let into_p = [
            (EAST, "repeater[facing=east,powered=true]"),
            (WEST, "repeater[facing=west,powered=true]"),
        ];
        for (pos, text) in into_p {
            let mut lv = floored();
            put(&mut lv, pos, parse(text));
            assert_eq!(side(&lv), 15, "{text}");
        }
        let mut lv = floored();
        put(&mut lv, BACK, parse("repeater[facing=north,powered=true]"));
        put(&mut lv, FRONT, parse("repeater[facing=south,powered=true]"));
        assert_eq!(side(&lv), 0);
        // ダイオードに限らない時 (コンパレーター) は、ダストの power も数え、大きい方になる。
        put(&mut lv, EAST, parse("redstone_wire[power=4]"));
        put(&mut lv, WEST, parse("redstone_wire[power=9]"));
        assert_eq!(side(&lv), 0);
        assert_eq!(alternate_signal(&lv, P, Dir::North, false), 9);
    }

    // 優先の条件 (V07 §4.7 の表)。試験のリピーターは北向き (前は南) なので、向かい合わせは facing=south の時。
    #[test]
    fn priority_depends_on_the_diode_ahead() {
        let mut lv = floored();
        let ahead = |lv: &World| should_prioritize(lv, P, Dir::North);
        assert!(!ahead(&lv));
        for (facing, expect) in [
            ("north", true),
            ("east", true),
            ("west", true),
            ("south", false),
        ] {
            // 相手の powered と locked は見ない。
            for rest in ["locked=false,powered=false", "locked=true,powered=true"] {
                put(
                    &mut lv,
                    FRONT,
                    parse(&format!("repeater[facing={facing},{rest}]")),
                );
                assert_eq!(ahead(&lv), expect, "{facing} {rest}");
            }
        }
        // ダイオードでない物は偽。導体の先のダイオードも見ない。
        for text in [
            "stone",
            "redstone_wire",
            "redstone_lamp",
            "lever[face=floor]",
        ] {
            put(&mut lv, FRONT, parse(text));
            put(
                &mut lv,
                FRONT.offset(Dir::South),
                parse("repeater[facing=north]"),
            );
            assert!(!ahead(&lv), "{text}");
        }
    }

    // 優先の条件は、自分の facing と、前のダイオードの facing の関係だけで決まる (V07 §4.7 の表): 同じ (後ろに入る) と直角
    // (左右から横に入る) は真、逆 (向かい合わせ) は偽。自分の向き 4 × 相手の向き 4 × 相手 6 種 (コンパレーターの 2 モード × 点灯 2 と、
    // リピーター 2 つ)。相手の種類・モード・点灯・locked は見ない。
    #[test]
    fn should_prioritize_by_the_relation_of_facings() {
        // 北から時計回り。番号の差が 0 なら同じ向き、2 なら逆、1 と 3 なら直角。前は、自分の facing の逆の隣。
        let around = [
            ("north", Dir::North, Pos::new(0, 1, 1)),
            ("east", Dir::East, Pos::new(-1, 1, 0)),
            ("south", Dir::South, Pos::new(0, 1, -1)),
            ("west", Dir::West, Pos::new(1, 1, 0)),
        ];
        let others = [
            "comparator[mode=compare,powered=false",
            "comparator[mode=compare,powered=true",
            "comparator[mode=subtract,powered=false",
            "comparator[mode=subtract,powered=true",
            "repeater[locked=false,powered=false",
            "repeater[locked=true,powered=true",
        ];
        let mut seen = [0, 0];
        for (i, (own, facing, front)) in around.into_iter().enumerate() {
            for (j, (ahead, ..)) in around.into_iter().enumerate() {
                for other in others {
                    let mut lv = floored();
                    put(&mut lv, front, parse(&format!("{other},facing={ahead}]")));
                    let expect = (j + 4 - i) % 4 != 2;
                    assert_eq!(
                        should_prioritize(&lv, P, facing),
                        expect,
                        "自分 {own} 前 {other},facing={ahead}]"
                    );
                    seen[usize::from(expect)] += 1;
                }
            }
        }
        assert_eq!(seen, [4 * 6, 4 * 3 * 6]);
    }

    // 前がコンパレーターの時の、リピーターの予約の優先度 (V07 §4.7)。前がリピーターの時と同じで、後ろか横に入るなら ON でも OFF でも
    // -3、向かい合わせなら -1 (ON にしたい) と -2 (OFF にしたい)。モードと点灯は見ない。石の先のコンパレーターも見ない。
    // [実機 26.3: #36 のコメント issuecomment-7279109369 の表。後ろ・横 -3、向かい合わせと石の先は -3 でない]
    #[test]
    fn priority_depends_on_the_comparator_ahead() {
        use TickPriority::{ExtremelyHigh, High, VeryHigh};
        for (facing, into) in [
            ("north", true),
            ("east", true),
            ("west", true),
            ("south", false),
        ] {
            for rest in [
                "mode=compare,powered=false",
                "mode=compare,powered=true",
                "mode=subtract,powered=false",
                "mode=subtract,powered=true",
            ] {
                let text = format!("comparator[facing={facing},{rest}]");
                for powered in [false, true] {
                    // powered と入力が食い違う形にする。遅延は 2 (4 gt)。
                    let plain = if powered { VeryHigh } else { High };
                    let mut lv = bench(repeater(2, false, powered), !powered);
                    put(&mut lv, FRONT, parse(&text));
                    poke(&mut lv);
                    let expect = if into { ExtremelyHigh } else { plain };
                    assert_eq!(queue(&lv), [(P, 4, expect)], "{text} powered {powered}");
                    // 石の先。
                    let mut lv = bench(repeater(2, false, powered), !powered);
                    put(&mut lv, FRONT, stone());
                    put(&mut lv, FRONT.offset(Dir::South), parse(&text));
                    poke(&mut lv);
                    assert_eq!(queue(&lv), [(P, 4, plain)], "石の先 {text} {powered}");
                }
            }
        }
    }

    // 前方更新の 5 件の順 (V07 §4.12 の表)。facing ごとに、P へ戻る向きだけを飛ばす。1 件目は F。送り元はリピーター。
    #[test]
    fn front_updates_go_to_the_front_then_around_it() {
        use Dir::*;
        for (facing, around) in [
            (North, [West, East, Down, Up, South]),
            (South, [West, East, Down, Up, North]),
            (West, [East, Down, Up, North, South]),
            (East, [West, Down, Up, North, South]),
        ] {
            let mut lv = floored();
            update_neighbors_in_front(&mut lv, P, facing, REPEATER);
            let front = P.offset(facing.opposite());
            let mut expect = vec![Ev::Nc(front, REPEATER)];
            expect.extend(around.map(|d| Ev::Nc(front.offset(d), REPEATER)));
            assert_eq!(lv.rules.take_log(), expect, "{facing:?}");
            assert!(!expect.contains(&Ev::Nc(P, REPEATER)), "{facing:?}");
        }
    }

    // V07 §7.3 の (2): 前方更新は「1 件」と「5 件」の 2 つで更新器に渡す。
    // - 最外: 1 件目 (F) が連鎖ごと走り切ってから、5 件が始まる。F の NC の中で積んだ NC も、5 件より先に走る。
    // - 5 件は 1 つの更新で、1 件ずつ取り出される。途中の 1 件が積んだ NC は、残りより先に走る (深さ優先)。
    // - 更新の中: 2 つとも「この層で足した分」に積まれ、今の 1 件が戻った後に、積んだ順に走る。
    // - 更新器が数えるのは 2 件 (V04 §4.3 の、上限の数え方)。1 件ずつ 6 つで渡しても届く順は同じだが、連鎖の上限で割れる。
    #[test]
    fn v07_7_3_2_front_update_is_one_then_five() {
        let nc = |pos| Ev::Nc(pos, REPEATER);
        let mark = |x| Ev::Nc(Pos::new(x, 5, 0), block::STONE);
        let send = |x| Act::Nc(Pos::new(x, 5, 0), block::STONE);
        let around =
            [Dir::West, Dir::East, Dir::Down, Dir::Up, Dir::South].map(|d| FRONT.offset(d));

        // 最外。F の NC が 10 を積み、10 が 11 を積む。5 件の 2 件目 (東) が 20 を積む。
        let mut lv = floored();
        lv.rules.on_nc(FRONT, vec![send(10)]);
        lv.rules.on_nc(Pos::new(10, 5, 0), vec![send(11)]);
        lv.rules.on_nc(around[1], vec![send(20)]);
        update_neighbors_in_front(&mut lv, P, Dir::North, REPEATER);
        assert_eq!(
            lv.rules.take_log(),
            [
                nc(FRONT),
                mark(10),
                mark(11),
                nc(around[0]),
                nc(around[1]),
                mark(20),
                nc(around[2]),
                nc(around[3]),
                nc(around[4]),
            ]
        );

        // 更新の中。石 (30) の NC の中で、リピーターの状態を書き換える (フラグ 2・SU なし)。前方更新は、書き込みの中の
        // 設置フックから積まれ、30 が同じ NC で後から積んだ 31 より先に、積んだ順 (F → 5 件) で走る。
        let mut lv = bench(repeater(1, false, false), false);
        let quiet = UpdateFlags::CLIENTS | UpdateFlags::KNOWN_SHAPE;
        let start = Pos::new(30, 5, 0);
        lv.rules.on_nc(
            start,
            vec![Act::Set(P, repeater(1, false, true), quiet), send(31)],
        );
        lv.rules.on_nc(FRONT, vec![send(10)]);
        lv.neighbor_changed(start, block::STONE, None);
        let mut expect = vec![mark(30), Ev::Place(P), nc(FRONT), mark(10)];
        expect.extend(around.map(nc));
        expect.push(mark(31));
        assert_eq!(lv.rules.take_log(), expect);

        // 数え方。30 への NC が 1 件目、F が 2 件目、5 件が 3 件目。上限 3 なら全部届き、上限 2 なら 5 件がまとめて捨てられる。
        for (limit, status) in [(3, Status::OK), (2, Status::CHAIN_LIMIT)] {
            let mut lv = floored_with(Config {
                max_chained_updates: limit,
                ..Config::default()
            });
            put(&mut lv, P, repeater(1, false, false));
            lv.rules
                .on_nc(start, vec![Act::Set(P, repeater(1, false, true), quiet)]);
            lv.neighbor_changed(start, block::STONE, None);
            let mut expect = vec![mark(30), Ev::Place(P), nc(FRONT)];
            if status.is_ok() {
                expect.extend(around.map(nc));
            }
            assert_eq!(lv.rules.take_log(), expect, "上限 {limit}");
            assert_eq!(lv.take_status(), status, "上限 {limit}");
        }
    }

    // 足場 (V07 §3.3・§5.10): 真下の上面が RIGID。石とランプの上には立ち、空気・ダスト・レバー・リピーター・コンパレーターの
    // 上には立たない。
    // 今の表では、上面の RIGID と FULL (と CENTER) を見分けられない (割れる状態が無い。下の試験が見張る)。割れる行が入る時に、
    // その行を足す。
    #[test]
    fn stands_on_a_rigid_top() {
        for (below, expect) in [
            ("stone", true),
            ("redstone_lamp", true),
            ("redstone_lamp[lit=true]", true),
            ("air", false),
            ("redstone_wire", false),
            ("lever[face=floor]", false),
            ("repeater", false),
            ("comparator", false),
        ] {
            let mut lv = floored();
            put(&mut lv, P.offset(Dir::Down), parse(below));
            assert_eq!(can_survive_on(parse(below)), expect, "{below}");
            assert_eq!(can_survive(&lv, P), expect, "{below}");
        }
    }

    // 上面の FULL・CENTER・RIGID が割れる状態は、今の表に無い (全部の状態で 3 種が同じ)。割れる行を足すとここが落ちるので、
    // その時に、足場の試験 (stands_on_a_rigid_top) で RIGID と FULL を見分ける。
    #[test]
    fn no_top_face_splits_the_support_kinds_yet() {
        for s in 0..STATE_COUNT as u16 {
            let state = StateId(s);
            let [full, center, rigid] =
                [SupportType::Full, SupportType::Center, SupportType::Rigid]
                    .map(|kind| state.is_face_sturdy(Dir::Up, kind));
            assert!(
                full == center && center == rigid,
                "{state} の上面が割れる。stands_on_a_rigid_top に、その行を足す"
            );
        }
    }

    // 足場の無いリピーターが NC を受けると壊れる (V07 §4.6 の手順 3): 空気をフラグ 3 で書く (撤去フックの前方更新 →
    // 自分の周りの NC → SU) → 6 方向の隣のそれぞれを中心に 6 方向の NC。6 × 6 件の中心の順は、下・上・北・南・西・東。
    // NC を受けた時は更新の中なので、どれも「この層で足した分」に積まれ、積んだ順に走る。
    #[test]
    fn loses_its_footing_on_a_neighbor_update() {
        let mut lv = bench(repeater(1, false, true), false);
        put(&mut lv, P.offset(Dir::Down), StateId::AIR);
        poke(&mut lv);
        assert_eq!(at(&lv, P), "air");
        let mut expect = vec![Ev::Nc(P, block::STONE), Ev::Remove(P), Ev::Place(P)];
        // 撤去フックの前方更新。
        expect.push(Ev::Nc(FRONT, REPEATER));
        for d in [Dir::West, Dir::East, Dir::Down, Dir::Up, Dir::South] {
            expect.push(Ev::Nc(FRONT.offset(d), REPEATER));
        }
        // 書き込みの NC (送り元は古いブロック) と SU。
        expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(d), REPEATER)));
        expect.extend(Dir::SU_ORDER.map(|d| Ev::Su(P.offset(d), d.opposite())));
        // 6 × 6 件。
        for center in Dir::ALL {
            expect.extend(Dir::NC_ORDER.map(|d| Ev::Nc(P.offset(center).offset(d), REPEATER)));
        }
        assert_eq!(lv.rules.take_log(), expect);
        assert_eq!(lv.scheduled_tick_count(), 0);
    }

    // その位置の今のブロックが違う種類になっていれば、何もしない (V07 §4.6 の手順 1)。NC が、積んだ時点のリピーターの
    // 状態を運んで届いた時 (コンパレーター更新の形) に効く。足場が無くても、壊す手順へは進まない。
    #[test]
    fn ignores_an_update_carrying_a_gone_diode() {
        let mut lv = floored();
        put(&mut lv, BACK, lever(true));
        put(&mut lv, P, stone());
        put(&mut lv, P.offset(Dir::Down), StateId::AIR);
        lv.neighbor_changed_with_state(repeater(1, false, false), P, block::STONE, None, false);
        assert_eq!(at(&lv, P), "stone");
        assert_eq!(lv.rules.take_log(), [Ev::Nc(P, block::STONE)]);
        assert_eq!(lv.sub_tick(), 0);
        // 同じ種類なら、運ばれた状態の powered で判定する。世界では ON でも、運ばれた OFF と今の入力 (あり) を比べて積む。
        let mut lv = bench(repeater(1, false, true), true);
        lv.neighbor_changed_with_state(repeater(3, false, false), P, block::STONE, None, false);
        assert_eq!(queue(&lv), [(P, 6, TickPriority::High)]);
    }
}
