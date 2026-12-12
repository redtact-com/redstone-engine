//! コンパレーター (V07) を、配る版の振り分けを通して確かめる。
//!
//! 表と関門の 1 行 1 試験は、族の crate (rse-blocks-diode の comparator.rs) が、族の試験用の Rules で持つ。ここは、配る版の
//! Rules が要る物を見る: 置いた時の CU (V04 §4.13 の手順 9)・レッドストーンブロック・ダスト・ランプとの組み合わせ・凍結した世界。
//!
//! 2 つの族の素子を使うので、どちらかの feature を外した組み立てでは空になる。外した時の答えは src/lib.rs の試験にある。
#![cfg(all(feature = "redstone", feature = "diode"))]

use rse_engine::rse_core::state::block::{COMPARATOR, REPEATER, STONE};
use rse_engine::rse_core::{BlockEntity, TickPriority};
use rse_engine::{
    BlockId, Config, Input, InputOutcome, InputSection, Pos, StateId, UpdateFlags, World,
};

const OFF: &str = "comparator[facing=west,mode=compare,powered=false]";
const ON: &str = "comparator[facing=west,mode=compare,powered=true]";

fn parse(text: &str) -> StateId {
    StateId::parse(text).unwrap()
}

/// 石の床 (y=0) を敷いた世界。x と z は 0 から 6 まで。
fn floored() -> World {
    let mut world = rse_engine::new_world(Config::default());
    for x in 0..7 {
        for z in 0..7 {
            raw(&mut world, Pos::new(x, 0, z), "stone");
        }
    }
    world.drain_changes();
    world
}

/// 更新を出さずに置く。
fn raw(world: &mut World, pos: Pos, text: &str) {
    assert!(world.set_state_raw(pos, parse(text)), "{text} {pos:?}");
}

fn place(world: &mut World, pos: Pos, text: &str) -> InputOutcome {
    let state = parse(text);
    world.input(InputSection::A, Input::Place { pos, state })
}

/// 置けて、状態コードも立たないこと。
fn placed(world: &mut World, pos: Pos, text: &str) {
    let out = place(world, pos, text);
    assert!(out.accepted, "{text} を {pos:?} に置けない");
    assert!(out.status.is_ok(), "{text} {pos:?}: {:?}", out.status);
}

fn at(world: &World, pos: Pos) -> String {
    world.get_state(pos).to_string()
}

/// その位置の BE の値 (コンパレーターの保持値)。
fn stored(world: &World, pos: Pos) -> Option<i32> {
    world
        .block_entity(pos)
        .map(|BlockEntity::Comparator { output }| *output)
}

/// 待っている予約の (位置, 種類, 発火する時刻, 優先度, 予約順)。キューの順。
fn queue(world: &World) -> Vec<(Pos, BlockId, i64, TickPriority, i64)> {
    world
        .scheduled_ticks()
        .iter()
        .map(|t| (t.pos, t.kind, t.trigger, t.priority, t.sub))
        .collect()
}

fn tick(world: &mut World) {
    assert!(world.tick().is_ok());
}

// 名指し: 優先度 -1 と 0 が同じ tick に並ぶ (V07 §4.8 の手順 4)。前が別のダイオードのコンパレーター (-1) は、先に積んだ
// 0 のコンパレーターより先に走る。配送の順は、点いた書き込みの変化の順で見る。
#[test]
fn high_runs_before_normal_in_the_same_tick() {
    let mut world = floored();
    let (normal, high) = (Pos::new(1, 1, 1), Pos::new(1, 1, 4));
    for at in [normal, high] {
        raw(
            &mut world,
            at.offset(rse_engine::Dir::West),
            "redstone_block",
        );
        raw(&mut world, at, OFF);
    }
    // high の前 (東) に、同じ向きのリピーター (その後ろに入る)。
    raw(&mut world, Pos::new(2, 1, 4), "repeater[facing=west]");
    world.drain_changes();
    world.neighbor_changed(normal, STONE, None);
    world.neighbor_changed(high, STONE, None);
    assert_eq!(
        queue(&world),
        [
            (high, COMPARATOR, 2, TickPriority::High, 1),
            (normal, COMPARATOR, 2, TickPriority::Normal, 0),
        ]
    );
    tick(&mut world);
    assert!(world.drain_changes().is_empty());
    tick(&mut world);
    let changed: Vec<Pos> = world.drain_changes().iter().map(|c| c.pos).collect();
    assert_eq!(changed, [high, normal]);
    assert_eq!(
        (at(&world, high), at(&world, normal)),
        (ON.into(), ON.into())
    );
    assert_eq!(
        (stored(&world, high), stored(&world, normal)),
        (Some(15), Some(15))
    );
    // 前のリピーターは、high の出力を受けて予約を積んだ。
    assert_eq!(queue(&world).len(), 1);
    assert_eq!(queue(&world)[0].1, REPEATER);
}

