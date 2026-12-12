//! `rse gen` と `rse gen check` の試験 (docs/random-circuits.md)。
//!
//! G は出す物、D は決定性、C は対の比べ。
use super::check::{Pair, Tally, Verdict, check_one, compare, paired, parse_plan};
use super::*;
use crate::fixture::{Fixture, request_of};
use serde_json::{Value, json};

const SEED: u64 = 0x61;

fn st(text: &str) -> StateId {
    StateId::parse(text).unwrap_or_else(|_| panic!("状態の字: {text}"))
}

fn many(kind: Kind, n: u32) -> Vec<Circuit> {
    let (out, _, reached) = generate(kind, SEED, n);
    assert_eq!(reached, Ok(()), "{}", kind.name());
    out
}

/// 手順を世界で回し直す。各手の直前に `before(世界, 手)` を呼ぶ。
fn replay(c: &Circuit, mut before: impl FnMut(&World, u32, Move)) -> World {
    let mut world = new_world(Config::default());
    for (p, s) in &c.blocks {
        world.set_state_raw(*p, *s);
    }
    let mut t = 0;
    for (tick, mv) in &c.inputs {
        while t < *tick {
            t += 1;
            world.tick();
        }
        before(&world, *tick, *mv);
        apply(&mut world, *mv);
    }
    world
}

/// redstone-sim#460 §6 の表を、gen の関数を使わずに書いた物 (押すマス・押す面)。
fn press_by_table(state: StateId, pos: Pos) -> (Pos, Dir) {
    let face = prop(state, "face");
    let facing = prop(state, "facing");
    match (face, facing) {
        (Some("wall"), Some(f)) => {
            let d = dir_of(f).expect("facing");
            (
                Pos::new(pos.x - d.offset().0, pos.y, pos.z - d.offset().2),
                d,
            )
        }
        (Some("ceiling"), _) => (Pos::new(pos.x, pos.y + 1, pos.z), Dir::Up.opposite()),
        _ => (Pos::new(pos.x, pos.y - 1, pos.z), Dir::Up),
    }
}

// G1: 出す字の形。欄は 6 つで並びも固定・名前・tick の昇順・region の中・LF と末尾の改行 1 つ。
#[test]
fn g1_shape_of_a_plan() {
    for kind in Kind::ALL {
        for c in many(kind, 12) {
            let text = render(&c);
            assert!(text.ends_with("}\n") && !text.ends_with("\n\n") && !text.contains('\r'));
            let v: Value = serde_json::from_str(&text).expect("JSON");
            let keys: Vec<&String> = v.as_object().expect("オブジェクト").keys().collect();
            let mut sorted = ["blocks", "description", "inputs", "name", "region", "ticks"];
            sorted.sort_unstable();
            assert_eq!(keys, sorted, "{}", c.name);
            let at = |k: &str| text.find(&format!("\"{k}\"")).expect("欄");
            let order = ["name", "description", "ticks", "region", "blocks", "inputs"].map(at);
            assert!(
                order.windows(2).all(|w| w[0] < w[1]),
                "{}: 欄の並び",
                c.name
            );
            let prefix = format!("{}-61-", kind.name());
            assert!(
                c.name.starts_with(&prefix) && c.name.len() == prefix.len() + 5,
                "{}",
                c.name
            );
            let ticks: Vec<u32> = c.inputs.iter().map(|(t, _)| *t).collect();
            assert!(
                ticks.windows(2).all(|w| w[0] <= w[1]),
                "{}: tick の昇順",
                c.name
            );
            let (from, to) = (c.lay.from(), c.lay.to());
            for (_, mv) in &c.inputs {
                let (Move::Place(p, _) | Move::Use(p) | Move::Break(p)) = *mv;
                assert!(within(p, from, to), "{}: region の外の手", c.name);
            }
            // 1 行 1 ブロック・1 行 1 手
            assert_eq!(
                text.matches("\"block\": ").count(),
                c.blocks.len()
                    + c.inputs
                        .iter()
                        .filter(|(_, m)| matches!(m, Move::Place(..)))
                        .count()
            );
            assert_eq!(
                text.lines().count(),
                10 + c.blocks.len() + c.inputs.len(),
                "{}",
                c.name
            );
        }
    }
}

// G2・G8: 出した手を #460 §6 の表で写せる (押すマスが region の中で空気でない・付き方ごとの押す面が頑丈)。
// gen の関数 (press_of・allowed) を使わずに、世界を回し直して 1 手ずつ確かめる。
#[test]
fn g2_every_place_can_be_pressed_in_26_3() {
    let mut checked = 0;
    for kind in Kind::ALL {
        for c in many(kind, 40) {
            let (from, to) = (c.lay.from(), c.lay.to());
            replay(&c, |world, tick, mv| match mv {
                Move::Place(p, s) => {
                    let (on, face) = press_by_table(s, p);
                    assert!(
                        within(on, from, to),
                        "{} tick {tick}: 押すマスが region の外",
                        c.name
                    );
                    let pressed = world.get_state(on);
                    assert!(
                        !pressed.is_air(),
                        "{} tick {tick}: 押すマスが空気 ({s})",
                        c.name
                    );
                    if prop(s, "face").is_some() {
                        assert!(
                            pressed.is_face_sturdy(face, SupportType::Full),
                            "{} tick {tick}: 頑丈でない面を押すレバーかボタン ({s})",
                            c.name
                        );
                    }
                    checked += 1;
                }
                Move::Use(p) => assert!(!world.get_state(p).is_air(), "{}: 空気を使う", c.name),
                Move::Break(_) => {}
            });
        }
    }
    assert!(checked > 1000, "{checked}");
}

