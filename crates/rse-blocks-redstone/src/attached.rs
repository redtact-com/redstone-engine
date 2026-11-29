//! 面に付く入力の素子の共通の所: レバー (V09 §4.1) とボタン (V09 §4.2)。
//!
//! 2 つの素子が同じなのは、次の所である。
//!
//! - 取り付け・支え・置いた時の状態・形状更新: 同じ親 (FaceAttachedHorizontalDirectionalBlock) の物を使う (V09 §3.1・§4.1)。
//! - 信号: 入っていれば、弱い信号 15 を全方向へ、強い信号 15 を取り付け先 (支え) にだけ出す (V09 §4.1・§4.2 の「レバーと同じ」)。
//! - 周りへの更新: 自分の周り 6 マス → 支えの周り 6 マスの順に NC を出す (LeverBlock.updateNeighbours と ButtonBlock.updateNeighbours。
//!   V09 §4.2 の「レバーと同じ」)。
//! - 撤去フック: 入っていた時だけ、上の更新を出す (V09 §4.2 の「レバーと同じ」)。
//!
//! 違う所 (使うで切り替えるか押すか・予約 tick) は [`crate::lever`] と [`crate::button`] にある。
//! 振り分け (rse-engine) は、同じ所の口を 2 つの素子で同じ関数へ渡す。
//!
//! 状態表の 2 つの行は、プロパティ (名前順に face・facing・powered) と値の並びが同じなので、添字も同じである
//! (rse-core の table の `ATTACHED_SWITCH`)。下の添字は、どちらの行にも効く。
//!
//! 音と GameEvent は持たない (乱数を使わないので、順にも効かない。V09 §4.1)。

use rse_core::{Dir, Level, Pos, Rules, StateId, SupportType};

// プロパティの添字 (名前順: face・facing・powered。V05 §3.3)。
const FACE: usize = 0;
const FACING: usize = 1;
pub(crate) const POWERED: usize = 2;
// face の値の添字 (floor・wall・ceiling)。
const FACE_FLOOR: u8 = 0;
const FACE_CEILING: u8 = 2;
// 真偽の値の添字 (true・false)。
const TRUE: u8 = 0;
const FALSE: u8 = 1;

/// 入っているか (ボタンなら、押されているか)。
#[inline]
pub fn is_powered(state: StateId) -> bool {
    state.value(POWERED) == TRUE
}

/// powered を `on` にした状態。
#[inline]
pub(crate) fn with_powered(state: StateId, on: bool) -> StateId {
    state.with_value(POWERED, if on { TRUE } else { FALSE })
}

/// 取り付けの向き (V09 §3.1。FaceAttachedHorizontalDirectionalBlock.getConnectedDirection)。
/// 床付けは上、天井付けは下、壁付けは facing。支えは、この逆向きの隣にある。
pub fn connected_direction(state: StateId) -> Dir {
    match state.value(FACE) {
        FACE_FLOOR => Dir::Up,
        FACE_CEILING => Dir::Down,
        // 水平の向きの値の並びは 北・南・西・東 (V05 §3.2)。
        _ => match state.value(FACING) {
            0 => Dir::North,
            1 => Dir::South,
            2 => Dir::West,
            _ => Dir::East,
        },
    }
}

/// 支えの位置。
#[inline]
fn support_pos(pos: Pos, state: StateId) -> Pos {
    pos.offset(connected_direction(state).opposite())
}

/// 取り付いていられるか (V09 §4.1 の「取り付け」・V05 §4.7.5。
/// FaceAttachedHorizontalDirectionalBlock.canSurvive)。支えの、素子に向いた面が FULL で支えること。
pub fn can_survive<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId) -> bool {
    let toward_switch = connected_direction(state);
    lv.get_state(support_pos(pos, state))
        .is_face_sturdy(toward_switch, SupportType::Full)
}