// 名指し: コンパレーター 2 個が隣り合う設置。置いた時の CU (BE の「変わった」。V04 §4.13 の手順 9・V07 §4.13 の手順 3) は、
// 置いた後のフックの前に 1 回だけ出て、隣のコンパレーターに届く。届いた先は、待っている予約があるので、予約は捨てられて
// 番号だけが 1 つ進む。同じ境界で、レッドストーンブロック → A → レッドストーンブロック → B の順に置く。
// - A (後ろにレッドストーンブロック) の前のマスに、A と直交する向きの B (後ろにレッドストーンブロック) を置く:
//   B の予約は 1 gt・優先度 0 で、A の予約からの番号の差は 3 (B の書き込みの NC・CU・B の予約)、番号の合計は 4。
// - 対照。B の出力が A を向く形: B の設置フックの前方更新も A に届くので、差は 4・合計は 5。
// 値は、手元の 26.3 の記録 (be-order の defs1・run1 の n01 ほか 8 通りと、対照の n02 ほか 4 通り) と同じである。
// 手元の記録で、コミットした正解ではない。
// CU を出さなければ差 2・合計 3、CU を置いた後のフックの後に出せば差 2・合計 4 になる。
#[test]
fn placing_next_to_a_comparator_sends_one_cu() {
    let a = Pos::new(2, 1, 3);
    let b = Pos::new(3, 1, 3);
    for (b_state, b_block, diff, total) in [
        ("comparator[facing=north]", Pos::new(3, 1, 2), 3, 4),
        ("comparator[facing=south]", Pos::new(3, 1, 4), 3, 4),
        ("comparator[facing=east]", Pos::new(4, 1, 3), 4, 5),
    ] {
        let mut world = floored();
        placed(&mut world, Pos::new(1, 1, 3), "redstone_block");
        placed(&mut world, a, "comparator[facing=west]");
        assert_eq!(queue(&world), [(a, COMPARATOR, 1, TickPriority::Normal, 0)]);
        placed(&mut world, b_block, "redstone_block");
        assert_eq!(world.sub_tick(), 1, "{b_state}");
        placed(&mut world, b, b_state);
        assert_eq!(
            queue(&world),
            [
                (a, COMPARATOR, 1, TickPriority::Normal, 0),
                (b, COMPARATOR, 1, TickPriority::Normal, diff),
            ],
            "{b_state}"
        );
        assert_eq!(world.sub_tick(), total, "{b_state}");
        // 置いた所では、どちらも消えていて、値は 0。
        assert_eq!((stored(&world, a), stored(&world, b)), (Some(0), Some(0)));
        tick(&mut world);
        assert_eq!((stored(&world, a), stored(&world, b)), (Some(15), Some(15)));
    }
}