// G8: 出さない手は出さない (gen の判定に、出さない形を直に渡す)。
#[test]
fn g8_refuses_unpressable_moves() {
    let lay = Layout {
        ox: 0,
        oz: 0,
        w: 3,
        d: 3,
        layers: 2,
    };
    let mut world = floor_world(lay);
    let wire = Pos::new(1, 1, 1);
    world.set_state_raw(wire, st("redstone_wire"));
    let lever = |face: &str, facing: &str| st(&format!("lever[face={face},facing={facing}]"));
    // 押すマスが空気 (2 層目の真下が空気)
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(0, 2, 0), st("redstone_lamp"))
        ),
        None
    );
    // 壁の支えが空気・頑丈でない (ダスト)
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(0, 1, 0), lever("wall", "south"))
        ),
        None
    );
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(1, 1, 2), lever("wall", "south"))
        ),
        None
    );
    // 床付きの上の面が頑丈でない (ダストの上)
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(1, 2, 1), lever("floor", "north"))
        ),
        None
    );
    // 天井の上が空気
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(2, 1, 2), lever("ceiling", "north"))
        ),
        None
    );
    // region の外を押す (壁の支えが窓の外)
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(0, 1, 1), lever("wall", "east"))
        ),
        None
    );
    // 空気を使う
    assert_eq!(allowed(&world, lay, Move::Use(Pos::new(2, 1, 2))), None);
    // 出す物: 支えの無い手 (ダストの上のダスト) と、ふつうの手
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(1, 2, 1), st("redstone_wire"))
        ),
        Some(true)
    );
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(2, 1, 2), st("redstone_wire"))
        ),
        Some(false)
    );
    world.set_state_raw(Pos::new(2, 1, 1), st("stone"));
    assert_eq!(
        allowed(
            &world,
            lay,
            Move::Place(Pos::new(2, 1, 2), lever("wall", "south"))
        ),
        Some(false)
    );
}

// G3: place の block は要求 (request_of を通しても同じ字。読み直しで決まる値は既定)。
#[test]
fn g3_place_blocks_are_requests() {
    for kind in Kind::ALL {
        for c in many(kind, 40) {
            for (_, mv) in &c.inputs {
                if let Move::Place(_, s) = *mv {
                    assert_eq!(request_of(s), s, "{}: {s}", c.name);
                    for (name, value) in [
                        ("delay", "1"),
                        ("powered", "false"),
                        ("locked", "false"),
                        ("lit", "false"),
                        ("power", "0"),
                    ] {
                        if let Some(v) = prop(s, name) {
                            assert_eq!(v, value, "{}: {s}", c.name);
                        }
                    }
                }
            }
        }
    }
}

/// rest の確かめを、gen の関数を使わずに書いた物 (docs/random-circuits.md の手順のまま)。
fn settles_by_hand(blocks: &[(Pos, StateId)], from: Pos, to: Pos) -> bool {
    let mut world = new_world(Config::default());
    let mut want: BTreeMap<(i32, i32, i32), StateId> = BTreeMap::new();
    for (p, s) in blocks {
        world.set_state_raw(*p, *s);
        want.insert((p.x, p.y, p.z), *s);
    }
    let order = world.sub_tick();
    for x in from.x..=to.x {
        for y in from.y..=to.y {
            for z in from.z..=to.z {
                let s = world.get_state(Pos::new(x, y, z));
                if !s.is_air() {
                    world.neighbor_changed(Pos::new(x, y, z), s.block(), None);
                }
            }
        }
    }
    for _ in 0..8 {
        world.tick();
    }
    let same = (from.x..=to.x).all(|x| {
        (from.y..=to.y).all(|y| {
            (from.z..=to.z).all(|z| {
                world.get_state(Pos::new(x, y, z)) == *want.get(&(x, y, z)).unwrap_or(&StateId::AIR)
            })
        })
    });
    same && world.scheduled_ticks().is_empty() && world.sub_tick() == order
}

use std::collections::BTreeMap;

/// 名指しの見本: 上に RB のあるダストの向き変えで、西のランプが消えたまま残った盤面 (試作の gen の種 0x61 の
/// rest-61-0485。オラクルの settle の NC でランプが点くので、26.3 では settle 照合が合わず撮れなかった)。
fn stale_lamp_board() -> (Vec<(Pos, StateId)>, Pos, Pos) {
    let mut blocks = Vec::new();
    for z in 10..=12 {
        for x in 2..=6 {
            blocks.push((Pos::new(x, 0, z), st("stone")));
        }
    }
    for (p, s) in [
        ((4, 1, 10), "redstone_block"),
        ((2, 1, 11), "redstone_lamp[lit=false]"),
        (
            (3, 1, 11),
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]",
        ),
        (
            (4, 1, 11),
            "repeater[delay=1,facing=west,locked=false,powered=true]",
        ),
        (
            (5, 1, 11),
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]",
        ),
        (
            (2, 1, 12),
            "redstone_wire[east=side,north=side,power=0,south=side,west=side]",
        ),
        ((3, 2, 11), "redstone_block"),
    ] {
        blocks.push((Pos::new(p.0, p.1, p.2), st(s)));
    }
    (blocks, Pos::new(2, 0, 10), Pos::new(6, 2, 12))
}