/// 設置の時の状態 (V09 §4.1 の「置いた時の状態」。FaceAttachedHorizontalDirectionalBlock.getStateForPlacement に当たる。
/// ボタンも同じ親を使う)。`requested` は入力が運んだ状態。face と facing は、そのまま使う。powered は読まず、いつも偽にする。
///
/// - powered: 実機は受電を読まずに、切れた (押されていない) 状態で置く (V09 §4.1)。支えが強充電されていても、
///   隣に信号源があっても同じである。レバーもボタンも、設置フックも setPlacedBy も持たない (レバーは V04 §4.13 の表。
///   ボタンの setPlacedBy は同じ節の上書きするクラスの表に無く、設置フックが無いことは V09 §5) ので、置いた後に自分で
///   入ることも無い。
/// - face と facing: この入力は、呼び手から受ける。押した面と見ている向きから決める形 (候補の 6 方向を順に試し、
///   支えのある最初の向きを使う。V09 §4.1) は持たない。だから要求の向きに支えが無い時は、別の向きを探さずに
///   置かない (置く手順の [`can_survive`] が断る)。
/// - 床置き・天井付けの facing は「置いた人が見ている水平の向き」(V09 §4.1) で、挙動には効かない。取り付けの向きは
///   face だけで決まり ([`connected_direction`])、facing を読むのは実験の世界の Orientation だけである。
/// - 取り付いていられるかは見ない。置く手順が、返した状態を [`can_survive`] に掛ける。
pub fn placement_state(requested: StateId) -> StateId {
    with_powered(requested, false)
}

/// 弱い信号 (V09 §4.1・§4.2。LeverBlock.getSignal と ButtonBlock.getSignal)。入っていれば、向きによらず 15。
pub fn signal(state: StateId) -> i32 {
    if is_powered(state) { 15 } else { 0 }
}

/// 強い信号 (V09 §4.1・§4.2。LeverBlock.getDirectSignal と ButtonBlock.getDirectSignal)。
/// 入っていて、読み手が支えの時だけ 15。`dir` は読み手から源へ向かう向きなので、取り付けの向きと比べる。
pub fn direct_signal(state: StateId, dir: Dir) -> i32 {
    if is_powered(state) && dir == connected_direction(state) {
        15
    } else {
        0
    }
}

/// 自分の周り 6 マス → 支えの周り 6 マスの順に NC を出す (V09 §4.1・§4.2。LeverBlock.updateNeighbours と
/// ButtonBlock.updateNeighbours)。送り元は素子自身 (`state` のブロック。V15 §5.5 の「撤去フックで自分を送り元にして配る」
/// 点いたレバー・ボタンと、V15 §4.7 の「レバーの操作で分岐が行き来する」)。Orientation は実験の世界だけの物で、ここでは付けない。
pub(crate) fn update_neighbours<R: Rules>(lv: &mut Level<R>, pos: Pos, state: StateId) {
    let src = state.block();
    lv.update_neighbors_at(pos, src, None);
    lv.update_neighbors_at(support_pos(pos, state), src, None);
}

/// 撤去フック (V09 §4.1・§4.2。LeverBlock.affectNeighborsAfterRemoval と ButtonBlock.affectNeighborsAfterRemoval)。
/// ピストンの移動でなく、入っていた時だけ、周りへ NC を出す。この時点で自分の位置はもう別のブロックである。
/// 書き込みそのものの NC はこの後に出るので、自分の周り 6 マスには 2 回届く。
pub fn on_remove<R: Rules>(lv: &mut Level<R>, pos: Pos, old: StateId, moved: bool) {
    if !moved && is_powered(old) {
        update_neighbours(lv, pos, old);
    }
}