// 置いた直後 (V07 §4.13): 入力のある所に置くと、消えたまま・値 0 で、予約が 1 件 (1 gt・優先度 0)。1 gt 後の tick で点き、
// 値が入り、前のランプが点く。
#[test]
fn placed_on_a_live_input_turns_on_one_tick_later() {
    let mut world = floored();
    let spot = Pos::new(3, 1, 3);
    raw(&mut world, Pos::new(2, 1, 3), "redstone_block");
    raw(&mut world, Pos::new(4, 1, 3), "redstone_lamp");
    // 減算・点いた状態を要求しても、比較・消えた状態で置かれる。
    placed(
        &mut world,
        spot,
        "comparator[facing=west,mode=subtract,powered=true]",
    );
    assert_eq!(at(&world, spot), OFF);
    assert_eq!(stored(&world, spot), Some(0));
    assert_eq!(
        queue(&world),
        [(spot, COMPARATOR, 1, TickPriority::Normal, 0)]
    );
    assert_eq!(at(&world, Pos::new(4, 1, 3)), "redstone_lamp[lit=false]");
    tick(&mut world);
    assert_eq!(at(&world, spot), ON);
    assert_eq!(stored(&world, spot), Some(15));
    assert_eq!(at(&world, Pos::new(4, 1, 3)), "redstone_lamp[lit=true]");
    assert_eq!(world.scheduled_tick_count(), 0);
}

// 入力の無い所に置くと、何も積まない (予約順も進まない)。側面と前のレッドストーンブロックは、入力ではない。
// 足場の無い所には置けない。
#[test]
fn placed_without_input_schedules_nothing() {
    let spot = Pos::new(3, 1, 3);
    for source in [None, Some(Pos::new(3, 1, 2)), Some(Pos::new(4, 1, 3))] {
        let mut world = floored();
        if let Some(at) = source {
            raw(&mut world, at, "redstone_block");
        }
        placed(&mut world, spot, "comparator[facing=west]");
        assert_eq!(at(&world, spot), OFF, "{source:?}");
        assert_eq!(
            (world.scheduled_tick_count(), world.sub_tick()),
            (0, 0),
            "{source:?}"
        );
        for _ in 0..3 {
            tick(&mut world);
        }
        assert_eq!(at(&world, spot), OFF, "{source:?}");
    }
    let mut world = floored();
    let out = place(&mut world, Pos::new(3, 2, 3), "comparator[facing=west]");
    assert!(!out.accepted && out.status.is_ok());
    assert_eq!(world.block_entities().count(), 0);
}

// 置いた後の 1 gt の予約も、重複の抑止に掛かる (V07 §4.13 の末尾)。置いた書き込みの連鎖の中で、置いたコンパレーターが NC を
// 受けて先に 2 gt の予約を積むと、先の 2 gt が残り、1 gt は捨てられて番号だけが進む。
// 連鎖は、前のダスト (更新を出さずに置いた、源の無い power 5) が、前方更新で 0 に直り、周りへ NC を返す形で起こす。
#[test]
fn placed_comparator_schedule_loses_to_one_from_the_chain() {
    let mut world = floored();
    let spot = Pos::new(3, 1, 3);
    raw(&mut world, Pos::new(2, 1, 3), "redstone_block");
    raw(
        &mut world,
        Pos::new(4, 1, 3),
        "redstone_wire[east=side,north=none,power=5,south=none,west=side]",
    );
    world.drain_changes();
    placed(&mut world, spot, "comparator[facing=west]");
    assert_eq!(
        queue(&world),
        [(spot, COMPARATOR, 2, TickPriority::Normal, 0)]
    );
    assert_eq!(world.sub_tick(), 2);
    tick(&mut world);
    assert_eq!(at(&world, spot), OFF);
    tick(&mut world);
    assert_eq!(at(&world, spot), ON);
}