// G4a: 出した rest の blocks は、settle の NC を配っても 8 tick 変わらず、予約が無く、カウンターが進まない (gen の関数を使わずに
// 確かめ直す)。名指しの見本は、どちらの確かめでも捨てられる。
#[test]
fn g4a_rest_boards_survive_the_oracle_settle() {
    // 捨てる候補 (種 0x61 では 547 番が初め) を含む本数で回す。gen が確かめを呼ばない崩れも、ここで落ちる
    let (out, tried, _) = generate(Kind::Rest, SEED, 600);
    assert!(tried as usize > out.len(), "捨てる候補を含む本数にする");
    for c in out {
        assert!(
            settles_by_hand(&c.blocks, c.lay.from(), c.lay.to()),
            "{}",
            c.name
        );
    }
    let (blocks, from, to) = stale_lamp_board();
    assert!(!settles_by_hand(&blocks, from, to));
    assert!(!settles(&blocks, from, to));
    // 組んだ世界の中では静か (NC を配らなければ変わらない)。見逃していたのはこの形
    let mut world = new_world(Config::default());
    for (p, s) in &blocks {
        world.set_state_raw(*p, *s);
    }
    assert!(wait_quiet(&mut world, from, to));
}

/// 回り続ける輪: 3 × 3 の角にダスト、辺にリピーター (時計回り)。短い信号を 1 回入れる。
fn ring() -> (World, Pos, Pos) {
    let mut world = new_world(Config::default());
    for z in 0..=2 {
        for x in -1..=2 {
            world.set_state_raw(Pos::new(x, 0, z), st("stone"));
        }
    }
    for (x, z) in [(0, 0), (2, 0), (2, 2), (0, 2)] {
        apply(
            &mut world,
            Move::Place(Pos::new(x, 1, z), st("redstone_wire")),
        );
    }
    for (x, z, f) in [
        (1, 0, "west"),
        (2, 1, "north"),
        (1, 2, "east"),
        (0, 1, "south"),
    ] {
        apply(
            &mut world,
            Move::Place(Pos::new(x, 1, z), st(&format!("repeater[facing={f}]"))),
        );
    }
    let lever = Pos::new(-1, 1, 0);
    apply(
        &mut world,
        Move::Place(lever, st("lever[face=floor,facing=north]")),
    );
    apply(&mut world, Move::Use(lever));
    world.tick();
    world.tick();
    apply(&mut world, Move::Use(lever));
    (world, Pos::new(-1, 0, 0), Pos::new(2, 1, 2))
}

// G4b: 静まるのを待つ段と確かめる段に、手で組んだ盤面を直に渡す。回り続ける輪は静まらず、settle の後に動く盤面は確かめで捨てる。
// 種の名指しは「捨てた候補の番号が欠番になり、本数は書けた数」だけに使う。
#[test]
fn g4b_waiting_and_checking_take_hand_built_boards() {
    let (mut world, from, to) = ring();
    assert!(!wait_quiet(&mut world, from, to), "輪が静まった");
    let (blocks, from, to) = stale_lamp_board();
    assert!(!settles(&blocks, from, to));
    // 欠番: 捨てた候補があれば、名前の番号が飛び、本数は書けた数 (種 0x61 では 547 番が初めて捨てられる)
    let (out, tried, reached) = generate(Kind::Rest, SEED, 560);
    assert_eq!(reached, Ok(()));
    assert_eq!(out.len(), 560);
    let indexes: Vec<u32> = out
        .iter()
        .map(|c| {
            c.name
                .rsplit('-')
                .next()
                .and_then(|n| n.parse().ok())
                .expect("番号")
        })
        .collect();
    assert!(indexes.windows(2).all(|w| w[0] < w[1]));
    assert!(!indexes.contains(&547) && indexes.contains(&546) && indexes.contains(&548));
    assert!(tried as usize > out.len());
    assert_eq!(*indexes.last().expect("1 本") + 1, tried);
    assert_eq!(
        tried as usize - out.len(),
        (0..tried).filter(|i| !indexes.contains(i)).count()
    );
}

// G5: start は全部 tick 0・live と rest は散らばる・tick は ticks − 8 まで。
#[test]
fn g5_ticks_of_inputs() {
    for kind in Kind::ALL {
        let out = many(kind, 30);
        let spread = out
            .iter()
            .filter(|c| c.inputs.iter().any(|(t, _)| *t > 0))
            .count();
        for c in &out {
            assert_eq!(c.ticks, kind.ticks());
            for (t, _) in &c.inputs {
                if kind == Kind::Start {
                    assert_eq!(*t, 0, "{}", c.name);
                }
                assert!(*t <= c.ticks - 8, "{}", c.name);
            }
        }
        if kind == Kind::Start {
            assert_eq!(spread, 0);
        } else {
            assert!(spread > 20, "{}: {spread}", kind.name());
        }
    }
}

// G6: 素子の表。名前が全部、要求の字として状態表で読める。列の決まり。
#[test]
fn g6_family_table() {
    assert_eq!(FAMILIES.iter().map(|f| f.weight).sum::<u32>(), 100);
    for f in &FAMILIES {
        for mount in [Mount::Floor, Mount::Wall, Mount::Ceiling] {
            for d in FACINGS {
                let s = request(f, mount, d);
                assert_eq!(s.block().name(), f.name);
                assert_eq!(prop(s, "face").is_some(), f.attach, "{}", f.name);
                assert_eq!(prop(s, "facing").is_some(), f.facing, "{}", f.name);
            }
        }
    }
    let names = |pick: fn(&Family) -> bool| -> Vec<&str> {
        FAMILIES
            .iter()
            .filter(|f| pick(f))
            .map(|f| f.name)
            .collect()
    };
    assert_eq!(names(|f| f.needs_floor), ["redstone_wire", "repeater"]);
    assert_eq!(names(|f| f.locks_side), ["repeater"]);
    assert_eq!(names(|f| f.lockable), ["repeater"]);
    assert_eq!(names(|f| f.attach), ["lever", "stone_button", "oak_button"]);
    for name in CEILING_BLOCKS {
        assert!(
            st(name).is_face_sturdy(Dir::Down, SupportType::Full),
            "{name}"
        );
    }
}

