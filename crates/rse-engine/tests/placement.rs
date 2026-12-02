//! 置く・壊すの入力を、配る版の振り分けを通して確かめる。
//!
//! 手順 (置き換え可能 → 置いた時の状態 → 支え → フラグ 11) は rse-core の input にあり、呼ぶ順は rse-core の
//! 試験が固めている。ここは、族の関数と組んだ時の盤面を見る。
//!
//! 族の素子を使うので、feature (redstone) を外した組み立てでは空になる。外した時の答えは src/lib.rs の試験にある。
//! リピーターの試験 (末尾の `repeaters`) は、feature (diode) も要る。
#![cfg(feature = "redstone")]

use rse_engine::{Config, Input, InputOutcome, InputSection, Pos, StateId, Status, World};

const LEVER_OFF: &str = "lever[face=floor,facing=north,powered=false]";

fn parse(text: &str) -> StateId {
    StateId::parse(text).unwrap()
}

/// 石の床 (y=0) を敷いた世界。x と z は 0 から `size - 1` まで。
fn floored(size: i32) -> World {
    let mut world = rse_engine::new_world(Config::default());
    for x in 0..size {
        for z in 0..size {
            assert!(world.set_state_raw(Pos::new(x, 0, z), parse("stone")));
        }
    }
    world.drain_changes();
    world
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

fn broke(world: &mut World, pos: Pos) {
    let out = world.input(InputSection::A, Input::Break { pos });
    assert!(out.accepted, "{pos:?} を壊せない");
    assert!(out.status.is_ok(), "{pos:?}: {:?}", out.status);
}

fn at(world: &World, pos: Pos) -> String {
    world.get_state(pos).to_string()
}

/// ダストの文字列。接続は、北・東・南・西の順の真偽 (真なら side)。
fn wire(north: bool, east: bool, south: bool, west: bool, power: u8) -> String {
    let side = |on| if on { "side" } else { "none" };
    format!(
        "redstone_wire[east={},north={},power={power},south={},west={}]",
        side(east),
        side(north),
        side(south),
        side(west)
    )
}

const REFUSED: InputOutcome = InputOutcome {
    accepted: false,
    status: Status::OK,
};

// 孤立したダストは十字になり、接続が 1 本なら直線になる (V06 §4.3 の表・§4.4)。
// 要求の状態のプロパティは読まない。点を要求しても十字になる (/setblock なら点になる所。V06 §4.14.1)。
#[test]
fn placed_wire_takes_its_shape_from_the_surroundings() {
    let mut world = floored(5);
    let a = Pos::new(2, 1, 2);
    placed(&mut world, a, "redstone_wire");
    assert_eq!(at(&world, a), wire(true, true, true, true, 0));
    // 既定の状態 (4 方向 none) と違う形を要求しても、周りで決まる。
    let far = Pos::new(0, 1, 0);
    placed(
        &mut world,
        far,
        "redstone_wire[east=up,north=none,power=7,south=none,west=none]",
    );
    assert_eq!(at(&world, far), wire(true, true, true, true, 0));
    // 東の隣に置くと、新しいダストは西への 1 本で、東西の直線になる。先に居たダストも直線に直る (V06 §4.6)。
    let b = Pos::new(3, 1, 2);
    placed(&mut world, b, "redstone_wire");
    assert_eq!(at(&world, b), wire(false, true, false, true, 0));
    assert_eq!(at(&world, a), wire(false, true, false, true, 0));
    // レバー (信号源) の隣でも 1 本になる (V06 §4.1)。
    let lever = Pos::new(0, 1, 4);
    placed(&mut world, lever, LEVER_OFF);
    let c = Pos::new(0, 1, 3);
    placed(&mut world, c, "redstone_wire");
    assert_eq!(at(&world, c), wire(true, false, true, false, 0));
    assert_eq!(world.scheduled_tick_count(), 0);
}

// 隣を置く・壊すたびに、居るダストの形が移る (V06 §4.3・§4.6)。
// 十字 → 直線 (隣 1 本) → 角 (隣 2 本) → 直線 (1 本を壊す) → 十字 (孤立に戻る)。
#[test]
fn shape_follows_neighbors_as_they_come_and_go() {
    let mut world = floored(5);
    let a = Pos::new(2, 1, 2);
    let east = Pos::new(3, 1, 2);
    let north = Pos::new(2, 1, 1);
    placed(&mut world, a, "redstone_wire");
    assert_eq!(at(&world, a), wire(true, true, true, true, 0));
    placed(&mut world, east, "redstone_wire");
    assert_eq!(at(&world, a), wire(false, true, false, true, 0));
    placed(&mut world, north, "redstone_wire");
    assert_eq!(at(&world, a), wire(true, true, false, false, 0));
    // 北のダストは、南への 1 本で南北の直線。
    assert_eq!(at(&world, north), wire(true, false, true, false, 0));
    broke(&mut world, east);
    assert_eq!(at(&world, east), "air");
    assert_eq!(at(&world, a), wire(true, false, true, false, 0));
    broke(&mut world, north);
    assert_eq!(at(&world, a), wire(true, true, true, true, 0));
    // ランプと石は接続先でない。隣に置いても形は変わらない (V06 §4.1)。
    placed(&mut world, east, "redstone_lamp");
    placed(&mut world, north, "stone");
    assert_eq!(at(&world, a), wire(true, true, true, true, 0));
    assert_eq!(world.scheduled_tick_count(), 0);
    assert_eq!(world.game_time(), 0);
}

// 横からの形状更新は、保持値が十字でなく、その方向の接続の有無が変わらなければ、その方向だけを直す (V06 §4.6 の手順 2)。
// 他の 3 方向の保持値には触れないので、実情とずれた保持値はそのまま残る。全部を計算し直す形 (V06 §4.3) なら、
// 孤立したダストは十字になってしまう。
// - 孤立なのに東西の直線を保持したダストを更新なしで置き、北にランプ・南に石・西にダストを置く。
//   北と南は none のまま、西は side のままなので、東西の直線が残る (孤立の間も十字にならない)。
// - 対になる形: 南北の直線を保持した孤立のダストの西にダストを置くと、西の接続の有無が変わるので手順 3 になり、
//   全部を計算し直す。生の接続は西の 1 本なので、東西の直線になる (保持していた南北は消える)。
#[test]
fn side_shape_update_fixes_only_that_direction() {
    let mut world = floored(5);
    let a = Pos::new(2, 1, 2);
    let line_x = wire(false, true, false, true, 0);
    assert!(world.set_state_raw(a, parse(&line_x)));
    world.drain_changes();
    placed(&mut world, Pos::new(2, 1, 1), "redstone_lamp");
    assert_eq!(at(&world, a), line_x);
    placed(&mut world, Pos::new(2, 1, 3), "stone");
    assert_eq!(at(&world, a), line_x);
    placed(&mut world, Pos::new(1, 1, 2), "redstone_wire");
    assert_eq!(at(&world, a), line_x);

    let b = Pos::new(4, 1, 0);
    assert!(world.set_state_raw(b, parse(&wire(true, false, true, false, 0))));
    placed(&mut world, Pos::new(3, 1, 0), "redstone_wire");
    assert_eq!(at(&world, b), line_x);
    assert_eq!(world.scheduled_tick_count(), 0);
}

// 支えの無い所と、空気でない所には置けない。断った時は何も変わらず、状態コードも立たない。
#[test]
fn refuses_without_support_or_on_a_block() {
    let mut world = floored(3);
    let spot = Pos::new(1, 1, 1);
    // 支え: ダストは真下の上面 (V06 §4.5)、床置きのレバーは真下の上面 (V09 §4.1)。宙には置けない。
    let air_below = Pos::new(1, 3, 1);
    assert_eq!(place(&mut world, air_below, "redstone_wire"), REFUSED);
    assert_eq!(place(&mut world, air_below, LEVER_OFF), REFUSED);
    // ダストとレバーの上は支えにならない (V05 §4.7.5)。
    placed(&mut world, spot, "redstone_wire");
    let above = Pos::new(1, 2, 1);
    assert_eq!(place(&mut world, above, "redstone_wire"), REFUSED);
    assert_eq!(place(&mut world, above, LEVER_OFF), REFUSED);
    // ランプと石は支えが要らない。宙にも置ける。
    placed(&mut world, air_below, "redstone_lamp");
    placed(&mut world, Pos::new(0, 3, 0), "stone");
    // ランプの上は支えになる。
    placed(&mut world, Pos::new(1, 4, 1), "redstone_wire");
    // 空気でない所には、何も置けない (V09 付録 A.3)。ダストも石も置き換え可能でない。
    let before = at(&world, spot);
    for text in ["redstone_wire", "redstone_lamp", "stone", LEVER_OFF] {
        assert_eq!(place(&mut world, spot, text), REFUSED, "{text}");
        assert_eq!(
            place(&mut world, Pos::new(1, 0, 1), text),
            REFUSED,
            "{text}"
        );
    }
    assert_eq!(at(&world, spot), before);
    assert_eq!(at(&world, Pos::new(1, 0, 1)), "stone");
    // 空気は置く物ではない。
    assert_eq!(place(&mut world, Pos::new(2, 1, 2), "air"), REFUSED);
    assert_eq!(at(&world, Pos::new(2, 1, 2)), "air");
}

// レバーは、入った状態を要求しても切れて置かれる。受電を読まないので、強充電された支えに付けても、
// 入ったレバー (信号源) の隣に置いても同じである (V09 §4.1)。予約を積まず、置いたマスのほかは何も変わらない。
#[test]
fn powered_lever_requests_are_placed_off() {
    let mut world = floored(5);
    // 入ったレバー A (床置き) が、真下の石を強充電する。
    let a = Pos::new(1, 1, 1);
    placed(&mut world, a, LEVER_OFF);
    assert!(world.input(InputSection::A, Input::Use { pos: a }).accepted);
    assert_eq!(world.direct_signal_to(Pos::new(1, 0, 1)), 15);
    world.drain_changes();
    for (pos, request, expect) in [
        // 強充電された石の下面に、天井付けで付ける。
        (
            Pos::new(1, -1, 1),
            "lever[face=ceiling,facing=west,powered=true]",
            "lever[face=ceiling,facing=west,powered=false]",
        ),
        // 入ったレバーの東隣に、床置きで置く。
        (
            Pos::new(2, 1, 1),
            "lever[face=floor,facing=south,powered=true]",
            "lever[face=floor,facing=south,powered=false]",
        ),
    ] {
        placed(&mut world, pos, request);
        assert_eq!(at(&world, pos), expect);
        let changed: Vec<(Pos, String)> = world
            .drain_changes()
            .iter()
            .map(|c| (c.pos, c.state.to_string()))
            .collect();
        assert_eq!(changed, [(pos, expect.to_string())], "{request}");
        assert_eq!(world.scheduled_tick_count(), 0, "{request}");
    }
    assert_eq!(at(&world, a), "lever[face=floor,facing=north,powered=true]");
}

// ボタン (石・樫) は、レバーと同じ親の置いた時の状態を使う (V09 §3.1・§4.1): face と facing は要求のまま使い、
// powered は要求によらず偽にする。要求の向きに支えが無ければ、別の向きを探さずに置かない。
// 置いても予約を積まず、置いたマスのほかは何も変わらない (setPlacedBy は V04 §4.13 の上書きするクラスの表に無く、
// 設置フックが無いことは V09 §5)。
#[test]
fn buttons_keep_the_requested_face_and_facing_and_are_placed_off() {
    for name in ["stone_button", "oak_button"] {
        let mut world = floored(5);
        // 石の柱 (2, 1, 2) の 4 つの横・上と、床 (y=0) の下に付ける。
        let pillar = Pos::new(2, 1, 2);
        placed(&mut world, pillar, "stone");
        world.drain_changes();
        for (pos, props) in [
            (Pos::new(2, 1, 1), "face=wall,facing=north"),
            (Pos::new(3, 1, 2), "face=wall,facing=east"),
            (Pos::new(2, 1, 3), "face=wall,facing=south"),
            (Pos::new(1, 1, 2), "face=wall,facing=west"),
            (Pos::new(2, 2, 2), "face=floor,facing=west"),
            (Pos::new(2, -1, 2), "face=ceiling,facing=south"),
        ] {
            let expect = format!("{name}[{props},powered=false]");
            placed(&mut world, pos, &format!("{name}[{props},powered=true]"));
            assert_eq!(at(&world, pos), expect);
            let changed: Vec<(Pos, String)> = world
                .drain_changes()
                .iter()
                .map(|c| (c.pos, c.state.to_string()))
                .collect();
            assert_eq!(changed, [(pos, expect.clone())], "{expect}");
            assert_eq!(world.scheduled_tick_count(), 0, "{expect}");
        }
        // 支えの無い向き: 北の隣 (2, 1, 0) は空気。壁の south (支えは北の隣)・壁の east (支えは西の隣)・天井 (支えは真上) は置かない。
        // 床置きなら、真下の床が支えるので置ける。
        let spot = Pos::new(2, 1, 0);
        for props in [
            "face=wall,facing=south",
            "face=wall,facing=east",
            "face=ceiling,facing=north",
        ] {
            let request = format!("{name}[{props},powered=false]");
            assert_eq!(place(&mut world, spot, &request), REFUSED, "{request}");
            assert_eq!(at(&world, spot), "air");
        }
        assert!(world.drain_changes().is_empty());
        placed(
            &mut world,
            spot,
            &format!("{name}[face=floor,facing=north,powered=false]"),
        );
        // ボタンの上には何も付かない (当たり判定が無く、面の支えが 18 個とも偽。V09 §3.6)。
        let above = Pos::new(2, 2, 0);
        for text in [
            "stone_button[face=floor,facing=north,powered=false]",
            LEVER_OFF,
            "redstone_wire",
        ] {
            assert_eq!(
                place(&mut world, above, text),
                REFUSED,
                "{name} の上に {text}"
            );
        }
    }
}

// 受電した所に置いたランプは、点いた状態で置かれる。予約は積まない (V11 §4.1)。
// 入ったレバーの横に置いたダストは、設置フックでその場で給電される (V06 §4.14)。
#[test]
fn placing_next_to_power_takes_it_at_once() {
    let mut world = floored(5);
    let lever = Pos::new(2, 1, 2);
    placed(&mut world, lever, LEVER_OFF);
    // 切れている間に置いたランプは消えている。点いた状態を要求しても、要求の lit は読まずに消えて置かれ、
    // 消えるための予約も積まない (V11 §4.1。「どの状態を渡しても同じ」の約束)。
    let west = Pos::new(1, 1, 2);
    placed(&mut world, west, "redstone_lamp[lit=true]");
    assert_eq!(at(&world, west), "redstone_lamp[lit=false]");
    assert_eq!(world.scheduled_tick_count(), 0);
    let far = Pos::new(4, 1, 4);
    placed(&mut world, far, "redstone_lamp[lit=true]");
    assert_eq!(at(&world, far), "redstone_lamp[lit=false]");
    assert_eq!(world.scheduled_tick_count(), 0);
    assert!(
        world
            .input(InputSection::A, Input::Use { pos: lever })
            .accepted
    );
    assert_eq!(at(&world, west), "redstone_lamp[lit=true]");
    let east = Pos::new(3, 1, 2);
    placed(&mut world, east, "redstone_lamp[lit=false]");
    assert_eq!(at(&world, east), "redstone_lamp[lit=true]");
    assert_eq!(world.scheduled_tick_count(), 0);
    // ダスト: 南に置くと、北 (レバー) への 1 本で直線になり、power は 15。その先に置くと 14。
    let south = Pos::new(2, 1, 3);
    placed(&mut world, south, "redstone_wire");
    assert_eq!(at(&world, south), wire(true, false, true, false, 15));
    let further = Pos::new(2, 1, 4);
    placed(&mut world, further, "redstone_wire");
    assert_eq!(at(&world, further), wire(true, false, true, false, 14));
    assert_eq!(world.scheduled_tick_count(), 0);
    assert_eq!(world.game_time(), 0);
}

// 壊すと、撤去フックが書き込みの中で走る。
// - 間のダストを壊すと、先のダストはその場で 0 に戻る (V06 §4.15)。
// - 入ったレバーを壊すと、隣のダストは 0 に戻り、隣のランプは 4gt 後に消える (V09 §4.1・V11 §4.1)。
// - 真下の石を壊すと、上のダストは支えを失って消える (V06 §4.5)。
#[test]
fn breaking_runs_the_removal_hooks() {
    let mut world = floored(6);
    let lever = Pos::new(0, 1, 0);
    let wires = [Pos::new(1, 1, 0), Pos::new(2, 1, 0), Pos::new(3, 1, 0)];
    let lamp = Pos::new(0, 1, 1);
    placed(&mut world, lever, LEVER_OFF);
    for pos in wires {
        placed(&mut world, pos, "redstone_wire");
    }
    placed(&mut world, lamp, "redstone_lamp");
    world.input(InputSection::A, Input::Use { pos: lever });
    assert_eq!(at(&world, wires[2]), wire(false, true, false, true, 13));
    assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");

    broke(&mut world, wires[1]);
    assert_eq!(at(&world, wires[0]), wire(false, true, false, true, 15));
    assert_eq!(at(&world, wires[2]), wire(true, true, true, true, 0));
    placed(&mut world, wires[1], "redstone_wire");
    assert_eq!(at(&world, wires[1]), wire(false, true, false, true, 14));
    assert_eq!(at(&world, wires[2]), wire(false, true, false, true, 13));

    broke(&mut world, lever);
    assert_eq!(at(&world, lever), "air");
    assert_eq!(at(&world, wires[0]), wire(false, true, false, true, 0));
    assert_eq!(at(&world, wires[2]), wire(false, true, false, true, 0));
    assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");
    assert_eq!(world.scheduled_tick_count(), 1);
    for _ in 0..3 {
        assert!(world.tick().is_ok());
        assert_eq!(at(&world, lamp), "redstone_lamp[lit=true]");
    }
    assert!(world.tick().is_ok());
    assert_eq!(at(&world, lamp), "redstone_lamp[lit=false]");

    broke(&mut world, Pos::new(3, 0, 0));
    assert_eq!(at(&world, wires[2]), "air");
    assert_eq!(at(&world, wires[1]), wire(false, true, false, true, 0));
    // 空気を壊しても何も起きない。
    let out = world.input(InputSection::A, Input::Break { pos: wires[2] });
    assert_eq!(out, REFUSED);
}

// ---- レッドストーンブロック (V08 §4.3) ----

/// 盤面 (更新なしで置いた世界) の、空気でない全マスへ NC を 1 件ずつ送り、何も変わらないこと (静止点)。
fn poke_everything(world: &mut World, cells: &[(i32, i32, i32, &str)]) {
    world.drain_changes();
    for &(x, y, z, _) in cells {
        world.neighbor_changed(
            Pos::new(x, y, z),
            rse_engine::rse_core::state::block::STONE,
            None,
        );
    }
    assert!(world.take_status().is_ok());
    assert!(world.drain_changes().is_empty());
    assert_eq!(world.sub_tick(), 0);
}

const CROSS_15: &str = "redstone_wire[east=side,north=side,power=15,south=side,west=side]";
const LAMP_ON: &str = "redstone_lamp[lit=true]";
const LAMP_OFF: &str = "redstone_lamp[lit=false]";

// A1 の 2 本の盤面。fixture は入力が無く、読み込みは更新を出さないので、fixture だけでは信号の値を見ない。ここでは、同じ盤面の
// 全マスへ NC を送っても変わらないことと、名前だけを頼んで順に置いても同じ盤面になることを見る (V08 §4.3・V06 §4.3・§4.8)。
// 手で書いた表は、写した JSON と字で比べる。
#[test]
fn a1_redstone_block_boards_are_fixed_points_and_can_be_built_by_hand() {
    let cross: &[(i32, i32, i32, &str)] = &[
        (0, 0, 0, "redstone_block"),
        (0, 1, 0, CROSS_15),
        (1, 1, 0, LAMP_ON),
        (-1, 1, 0, LAMP_ON),
        (0, 1, -1, LAMP_ON),
        (0, 1, 1, LAMP_ON),
        (0, 2, 0, LAMP_OFF),
        (4, 0, 0, LAMP_ON),
        (
            4,
            1,
            0,
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]",
        ),
        (5, 1, 0, "redstone_block"),
        (4, 2, 0, LAMP_OFF),
    ];
    let line: Vec<String> = [15, 14, 13]
        .map(|p| wire(false, true, false, true, p))
        .into();
    let row: &[(i32, i32, i32, &str)] = &[
        (0, 0, 0, "stone"),
        (1, 0, 0, "stone"),
        (2, 0, 0, "stone"),
        (3, 0, 0, "stone"),
        (4, 0, 0, "stone"),
        (0, 1, 0, "redstone_block"),
        (1, 1, 0, &line[0]),
        (2, 1, 0, &line[1]),
        (3, 1, 0, &line[2]),
        (4, 1, 0, LAMP_ON),
    ];
    for (cells, json) in [
        (
            cross,
            include_str!("../../../conformance/fixtures/dust-cross-powering.json"),
        ),
        (
            row,
            include_str!("../../../conformance/fixtures/redstone-block-static.json"),
        ),
    ] {
        // 手で書いた盤面は、写した fixture の初めの盤面と同じ (字で比べる。この crate は JSON を読まない)。入力も期待も無い。
        let text: String = json.split_whitespace().collect();
        let blocks: Vec<String> = cells
            .iter()
            .map(|(x, y, z, state)| format!(r#"{{"pos":[{x},{y},{z}],"block":"{state}"}}"#))
            .collect();
        let head = format!(
            r#""blocks":[{}],"inputs":[],"expect":[],"#,
            blocks.join(",")
        );
        assert!(text.contains(&head), "{head}");
        let mut loaded = rse_engine::new_world(Config::default());
        for &(x, y, z, text) in cells {
            assert!(loaded.set_state_raw(Pos::new(x, y, z), parse(text)));
        }
        poke_everything(&mut loaded, cells);
        // 書いてある順に、名前だけを頼んで置く。
        let mut built = rse_engine::new_world(Config::default());
        for &(x, y, z, text) in cells {
            placed(
                &mut built,
                Pos::new(x, y, z),
                text.split('[').next().unwrap(),
            );
        }
        for &(x, y, z, text) in cells {
            assert_eq!(at(&built, Pos::new(x, y, z)), text, "({x}, {y}, {z})");
        }
        assert_eq!(built.sub_tick(), 0);
    }
}

// ---- 性質の試験 ----
//
// 主張: 次の範囲の盤面では、置く・壊すをどんな順で何回入れても、最後の盤面は「どのマスに何があるか」だけで決まる。
// ダストの形は横 4 マスの種類 (ダストかレバーなら接続) と V06 §4.3 の規則で決まり、置いた順にも壊した履歴にも依らない。
//
// 範囲 (これより広い盤面には主張しない):
// - 素子は 1 層 (y=1) だけ。真下 (y=0) は全部石で、真上 (y=2) は空気。段差が無いので、接続は side か none だけ。
// - 素子はダスト・床置きのレバー (facing は 4 つのどれか・切れている)・ランプの 3 つ。
// - 全部切れている。「使う」を送らない (レバーは入らず、ダストは点にならない)。
//
// メモ (V06 §2.1・§4.2〜§4.4・§4.6・§4.7 と V04 §4.1) から導いた性質で、実機では確かめていない。
// 給電中の盤面には言えない。入ったレバーの横に置くと、設置フックで power が変わって外側の SU が出ない (V06 §4.14 の
// 落とし穴) ので、周りへ届く更新が変わり、置く順で形が変わることがある (この repo に入れる前の下調べで見えた)。

/// 盤面の 1 辺。
const SIZE: i32 = 4;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Piece {
    Wire,
    /// 床置きのレバー。値は facing の添字。
    Lever(usize),
    Lamp,
}

const FACINGS: [&str; 4] = ["north", "south", "west", "east"];

impl Piece {
    /// 置く入力で運ぶ状態。
    fn request(self) -> String {
        match self {
            Piece::Wire => "redstone_wire".into(),
            Piece::Lever(facing) => {
                format!("lever[face=floor,facing={},powered=false]", FACINGS[facing])
            }
            Piece::Lamp => "redstone_lamp".into(),
        }
    }
}

/// 試験の中だけの乱数 (線形合同)。種は固定で、依存を足さない。
struct Lcg(u64);

impl Lcg {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

/// 盤面の写し。エンジンとは別に、置けたかどうかだけで更新する。
struct Model([[Option<Piece>; SIZE as usize]; SIZE as usize]);

impl Model {
    fn get(&self, x: i32, z: i32) -> Option<Piece> {
        if (0..SIZE).contains(&x) && (0..SIZE).contains(&z) {
            self.0[z as usize][x as usize]
        } else {
            None
        }
    }

    /// 横の隣が、ダストの接続先か (V06 §4.1: ダストと信号源)。
    fn connects(&self, x: i32, z: i32) -> bool {
        matches!(self.get(x, z), Some(Piece::Wire | Piece::Lever(_)))
    }

    /// そのマスの期待の文字列。種類の配置だけから作る。
    fn expect(&self, x: i32, z: i32) -> String {
        match self.get(x, z) {
            None => "air".into(),
            Some(Piece::Wire) => {
                // 生の接続 (北は z-1・東は x+1)。
                let (n, e) = (self.connects(x, z - 1), self.connects(x + 1, z));
                let (s, w) = (self.connects(x, z + 1), self.connects(x - 1, z));
                // 延長 (V06 §4.3 の手順 3): 南北が空なら東西を、東西が空なら南北を side にする。
                // 「空か」は延長の前の値で決める。0 本なら十字、1 本なら直線、2 本以上はそのまま。
                let (ns_empty, ew_empty) = (!n && !s, !e && !w);
                wire(
                    n || ew_empty,
                    e || ns_empty,
                    s || ew_empty,
                    w || ns_empty,
                    0,
                )
            }
            Some(piece @ Piece::Lever(_)) => piece.request(),
            Some(Piece::Lamp) => "redstone_lamp[lit=false]".into(),
        }
    }
}

/// 置く・壊すを `steps` 回、乱数の順で入れる。置けたか・壊せたかも写しと比べる。
fn run_history(rng: &mut Lcg, steps: usize) -> (World, Model) {
    let mut world = floored(SIZE);
    let mut model = Model([[None; SIZE as usize]; SIZE as usize]);
    for step in 0..steps {
        let (x, z) = (rng.below(SIZE as u64) as i32, rng.below(SIZE as u64) as i32);
        let pos = Pos::new(x, 1, z);
        let cell = &mut model.0[z as usize][x as usize];
        // 4 回に 1 回は壊す。残りは置く (ダストを多めにして、形の移りを増やす)。
        let (out, expect_accepted) = if rng.below(4) == 0 {
            let had = cell.take().is_some();
            (world.input(InputSection::A, Input::Break { pos }), had)
        } else {
            let piece = match rng.below(8) {
                0..=4 => Piece::Wire,
                5 => Piece::Lamp,
                _ => Piece::Lever(rng.below(4) as usize),
            };
            let free = cell.is_none();
            if free {
                *cell = Some(piece);
            }
            (place(&mut world, pos, &piece.request()), free)
        };
        assert_eq!(
            out,
            InputOutcome {
                accepted: expect_accepted,
                status: Status::OK
            },
            "{step} 手目 {pos:?}"
        );
    }
    (world, model)
}

/// 世界が、写しから作った期待と文字列まで同じで、静かであること。
fn assert_settled_as(world: &mut World, model: &Model, case: &str) {
    for x in 0..SIZE {
        for z in 0..SIZE {
            assert_eq!(
                at(world, Pos::new(x, 1, z)),
                model.expect(x, z),
                "{case} ({x}, 1, {z})"
            );
            assert_eq!(at(world, Pos::new(x, 0, z)), "stone", "{case}");
            assert_eq!(at(world, Pos::new(x, 2, z)), "air", "{case}");
        }
    }
    assert_eq!(world.scheduled_tick_count(), 0, "{case}");
    assert_eq!(world.game_time(), 0, "{case}");
    // 8 tick 回しても、何も変わらない (19 §4.2 の「点検」と同じ)。
    world.drain_changes();
    for _ in 0..8 {
        assert!(world.tick().is_ok(), "{case}");
    }
    assert!(world.drain_changes().is_empty(), "{case}");
    assert_eq!(world.game_time(), 8, "{case}");
}

// 乱数の履歴 2000 本 × 48 手。種は固定。
#[test]
fn final_board_depends_only_on_what_is_where() {
    let mut rng = Lcg(0x5EED_0013);
    for case in 0..2000 {
        let (mut world, model) = run_history(&mut rng, 48);
        assert_settled_as(&mut world, &model, &format!("履歴 {case}"));
    }
}

// 同じ配置を、違う順で組む: 乱数の履歴の最後の盤面を、何も無い世界へ行の順と逆の順で置き直す。
// 3 つの世界が、マスごとに同じ状態になる。
#[test]
fn same_layout_in_any_order_gives_the_same_board() {
    let mut rng = Lcg(0x0D0E_5713);
    for case in 0..300 {
        let (world, model) = run_history(&mut rng, 48);
        let cells: Vec<(i32, i32)> = (0..SIZE)
            .flat_map(|z| (0..SIZE).map(move |x| (x, z)))
            .collect();
        let forward = cells.clone();
        let backward: Vec<(i32, i32)> = cells.iter().rev().copied().collect();
        for order in [forward, backward] {
            let mut rebuilt = floored(SIZE);
            for (x, z) in order {
                if let Some(piece) = model.get(x, z) {
                    placed(&mut rebuilt, Pos::new(x, 1, z), &piece.request());
                }
            }
            for (x, z) in &cells {
                let pos = Pos::new(*x, 1, *z);
                assert_eq!(
                    rebuilt.get_state(pos),
                    world.get_state(pos),
                    "履歴 {case} {pos:?}"
                );
            }
        }
    }
}

// ---- リピーター (V07 §4.13) ----

#[cfg(feature = "diode")]
mod repeaters {
    use super::*;
    use rse_engine::{Dir, rse_core::TickPriority, rse_core::state::block};
    use std::collections::BTreeSet;

    /// リピーターの文字列 (locked と powered は偽)。
    fn repeater(facing: &str, delay: u8) -> String {
        format!("repeater[delay={delay},facing={facing},locked=false,powered=false]")
    }

    fn used(world: &mut World, pos: Pos) {
        let out = world.input(InputSection::A, Input::Use { pos });
        assert!(out.accepted, "{pos:?} を使えない");
        assert!(out.status.is_ok(), "{pos:?}: {:?}", out.status);
    }

    /// 待っている予約の (位置, 発火する時刻, 優先度)。
    fn queue(world: &World) -> Vec<(Pos, i64, TickPriority)> {
        world
            .scheduled_ticks()
            .iter()
            .map(|t| (t.pos, t.trigger, t.priority))
            .collect()
    }

    // 置いた時の状態 (V07 §4.13 の手順 1): facing は要求のまま、locked はその場で読む、powered は偽。
    // delay は 1 のまま (仮置き。repeater の placement_state の注)。
    // 入力の無い所では予約を積まず、置いたマスのほかは何も変わらない。
    #[test]
    fn placed_repeater_keeps_only_the_requested_facing() {
        for facing in FACINGS {
            let mut world = floored(3);
            let pos = Pos::new(1, 1, 1);
            let request = format!("repeater[delay=3,facing={facing},locked=true,powered=true]");
            placed(&mut world, pos, &request);
            let changed: Vec<(Pos, String)> = world
                .drain_changes()
                .iter()
                .map(|c| (c.pos, c.state.to_string()))
                .collect();
            assert_eq!(changed, [(pos, repeater(facing, 1))]);
            assert_eq!(world.sub_tick(), 0);
            // 使うと、遅延が 2 → 3 → 4 → 1 と回る (V07 §4.14)。予約は積まない。
            for delay in [2, 3, 4, 1] {
                used(&mut world, pos);
                assert_eq!(at(&world, pos), repeater(facing, delay));
            }
            assert_eq!(world.sub_tick(), 0);
        }
    }

    // 足場は、真下の上面が RIGID (V07 §3.3・§5.10)。石とランプの上に置ける。宙・ダスト・レバー・リピーターの上には置けない。
    // リピーターの上と横には、面の支えを求める物が付かない (V07 §3.4)。支えを求めない石は置ける。
    #[test]
    fn repeater_needs_a_rigid_top_and_supports_nothing_above_or_beside() {
        let mut world = floored(4);
        let up = |pos: Pos| pos.offset(Dir::Up);
        let spots = [0, 1, 2].map(|x| Pos::new(x, 1, 0));
        for (pos, text) in spots
            .into_iter()
            .zip(["redstone_wire", LEVER_OFF, "repeater"])
        {
            placed(&mut world, pos, text);
            assert_eq!(place(&mut world, up(pos), "repeater"), REFUSED, "{text}");
            assert_eq!(at(&world, up(pos)), "air");
        }
        assert_eq!(place(&mut world, Pos::new(0, 3, 3), "repeater"), REFUSED);
        placed(&mut world, Pos::new(0, 1, 2), "redstone_lamp");
        placed(&mut world, up(Pos::new(0, 1, 2)), "repeater");

        // (2, 1, 0) のリピーターの上と、東・南の横。
        let on = spots[2];
        for (pos, text) in [
            (up(on), "redstone_wire"),
            (up(on), LEVER_OFF),
            (on.offset(Dir::East), "lever[face=wall,facing=east]"),
            (on.offset(Dir::South), "lever[face=wall,facing=south]"),
        ] {
            assert_eq!(place(&mut world, pos, text), REFUSED, "{pos:?} {text}");
        }
        placed(&mut world, up(on), "stone");
        assert_eq!(world.sub_tick(), 0);
    }

    // setPlacedBy (V07 §4.13 の手順 4): 入力のある所に置いた時だけ、遅延 1 gt・優先度 0 の予約を積む。
    // 入力がダスト・レバー・強充電された石のどれでも同じ。要求の遅延は効かず、置いた 1 gt 後に点く。
    #[test]
    fn placing_on_a_live_input_schedules_one_gt() {
        // 入力の源 (0, 1, 1) と、その東に置くリピーター (1, 1, 1)。後ろは西 (facing=west)。
        let (source, pos) = (Pos::new(0, 1, 1), Pos::new(1, 1, 1));
        let lever_on = "lever[face=floor,facing=north,powered=true]";
        for kind in ["lever", "wire", "stone"] {
            let mut world = floored(3);
            match kind {
                "lever" => assert!(world.set_state_raw(source, parse(lever_on))),
                "wire" => {
                    let wire = wire(true, false, true, false, 15);
                    assert!(world.set_state_raw(source, parse(&wire)));
                    assert!(world.set_state_raw(source.offset(Dir::North), parse(lever_on)));
                }
                _ => {
                    assert!(world.set_state_raw(source, parse("stone")));
                    assert!(world.set_state_raw(source.offset(Dir::Up), parse(lever_on)));
                }
            }
            placed(&mut world, pos, "repeater[delay=4,facing=west]");
            assert_eq!(queue(&world), [(pos, 1, TickPriority::Normal)], "{kind}");
            assert_eq!(at(&world, pos), repeater("west", 1), "{kind}");
        }
        // ダスト越し: レバーを入れてから置く。次の tick に点き、前のダストへ 15 を出す。
        let mut world = floored(4);
        placed(&mut world, Pos::new(0, 1, 0), LEVER_OFF);
        placed(&mut world, Pos::new(1, 1, 0), "redstone_wire");
        placed(&mut world, Pos::new(3, 1, 0), "redstone_wire");
        used(&mut world, Pos::new(0, 1, 0));
        let pos = Pos::new(2, 1, 0);
        placed(&mut world, pos, "repeater[delay=4,facing=west]");
        assert_eq!(queue(&world), [(pos, 1, TickPriority::Normal)]);
        assert!(world.tick().is_ok());
        assert_eq!(
            at(&world, pos),
            "repeater[delay=1,facing=west,locked=false,powered=true]"
        );
        assert_eq!(
            at(&world, Pos::new(3, 1, 0)),
            wire(false, true, false, true, 15)
        );
        // 同じ所でも、向きが違って後ろに入力が無ければ積まない (後ろは東のダスト。レバーの源とは逆)。
        let mut world = floored(4);
        placed(&mut world, Pos::new(0, 1, 0), LEVER_OFF);
        placed(&mut world, Pos::new(1, 1, 0), "redstone_wire");
        used(&mut world, Pos::new(0, 1, 0));
        for facing in ["east", "north", "south"] {
            placed(&mut world, pos, &repeater(facing, 1));
            assert_eq!(world.sub_tick(), 0, "{facing}");
            broke(&mut world, pos);
        }
    }

    // ロックされる所に置いても、入力があれば 1 gt の予約を積む (ロックは見ない)。1 gt 後の tick は何もしない。
    // 入力が無ければ、ロックされていても積まない。locked は置いた時に真になる。
    #[test]
    fn placing_ignores_the_lock() {
        let pos = Pos::new(1, 1, 1);
        // 北の隣に、出力が南 (pos) を向いた、入ったリピーター (facing=north) と、その後ろのレバー。
        let side = Pos::new(1, 1, 0);
        let lever_on = parse("lever[face=floor,facing=north,powered=true]");
        for input in [true, false] {
            let mut world = floored(3);
            assert!(world.set_state_raw(Pos::new(1, 0, -1), parse("stone")));
            assert!(world.set_state_raw(Pos::new(1, 1, -1), lever_on));
            assert!(world.set_state_raw(side, parse("repeater[facing=north,powered=true]")));
            if input {
                assert!(world.set_state_raw(Pos::new(0, 1, 1), lever_on));
            }
            placed(&mut world, pos, "repeater[facing=west]");
            let locked = "repeater[delay=1,facing=west,locked=true,powered=false]";
            assert_eq!(at(&world, pos), locked);
            let expect = if input {
                vec![(pos, 1, TickPriority::Normal)]
            } else {
                vec![]
            };
            assert_eq!(queue(&world), expect);
            assert!(world.tick().is_ok());
            assert_eq!(at(&world, pos), locked);
            assert_eq!(world.scheduled_tick_count(), 0);
            // ロックが外れると、側面の前方更新が届き、予約が積まれる (V07 §4.10 の末尾)。
            broke(&mut world, side);
            assert_eq!(at(&world, pos), repeater("west", 1));
            assert_eq!(world.has_scheduled_tick(pos, block::REPEATER), input);
        }
    }

    // 性質の試験。上の主張 (最後の盤面は「どのマスに何があるか」だけで決まる) を、リピーター・石・ボタンを混ぜた盤面に広げる。
    //
    // 範囲 (これより広い盤面には主張しない):
    // - 素子は 1 層 (y=1) だけ。真下 (y=0) は全部石で、真上 (y=2) は空気。
    // - 素子はダスト・レバー (床置きと壁付き。4 つの facing・切れている)・ボタン (石と樫。床置きと壁付き。4 つの facing・
    //   押されていない)・ランプ・石・リピーター (4 つの facing・4 つの遅延)。
    //   壁付きのレバーとボタンは、facing の逆側の隣が石かランプの時だけ置ける。その隣を壊すと、一緒に壊れる (V09 §4.1)。
    // - 全部切れている。「使う」を送るのはリピーターだけ (遅延を回す。アプリの編集で使えるのもリピーターだけ。#28 の決め事 4)。
    //
    // 一緒に確かめること: 全部切れの盤面では、置く・壊す・使うのどれも予約を 1 つも積まない (積もうともしない)。
    // リピーターが置いた時に予約を積むのは入力がある時だけ (V07 §4.13 の手順 4) で、全部切れなら入力がどこにも無い。
    // 今の棚の道具で、アプリの見える挙動が変わらないことの根拠である (編集の世界の定義は、同じ順の入れ直し。末尾の R1。
    // docs/architecture.md §1 の対応表)。

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum Cell {
        Piece(Piece),
        Stone,
        /// 壁付きのレバー。値は facing の添字。
        WallLever(usize),
        /// ボタン。`name` は BUTTONS の添字で、`facing` は FACINGS の添字。
        Button {
            name: usize,
            wall: bool,
            facing: usize,
        },
        /// facing の添字と、遅延 (1〜4)。
        Repeater(usize, u8),
    }

    const BUTTONS: [&str; 2] = ["stone_button", "oak_button"];

    impl Cell {
        /// 壁に付く素子なら、facing の添字。
        fn wall_facing(self) -> Option<usize> {
            match self {
                Cell::WallLever(facing)
                | Cell::Button {
                    wall: true, facing, ..
                } => Some(facing),
                _ => None,
            }
        }

        /// 置く入力で運ぶ状態。リピーターの遅延は、置いた後の「使う」で決める。
        fn request(self) -> String {
            match self {
                Cell::Piece(piece) => piece.request(),
                Cell::Stone => "stone".into(),
                Cell::WallLever(facing) => {
                    format!("lever[face=wall,facing={},powered=false]", FACINGS[facing])
                }
                Cell::Button { name, wall, facing } => {
                    let face = if wall { "wall" } else { "floor" };
                    let (name, facing) = (BUTTONS[name], FACINGS[facing]);
                    format!("{name}[face={face},facing={facing},powered=false]")
                }
                Cell::Repeater(facing, _) => format!("repeater[facing={}]", FACINGS[facing]),
            }
        }

        /// 隣のダストが、東西 (偽なら南北) の向きで接続するか (V06 §4.1・V07 §4.16)。
        fn connects(self, east_west: bool) -> bool {
            match self {
                // レバーとボタンは信号源で、向きによらず接続する (V06 §4.1)。
                Cell::Piece(Piece::Wire | Piece::Lever(_))
                | Cell::WallLever(_)
                | Cell::Button { .. } => true,
                // FACINGS は 北・南・西・東。前後の軸だけ。
                Cell::Repeater(facing, _) => (facing >= 2) == east_west,
                Cell::Piece(Piece::Lamp) | Cell::Stone => false,
            }
        }
    }

    /// 壁付きのレバーとボタンの支えのマス (facing の逆側の隣)。FACINGS は 北・南・西・東。
    fn support_of(x: i32, z: i32, facing: usize) -> (i32, i32) {
        match facing {
            0 => (x, z + 1),
            1 => (x, z - 1),
            2 => (x + 1, z),
            _ => (x - 1, z),
        }
    }

    /// 盤面の写し。置けたかどうかと、使った回数だけで更新する。
    #[derive(Clone)]
    struct Board([[Option<Cell>; SIZE as usize]; SIZE as usize]);

    impl Board {
        fn get(&self, x: i32, z: i32) -> Option<Cell> {
            ((0..SIZE).contains(&x) && (0..SIZE).contains(&z))
                .then(|| self.0[z as usize][x as usize])
                .flatten()
        }

        /// (x, z) に `cell` を置けるか (空いているかは見ない)。支えを求めるのは、真下 (いつも石) を除けば壁付きの
        /// レバーとボタンだけ。
        fn supports(&self, x: i32, z: i32, cell: Cell) -> bool {
            let Some(facing) = cell.wall_facing() else {
                return true;
            };
            let (sx, sz) = support_of(x, z, facing);
            matches!(
                self.get(sx, sz),
                Some(Cell::Stone | Cell::Piece(Piece::Lamp))
            )
        }

        /// 壊した後に、支えの無くなった壁付きのレバーとボタンを消す。どちらも何も支えないので、1 回で済む。
        fn drop_unsupported(&mut self) {
            for (x, z) in cells() {
                if let Some(cell) = self.get(x, z)
                    && !self.supports(x, z, cell)
                {
                    self.0[z as usize][x as usize] = None;
                }
            }
        }

        /// そのマスの期待の文字列。配置だけから作る (ダストの延長は、上の Model と同じ規則)。
        fn expect(&self, x: i32, z: i32) -> String {
            let connects =
                |x, z, east_west| self.get(x, z).is_some_and(|cell| cell.connects(east_west));
            match self.get(x, z) {
                None => "air".into(),
                Some(Cell::Piece(Piece::Wire)) => {
                    let (n, s) = (connects(x, z - 1, false), connects(x, z + 1, false));
                    let (e, w) = (connects(x + 1, z, true), connects(x - 1, z, true));
                    let (ns_empty, ew_empty) = (!n && !s, !e && !w);
                    wire(
                        n || ew_empty,
                        e || ns_empty,
                        s || ew_empty,
                        w || ns_empty,
                        0,
                    )
                }
                Some(Cell::Piece(Piece::Lamp)) => "redstone_lamp[lit=false]".into(),
                Some(Cell::Repeater(facing, delay)) => repeater(FACINGS[facing], delay),
                Some(cell) => cell.request(),
            }
        }

        /// 世界が、写しから作った期待と文字列まで同じで、8 tick 変わらないこと。予約が 1 つも無いこと。
        fn assert_settled(&self, world: &mut World, case: &str) {
            for (x, z) in cells() {
                assert_eq!(
                    at(world, Pos::new(x, 1, z)),
                    self.expect(x, z),
                    "{case} ({x}, 1, {z})"
                );
                assert_eq!(at(world, Pos::new(x, 0, z)), "stone", "{case}");
                assert_eq!(at(world, Pos::new(x, 2, z)), "air", "{case}");
            }
            assert_eq!(world.sub_tick(), 0, "{case}");
            world.drain_changes();
            for _ in 0..8 {
                assert!(world.tick().is_ok(), "{case}");
            }
            assert!(world.drain_changes().is_empty(), "{case}");
            assert_eq!(world.sub_tick(), 0, "{case}");
        }

        /// 写しの文字列を、更新を出さずに置いた世界 (settled の読み込み)。
        fn load(&self) -> World {
            let mut world = floored(SIZE);
            for (x, z) in cells() {
                assert!(world.set_state_raw(Pos::new(x, 1, z), parse(&self.expect(x, z))));
            }
            world
        }

        /// 何も無い世界へ、マスの並びの順に置いた世界。リピーターは、置いたすぐ後に遅延を回す。
        /// 壁付きのレバーとボタンは、支えが先に要るので、支えのマスがまだ空いていれば、支えを置いたすぐ後に置く。
        fn build(&self, order: &[(i32, i32)]) -> World {
            let mut world = floored(SIZE);
            let mut waiting: Vec<(i32, i32)> = Vec::new();
            for (x, z) in order {
                waiting.push((*x, *z));
                waiting.retain(|(x, z)| {
                    let pos = Pos::new(*x, 1, *z);
                    let Some(cell) = self.get(*x, *z) else {
                        return false;
                    };
                    if let Some(facing) = cell.wall_facing() {
                        let (sx, sz) = support_of(*x, *z, facing);
                        if world.get_state(Pos::new(sx, 1, sz)) == StateId::AIR {
                            return true;
                        }
                    }
                    placed(&mut world, pos, &cell.request());
                    if let Cell::Repeater(_, delay) = cell {
                        (1..delay).for_each(|_| used(&mut world, pos));
                    }
                    false
                });
            }
            // 支えを最後に置いた時の分 (支えは壁付きの素子でないので、1 回で済む)。
            for (x, z) in waiting {
                let cell = self.get(x, z).unwrap();
                placed(&mut world, Pos::new(x, 1, z), &cell.request());
            }
            world
        }
    }

    fn cells() -> Vec<(i32, i32)> {
        (0..SIZE)
            .flat_map(|z| (0..SIZE).map(move |x| (x, z)))
            .collect()
    }

    /// 置く・壊す・使うを `steps` 回、乱数の順で入れる。置けたか・壊せたかも写しと比べる。どの手でも予約を積まない。
    fn run_history(rng: &mut Lcg, steps: usize) -> (World, Board) {
        let mut world = floored(SIZE);
        let mut board = Board([[None; SIZE as usize]; SIZE as usize]);
        for step in 0..steps {
            let (x, z) = (rng.below(SIZE as u64) as i32, rng.below(SIZE as u64) as i32);
            let pos = Pos::new(x, 1, z);
            let had = board.get(x, z);
            let (out, accepted) = match (rng.below(8), had) {
                (0 | 1, _) => {
                    board.0[z as usize][x as usize] = None;
                    board.drop_unsupported();
                    let out = world.input(InputSection::A, Input::Break { pos });
                    (out, had.is_some())
                }
                (_, Some(Cell::Repeater(facing, delay))) => {
                    let next = Cell::Repeater(facing, delay % 4 + 1);
                    board.0[z as usize][x as usize] = Some(next);
                    (world.input(InputSection::A, Input::Use { pos }), true)
                }
                _ => {
                    let piece = match rng.below(14) {
                        0..=3 => Cell::Piece(Piece::Wire),
                        4 => Cell::Piece(Piece::Lamp),
                        5 => Cell::Piece(Piece::Lever(rng.below(4) as usize)),
                        6 | 7 => Cell::Stone,
                        8 => Cell::WallLever(rng.below(4) as usize),
                        9 | 10 => Cell::Button {
                            name: rng.below(2) as usize,
                            wall: rng.below(2) == 0,
                            facing: rng.below(4) as usize,
                        },
                        _ => Cell::Repeater(rng.below(4) as usize, 1),
                    };
                    let accepted = had.is_none() && board.supports(x, z, piece);
                    if accepted {
                        board.0[z as usize][x as usize] = Some(piece);
                    }
                    (place(&mut world, pos, &piece.request()), accepted)
                }
            };
            let expect = InputOutcome {
                accepted,
                status: Status::OK,
            };
            assert_eq!(out, expect, "{step} 手目 {pos:?}");
            assert_eq!(world.sub_tick(), 0, "{step} 手目 {pos:?}");
        }
        (world, board)
    }

    // 乱数の履歴 2000 本 × 48 手。種は固定。最後の盤面を、写しから作った期待と比べ、同じ写しを settled で読んだ世界とも
    // 全マスを比べる。どちらも 8 tick 変わらない。
    #[test]
    fn repeater_boards_depend_only_on_what_is_where() {
        let mut rng = Lcg(0x5EED_0035);
        let mut seen = BTreeSet::new();
        let mut walls = BTreeSet::new();
        let mut buttons = BTreeSet::new();
        for case in 0..2000 {
            let (mut world, board) = run_history(&mut rng, 48);
            let mut loaded = board.load();
            for (x, z) in cells() {
                for y in 0..=2 {
                    let pos = Pos::new(x, y, z);
                    assert_eq!(
                        world.get_state(pos),
                        loaded.get_state(pos),
                        "履歴 {case} {pos:?}"
                    );
                }
                match board.get(x, z) {
                    Some(Cell::Repeater(facing, delay)) => {
                        seen.insert((facing, delay));
                    }
                    Some(Cell::WallLever(facing)) => {
                        walls.insert(facing);
                    }
                    Some(Cell::Button { name, wall, facing }) => {
                        buttons.insert((name, wall, facing));
                    }
                    _ => {}
                }
            }
            board.assert_settled(&mut world, &format!("履歴 {case}"));
            board.assert_settled(&mut loaded, &format!("履歴 {case} の読み込み"));
        }
        // リピーターの 4 つの facing と 4 つの遅延の全部の組と、壁付きのレバーの 4 つの facing と、ボタンの 2 種・床置きと
        // 壁付き・4 つの facing の全部の組が、最後の盤面に出ている。
        assert_eq!(seen.len(), 16);
        assert_eq!(walls.len(), 4);
        assert_eq!(buttons.len(), 16);
    }

    // 同じ配置を、違う順で組む: 乱数の履歴の最後の配置を、何も無い世界へ行の順・逆の順・乱数の順で置き直す。
    #[test]
    fn same_repeater_layout_in_any_order_gives_the_same_board() {
        let mut rng = Lcg(0x0D0E_5735);
        for case in 0..300 {
            let (_, board) = run_history(&mut rng, 48);
            let forward = cells();
            let backward: Vec<(i32, i32)> = forward.iter().rev().copied().collect();
            let mut shuffled = forward.clone();
            for i in (1..shuffled.len()).rev() {
                shuffled.swap(i, rng.below(i as u64 + 1) as usize);
            }
            for (name, order) in [("行", forward), ("逆", backward), ("乱数", shuffled)] {
                let mut world = board.build(&order);
                board.assert_settled(&mut world, &format!("履歴 {case} {name}の順"));
            }
        }
    }

    // ---- 入れ直し (アプリの編集の世界の定義。redstone-engine#48) ----
    //
    // アプリの設計図は「手の列 (place・break・use) と、そこから出た盤面」で、開始・戻し・trap の後は、通った手を同じ順で
    // 新しい世界へ入れ直す (apps/web/src/design.ts)。ここは、その土台を Rust の世界で直に見る。
    //
    // R1: どんな手の列でも、通った手 (変化の列が空でなかった手) を同じ順で新しい世界へ入れ直せば、元の世界 (断られた手も
    //     入った) と全部が同じ。範囲を選ばない代わりに、順は同じでなければならない。上の「置く順に依らない」(範囲つき) とは
    //     別の主張で、順を替えた時のことは何も言わない。
    // R2〜R4: 順を替えると割れる、名指しの例 (盤面の文字列だけでは世界が決まらない)。

    #[derive(Clone, Debug)]
    enum Move {
        Place(Pos, String),
        Break(Pos),
        Use(Pos),
    }

    /// 手を 1 つ入れる。受けたかと、変化の列の件数を返す (変化は読み切る)。
    fn enter(world: &mut World, m: &Move) -> (bool, usize) {
        let out = match m {
            Move::Place(pos, text) => place(world, *pos, text),
            Move::Break(pos) => world.input(InputSection::A, Input::Break { pos: *pos }),
            Move::Use(pos) => world.input(InputSection::A, Input::Use { pos: *pos }),
        };
        assert!(out.status.is_ok(), "{m:?}: {:?}", out.status);
        (out.accepted, world.drain_changes().len())
    }

    /// 手の列を、床だけの新しい世界へ順に入れる。
    fn replay(moves: &[Move]) -> World {
        let mut world = floored(SIZE);
        for m in moves {
            enter(&mut world, m);
        }
        world
    }

    /// 世界の全部: 全マス (y は 0〜3)・予約の中身と並び (位置・種類・発火の時刻・優先度・予約順の番号)・
    /// 予約順のカウンター・時計。
    fn whole(world: &World) -> (Vec<String>, String, i64, i64) {
        let mut cells = Vec::new();
        for y in 0..=3 {
            for (x, z) in self::cells() {
                cells.push(at(world, Pos::new(x, y, z)));
            }
        }
        let queue = format!("{:?}", world.scheduled_ticks());
        (cells, queue, world.sub_tick(), world.game_time())
    }

    /// 2 つの世界が、今も、その後の 64 tick も、全部同じか (毎 tick の変化の列も)。違えば、初めに違った所の文。
    fn first_difference(a: &mut World, b: &mut World) -> Option<String> {
        if whole(a) != whole(b) {
            return Some("tick 0".into());
        }
        for t in 1..=64 {
            assert!(a.tick().is_ok() && b.tick().is_ok());
            let changes = |w: &mut World| -> Vec<(Pos, String)> {
                w.drain_changes()
                    .iter()
                    .map(|c| (c.pos, c.state.to_string()))
                    .collect()
            };
            if changes(a) != changes(b) || whole(a) != whole(b) {
                return Some(format!("tick {t}"));
            }
        }
        None
    }

    /// 置く入力の要求 (乱数)。ダスト・ランプ・床置きと壁付きのレバー・石と樫のボタン・石・リピーター。
    fn random_request(rng: &mut Lcg) -> String {
        let facing = FACINGS[rng.below(4) as usize];
        match rng.below(16) {
            0..=4 => "redstone_wire".into(),
            5 => "redstone_lamp".into(),
            6 | 7 => format!("lever[face=floor,facing={facing},powered=false]"),
            8 => format!("lever[face=wall,facing={facing},powered=false]"),
            9 => format!("stone_button[face=floor,facing={facing},powered=false]"),
            10 => format!("oak_button[face=wall,facing={facing},powered=false]"),
            11 | 12 => "stone".into(),
            _ => format!("repeater[facing={facing}]"),
        }
    }

    /// 数えた物 (乱数が素通りしていないことの見張り)。
    #[derive(Default, Debug)]
    struct Tally {
        /// 変化の列が空だった手。
        empty: usize,
        /// 列に入った「使う」。
        uses: usize,
        /// 予約を持って終わった本数。
        queued: usize,
        /// 予約の最大の件数。
        longest: usize,
    }

    /// 乱数の手を `steps` 回、`layers` 層 (y=1 から) の盤面へ入れる。壊す 2/8・使う 3/8 (どのマスにも)・置く 3/8。
    /// `blocks` が 0 でなければ、置く手の 1/`blocks` をレッドストーンブロックにする (0 なら乱数を余分に引かない)。
    /// 元の世界には全部の手を入れ、列には、変化の列が空でなかった手だけを足す (アプリの「通った手」と同じ決まり)。
    /// 変化が空だった手の前後で、予約の列・予約順のカウンター・時計が同じことも、1 手ごとに見る (この決まりの土台)。
    fn random_history(
        rng: &mut Lcg,
        steps: usize,
        layers: u64,
        tally: &mut Tally,
        blocks: u64,
    ) -> (World, Vec<Move>) {
        let mut world = floored(SIZE);
        let mut passed = Vec::new();
        for step in 0..steps {
            let (x, z) = (rng.below(SIZE as u64) as i32, rng.below(SIZE as u64) as i32);
            let pos = Pos::new(x, 1 + rng.below(layers) as i32, z);
            let m = match rng.below(8) {
                0 | 1 => Move::Break(pos),
                2..=4 => Move::Use(pos),
                _ if blocks > 0 && rng.below(blocks) == 0 => {
                    Move::Place(pos, "redstone_block".into())
                }
                _ => Move::Place(pos, random_request(rng)),
            };
            let before = (
                format!("{:?}", world.scheduled_ticks()),
                world.sub_tick(),
                world.game_time(),
            );
            let (accepted, changed) = enter(&mut world, &m);
            if changed == 0 {
                tally.empty += 1;
                let after = (
                    format!("{:?}", world.scheduled_ticks()),
                    world.sub_tick(),
                    world.game_time(),
                );
                assert_eq!(
                    before, after,
                    "{step} 手目 {m:?}: 変化が空なのに、予約が動いた"
                );
                continue;
            }
            // 断られた手は、何も変えない (変化があるのは、受けた手だけ)。
            assert!(accepted, "{step} 手目 {m:?}: 断られたのに、変化がある");
            if matches!(m, Move::Use(_)) {
                tally.uses += 1;
            }
            passed.push(m);
        }
        let queued = world.scheduled_tick_count();
        tally.queued += usize::from(queued > 0);
        tally.longest = tally.longest.max(queued);
        (world, passed)
    }

    // R1。乱数の手 2,000 本 × 48 手。1 層 (アプリの盤面) と、2 層。種は固定。
    #[test]
    fn replayed_moves_rebuild_the_same_world() {
        for (layers, seed) in [(1, 0x5EED_0048), (2, 0x5EED_0248)] {
            let mut rng = Lcg(seed);
            let mut tally = Tally::default();
            for case in 0..2000 {
                let (mut world, passed) = random_history(&mut rng, 48, layers, &mut tally, 0);
                let mut rebuilt = replay(&passed);
                assert_eq!(world.game_time(), 0);
                assert_eq!(
                    first_difference(&mut world, &mut rebuilt),
                    None,
                    "{layers} 層の履歴 {case}: {passed:?}"
                );
            }
            // 乱数が素通りしていない: 変化の空だった手・列に入った使う手・予約を持って終わる本・予約が何件も並ぶ本。
            assert!(tally.empty > 50_000, "{layers} 層: {tally:?}");
            assert!(tally.uses > 1_500, "{layers} 層: {tally:?}");
            assert!(tally.queued > 150, "{layers} 層: {tally:?}");
            assert!(tally.longest >= 3, "{layers} 層: {tally:?}");
        }
    }

    // R1 のレッドストーンブロック入り (置く手の 1/5)。編集の間にも信号を出す素子があり、予約を持って終わる本が多い。
    // 各層の初めの 150 本は、settled で読み直した世界とも比べる: 違いが出るのは、予約があるか、予約順のカウンターが 0 でない時と同じ。
    #[test]
    fn replayed_moves_rebuild_the_same_world_with_redstone_blocks() {
        for (layers, seed) in [(1, 0x5EED_0049), (2, 0x5EED_0249)] {
            let mut rng = Lcg(seed);
            let mut tally = Tally::default();
            let (mut settled, mut blocks) = (0, 0);
            for case in 0..2000 {
                let (mut world, passed) = random_history(&mut rng, 48, layers, &mut tally, 5);
                let mut rebuilt = replay(&passed);
                assert_eq!(world.game_time(), 0);
                blocks += passed
                    .iter()
                    .filter(|m| matches!(m, Move::Place(_, text) if text == "redstone_block"))
                    .count();
                if case < 150 {
                    let mut loaded = floored(SIZE);
                    for (x, z) in cells() {
                        for y in 1..=3 {
                            let pos = Pos::new(x, y, z);
                            assert!(loaded.set_state_raw(pos, world.get_state(pos)));
                        }
                    }
                    loaded.drain_changes();
                    let moved = world.scheduled_tick_count() > 0 || world.sub_tick() != 0;
                    let differs = first_difference(&mut replay(&passed), &mut loaded).is_some();
                    assert_eq!(differs, moved, "{layers} 層の履歴 {case}: {passed:?}");
                    settled += usize::from(differs);
                }
                assert_eq!(
                    first_difference(&mut world, &mut rebuilt),
                    None,
                    "{layers} 層の履歴 {case}: {passed:?}"
                );
            }
            // 素通りしていない: 通った RB を置く手・空だった手・使う手・予約を持つ本・予約の最大の件数・settled と違った本。
            assert!(blocks > 4_000, "{layers} 層: {blocks}");
            assert!(tally.empty > 40_000 && tally.uses > 1_000, "{tally:?}");
            assert!(tally.queued > 300 && tally.longest >= 3, "{tally:?}");
            assert!(settled > 15, "{layers} 層: {settled}");
        }
    }

    // R1 の試験に歯があること: 入れ直す側を壊すと割れる (アプリの 3 つの変異と同じ壊し方)。
    // 「settled で読む」は、最後の盤面の文字列を更新なしで置く (予約と予約順のカウンターを運ばない)。
    #[test]
    fn broken_replays_are_told_apart() {
        let mut rng = Lcg(0x5EED_0048);
        let mut tally = Tally::default();
        let (mut settled, mut no_use, mut with_use, mut reversed) = (0, 0, 0, 0);
        for _ in 0..300 {
            let (world, passed) = random_history(&mut rng, 48, 1, &mut tally, 0);
            // settled
            let mut loaded = floored(SIZE);
            for (x, z) in cells() {
                for y in 1..=3 {
                    let pos = Pos::new(x, y, z);
                    assert!(loaded.set_state_raw(pos, world.get_state(pos)));
                }
            }
            loaded.drain_changes();
            let had_queue = world.scheduled_tick_count() > 0;
            let differs = first_difference(&mut replay(&passed), &mut loaded).is_some();
            // 予約を持つ本は必ず割れ、持たない本は割れない (盤面は同じ。違うのは予約とカウンターだけ)。
            assert_eq!(differs, had_queue || replay(&passed).sub_tick() != 0);
            settled += usize::from(differs);
            // use を落とす
            let dropped: Vec<Move> = passed
                .iter()
                .filter(|m| !matches!(m, Move::Use(_)))
                .cloned()
                .collect();
            if dropped.len() != passed.len() {
                with_use += 1;
                let differs = first_difference(&mut replay(&passed), &mut replay(&dropped));
                no_use += usize::from(differs.is_some());
            }
            // 手の順を替える (全部逆)
            let backward: Vec<Move> = passed.iter().rev().cloned().collect();
            let differs = first_difference(&mut replay(&passed), &mut replay(&backward));
            reversed += usize::from(differs.is_some());
        }
        assert!(settled > 60, "settled {settled}");
        assert!(no_use * 10 > with_use * 7, "use {no_use} / {with_use}");
        assert!(reversed > 280, "逆順 {reversed}");
    }

    const LEVER_WEST_OF: &str = "repeater[facing=west]";

    // R2: 盤面は 1 字も違わず、予約だけが割れる。「レバーを入れてから、その東にリピーターを置く」は、置いた後のフックの
    // 1 gt・優先度 0 (V07 §4.13 の手順 4)。「リピーターを置いてから、レバーを入れる」は、近隣更新の delay × 2 = 2 gt・
    // 優先度 -1 (V07 §4.7)。点く tick が 1 と 2 に割れる。
    #[test]
    fn r2_same_board_but_the_schedule_depends_on_the_order() {
        let (lever, pos) = (Pos::new(0, 1, 0), Pos::new(1, 1, 0));
        let put_lever = [Move::Place(lever, LEVER_OFF.into()), Move::Use(lever)];
        let put_repeater = [Move::Place(pos, LEVER_WEST_OF.into())];
        let mut first = replay(&[&put_lever[..], &put_repeater[..]].concat());
        let mut second = replay(&[&put_repeater[..], &put_lever[..]].concat());
        assert_eq!(whole(&first).0, whole(&second).0);
        assert_eq!(queue(&first), [(pos, 1, TickPriority::Normal)]);
        assert_eq!(queue(&second), [(pos, 2, TickPriority::High)]);
        let on = "repeater[delay=1,facing=west,locked=false,powered=true]";
        assert!(first.tick().is_ok() && second.tick().is_ok());
        assert_eq!(
            (at(&first, pos), at(&second, pos)),
            (on.into(), repeater("west", 1))
        );
        assert!(second.tick().is_ok());
        assert_eq!(at(&second, pos), on);
    }

    /// 床置きのレバーを置いて、すぐ入れる 2 手。
    fn lever_on(pos: Pos) -> [Move; 2] {
        [Move::Place(pos, LEVER_OFF.into()), Move::Use(pos)]
    }

    // R3: 置く順で盤面が割れる 4 マス。(0,1,0) と (1,1,1) に入ったレバー・(1,1,0) にダスト・(2,1,0) にランプ。
    // 西のレバー → ダスト → ランプ → 南のレバーの順だと、ダストが東西の直線のうちにランプが点き、後でダストが角に曲がっても、
    // 指さなくなったランプは点いたまま残る (形だけの変化は形状更新で、ランプへ近隣更新が届かない。V06 §4.6・§5.3)。
    // ランプ → 南のレバー → ダスト → 西のレバーの順だと、ダストは初めから角で、ランプは消えたまま。
    // 実機の記録は 1.21.1 (dust-reshape-stale-target。V06 §5.3)。手元の 26.3 でも、この 2 つの手順で同じになった
    // (V06 §8 P3 の (2)。コミットした fixture はまだ無い)。
    // redstone-engine#45 の PR 13 の fixture (hand-order-*) とは別の 4 マス。
    #[test]
    fn r3_four_cells_whose_board_depends_on_the_order() {
        let (west, dust, lamp, south) = (
            Pos::new(0, 1, 0),
            Pos::new(1, 1, 0),
            Pos::new(2, 1, 0),
            Pos::new(1, 1, 1),
        );
        let put = |pos: Pos, text: &str| vec![Move::Place(pos, text.into())];
        let lit = [
            lever_on(west).to_vec(),
            put(dust, "redstone_wire"),
            put(lamp, "redstone_lamp"),
            lever_on(south).to_vec(),
        ]
        .concat();
        let dark = [
            put(lamp, "redstone_lamp"),
            lever_on(south).to_vec(),
            put(dust, "redstone_wire"),
            lever_on(west).to_vec(),
        ]
        .concat();
        let (mut a, mut b) = (replay(&lit), replay(&dark));
        // ダストは、どちらも南と西の角で 15。違うのはランプだけ。
        let corner = wire(false, false, true, true, 15);
        assert_eq!((at(&a, dust), at(&b, dust)), (corner.clone(), corner));
        assert_eq!(at(&a, lamp), "redstone_lamp[lit=true]");
        assert_eq!(at(&b, lamp), "redstone_lamp[lit=false]");
        // どちらも予約が無く、そのまま変わらない。
        for world in [&mut a, &mut b] {
            assert_eq!(world.sub_tick(), 0);
            let before = whole(world).0;
            (0..8).for_each(|_| assert!(world.tick().is_ok()));
            assert_eq!(whole(world).0, before);
        }
        // レバーを使うのを全部の後に回すと、この順でも消えたまま (手元の 26.3 では、置く 24 順 × 使う順 2 通りの全部が
        // 消えたまま。V06 §8 P3 の (2))。
        let late = [
            put(west, LEVER_OFF),
            put(dust, "redstone_wire"),
            put(lamp, "redstone_lamp"),
            put(south, LEVER_OFF),
            vec![Move::Use(west), Move::Use(south)],
        ]
        .concat();
        assert_eq!(at(&replay(&late), lamp), "redstone_lamp[lit=false]");
    }

    // R4: 点 (ダストを使って十字から替えた形。V06 §4.16) は、全部切れでも置く順に依る。
    // 1 層: 「置く → 使う → 隣に置く → 隣を壊す」は十字に戻り、「置く → 隣に置く → 隣を壊す → 使う」は点。
    // 2 層: 点のダスト (1,1,1) と東の石 (2,1,1) の後、「真上の石 (1,2,1) → 石の上のダスト (2,2,1)」なら点のまま、
    // 「ダスト (2,2,1) → 真上の石 (1,2,1)」なら十字 (上りの接続が一度出来て消える。V06 §4.6 の手順 3)。どれも予約は 0。
    #[test]
    fn r4_a_dot_depends_on_the_order_even_when_everything_is_off() {
        let (dot, cross) = (
            wire(false, false, false, false, 0),
            wire(true, true, true, true, 0),
        );
        let p = Pos::new(1, 1, 1);
        let put = |pos: Pos, text: &str| Move::Place(pos, text.into());
        let east = Pos::new(2, 1, 1);
        let one_layer = [
            vec![
                put(p, "redstone_wire"),
                Move::Use(p),
                put(east, "redstone_wire"),
                Move::Break(east),
            ],
            vec![
                put(p, "redstone_wire"),
                put(east, "redstone_wire"),
                Move::Break(east),
                Move::Use(p),
            ],
        ];
        let got: Vec<String> = one_layer.iter().map(|m| at(&replay(m), p)).collect();
        assert_eq!(got, [cross.clone(), dot.clone()]);

        let start = [put(p, "redstone_wire"), Move::Use(p), put(east, "stone")];
        let (above, upper) = (
            put(Pos::new(1, 2, 1), "stone"),
            put(Pos::new(2, 2, 1), "redstone_wire"),
        );
        let stone_first = [&start[..], &[above.clone(), upper.clone()]].concat();
        let dust_first = [&start[..], &[upper, above]].concat();
        let (a, b) = (replay(&stone_first), replay(&dust_first));
        assert_eq!((at(&a, p), at(&b, p)), (dot, cross));
        assert_eq!((a.sub_tick(), b.sub_tick()), (0, 0));
    }

    // R2 のレッドストーンブロック版: 盤面は同じで、予約だけが割れる。番号の合計 (予約順のカウンター) は、どちらの順でも 1
    // (余分な NC が届けば、捨てられる予約が番号を使って 2 以上になる)。4 向き。
    #[test]
    fn redstone_block_and_repeater_schedule_by_the_order() {
        let pos = Pos::new(2, 1, 2);
        for (facing, rb) in [
            ("north", Pos::new(2, 1, 1)),
            ("south", Pos::new(2, 1, 3)),
            ("west", Pos::new(1, 1, 2)),
            ("east", Pos::new(3, 1, 2)),
        ] {
            let a = Move::Place(rb, "redstone_block".into());
            let b = Move::Place(pos, format!("repeater[facing={facing}]"));
            let (mut first, mut second) = (replay(&[a.clone(), b.clone()]), replay(&[b, a]));
            assert_eq!(whole(&first).0, whole(&second).0);
            assert_eq!(queue(&first), [(pos, 1, TickPriority::Normal)]);
            assert_eq!(queue(&second), [(pos, 2, TickPriority::High)]);
            assert_eq!((first.sub_tick(), second.sub_tick()), (1, 1), "{facing}");
            let on = format!("repeater[delay=1,facing={facing},locked=false,powered=true]");
            assert!(first.tick().is_ok() && second.tick().is_ok());
            assert_eq!(
                (at(&first, pos), at(&second, pos)),
                (on.clone(), repeater(facing, 1))
            );
            assert!(second.tick().is_ok());
            assert_eq!(at(&second, pos), on);
        }
    }

    // R3 のレッドストーンブロック版: 使う手が無くても、置く順で盤面が割れる 4 マス。RB (0,1,0)・ダスト (1,1,0)・ランプ (2,1,0)・RB (1,1,1)。
    // 南の RB を最後に置く 6 順だけ、ダストが東西の線のうちに点いたランプが、点いたまま残る (形だけの変化は形状更新で、ランプへ
    // 近隣更新が届かない。V06 §4.6・§5.3)。どの順でも予約は 0 で、そのまま変わらない。手元の 26.3 でも 24 順とも同じ (コミットした正解はまだ無い)。
    #[test]
    fn r3_with_redstone_blocks_the_board_depends_on_the_order() {
        let cells = [
            (Pos::new(0, 1, 0), "redstone_block"),
            (Pos::new(1, 1, 0), "redstone_wire"),
            (Pos::new(2, 1, 0), "redstone_lamp"),
            (Pos::new(1, 1, 1), "redstone_block"),
        ];
        let corner = wire(false, false, true, true, 15);
        let mut lit = 0;
        for code in 0..256 {
            let order = [0, 2, 4, 6].map(|shift| code >> shift & 3);
            if (0..4).any(|i| !order.contains(&i)) {
                continue;
            }
            let mut world = floored(SIZE);
            for i in order {
                placed(&mut world, cells[i].0, cells[i].1);
            }
            let last = order[3] == 3;
            for _ in 0..8 {
                let lamp = format!("redstone_lamp[lit={last}]");
                assert_eq!(at(&world, cells[2].0), lamp, "{order:?}");
                assert_eq!(at(&world, cells[1].0), corner, "{order:?}");
                assert!(world.tick().is_ok());
            }
            assert_eq!(world.sub_tick(), 0, "{order:?}");
            lit += usize::from(last);
        }
        assert_eq!(lit, 6);
    }

    // 角の確認 (V06 §4.14 の手順 3 の 2) の、盤面に出る形: RB の上のダストが、RB の横に置かれたダストへ下りでつながって曲がっても、
    // 横のランプへ近隣更新が届かず、点いたまま残る (横が導体なら、真上のダストの周りへ届いて消える)。ランプを最後に置けば消えたまま。
    // 曲がる向き 8 通り。手元の 26.3 でも同じ (コミットした正解はまだ無い)。
    #[test]
    fn corner_check_around_a_redstone_block_leaves_the_lamp_lit() {
        let sides = [(0, -1), (0, 1), (-1, 0), (1, 0)];
        let mut cases = 0;
        for (dx, dz) in sides {
            for (lx, lz) in sides.into_iter().filter(|(x, z)| x * dx + z * dz == 0) {
                for lamp_last in [false, true] {
                    let mut world = floored(7);
                    placed(&mut world, Pos::new(3, 1, 3), "redstone_block");
                    placed(&mut world, Pos::new(3, 2, 3), "redstone_wire");
                    let lamp = Pos::new(3 + lx, 2, 3 + lz);
                    let dust = Pos::new(3 + dx, 1, 3 + dz);
                    if !lamp_last {
                        placed(&mut world, lamp, "redstone_lamp");
                    }
                    placed(&mut world, dust, "redstone_wire");
                    if lamp_last {
                        placed(&mut world, lamp, "redstone_lamp");
                    }
                    for _ in 0..8 {
                        let expect = format!("redstone_lamp[lit={}]", !lamp_last);
                        assert_eq!(at(&world, lamp), expect, "{dust:?} {lamp:?}");
                        assert!(world.tick().is_ok());
                    }
                    assert_eq!(world.sub_tick(), 0);
                    // 上のダストは、下りでつながって曲がっている (斜めの通知。V06 §4.7)。下のダストも、RB から 15 を受ける。
                    let bent = wire(dz != 0, dx != 0, dz != 0, dx != 0, 15);
                    assert_eq!(at(&world, Pos::new(3, 2, 3)), bent, "{dust:?}");
                    assert!(at(&world, dust).contains("power=15"), "{dust:?}");
                    cases += 1;
                }
            }
        }
        assert_eq!(cases, 16);
    }

    // 配る版の盤面で: RB のマスへは置けず、RB は隣・上・下が何でも置けて、時刻が進んでも 15 を出し、石を強く充電しない (V08 §4.3.1・§2.4)。
    // 手元の 26.3 でも、この 4 つの手順は同じ (コミットした正解はまだ無い)。
    #[test]
    fn redstone_block_is_constant_and_unconditional() {
        let rb = Pos::new(1, 1, 1);
        let p = |x, y, z| Pos::new(x, y, z);
        // 断り: RB のマスへは何も置けない。使っても何も起きない (上がダストでも)。
        let mut world = floored(5);
        placed(&mut world, rb, "redstone_block");
        placed(&mut world, p(1, 2, 1), "redstone_wire");
        for text in [
            "stone",
            "redstone_wire",
            "redstone_lamp",
            "repeater",
            "redstone_block",
        ] {
            assert_eq!(place(&mut world, rb, text), REFUSED, "{text}");
            assert_eq!(at(&world, rb), "redstone_block");
        }
        assert_eq!(
            world.input(InputSection::A, Input::Use { pos: rb }),
            REFUSED
        );
        // どこにも置ける: RB の隣と上・給電されたマス・ダストの上・リピーターの上。隣り合っても 15 のまま。
        placed(&mut world, p(2, 1, 1), "redstone_block");
        placed(&mut world, p(2, 2, 1), "redstone_block");
        placed(&mut world, p(3, 1, 3), "redstone_wire");
        placed(&mut world, p(3, 2, 3), "redstone_block");
        placed(&mut world, p(0, 1, 3), "repeater");
        placed(&mut world, p(0, 2, 3), "redstone_block");
        assert_eq!(at(&world, p(3, 1, 3)), wire(true, true, true, true, 15));
        for spot in [p(3, 1, 1), p(0, 1, 1), p(2, 1, 0), p(2, 3, 1), p(1, 1, 0)] {
            placed(&mut world, spot, "redstone_lamp");
            assert_eq!(at(&world, spot), LAMP_ON, "{spot:?}");
        }
        // 時刻が進んでも同じ: リピーターは点いたまま、後から置いたダストは 15、ランプは点いて置かれる。壊すと、12 + 2 と 12 + 4 に消える。
        let mut world = floored(5);
        placed(&mut world, rb, "redstone_block");
        placed(&mut world, p(2, 1, 1), "repeater[facing=west]");
        (0..12).for_each(|_| assert!(world.tick().is_ok()));
        placed(&mut world, p(1, 1, 2), "redstone_wire");
        placed(&mut world, p(1, 2, 1), "redstone_lamp");
        assert_eq!(at(&world, p(1, 1, 2)), wire(true, false, true, false, 15));
        assert_eq!(at(&world, p(1, 2, 1)), LAMP_ON);
        assert_eq!((world.scheduled_tick_count(), world.sub_tick()), (0, 1));
        broke(&mut world, rb);
        let due: Vec<_> = world
            .scheduled_ticks()
            .iter()
            .map(|t| (t.pos, t.trigger))
            .collect();
        assert_eq!(due, [(p(2, 1, 1), 14), (p(1, 2, 1), 16)]);
        // 石を強く充電しない: 石の先のランプ・ダスト・リピーターは受電しない。
        let mut world = floored(5);
        placed(&mut world, rb, "redstone_block");
        placed(&mut world, p(2, 1, 1), "stone");
        placed(&mut world, p(3, 1, 1), "redstone_lamp");
        placed(&mut world, p(2, 1, 2), "redstone_wire");
        placed(&mut world, p(2, 1, 0), "repeater[facing=south]");
        placed(&mut world, p(1, 2, 1), "redstone_lamp");
        placed(&mut world, p(1, 3, 1), "redstone_lamp");
        assert_eq!(
            (at(&world, p(3, 1, 1)), at(&world, p(1, 3, 1))),
            (LAMP_OFF.into(), LAMP_OFF.into())
        );
        assert_eq!(at(&world, p(2, 1, 2)), wire(true, true, true, true, 0));
        assert_eq!(world.sub_tick(), 0);
    }

    // 斜めの通知の下向き (V06 §4.7): 真上が RB のダストの横の石に、ダストを載せると、下のダストが up でつながる。4 方向。手元の 26.3 でも同じ。
    #[test]
    fn a_wire_below_a_redstone_block_is_notified_diagonally() {
        for (dx, dz) in [(0, -1), (0, 1), (-1, 0), (1, 0)] {
            let mut world = floored(7);
            placed(&mut world, Pos::new(3, 1, 3), "redstone_wire");
            placed(&mut world, Pos::new(3, 2, 3), "redstone_block");
            placed(&mut world, Pos::new(3 + dx, 1, 3 + dz), "stone");
            placed(&mut world, Pos::new(3 + dx, 2, 3 + dz), "redstone_wire");
            let side = |x, z| match (x, z) == (dx, dz) {
                true => "up",
                _ if (x, z) == (-dx, -dz) => "side",
                _ => "none",
            };
            let (e, n, s, w) = (side(1, 0), side(0, -1), side(0, 1), side(-1, 0));
            let expect = format!("redstone_wire[east={e},north={n},power=15,south={s},west={w}]");
            assert_eq!(at(&world, Pos::new(3, 1, 3)), expect);
        }
    }

    // 下の試験と同じことを、レッドストーンブロックで。4 手 (RB (1,1,1) → リピーター west (3,1,1) → ダスト (2,1,1) → リピーター north (1,1,2))。
    #[test]
    fn schedule_numbers_around_a_wire_placed_beside_a_redstone_block() {
        let moves = [
            Move::Place(Pos::new(1, 1, 1), "redstone_block".into()),
            Move::Place(Pos::new(3, 1, 1), "repeater[facing=west]".into()),
            Move::Place(Pos::new(2, 1, 1), "redstone_wire".into()),
            Move::Place(Pos::new(1, 1, 2), "repeater[facing=north]".into()),
        ];
        let world = replay(&moves);
        let ticks = world.scheduled_ticks();
        let sub = |pos: Pos| ticks.iter().find(|t| t.pos == pos).unwrap().sub;
        assert_eq!(ticks.len(), 2, "{ticks:?}");
        assert_eq!(
            sub(Pos::new(1, 1, 2)) - sub(Pos::new(3, 1, 1)),
            1,
            "{ticks:?}"
        );
        // 合計も、積んだ 2 つの分だけ。手元の 26.3 でも差 1・合計 2 (コミットした正解はまだ無い。V06 §4.14 の [要実機])。
        assert_eq!(world.sub_tick(), 2);
    }

    // 受電した所に置いたダストの、外側の近隣更新 (V06 §4.14 の落とし穴) は、盤面には出ないが、予約の番号の差に出る。
    // レバーを入れる → 東に 2 マス離してリピーター (後ろは西) → 間にダスト → レバーの南にリピーター (後ろは北)。
    // ダストは置いた瞬間に 15 になり、東のリピーターが予約を積む。南のリピーターは、置いた後のフックで積む。
    // 外側の近隣更新が余分に出ると、その間に捨てられる予約が番号を使い、2 つの番号の差が 1 でなくなる。
    #[test]
    fn schedule_numbers_around_a_wire_placed_on_power() {
        let moves = [
            lever_on(Pos::new(0, 1, 0)).to_vec(),
            vec![
                Move::Place(Pos::new(2, 1, 0), "repeater[facing=west]".into()),
                Move::Place(Pos::new(1, 1, 0), "redstone_wire".into()),
                Move::Place(Pos::new(0, 1, 1), "repeater[facing=north]".into()),
            ],
        ]
        .concat();
        let world = replay(&moves);
        let ticks = world.scheduled_ticks();
        let subs: Vec<(Pos, i64)> = ticks.iter().map(|t| (t.pos, t.sub)).collect();
        assert_eq!(subs.len(), 2, "{ticks:?}");
        let sub_of = |pos: Pos| subs.iter().find(|(p, _)| *p == pos).unwrap().1;
        assert_eq!(
            sub_of(Pos::new(0, 1, 1)) - sub_of(Pos::new(2, 1, 0)),
            1,
            "{ticks:?}"
        );
    }
}