// 凍結した世界 (編集の世界。予約 tick の相が走らない) での 3 つ (#45 の PR 18 の前提):
// - レッドストーンブロックの隣に置く: 消えたまま・予約 1 件。進めると 1 gt 後に点く。
// - 置いた後からレッドストーンブロックを置く: 近隣更新の予約なので、進めて 2 gt 後に点く。
// - 使う: 予約を待たずに、その場で点く (V07 §4.14)。
#[test]
fn in_the_frozen_world_a_placed_comparator_stays_off() {
    let spot = Pos::new(3, 1, 3);
    let source = Pos::new(2, 1, 3);
    let frozen = |world: &mut World| {
        for _ in 0..5 {
            assert!(world.tick_frozen().is_ok());
        }
    };
    let mut world = floored();
    placed(&mut world, source, "redstone_block");
    placed(&mut world, spot, "comparator[facing=west]");
    frozen(&mut world);
    assert_eq!(at(&world, spot), OFF);
    assert_eq!(world.scheduled_tick_count(), 1);
    tick(&mut world);
    assert_eq!(at(&world, spot), ON);

    let mut world = floored();
    placed(&mut world, spot, "comparator[facing=west]");
    placed(&mut world, source, "redstone_block");
    frozen(&mut world);
    assert_eq!(at(&world, spot), OFF);
    assert_eq!(world.scheduled_tick_count(), 1);
    tick(&mut world);
    assert_eq!(at(&world, spot), OFF);
    tick(&mut world);
    assert_eq!(at(&world, spot), ON);

    let mut world = floored();
    placed(&mut world, source, "redstone_block");
    placed(&mut world, spot, "comparator[facing=west]");
    frozen(&mut world);
    let used = world.input(InputSection::A, Input::Use { pos: spot });
    assert!(used.accepted && used.status.is_ok());
    assert_eq!(
        at(&world, spot),
        "comparator[facing=west,mode=subtract,powered=true]"
    );
    assert_eq!(stored(&world, spot), Some(15));
}

// 変化の空だった手は、予約も BE も予約順も動かさない (今の表では)。使うは mode を必ず書き、置くは断られたら何も書かず、
// 置けたら変化が出る。壊すも同じ。置いた物が、置いた時の連鎖で消える素子が入ると崩れる (置いた後のフックは、消えた後も
// 呼ばれて番号が 1 つ進む) ので、そういう素子を入れる PR で見直す。
#[test]
fn an_input_without_changes_moves_nothing() {
    let spot = Pos::new(3, 1, 3);
    let asked = parse("comparator[facing=west]");
    let inputs = [
        // 置けない: 足場が無い・空気でない所。
        Input::Place {
            pos: Pos::new(3, 2, 3),
            state: asked,
        },
        Input::Place {
            pos: Pos::new(2, 1, 3),
            state: asked,
        },
        // 何も無い所を使う・壊す。
        Input::Use {
            pos: Pos::new(5, 1, 5),
        },
        Input::Break {
            pos: Pos::new(5, 1, 5),
        },
        // 置く・使う (2 回)・壊す。
        Input::Place {
            pos: spot,
            state: asked,
        },
        Input::Use { pos: spot },
        Input::Use { pos: spot },
        Input::Break { pos: spot },
    ];
    let (mut quiet, mut loud) = (0, 0);
    for with_input in [false, true] {
        let mut world = floored();
        raw(&mut world, Pos::new(2, 1, 3), "stone");
        if with_input {
            raw(&mut world, Pos::new(2, 1, 3), "redstone_block");
        }
        world.drain_changes();
        for input in inputs {
            let before = (world.state_summary(), world.sub_tick(), queue(&world));
            let bes = world.block_entities().count();
            world.input(InputSection::A, input);
            if world.drain_changes().is_empty() {
                let after = (world.state_summary(), world.sub_tick(), queue(&world));
                assert_eq!(after, before, "{input:?}");
                assert_eq!(world.block_entities().count(), bes, "{input:?}");
                quiet += 1;
            } else {
                loud += 1;
            }
        }
    }
    assert_eq!((quiet, loud), (8, 8));
}