// G7: 決めた数百本の中に、支えの無い手・置いた瞬間に locked になるリピーター・天井付き・壁付きが、それぞれ 1 つ以上ある。
// locked と天井付きは rest に組む物なので、rest の中で 10 手以上 (組むのをやめると落ちる)。組の中身も見る: 組んだ locked は
// A に対する 2 つの向きのそれぞれで、組んだ天井付きは真上が石・ランプ・RB のそれぞれで 1 つ以上。live の探した locked も 1 つ以上。
#[test]
fn g7_mixed_moves_appear() {
    // 型ごとの (支えの無い手, locked, 天井付き, 壁付き)
    let mut counts: BTreeMap<&str, [usize; 4]> = BTreeMap::new();
    // 組んだ locked の向き (A の facing を回した向き / その逆) と、組んだ天井付きの真上の物
    let mut composed: BTreeMap<String, usize> = BTreeMap::new();
    for kind in Kind::ALL {
        let n = counts.entry(kind.name()).or_default();
        // live の探した locked は少ない (3,334 本で 29 手) ので、本数を増やす
        let how_many = if kind == Kind::Live { 600 } else { 100 };
        for c in many(kind, how_many) {
            let mut world = new_world(Config::default());
            for (p, s) in &c.blocks {
                world.set_state_raw(*p, *s);
            }
            let mut t = 0;
            for (tick, mv) in &c.inputs {
                while t < *tick {
                    t += 1;
                    world.tick();
                }
                let Move::Place(p, s) = *mv else {
                    apply(&mut world, *mv);
                    continue;
                };
                let fam = family_of(s).expect("表の素子");
                let below = world.get_state(p.offset(Dir::Down));
                if fam.needs_floor
                    && !below.is_air()
                    && !below.is_face_sturdy(Dir::Up, SupportType::Full)
                {
                    n[0] += 1;
                }
                // 置く前に、横から向いている点いたダイオード (A) を探す
                let source = FACINGS.into_iter().find(|&d| {
                    let a = world.get_state(p.offset(d));
                    family_of(a).is_some_and(|f| f.locks_side)
                        && prop(a, "facing").and_then(dir_of) == Some(d)
                });
                let above = world.get_state(p.offset(Dir::Up)).block().name();
                let was_air = world.get_state(p).is_air();
                apply(&mut world, *mv);
                let now = world.get_state(p);
                let is_composed = c.planned.contains(&(*tick, *mv));
                if was_air && fam.lockable && prop(now, "locked") == Some("true") {
                    n[1] += 1;
                    if let (true, Some(d)) = (is_composed, source) {
                        let facing = prop(now, "facing").and_then(dir_of);
                        let side = if facing == Some(rotate(d)) {
                            "回した向き"
                        } else {
                            "逆の向き"
                        };
                        *composed.entry(format!("locked {side}")).or_default() += 1;
                    }
                }
                if was_air && now.block() == s.block() {
                    match prop(s, "face") {
                        Some("ceiling") => {
                            n[2] += 1;
                            if is_composed {
                                *composed.entry(format!("天井 {above}")).or_default() += 1;
                            }
                        }
                        Some("wall") => n[3] += 1,
                        _ => {}
                    }
                }
            }
        }
    }
    let sum = |i: usize| counts.values().map(|n| n[i]).sum::<usize>();
    assert!(
        (0..4).all(|i| sum(i) > 0),
        "支えの無い手・locked・天井付き・壁付き: {counts:?}"
    );
    // 組むのをやめても、探す規則で少しは出る。組んだ分が効いていることを数で見る (今の種で locked 40 手・天井付き 20 手前後)
    assert!(
        counts["rest"][1] >= 10 && counts["rest"][2] >= 10,
        "rest に組む物: {counts:?}"
    );
    assert_eq!(
        counts["start"][1], 0,
        "start は手の間に tick が進まないので、locked は 0: {counts:?}"
    );
    assert!(counts["live"][1] > 0, "live の探した locked: {counts:?}");
    for key in [
        "locked 回した向き",
        "locked 逆の向き",
        "天井 redstone_block",
        "天井 redstone_lamp",
        "天井 stone",
    ] {
        assert!(
            composed.get(key).is_some_and(|n| *n > 0),
            "{key}: {composed:?}"
        );
    }
}

// D1: 同じ引数で 2 回出すと、バイトまで同じ。
#[test]
fn d1_same_arguments_same_bytes() {
    for kind in Kind::ALL {
        let a: Vec<String> = many(kind, 10).iter().map(render).collect();
        let b: Vec<String> = many(kind, 10).iter().map(render).collect();
        assert_eq!(a, b);
    }
}

// D2: 候補 i の中身は、本数とほかの本と出す順に依らない。
#[test]
fn d2_a_candidate_depends_on_its_own_number_only() {
    for kind in Kind::ALL {
        let ten: Vec<String> = many(kind, 10).iter().map(render).collect();
        let three: Vec<String> = many(kind, 3).iter().map(render).collect();
        assert_eq!(ten[..3], three[..]);
        // 後ろから 1 本ずつ (ほかの型を間に挟んで) 出しても同じ
        for want in ten.iter().rev() {
            let _ = candidate(Kind::Live, SEED, 7);
            let index = want
                .split('"')
                .nth(3)
                .and_then(|n| n.rsplit('-').next())
                .and_then(|n| n.parse().ok())
                .expect("番号");
            let one = candidate(kind, SEED, index).expect("書けた候補");
            assert_eq!(render(&one), *want);
        }
    }
}