/// 形状更新 (V09 §4.1。FaceAttachedHorizontalDirectionalBlock.updateShape)。
/// 支えの向きから届いた時だけ、取り付いていられるかを確かめる。だめなら空気を返す (骨格が壊す)。
/// 運ばれた相手の状態は使わず、世界の今の支えを読む。
pub fn update_shape<R: Rules>(lv: &Level<R>, pos: Pos, state: StateId, dir: Dir) -> StateId {
    if dir == connected_direction(state).opposite() && !can_survive(lv, pos, state) {
        StateId::AIR
    } else {
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{at, level, put, stone};
    use rse_core::state::block;
    use rse_core::{BlockId, Input, InputSection};

    const P: Pos = Pos::new(0, 1, 0);

    /// 面に付く素子の 3 種 (レバーと、ボタン 2 種)。
    const SWITCHES: [&str; 3] = ["lever", "stone_button", "oak_button"];

    fn state(text: &str) -> StateId {
        StateId::parse(text).unwrap()
    }

    // プロパティの添字が、3 つの行のどれとも合っている。
    #[test]
    fn property_slots_match_every_row() {
        for kind in [block::LEVER, block::STONE_BUTTON, block::OAK_BUTTON] {
            assert_eq!(kind.prop("face"), Some(FACE), "{}", kind.name());
            assert_eq!(kind.prop("facing"), Some(FACING), "{}", kind.name());
            assert_eq!(kind.prop("powered"), Some(POWERED), "{}", kind.name());
        }
        for name in SWITCHES {
            let s = state(&format!("{name}[face=ceiling,facing=east,powered=true]"));
            assert_eq!(s.value(FACE), FACE_CEILING);
            assert!(is_powered(s));
            assert!(!is_powered(with_powered(s, false)));
            assert_eq!(with_powered(with_powered(s, false), true), s);
            assert_eq!(
                state(&format!("{name}[face=floor]")).value(FACE),
                FACE_FLOOR
            );
        }
    }

    // 取り付けの向き: 床 → 上、天井 → 下、壁 → facing (V09 §3.1)。
    #[test]
    fn connected_direction_by_face() {
        for name in SWITCHES {
            assert_eq!(
                connected_direction(state(&format!("{name}[face=floor,facing=east]"))),
                Dir::Up
            );
            assert_eq!(
                connected_direction(state(&format!("{name}[face=ceiling,facing=west]"))),
                Dir::Down
            );
            for (facing, dir) in [
                ("north", Dir::North),
                ("south", Dir::South),
                ("west", Dir::West),
                ("east", Dir::East),
            ] {
                let s = state(&format!("{name}[face=wall,facing={facing}]"));
                assert_eq!(connected_direction(s), dir, "{name} {facing}");
            }
        }
    }

    // 弱い信号は向きによらず 15。強い信号は支えにだけ 15 (V09 §4.1・§4.2)。
    #[test]
    fn signal_is_weak_everywhere_and_strong_to_support_only() {
        for name in SWITCHES {
            for props in [
                "face=floor,facing=north,powered=true",
                "face=ceiling,facing=north,powered=true",
                "face=wall,facing=south,powered=true",
                "face=wall,facing=west,powered=true",
            ] {
                let on = state(&format!("{name}[{props}]"));
                let toward_switch = connected_direction(on);
                for dir in Dir::ALL {
                    assert_eq!(signal(on), 15);
                    let expect = if dir == toward_switch { 15 } else { 0 };
                    assert_eq!(direct_signal(on, dir), expect, "{on} {dir:?}");
                }
                let off = with_powered(on, false);
                for dir in Dir::ALL {
                    assert_eq!(signal(off), 0);
                    assert_eq!(direct_signal(off, dir), 0);
                }
            }
        }
    }

    // 入った素子は支えの石を強充電し、石は周りの読み手に 15 を見せる (V05 §2.3)。
    #[test]
    fn powered_switch_charges_its_support() {
        for name in SWITCHES {
            let mut lv = level();
            let support = P.offset(Dir::Down);
            put(&mut lv, support, stone());
            put(
                &mut lv,
                P,
                state(&format!("{name}[face=floor,facing=north,powered=true]")),
            );
            assert_eq!(lv.direct_signal_to(support), 15, "{name}");
            assert!(lv.has_neighbor_signal(support.offset(Dir::East)), "{name}");
            // 壁付けは、横の支えを強充電する。真下の石は強充電しない。
            let mut lv = level();
            let wall = P.offset(Dir::South);
            put(&mut lv, wall, stone());
            put(&mut lv, P.offset(Dir::Down), stone());
            put(
                &mut lv,
                P,
                state(&format!("{name}[face=wall,facing=north,powered=true]")),
            );
            assert_eq!(lv.direct_signal_to(wall), 15, "{name}");
            assert_eq!(lv.direct_signal_to(P.offset(Dir::Down)), 0, "{name}");
        }
    }

    // 取り付いていられるのは、支えの面が FULL の時だけ (V05 §4.7.5)。レバー・ボタン・ダストには付かない
    // (どれも当たり判定が無く、面の支えが 18 個とも偽。V09 §3.6)。
    #[test]
    fn survives_only_on_a_sturdy_face() {
        for name in SWITCHES {
            let floor = state(&format!("{name}[face=floor,facing=north,powered=false]"));
            let mut lv = level();
            assert!(!can_survive(&lv, P, floor));
            put(&mut lv, P.offset(Dir::Down), stone());
            assert!(can_survive(&lv, P, floor));
            for other in SWITCHES {
                put(&mut lv, P.offset(Dir::Down), state(other));
                assert!(!can_survive(&lv, P, floor), "{name} on {other}");
            }
            put(&mut lv, P.offset(Dir::Down), state("redstone_wire"));
            assert!(!can_survive(&lv, P, floor), "{name} on wire");
            // 壁付け (facing=north) の支えは南の隣。
            let wall = state(&format!("{name}[face=wall,facing=north,powered=false]"));
            put(&mut lv, P.offset(Dir::North), stone());
            assert!(!can_survive(&lv, P, wall));
            put(&mut lv, P.offset(Dir::South), stone());
            assert!(can_survive(&lv, P, wall));
        }
    }

    // 支えが消えると、支えの向きからの SU で壊れる (V09 §4.1。[実機 fixture lever-support-break])。
    // 支えでない隣が変わっても壊れない。
    #[test]
    fn breaks_when_support_goes_away() {
        for name in SWITCHES {
            let mut lv = level();
            let support = P.offset(Dir::Down);
            put(&mut lv, support, stone());
            put(&mut lv, P.offset(Dir::East), stone());
            let s = format!("{name}[face=floor,facing=north,powered=false]");
            put(&mut lv, P, state(&s));
            lv.remove_block(P.offset(Dir::East), false);
            assert_eq!(at(&lv, P), s);
            lv.remove_block(support, false);
            assert_eq!(at(&lv, P), "air", "{name}");
        }
    }

    // 入った素子を壊すと、撤去フックが周りへ NC を出す。隣のランプは予約 tick で消える (V09 §4.1・§4.2)。
    // 切れた素子を壊しても、撤去フックは何もしない (ランプは点いたまま、予約も無い)。
    #[test]
    fn removal_of_a_powered_switch_updates_neighbors() {
        for name in SWITCHES {
            for powered in [true, false] {
                let mut lv = level();
                put(&mut lv, P.offset(Dir::Down), stone());
                put(
                    &mut lv,
                    P,
                    state(&format!(
                        "{name}[face=floor,facing=north,powered={powered}]"
                    )),
                );
                // ランプは支えの石の東隣。自分の周り 6 マスには入らず、支えの周り 6 マスにだけ入る。
                let lamp = P.offset(Dir::Down).offset(Dir::East);
                put(&mut lv, lamp, state("redstone_lamp[lit=true]"));
                lv.rules.nc_log.clear();
                lv.remove_block(P, false);
                let reached = lv.rules.nc_log.iter().any(|(at, _)| *at == lamp);
                assert_eq!(reached, powered, "{name} {powered}");
                assert_eq!(lv.scheduled_tick_count(), usize::from(powered));
            }
        }
    }

    // 周りへの更新は、自分の周り 6 マス → 支えの周り 6 マスの順で、送り元は素子の種類 (V09 §4.1・§4.2)。
    // 自分の周りは 西・東・下・上・北・南 の順 (V04 §2.3)。
    #[test]
    fn neighbours_then_support_neighbours_from_the_switch() {
        for (name, kind) in [
            ("lever", block::LEVER),
            ("stone_button", block::STONE_BUTTON),
            ("oak_button", block::OAK_BUTTON),
        ] {
            let mut lv = level();
            let s = state(&format!("{name}[face=wall,facing=north,powered=true]"));
            put(&mut lv, P, s);
            update_neighbours(&mut lv, P, s);
            let support = P.offset(Dir::South);
            let order = [
                Dir::West,
                Dir::East,
                Dir::Down,
                Dir::Up,
                Dir::North,
                Dir::South,
            ];
            let expect: Vec<(Pos, BlockId)> = order
                .iter()
                .map(|d| (P.offset(*d), kind))
                .chain(order.iter().map(|d| (support.offset(*d), kind)))
                .collect();
            assert_eq!(lv.rules.nc_log, expect, "{name}");
        }
    }

    // 設置の時の状態: face と facing は要求のまま。powered は要求によらず偽 (V09 §4.1)。
    #[test]
    fn placement_keeps_face_and_facing_and_is_off() {
        for name in SWITCHES {
            for face in ["floor", "wall", "ceiling"] {
                for facing in ["north", "south", "west", "east"] {
                    let off = state(&format!(
                        "{name}[face={face},facing={facing},powered=false]"
                    ));
                    assert_eq!(placement_state(off), off);
                    assert_eq!(placement_state(with_powered(off, true)), off);
                }
            }
        }
    }

    // 置く入力: 支えの面があれば置け、無ければ置けない (V09 §4.1)。要求の向きのまま置き、別の向きを探さない。
    // 置いただけでは周りへ信号を出さず、予約も積まない。入った状態の要求も、切れて置かれる。
    #[test]
    fn place_input_needs_a_sturdy_face() {
        for name in SWITCHES {
            let floor = state(&format!("{name}[face=floor,facing=east,powered=false]"));
            let place = Input::Place {
                pos: P,
                state: floor,
            };
            let mut lv = level();
            assert!(!lv.input(InputSection::A, place).accepted);
            assert_eq!(at(&lv, P), "air");
            put(&mut lv, P.offset(Dir::Down), stone());
            let out = lv.input(InputSection::A, place);
            assert!(out.accepted && out.status.is_ok());
            assert_eq!(at(&lv, P), floor.to_string());
            assert_eq!(lv.signal(P, Dir::West), 0);
            // 壁付け (facing=north) は南の隣が支え。下の石には付かない。
            let wall = state(&format!("{name}[face=wall,facing=north,powered=false]"));
            let spot = P.offset(Dir::East);
            put(&mut lv, spot.offset(Dir::Down), stone());
            let place = Input::Place {
                pos: spot,
                state: wall,
            };
            assert!(!lv.input(InputSection::A, place).accepted);
            assert_eq!(at(&lv, spot), "air");
            put(&mut lv, spot.offset(Dir::South), stone());
            assert!(lv.input(InputSection::A, place).accepted);
            assert_eq!(at(&lv, spot), wall.to_string());
            // 入った状態の要求も、切れて置かれる (V09 §4.1)。
            let west = P.offset(Dir::West);
            let on = Input::Place {
                pos: west,
                state: with_powered(floor, true),
            };
            put(&mut lv, west.offset(Dir::Down), stone());
            let out = lv.input(InputSection::A, on);
            assert!(out.accepted && out.status.is_ok());
            assert_eq!(at(&lv, west), floor.to_string());
            assert_eq!(lv.scheduled_tick_count(), 0, "{name}");
        }
    }
}