// 出力の決め直しは、BE の値を書いても CU を出さない (V07 §4.10 の手順 2。コンパレーターはアナログ出力を持たない)。
// 入力のある D を置いた後、点いていて値 0・入力の無いコンパレーター (NC か CU が届けば、2 gt の予約を積む) を、更新を出さずに
// D の隣と、石越しに置く。D の tick の後も、それらに予約は積まれない。
#[test]
fn refresh_sends_no_cu() {
    let mut world = floored();
    let d = Pos::new(3, 1, 3);
    raw(&mut world, Pos::new(2, 1, 3), "redstone_block");
    placed(&mut world, d, "comparator[facing=west]");
    let near = Pos::new(3, 1, 2);
    let far = Pos::new(3, 1, 5);
    raw(&mut world, near, "comparator[facing=north,powered=true]");
    raw(&mut world, Pos::new(3, 1, 4), "stone");
    raw(&mut world, far, "comparator[facing=south,powered=true]");
    assert_eq!(world.sub_tick(), 1);
    tick(&mut world);
    assert_eq!(at(&world, d), ON);
    assert_eq!(stored(&world, d), Some(15));
    assert_eq!((world.scheduled_tick_count(), world.sub_tick()), (0, 1));
    // 受け手に歯があること: CU を送れば、2 つとも予約を積む。
    world.update_neighbour_for_output_signal(d, COMPARATOR);
    let waiting: Vec<Pos> = queue(&world).iter().map(|t| t.0).collect();
    assert_eq!(waiting, [near, far]);
}

// 振り分けの腕 (撤去フック): 壊すと、古い状態の向きで前方更新が出る (V07 §4.13 の「撤去」)。
// 西向きの点いたコンパレーター P・その前 (東) に石・その先に点いたランプを、更新を出さずに置く。P を壊すと、ランプは
// 撤去フックの前方更新 (石の周り) からだけ NC を受けて、消灯の予約を 1 件積む (壊した書き込みの NC は、P の隣までしか届かない)。
#[test]
fn breaking_updates_the_block_ahead_of_the_front() {
    let mut world = floored();
    let (p, lamp) = (Pos::new(2, 1, 3), Pos::new(4, 1, 3));
    raw(&mut world, p, ON);
    raw(&mut world, Pos::new(3, 1, 3), "stone");
    raw(&mut world, lamp, "redstone_lamp[lit=true]");
    world.drain_changes();
    let out = world.input(InputSection::A, Input::Break { pos: p });
    assert!(out.accepted && out.status.is_ok());
    assert_eq!(at(&world, p), "air");
    assert_eq!(stored(&world, p), None);
    let waiting: Vec<(Pos, i64)> = queue(&world).iter().map(|t| (t.0, t.2)).collect();
    assert_eq!(waiting, [(lamp, 4)]);
}

// 振り分けの腕 (形状更新): 真下が足場でなくなると、形状更新で壊れる (V07 §4.15)。真下の石をフラグ 2 で空気に替えるので、
// NC は出ず、壊すのは形状更新だけである。BE も外れる。
#[test]
fn losing_the_floor_by_a_shape_update_breaks_it() {
    let mut world = floored();
    let p = Pos::new(3, 1, 3);
    placed(&mut world, p, "comparator[facing=west]");
    assert_eq!(stored(&world, p), Some(0));
    assert!(world.set_block(Pos::new(3, 0, 3), StateId::AIR, UpdateFlags::CLIENTS));
    assert_eq!(at(&world, p), "air");
    assert_eq!(stored(&world, p), None);
    assert_eq!(world.block_entities().count(), 0);
}

// 振り分けの腕 (強い信号): 前の導体を強充電し、その先の読み手に届く (V07 §4.1)。
// レッドストーンブロック → 置いたコンパレーター → 石 → 消えたランプ。2 tick 進めると、値が 15 になり、ランプが点く。
#[test]
fn strong_signal_reaches_through_the_block_ahead() {
    let mut world = floored();
    let (p, lamp) = (Pos::new(2, 1, 3), Pos::new(4, 1, 3));
    raw(&mut world, Pos::new(1, 1, 3), "redstone_block");
    raw(&mut world, Pos::new(3, 1, 3), "stone");
    raw(&mut world, lamp, "redstone_lamp");
    placed(&mut world, p, "comparator[facing=west]");
    tick(&mut world);
    tick(&mut world);
    assert_eq!(at(&world, p), ON);
    assert_eq!(stored(&world, p), Some(15));
    assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");
}