// D3: SplitMix64 の初めの値が、公開の参照実装の値 (種 0) と同じ。
#[test]
fn d3_splitmix64_reference_values() {
    let mut rng = Rng::new(0);
    let got: Vec<u64> = (0..5).map(|_| rng.next_u64()).collect();
    assert_eq!(
        got,
        [
            0xe220_a839_7b1d_cdaf,
            0x6e78_9e6a_a1b9_65f4,
            0x06c4_5d18_8009_454f,
            0xf88b_b8a8_724c_81ec,
            0x1b39_896a_51a8_749b
        ]
    );
}

/// FNV-1a (64 ビット)。
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3)
    })
}

// D4: 決めた種 (3 つの型を 4 本ずつ) の字の要約が定数と同じ。役目は「乱数と書き出しの字の固定」。
// 置く・使う・形の挙動が変わる PR では変わりうる (書き直して本文に書く。予約の順の変化は拾わない)。
#[test]
fn d4_digest_of_a_fixed_seed() {
    let text: String = Kind::ALL
        .iter()
        .flat_map(|k| many(*k, 4))
        .map(|c| render(&c))
        .collect();
    assert_eq!(format!("{:016x}", fnv1a(text.as_bytes())), DIGEST);
}

const DIGEST: &str = "bfde416296944d60";

// D5: 浮動小数を使わない (generate.rs の冒頭の deny と、字の上でも f32・f64 が無い)。
#[test]
fn d5_no_floating_point() {
    // include_str! は決めたフォルダの外を読めない (tools/ip-hygiene.test.ts) ので、試験の時に読む
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/generate.rs");
    let source = std::fs::read_to_string(path).expect("generate.rs");
    assert!(source.contains("#![deny(clippy::float_arithmetic)]"));
    for word in ["f32", "f64", "as_f64"] {
        assert!(!source.contains(word), "{word}");
    }
}

// ---- 対の比べ (C) ----

/// 手順をエンジンで回して、F の形 (置けた手と、毎 tick の変化) を作る。比べる道具の試験だけに使う
/// (エンジンの値を 26.3 の正解にはしない)。`skip` の添字の手は、26.3 が断った物として落とす。
fn fixture_from_engine(plan_json: &str, skip: &[usize]) -> String {
    let v: Value = serde_json::from_str(plan_json).expect("手順");
    let plan = parse_plan(plan_json).expect("手順");
    let mut world = new_world(Config::default());
    for (p, s) in &plan.blocks {
        world.set_state_raw(*p, *s);
    }
    let shown = |w: &World| -> BTreeMap<(i32, i32, i32), String> {
        board(w, plan.from, plan.to)
            .into_iter()
            .map(|(p, s)| ((p.x, p.y, p.z), s.to_string()))
            .collect()
    };
    let mut last = shown(&world);
    let mut inputs = Vec::new();
    let mut expect = Vec::new();
    let raw = v["inputs"].as_array().expect("inputs");
    for t in 0..=plan.ticks {
        if t > 0 {
            world.tick();
        }
        for (i, (tick, marked)) in plan.inputs.iter().enumerate() {
            if *tick != t || skip.contains(&i) {
                continue;
            }
            match marked.input {
                Input::Place { pos, state } => {
                    let before = world.get_state(pos);
                    world.input(
                        InputSection::A,
                        Input::Place {
                            pos,
                            state: request_of(state),
                        },
                    );
                    let after = world.get_state(pos);
                    if after != before {
                        inputs.push(json!({"tick": t, "pos": [pos.x, pos.y, pos.z], "action": "place", "block": after.to_string()}));
                    }
                }
                _ => {
                    world.input(InputSection::A, marked.input);
                    inputs.push(raw[i].clone());
                }
            }
        }
        let now = shown(&world);
        let mut changes = Vec::new();
        for (k, s) in &now {
            if last.get(k) != Some(s) {
                changes.push(json!({"pos": [k.0, k.1, k.2], "block": s}));
            }
        }
        for k in last.keys() {
            if !now.contains_key(k) {
                changes.push(json!({"pos": [k.0, k.1, k.2], "block": "air"}));
            }
        }
        if !changes.is_empty() {
            expect.push(json!({"tick": t, "changes": changes}));
        }
        last = now;
    }
    json!({
        "name": v["name"], "description": v["description"], "mcVersion": "26.3", "ticks": v["ticks"],
        "region": v["region"], "blocks": v["blocks"], "inputs": inputs, "expect": expect
    })
    .to_string()
}

/// 断られる手を 1 つ以上持ち、置ける手も持つ live の手順。
fn sample_plan() -> String {
    for i in 0..200 {
        let c = candidate(Kind::Live, SEED, i).expect("live");
        let text = render(&c);
        let f: Value = serde_json::from_str(&fixture_from_engine(&text, &[])).expect("F");
        let placed = f["inputs"]
            .as_array()
            .expect("inputs")
            .iter()
            .filter(|x| x["action"] == "place")
            .count();
        let asked = c
            .inputs
            .iter()
            .filter(|(_, m)| matches!(m, Move::Place(..)))
            .count();
        if placed >= 3 && asked > placed && c.inputs.iter().any(|(_, m)| matches!(m, Move::Use(_)))
        {
            return text;
        }
    }
    panic!("見本の手順が無い");
}

fn verdict(plan: &str, f: &str) -> (Verdict, Vec<String>) {
    let one = check_one("x", plan, Some(f));
    (one.verdict, one.lines)
}

// C1・C2: 同じなら一致 (断られた手が F に無くても)。F の place の状態が違う・F に無い手をエンジンが置く・盤面が 1 マス違う。
#[test]
fn c1_c2_pairs_and_the_three_kinds_of_difference() {
    let plan = sample_plan();
    let f = fixture_from_engine(&plan, &[]);
    assert_eq!(
        verdict(&plan, &f).0,
        Verdict::Same,
        "{:?}",
        verdict(&plan, &f).1
    );
    // F の place の状態を 1 つ替える (記録と違う place と、盤面と、置けた手の並び)
    let mut v: Value = serde_json::from_str(&f).expect("F");
    let place = v["inputs"]
        .as_array_mut()
        .expect("inputs")
        .iter_mut()
        .find(|x| {
            x["action"] == "place" && x["block"].as_str().is_some_and(|b| b.contains("=false"))
        })
        .expect("偽のプロパティを持つ place");
    // 名前は同じで、値だけが違う (名前が違えば「対でない」になる。C7)
    let text = place["block"]
        .as_str()
        .expect("block")
        .replacen("=false", "=true", 1);
    place["block"] = json!(text);
    assert_eq!(
        verdict(&plan, &v.to_string()).0,
        Verdict::Differs { a: true, b: true }
    );
    // 26.3 が断った手をエンジンが置く: F はその手を落として作る ((ア) は一致・(イ) だけが割れる)
    let parsed = parse_plan(&plan).expect("手順");
    let places = |text: &str| -> usize {
        let v: Value = serde_json::from_str(text).expect("F");
        v["inputs"]
            .as_array()
            .expect("inputs")
            .iter()
            .filter(|x| x["action"] == "place")
            .count()
    };
    let all = places(&f);
    let accepted: Vec<usize> = (0..parsed.inputs.len())
        .filter(|i| {
            matches!(parsed.inputs[*i].1.input, Input::Place { .. })
                && places(&fixture_from_engine(&plan, &[*i])) + 1 == all
        })
        .collect();
    let refused = fixture_from_engine(&plan, &[*accepted.last().expect("置ける手")]);
    let (got, lines) = verdict(&plan, &refused);
    assert_eq!(got, Verdict::Differs { a: false, b: true }, "{lines:?}");
    assert!(
        lines.iter().any(|l| l.contains("置けた手の並びが")),
        "{lines:?}"
    );
    // 盤面が 1 マス違う (expect の最後の変化を別の状態に)
    let mut v: Value = serde_json::from_str(&f).expect("F");
    let last = v["expect"]
        .as_array_mut()
        .expect("expect")
        .last_mut()
        .expect("変化");
    last["changes"][0]["block"] = json!("redstone_block");
    let (got, lines) = verdict(&plan, &v.to_string());
    assert_eq!(got, Verdict::Differs { a: true, b: true });
    assert!(lines.iter().any(|l| l.contains("(イ) 盤面が")), "{lines:?}");
}

// C3: F が無い → 撮れなかった。読めない F → 読めない。どちらも合計で一致に入らない。
#[test]
fn c3_missing_and_unreadable() {
    let plan = sample_plan();
    assert_eq!(check_one("x", &plan, None).verdict, Verdict::NotCaptured);
    assert_eq!(
        check_one("x", &plan, Some("{")).verdict,
        Verdict::Unreadable
    );
    assert_eq!(
        check_one("x", "{\"name\": \"x\", \"expect\": []}", Some("{}")).verdict,
        Verdict::Unreadable
    );
    // F は読めるが、実行器が回す前に断る (範囲の外の break を両方に持つ) → 読めない。一致には入らない
    let mut w: Value = serde_json::from_str(&plan).expect("手順");
    w["inputs"].as_array_mut().expect("inputs").insert(
        0,
        json!({"tick": 0, "pos": [-50, 1, -50], "action": "break"}),
    );
    let outside = w.to_string();
    let f = fixture_from_engine(&outside, &[]);
    let one = check_one("x", &outside, Some(&f));
    assert_eq!(one.verdict, Verdict::Unreadable, "{:?}", one.lines);
    assert!(
        one.lines[0].contains("読めない (F を回せない)"),
        "{:?}",
        one.lines
    );
    let mut tally = Tally::default();
    tally.add(one.verdict);
    assert!(!tally.passed());
    let mut tally = Tally::default();
    tally.add(Verdict::NotCaptured);
    assert!(!tally.passed());
    // 入口: 撮れなかった本と手順の無い F があれば終了コード 1、全部が一致なら 0、フォルダが無ければ 2
    let dir = std::env::temp_dir().join(format!("rse-gen-check-{}", std::process::id()));
    let (p, f) = (dir.join("P"), dir.join("F"));
    for d in [&p, &f] {
        std::fs::create_dir_all(d).expect("フォルダ");
    }
    let name = serde_json::from_str::<Value>(&plan).expect("手順")["name"]
        .as_str()
        .expect("名前")
        .to_owned();
    std::fs::write(p.join(format!("{name}.json")), &plan).expect("書く");
    let run = |a: &std::path::Path, b: &std::path::Path| {
        format!(
            "{:?}",
            super::check::run(a.to_str().expect("道筋"), b.to_str().expect("道筋"))
        )
    };
    assert_eq!(run(&p, &f), format!("{:?}", ExitCode::FAILURE));
    std::fs::write(
        f.join(format!("{name}.json")),
        fixture_from_engine(&plan, &[]),
    )
    .expect("書く");
    assert_eq!(run(&p, &f), format!("{:?}", ExitCode::SUCCESS));
    std::fs::write(f.join("other.json"), "{}").expect("書く");
    assert_eq!(run(&p, &f), format!("{:?}", ExitCode::FAILURE));
    assert_eq!(
        run(&p, &dir.join("none")),
        format!("{:?}", ExitCode::from(2))
    );
    let _ = std::fs::remove_dir_all(&dir);
}

// C4: (ア) が合わない時は、報告の全文が `rse fixture` の報告と同じ字で出る。
#[test]
fn c4_differing_a_prints_the_whole_report() {
    let plan = sample_plan();
    let mut v: Value = serde_json::from_str(&fixture_from_engine(&plan, &[])).expect("F");
    let last = v["expect"]
        .as_array_mut()
        .expect("expect")
        .last_mut()
        .expect("変化");
    last["changes"][0]["block"] = json!("redstone_block");
    let f = v.to_string();
    let report = Fixture::parse(&f)
        .and_then(|x| x.run())
        .expect("回る")
        .to_string();
    let (_, lines) = verdict(&plan, &f);
    assert_eq!(lines[1], report);
    assert!(lines[0].ends_with("合わない (ア)・(イ)"));
}

// C5: 合計の行の数え方。
#[test]
fn c5_tally() {
    let mut t = Tally::default();
    for v in [
        Verdict::Same,
        Verdict::Same,
        Verdict::Differs { a: true, b: false },
        Verdict::Differs { a: false, b: true },
        Verdict::Differs { a: true, b: true },
        Verdict::NotCaptured,
        Verdict::Unreadable,
        Verdict::NotPaired,
    ] {
        t.add(v);
    }
    t.orphans = 2;
    assert_eq!(
        t.to_string(),
        "合計: 8 本・一致 2・合わない 3 ((ア) だけ 1・(イ) だけ 1・両方 1)・撮れなかった 1・読めない 1・対でない 1・手順の無い F 2"
    );
    assert!(!t.passed());
    // (押したマスの素子 × 付き方) の 9 組は 0 でも出す
    let zeros = "壁付き (redstone_block) 0・壁付き (redstone_lamp) 0・壁付き (stone) 0・天井付き (redstone_block) 0・\
                 天井付き (redstone_lamp) 0・天井付き (stone) 0・床付き (redstone_block) 0・床付き (redstone_lamp) 0・\
                 床付き (stone) 0";
    assert_eq!(t.mix_line(), format!("混ぜた手: {zeros}"));
    t.mix.insert("支えの無い手".into(), 3);
    t.mix.insert("置いた瞬間に locked".into(), 2);
    assert_eq!(
        t.mix_line(),
        format!("混ぜた手: {zeros}・支えの無い手 3・置いた瞬間に locked 2")
    );
    let mut ok = Tally::default();
    ok.add(Verdict::Same);
    assert!(ok.passed());
    ok.orphans = 1;
    assert!(!ok.passed());
}

// C6: 初めの盤面・ticks・region・name の違いと、入力の状態コードを (イ) が出す。
#[test]
fn c6_metadata_and_status_codes() {
    let plan = sample_plan();
    let f = fixture_from_engine(&plan, &[]);
    let p = parse_plan(&plan).expect("手順");
    for (key, value) in [("name", json!("y")), ("ticks", json!(p.ticks - 1))] {
        let mut v: Value = serde_json::from_str(&f).expect("F");
        v[key] = value;
        let x = Fixture::parse(&v.to_string()).expect("F");
        let Pair { problems, .. } = compare(&p, &x);
        assert!(
            problems.iter().any(|m| m.starts_with(key)),
            "{key}: {problems:?}"
        );
    }
    let mut v: Value = serde_json::from_str(&f).expect("F");
    v["region"]["to"][0] = json!(p.to.x + 1);
    let x = Fixture::parse(&v.to_string()).expect("F");
    assert!(
        compare(&p, &x)
            .problems
            .iter()
            .any(|m| m == "region が違う")
    );
    let mut v: Value = serde_json::from_str(&f).expect("F");
    v["blocks"].as_array_mut().expect("blocks").pop();
    let x = Fixture::parse(&v.to_string()).expect("F");
    assert!(
        compare(&p, &x)
            .problems
            .iter()
            .any(|m| m == "初めの盤面が違う")
    );
    // 格子の枠 (1 辺 256 セクション) の外に置くと状態コード (SAFETY) が立つ。F はその手が無い形 (エンジンは置かない)。
    // 今の表に、行があって腕の無い素子は無いので、UNIMPLEMENTED では作れない
    let mut w: Value = serde_json::from_str(&plan).expect("手順");
    // tick 0 の初めの手にし、窓の角から x へ 5,000 マス離れた所 (枠は 4,096 マス) に置く
    let far = json!([p.from.x + 5000, 1, p.from.z]);
    w["inputs"].as_array_mut().expect("inputs").insert(
        0,
        json!({"tick": 0, "pos": far, "action": "place", "block": "stone"}),
    );
    let plan2 = w.to_string();
    let f2 = fixture_from_engine(&plan2, &[]);
    let (_, lines) = verdict(&plan2, &f2);
    assert!(
        lines.iter().any(|l| l.contains("状態コード SAFETY")),
        "{lines:?}"
    );
}

// C7: 対でない (F の use・break の並びが違う・F の place が手順に無い)。
#[test]
fn c7_not_a_pair() {
    let plan = sample_plan();
    let f = fixture_from_engine(&plan, &[]);
    let mut v: Value = serde_json::from_str(&f).expect("F");
    let inputs = v["inputs"].as_array_mut().expect("inputs");
    let at = inputs
        .iter()
        .position(|x| x["action"] == "use")
        .expect("use");
    inputs.remove(at);
    assert_eq!(verdict(&plan, &v.to_string()).0, Verdict::NotPaired);
    let mut v: Value = serde_json::from_str(&f).expect("F");
    let place = v["inputs"]
        .as_array_mut()
        .expect("inputs")
        .iter_mut()
        .find(|x| x["action"] == "place")
        .expect("place");
    place["pos"][1] = json!(place["pos"][1].as_i64().expect("y") + 1);
    let x = Fixture::parse(&v.to_string());
    if let Ok(x) = x {
        assert!(paired(&parse_plan(&plan).expect("手順"), &x).is_err());
    }
    // break の並びが違う (F から break を 1 つ落とす)
    let mut v: Value = serde_json::from_str(&f).expect("F");
    let inputs = v["inputs"].as_array_mut().expect("inputs");
    if let Some(at) = inputs.iter().position(|x| x["action"] == "break") {
        inputs.remove(at);
        assert_eq!(verdict(&plan, &v.to_string()).0, Verdict::NotPaired);
    }
    // place の順の入れ替え (どちらも手順に含まれるが、部分列でない)。全部 tick 0 の start の手順で
    let start = (0..50)
        .filter_map(|i| candidate(Kind::Start, SEED, i))
        .map(|c| render(&c))
        .find(|text| {
            let f: Value = serde_json::from_str(&fixture_from_engine(text, &[])).expect("F");
            let places: Vec<&Value> = f["inputs"]
                .as_array()
                .expect("inputs")
                .iter()
                .filter(|x| x["action"] == "place")
                .collect();
            places.len() >= 2 && places[0]["block"] != places[1]["block"]
        })
        .expect("place が 2 つある start");
    let mut v: Value = serde_json::from_str(&fixture_from_engine(&start, &[])).expect("F");
    let inputs = v["inputs"].as_array_mut().expect("inputs");
    let places: Vec<usize> = (0..inputs.len())
        .filter(|i| inputs[*i]["action"] == "place")
        .take(2)
        .collect();
    inputs.swap(places[0], places[1]);
    assert_eq!(verdict(&start, &v.to_string()).0, Verdict::NotPaired);
}

// C8: 混ぜた手の数え方。支えの無い手は手順の手、locked は F の側、床・壁・天井付きは押したマスの素子ごと。一致の行の tick の数。
#[test]
fn c8_mixed_moves_are_counted() {
    let mut blocks = Vec::new();
    for z in 0..=4 {
        for x in 0..=4 {
            blocks.push(json!({"pos": [x, 0, z], "block": "stone"}));
        }
    }
    let place =
        |t: u32, p: [i32; 3], b: &str| json!({"tick": t, "pos": p, "action": "place", "block": b});
    let repeater = |f: &str| format!("repeater[delay=1,facing={f},locked=false,powered=false]");
    let plan = json!({
        "name": "own-mix", "description": "混ぜた手の見本", "ticks": 8,
        "region": {"from": [0, 0, 0], "to": [4, 2, 4]}, "blocks": blocks,
        "inputs": [
            place(0, [0, 1, 0], "redstone_block"),
            place(0, [1, 1, 0], &repeater("west")),
            place(0, [4, 1, 2], "redstone_lamp[lit=false]"),
            place(0, [4, 1, 3], "lever[face=wall,facing=south,powered=false]"),
            place(0, [2, 2, 4], "redstone_block"),
            place(0, [2, 1, 4], "stone_button[face=ceiling,facing=north,powered=false]"),
            place(0, [3, 1, 0], "lever[face=floor,facing=north,powered=false]"),
            place(0, [0, 1, 4], &repeater("north")),
            place(0, [0, 2, 4], "redstone_wire[east=none,north=none,power=0,south=none,west=none]"),
            place(4, [2, 1, 0], &repeater("north")),
        ]
    })
    .to_string();
    let f = fixture_from_engine(&plan, &[]);
    let one = check_one("own-mix", &plan, Some(&f));
    assert_eq!(one.verdict, Verdict::Same, "{:?}", one.lines);
    assert!(one.lines[0].ends_with("・9 tick)"), "{:?}", one.lines);
    let want: BTreeMap<String, usize> = [
        ("支えの無い手", 1),
        ("置いた瞬間に locked", 1),
        ("壁付き (redstone_lamp)", 1),
        ("天井付き (redstone_block)", 1),
        ("床付き (stone)", 1),
    ]
    .into_iter()
    .map(|(k, n)| (k.to_owned(), n))
    .collect();
    assert_eq!(one.mix, want);
}

// 書き出しは、同じ名前のファイルが 1 つでもあれば何も書かずに終了コード 1 (元のファイルは変えない)。
#[test]
fn write_all_refuses_an_existing_name() {
    let dir = std::env::temp_dir().join(format!("rse-gen-write-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("フォルダ");
    let taken = dir.join("start-61-00001.json");
    std::fs::write(&taken, "x").expect("書く");
    let code = write_all(Kind::Start, SEED, 3, dir.to_str().expect("道筋"));
    assert_eq!(format!("{code:?}"), format!("{:?}", ExitCode::FAILURE));
    assert_eq!(std::fs::read_to_string(&taken).expect("読む"), "x");
    assert_eq!(std::fs::read_dir(&dir).expect("一覧").count(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}
