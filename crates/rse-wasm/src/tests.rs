//! 窓口の関数の全部を、native で JS と同じ呼び方 (作業領域に書いて番地を渡す) で確かめる。
//!
//! テストはスレッドごとに別の世界の表を持つ (registry.rs の thread_local)。

use super::*;
use crate::registry;
use rse_engine::rse_core::state::{BlockId, STATE_COUNT, block};
use rse_engine::rse_core::ticks::ScheduledTick;
use rse_engine::rse_core::{BlockEntity, TickPriority};
use rse_engine::{Behavior, Config, Input, InputSection, Pos, StateId, Status, World, new_world};

const A: u32 = 2;

/// `ptr` に `data` を書く (JS が作業領域に書くのと同じ)。作業領域の外なら panic (テストの誤り)。
fn poke(ptr: *mut u8, data: &[u8]) {
    assert!(
        registry::with(|r| r.scratch_mut().poke(ptr.addr(), data)),
        "作業領域の外"
    );
}

/// `ptr` の u32 を読む。作業領域の外なら panic。
fn peek_u32(ptr: *const u8) -> u32 {
    registry::with(|r| {
        let bytes = r.scratch_mut().bytes(ptr.addr(), 4).expect("作業領域の外");
        u32::from_le_bytes(bytes.try_into().unwrap())
    })
}

/// `rse_changes` が返した番地と件数を、その世界の変化の列と突き合わせてから写す。
fn peek_cells(handle: u32, ptr: *const CellRec, n: usize) -> Vec<CellRec> {
    registry::with(|r| r.changes_at(handle, ptr, n)).expect("変化の列でない番地か件数")
}

/// JS の resolve と同じ: 作業領域の先頭 4 バイトを out、その後ろを名前にする。
fn resolve(name: &str) -> Result<u32, u32> {
    let bytes = name.as_bytes();
    let base = rse_scratch(4 + bytes.len() as u32);
    assert!(!base.is_null());
    poke(base.wrapping_add(4), bytes);
    poke(base, &u32::MAX.to_le_bytes());
    let code = rse_resolve(base.wrapping_add(4), bytes.len() as u32, base.cast());
    if code == 0 {
        Ok(peek_u32(base))
    } else {
        // 失敗した時は out に書かない。
        assert_eq!(peek_u32(base), u32::MAX, "{name}");
        Err(code)
    }
}

fn id(name: &str) -> u32 {
    resolve(name).unwrap_or_else(|code| panic!("{name}: {code:#x}"))
}

fn cell(x: i32, y: i32, z: i32, name: &str) -> CellRec {
    CellRec {
        x,
        y,
        z,
        state: id(name),
    }
}

/// JS の load と同じ: 作業領域にマスの記録を書いて渡す。
fn load(handle: u32, cells: &[CellRec], mode: u32) -> u32 {
    let base = rse_scratch((cells.len() * 16) as u32);
    let bytes: Vec<u8> = cells
        .iter()
        .flat_map(|c| {
            [c.x, c.y, c.z, c.state as i32]
                .into_iter()
                .flat_map(i32::to_le_bytes)
        })
        .collect();
    poke(base, &bytes);
    rse_load(handle, base.cast(), cells.len() as u32, mode)
}

/// JS の changes と同じ: 作業領域の先頭 4 バイトに件数を受ける。
fn changes(handle: u32) -> Option<Vec<CellRec>> {
    let base = rse_scratch(4);
    let ptr = rse_changes(handle, base.cast());
    let n = peek_u32(base) as usize;
    if ptr.is_null() {
        assert_eq!(n, 0);
        None
    } else {
        Some(peek_cells(handle, ptr, n))
    }
}

/// 石の床の上に、レバー → ダスト 3 本 → ランプ (fixture の lever-wire-lamp と同じ盤面)。
fn circuit() -> Vec<CellRec> {
    let wire = "redstone_wire[east=side,north=none,power=0,south=none,west=side]";
    let mut out: Vec<CellRec> = (0..=4)
        .flat_map(|x| [cell(x, 0, 0, "stone"), cell(x, 0, 1, "stone")])
        .collect();
    out.push(cell(
        0,
        1,
        0,
        "lever[face=floor,facing=north,powered=false]",
    ));
    for x in 1..=3 {
        out.push(cell(x, 1, 0, wire));
    }
    out.push(cell(4, 1, 0, "redstone_lamp[lit=false]"));
    out
}

fn use_lever(handle: u32) -> u32 {
    rse_input(handle, input_kind::USE, A, 0, 1, 0, 0)
}

fn lamp_of(changes: &[CellRec]) -> Option<u32> {
    changes
        .iter()
        .find(|c| (c.x, c.y, c.z) == (4, 1, 0))
        .map(|c| c.state)
}

// 版の字面はここに書かない (上げた時に直す所を ABI_VERSION の 1 か所にする)。engine-js は読み込んだ wasm の
// rse_abi_version を自分の ABI_VERSION と比べるので、Rust と TS の版が違えば engine-js のテストが落ちる。
#[test]
fn abi_version_is_the_constant() {
    assert_eq!(rse_abi_version(), ABI_VERSION);
}

// 入力の種類の番号は境界を越えるので固定する (engine-js の INPUT_KIND と同じ値)。
#[test]
fn input_kinds_are_fixed() {
    use input_kind::*;
    assert_eq!([USE, SET_BLOCK, PLACE, BREAK], [0, 1, 2, 3]);
}

// 書き出す関数の全部の形 (引数と返り値の型) を固定する。型が違えば組めない。
// wasm の書き出しの全部 (関数の顔ぶれ・memory・global) は、engine-js のテストが組んだ wasm で見る。
#[test]
fn exports_keep_their_shapes() {
    macro_rules! shapes {
        ($($name:ident: $ty:ty),* $(,)?) => {
            [$((stringify!($name), $name as $ty as usize)),*]
        };
    }
    let all = shapes![
        rse_abi_version: extern "C" fn() -> u32,
        rse_scratch: extern "C" fn(u32) -> *mut u8,
        rse_world_new: extern "C" fn() -> u32,
        rse_world_free: extern "C" fn(u32) -> u32,
        rse_resolve: extern "C" fn(*const u8, u32, *mut u32) -> u32,
        rse_load: extern "C" fn(u32, *const CellRec, u32, u32) -> u32,
        rse_step: extern "C" fn(u32, u32) -> u32,
        rse_input: extern "C" fn(u32, u32, u32, i32, i32, i32, u32) -> u32,
        rse_changes: extern "C" fn(u32, *mut u32) -> *const CellRec,
        rse_game_time: extern "C" fn(u32) -> i64,
        rse_scheduled_ticks: extern "C" fn(u32, *mut u32) -> *const TickRec,
        rse_state_summary: extern "C" fn(u32, *mut u32) -> u32,
    ];
    assert_eq!(all.len(), 12);
    // 名前は全部 rse_ で始まり、別々の関数を指す。
    for (i, (name, at)) in all.iter().enumerate() {
        assert!(name.starts_with("rse_"), "{name}");
        assert!(all[..i].iter().all(|(_, other)| other != at), "{name}");
    }
}

// 窓口の状態コードは上の 16 ビットにあり、エンジンの状態コードと重ならない。値は境界を越えるので固定する。
#[test]
fn status_bits_are_fixed_and_disjoint() {
    let bits: Vec<u32> = status::ALL.iter().map(|(b, _)| *b).collect();
    assert_eq!(bits, (16..23).map(|n| 1u32 << n).collect::<Vec<_>>());
    let engine = Status::ALL.iter().fold(0, |acc, (s, _)| acc | s.0);
    assert!(engine <= 0xFFFF);
    for (bit, name) in status::ALL {
        assert_eq!(bit & 0xFFFF, 0, "{name}");
    }
}

#[test]
fn worlds_are_created_and_freed_by_handle() {
    let a = rse_world_new();
    let b = rse_world_new();
    assert_ne!(a, 0);
    assert_ne!(b, 0);
    assert_ne!(a, b);
    assert_eq!(rse_world_free(a), 0);
    // 2 回捨てると HANDLE。0 と、作っていない番号も HANDLE。
    assert_eq!(rse_world_free(a), status::HANDLE);
    assert_eq!(rse_world_free(0), status::HANDLE);
    assert_eq!(rse_world_free(0xFFFF), status::HANDLE);
    // 捨てた席を使い回しても、古いハンドルは新しい世界に当たらない (世代が進む)。
    let c = rse_world_new();
    assert_eq!(c & 0xFFFF, a & 0xFFFF);
    assert_ne!(c, a);
    for code in [
        rse_step(a, 1),
        use_lever(a),
        rse_input(a, input_kind::PLACE, A, 0, 1, 0, id("stone")),
        rse_input(a, input_kind::BREAK, A, 0, 1, 0, 0),
        load(a, &[], load_mode::SETTLED),
    ] {
        assert_eq!(code, status::HANDLE);
    }
    assert_eq!(changes(a), None);
    assert_eq!(scheduled(a), None);
    assert_eq!(summary(a), Err(status::HANDLE));
    // 時計はハンドルが無ければ -1 (0 と、捨てた世界と、作っていない番号)。
    for stale in [a, 0, 0xFFFF] {
        assert_eq!(rse_game_time(stale), -1);
    }
    assert_eq!(rse_step(c, 1), 0);
    assert_eq!(rse_world_free(b), 0);
    assert_eq!(rse_world_free(c), 0);
}

#[test]
fn names_resolve_to_the_same_ids_as_the_engine() {
    for s in 0..STATE_COUNT {
        let state = StateId(s as u16);
        assert_eq!(resolve(&state.to_string()), Ok(s as u32), "{state}");
    }
    // 先頭の minecraft: と、書いていないプロパティ (既定の値) は StateId::parse のとおり。
    assert_eq!(
        resolve("minecraft:redstone_lamp"),
        resolve("redstone_lamp[lit=false]")
    );
    assert_eq!(
        resolve("lever[powered=true]"),
        resolve("lever[face=wall,facing=north,powered=true]")
    );
}

#[test]
fn bad_names_say_why_and_write_nothing() {
    assert_eq!(resolve("no_such_block"), Err(status::UNKNOWN_BLOCK));
    assert_eq!(resolve(""), Err(status::UNKNOWN_BLOCK));
    assert_eq!(
        resolve("redstone_lamp[on=true]"),
        Err(status::UNKNOWN_PROPERTY)
    );
    assert_eq!(
        resolve("redstone_lamp[lit=yes]"),
        Err(status::UNKNOWN_VALUE)
    );
    assert_eq!(resolve("redstone_lamp[lit=true"), Err(status::SYNTAX));
    // UTF-8 でないバイト列は形の崩れ。
    let base = rse_scratch(8);
    poke(base.wrapping_add(4), &[0xFF, 0xFE]);
    assert_eq!(
        rse_resolve(base.wrapping_add(4), 2, base.cast()),
        status::SYNTAX
    );
}

// ポインタは作業領域の内でなければ断り、何も読み書きしない。
#[test]
fn pointers_outside_the_scratch_are_refused() {
    // 作業領域は縮まないので、同じスレッドで前に回ったテストの分まで広いことがある。端は今の大きさで決める。
    let base = rse_scratch(64);
    let size = registry::with(|r| r.scratch_len());
    poke(base, b"\0\0\0\0stone");
    let name = base.wrapping_add(4);
    let out = base.cast::<u32>();
    assert_eq!(rse_resolve(name, 5, out), 0);
    assert_eq!(peek_u32(base), id("stone"));
    // 名前が作業領域の外へはみ出す。末尾ちょうどまでは読める。
    assert_eq!(
        rse_resolve(name, (size - 4) as u32, out),
        status::UNKNOWN_BLOCK
    );
    assert_eq!(rse_resolve(name, (size - 3) as u32, out), status::ARGUMENT);
    assert_eq!(rse_resolve(name, u32::MAX, out), status::ARGUMENT);
    // 作業領域と関係の無い所。
    let elsewhere = [0u8; 8];
    assert_eq!(rse_resolve(elsewhere.as_ptr(), 1, out), status::ARGUMENT);
    assert_eq!(
        rse_resolve(name, 5, elsewhere.as_ptr().cast_mut().cast()),
        status::ARGUMENT
    );
    // out が 4 バイトに揃っていない・末尾をはみ出す。
    assert_eq!(
        rse_resolve(name, 5, base.wrapping_add(1).cast()),
        status::ARGUMENT
    );
    assert_eq!(rse_resolve(name, 5, base.wrapping_add(size - 4).cast()), 0);
    assert_eq!(
        rse_resolve(name, 5, base.wrapping_add(size).cast()),
        status::ARGUMENT
    );
    // null。
    assert_eq!(rse_resolve(core::ptr::null(), 0, out), status::ARGUMENT);
    // 読み込みの列が揃っていない・はみ出す・件数のかけ算があふれる。
    let h = rse_world_new();
    let recs = base.cast::<CellRec>();
    assert_eq!(
        rse_load(h, base.wrapping_add(2).cast(), 1, 0),
        status::ARGUMENT
    );
    assert_eq!(
        rse_load(h, recs, (size / 16 + 1) as u32, 0),
        status::ARGUMENT
    );
    assert_eq!(rse_load(h, recs, u32::MAX, 0), status::ARGUMENT);
    // changes の件数の書き先が外なら、null を返し、変化を取り出さない (捨てない)。
    assert_eq!(load(h, &[cell(0, 0, 0, "stone")], 0), 0);
    assert!(rse_changes(h, elsewhere.as_ptr().cast_mut().cast()).is_null());
    assert_eq!(changes(h).unwrap().len(), 1);
    assert_eq!(rse_world_free(h), 0);
}

// 作業領域は縮まない。広げても前の中身は残り、広げた分は 0 で埋まる。
#[test]
fn scratch_grows_and_keeps_contents() {
    let base = rse_scratch(4);
    poke(base, &7u32.to_le_bytes());
    let wider = rse_scratch(1 << 16);
    assert!(!wider.is_null());
    assert_eq!(wider.addr() % 8, 0);
    assert_eq!(peek_u32(wider), 7);
    assert_eq!(peek_u32(wider.wrapping_add((1 << 16) - 4)), 0);
    // 小さく頼んでも縮めない。番地も変わらない。
    assert_eq!(rse_scratch(0), wider);
}

#[test]
fn load_places_cells_without_updates() {
    let h = rse_world_new();
    let board = circuit();
    assert_eq!(load(h, &board, load_mode::SETTLED), 0);
    // 置いたマスは変化の列に載る (置いた順)。更新を出さないので、ほかのマスは変わらない。
    assert_eq!(changes(h).unwrap(), board);
    assert_eq!(changes(h).unwrap(), []);
    // 静かな盤面は 8 tick 空回ししても変わらない (19 §4.2 の点検)。
    assert_eq!(rse_step(h, 8), 0);
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(rse_world_free(h), 0);
}

#[test]
fn load_refuses_bad_cells_before_placing_any() {
    let h = rse_world_new();
    let stone = id("stone");
    let ok = CellRec {
        x: 0,
        y: 0,
        z: 0,
        state: stone,
    };
    let bad_state = CellRec {
        state: STATE_COUNT as u32,
        ..ok
    };
    let too_high = CellRec { y: 320, ..ok };
    assert_eq!(load(h, &[ok, bad_state], 0), status::ARGUMENT);
    assert_eq!(load(h, &[ok, too_high], 0), status::OUT_OF_WORLD);
    assert_eq!(changes(h).unwrap(), []);
    // 組み直しは席だけ。黙って「そのまま」で置かない。知らない型は ARGUMENT。
    assert_eq!(load(h, &[ok], load_mode::REBUILD), Status::UNIMPLEMENTED.0);
    assert_eq!(load(h, &[ok], 2), status::ARGUMENT);
    assert_eq!(changes(h).unwrap(), []);
    // 格子の枠 (今の格子と列を合わせて 1 辺 256 セクション) も、置く前に確かめて 1 つも書かない。
    let lamp = CellRec {
        state: id("redstone_lamp"),
        ..ok
    };
    assert_eq!(load(h, &[lamp], 0), 0);
    changes(h);
    let far = CellRec { x: 16 * 256, ..ok };
    let next = CellRec { x: 1, ..ok };
    assert_eq!(load(h, &[ok, next, ok, far], 0), status::OUT_OF_WORLD);
    assert_eq!(changes(h).unwrap(), []);
    let ok_far = CellRec { x: 16 * 255, ..ok };
    assert_eq!(load(h, &[next, ok_far], 0), 0);
    assert_eq!(changes(h).unwrap(), [next, ok_far]);
    assert_eq!(rse_world_free(h), 0);
}

// 断った読み込みは、格子の広がりも残さない。何も無い世界で通る読み込みは、断られた後でも通る。
// (置いてから戻す形では、断った読み込みが 0〜255 セクションまで格子を広げたまま残り、後の -10 が枠を超えた。)
#[test]
fn refused_load_leaves_no_grid_behind() {
    let h = rse_world_new();
    let stone = id("stone");
    let at = |x: i32| CellRec {
        x,
        y: 0,
        z: 0,
        state: stone,
    };
    assert_eq!(
        load(h, &[at(0), at(16 * 255), at(16 * 300)], 0),
        status::OUT_OF_WORLD
    );
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(load(h, &[at(-16 * 10)], 0), 0);
    assert_eq!(changes(h).unwrap(), [at(-16 * 10)]);
    // 今の格子 (-10 のセクション) と合わせて枠を超える列も、1 つも書かずに断る。
    assert_eq!(load(h, &[at(0), at(16 * 246)], 0), status::OUT_OF_WORLD);
    assert_eq!(load(h, &[at(0), at(16 * 245)], 0), 0);
    assert_eq!(rse_world_free(h), 0);
}

// 同じ席を使い回して世代が最後 (0xFFFF) まで来たら、その席は退かせる。古いハンドルはどれも当たらない。
#[test]
fn slots_retire_instead_of_wrapping_the_generation() {
    let first = rse_world_new();
    let index = first & 0xFFFF;
    let mut last = first;
    let mut count = 0;
    loop {
        assert_eq!(rse_world_free(last), 0);
        let next = rse_world_new();
        count += 1;
        if next & 0xFFFF != index {
            // 前の席は退いた。最後に捨てた世界の世代は 0xFFFF。
            assert_eq!(last >> 16, 0xFFFF);
            assert_eq!(rse_world_free(next), 0);
            break;
        }
        assert_eq!(next >> 16, (last >> 16) + 1);
        last = next;
        assert!(count <= 0x10000, "世代が一周した");
    }
    // 退いた席の古いハンドルは、どれも HANDLE を返す。世代 0 の形のハンドルも当たらない。
    for stale in [first, last, index] {
        assert_eq!(rse_step(stale, 1), status::HANDLE);
        assert_eq!(rse_world_free(stale), status::HANDLE);
    }
}

// レバーを入れるとその場でランプが点き、戻すと 4gt 後に消える (V11 §4.1)。
#[test]
fn step_input_and_changes_follow_the_engine() {
    let h = rse_world_new();
    assert_eq!(load(h, &circuit(), 0), 0);
    changes(h);
    assert_eq!(rse_step(h, 2), 0);
    assert_eq!(use_lever(h), 0);
    let on = changes(h).unwrap();
    assert_eq!(on.len(), 5);
    assert_eq!(lamp_of(&on), Some(id("redstone_lamp[lit=true]")));
    assert_eq!(use_lever(h), 0);
    let off = changes(h).unwrap();
    assert_eq!(lamp_of(&off), None);
    assert_eq!(rse_step(h, 3), 0);
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(rse_step(h, 1), 0);
    assert_eq!(
        changes(h).unwrap(),
        [cell(4, 1, 0, "redstone_lamp[lit=false]")]
    );
    // 0 tick は何もしない。
    assert_eq!(rse_step(h, 0), 0);
    assert_eq!(rse_world_free(h), 0);
}

// 窓口を通した結果は、rse-engine を直に呼んだ結果と、tick ごとの変化の列まで同じになる。
#[test]
fn abi_matches_the_engine_tick_by_tick() {
    let h = rse_world_new();
    let mut direct = new_world(Config::default());
    let board = circuit();
    assert_eq!(load(h, &board, 0), 0);
    for c in &board {
        assert!(direct.set_state_raw(Pos::new(c.x, c.y, c.z), StateId(c.state as u16)));
    }
    let drain = |w: &mut rse_engine::World| -> Vec<CellRec> {
        w.drain_changes()
            .iter()
            .map(|c| CellRec {
                x: c.pos.x,
                y: c.pos.y,
                z: c.pos.z,
                state: c.state.0 as u32,
            })
            .collect()
    };
    assert_eq!(changes(h).unwrap(), drain(&mut direct));
    for t in 1..=18 {
        assert_eq!(rse_step(h, 1), direct.tick().0);
        if t == 2 || t == 10 {
            let lever = Input::Use {
                pos: Pos::new(0, 1, 0),
            };
            assert_eq!(use_lever(h), direct.input(InputSection::A, lever).status.0);
        }
        assert_eq!(changes(h).unwrap(), drain(&mut direct), "tick {t}");
    }
    assert_eq!(rse_world_free(h), 0);
}

#[test]
fn worlds_are_independent() {
    let (a, b) = (rse_world_new(), rse_world_new());
    assert_eq!(load(a, &circuit(), 0), 0);
    assert_eq!(load(b, &circuit(), 0), 0);
    changes(a);
    changes(b);
    assert_eq!(use_lever(a), 0);
    assert_eq!(changes(a).unwrap().len(), 5);
    assert_eq!(changes(b).unwrap(), []);
    // a を捨てても b は動く。
    assert_eq!(rse_world_free(a), 0);
    assert_eq!(use_lever(b), 0);
    assert_eq!(
        lamp_of(&changes(b).unwrap()),
        Some(id("redstone_lamp[lit=true]"))
    );
    assert_eq!(rse_world_free(b), 0);
}

#[test]
fn input_arguments_are_checked() {
    let h = rse_world_new();
    assert_eq!(load(h, &circuit(), 0), 0);
    changes(h);
    // 区間の番号は 0〜3 だけ。知らない種類も断る。使う入力の arg は 0 でなければ断る。
    assert_eq!(
        rse_input(h, input_kind::USE, 4, 0, 1, 0, 0),
        status::ARGUMENT
    );
    assert_eq!(rse_input(h, 9, A, 0, 1, 0, 0), status::ARGUMENT);
    assert_eq!(
        rse_input(h, input_kind::USE, A, 0, 1, 0, 1),
        status::ARGUMENT
    );
    assert_eq!(changes(h).unwrap(), []);
    // どの区間でも、使う入力はその場で連鎖を回し切る (区間の印は順を変えない)。
    // 4 回入れるとレバーとダストは元に戻り、ランプだけが点いたまま残る (消灯は 4gt 後。V11 §4.1)。
    for section in 0..4 {
        assert_eq!(rse_input(h, input_kind::USE, section, 0, 1, 0, 0), 0);
    }
    assert_eq!(
        changes(h).unwrap(),
        [cell(4, 1, 0, "redstone_lamp[lit=true]")]
    );
    // setblock は席だけ。黙って捨てずに UNIMPLEMENTED を返す。StateId が表の外・strict が 0/1 でなければ ARGUMENT。
    let stone = id("stone");
    assert_eq!(
        rse_input(h, input_kind::SET_BLOCK, 1, 5, 1, 0, stone | 1 << 16),
        Status::UNIMPLEMENTED.0
    );
    assert_eq!(
        rse_input(h, input_kind::SET_BLOCK, 1, 5, 1, 0, STATE_COUNT as u32),
        status::ARGUMENT
    );
    assert_eq!(
        rse_input(h, input_kind::SET_BLOCK, 1, 5, 1, 0, stone | 2 << 16),
        status::ARGUMENT
    );
    assert_eq!(changes(h).unwrap(), []);
    // 何もしない所を使っても、状態コードは立たない。
    assert_eq!(rse_input(h, input_kind::USE, A, 0, 0, 0, 0), 0);
    assert_eq!(rse_world_free(h), 0);
}

// ---- 置く・壊す (input_kind の 2 と 3) と時計 (rse_game_time)。版 2 で足した ----

const WIRE_CROSS: &str = "redstone_wire[east=side,north=side,power=0,south=side,west=side]";
const WIRE_LINE_X: &str = "redstone_wire[east=side,north=none,power=0,south=none,west=side]";

fn place(handle: u32, x: i32, y: i32, z: i32, name: &str) -> u32 {
    rse_input(handle, input_kind::PLACE, A, x, y, z, id(name))
}

fn break_at(handle: u32, x: i32, y: i32, z: i32) -> u32 {
    rse_input(handle, input_kind::BREAK, A, x, y, z, 0)
}

/// 石の床 (y=0) の x 0〜4・z 0〜2。
fn floor() -> Vec<CellRec> {
    (0..=4)
        .flat_map(|x| (0..=2).map(move |z| cell(x, 0, z, "stone")))
        .collect()
}

/// 変化の列を、座標の順に並べた (座標, 名前) にする。
fn named(changes: &[CellRec]) -> Vec<((i32, i32, i32), String)> {
    let mut out: Vec<_> = changes
        .iter()
        .map(|c| ((c.x, c.y, c.z), StateId(c.state as u16).to_string()))
        .collect();
    out.sort();
    out
}

// 置く・壊すは rse-core の入力そのもの。ダストの形は置いた時の規則と形状更新が決める (V06 §4.3・§4.4)。
// 置けない所 (置き換えられない・支えが無い) と空気を壊す、は何もせずに 0 を返す。
#[test]
fn place_and_break_go_through_the_engine() {
    let h = rse_world_new();
    assert_eq!(load(h, &floor(), 0), 0);
    changes(h);
    // 孤立したダストは十字で置かれる。要求のプロパティ (既定の状態) は読まない。
    assert_eq!(place(h, 1, 1, 1, "redstone_wire"), 0);
    assert_eq!(
        named(&changes(h).unwrap()),
        [((1, 1, 1), WIRE_CROSS.to_string())]
    );
    // 隣に置くと、どちらも東西の直線になる。
    assert_eq!(place(h, 2, 1, 1, WIRE_CROSS), 0);
    assert_eq!(
        named(&changes(h).unwrap()),
        [
            ((1, 1, 1), WIRE_LINE_X.to_string()),
            ((2, 1, 1), WIRE_LINE_X.to_string())
        ]
    );
    // 壊すと空気になり、残ったダストは十字に戻る。
    assert_eq!(break_at(h, 2, 1, 1), 0);
    assert_eq!(
        named(&changes(h).unwrap()),
        [
            ((1, 1, 1), WIRE_CROSS.to_string()),
            ((2, 1, 1), "air".to_string())
        ]
    );
    // 置き換えられない所 (石・ダスト)・支えの無い所 (下が空気)・空気を壊す、は何もしない。
    assert_eq!(place(h, 0, 0, 0, "redstone_lamp"), 0);
    assert_eq!(place(h, 1, 1, 1, "stone"), 0);
    assert_eq!(place(h, 1, 3, 1, "redstone_wire"), 0);
    assert_eq!(place(h, 1, 3, 1, "lever[face=floor,facing=east]"), 0);
    assert_eq!(break_at(h, 3, 1, 1), 0);
    assert_eq!(changes(h).unwrap(), []);
    // 支えのある所なら、石もランプもレバーも置ける。レバーは、入った状態を要求しても切れて置かれる (V09 §4.1)。
    assert_eq!(
        place(h, 3, 1, 1, "lever[face=floor,facing=east,powered=true]"),
        0
    );
    assert_eq!(place(h, 4, 1, 1, "redstone_lamp"), 0);
    assert_eq!(place(h, 1, 5, 1, "stone"), 0);
    assert_eq!(
        named(&changes(h).unwrap()),
        [
            ((1, 5, 1), "stone".to_string()),
            (
                (3, 1, 1),
                "lever[face=floor,facing=east,powered=false]".to_string()
            ),
            ((4, 1, 1), "redstone_lamp[lit=false]".to_string()),
        ]
    );
    // 入力では時計が進まない。
    assert_eq!(rse_game_time(h), 0);
    assert_eq!(rse_world_free(h), 0);
}

// 置く・壊すの arg は、読まない所が 0 でなければ断り、何もしない。
#[test]
fn place_and_break_arguments_are_checked() {
    let h = rse_world_new();
    assert_eq!(load(h, &floor(), 0), 0);
    changes(h);
    let stone = id("stone");
    let place_arg = |arg: u32| rse_input(h, input_kind::PLACE, A, 1, 1, 1, arg);
    // 表の外の StateId・空気・上の 16 ビット。
    for arg in [
        STATE_COUNT as u32,
        0xFFFF,
        0,
        stone | 1 << 16,
        stone | 1 << 31,
        u32::MAX,
    ] {
        assert_eq!(place_arg(arg), status::ARGUMENT, "{arg:#x}");
    }
    // 壊すの arg は 0 だけ (石の床を壊そうとしても、断れば石は残る)。
    for arg in [1, stone, 1 << 16] {
        assert_eq!(
            rse_input(h, input_kind::BREAK, A, 0, 0, 0, arg),
            status::ARGUMENT,
            "{arg:#x}"
        );
    }
    // 区間の番号と種類の番号も断る (種類は 0〜3 だけ)。
    assert_eq!(
        rse_input(h, input_kind::PLACE, 4, 1, 1, 1, stone),
        status::ARGUMENT
    );
    assert_eq!(rse_input(h, 4, A, 1, 1, 1, stone), status::ARGUMENT);
    assert_eq!(rse_input(h, 4, A, 0, 0, 0, 0), status::ARGUMENT);
    assert_eq!(changes(h).unwrap(), []);
    // どの区間でも通る (区間の印は順を変えない)。
    for section in 0..4 {
        assert_eq!(
            rse_input(h, input_kind::PLACE, section, section as i32, 1, 1, stone),
            0
        );
    }
    assert_eq!(changes(h).unwrap().len(), 4);
    assert_eq!(rse_world_free(h), 0);
}

// 置く前に rse_load と同じ確かめ (can_set_all_raw) で、高さの外と格子の枠の外を断る (PR #16 の承認の 2)。
// rse-core を直に呼ぶと、格子の枠の外は書き込みまで進んで SAFETY になる。高さの外は、規則のある種類なら
// 置いた時の状態と支えの口を呼んでから書き込みが断るので 0 になる (規則の無い種類 (族を外した組み立ての素子) なら、
// 置いた時の状態の口の答えで UNIMPLEMENTED を立てて戻る。今の表に、行があって腕の無い種類は無い。この道は rse-core の
// input.rs の試験が、試験用の Rules で見る)。
// 窓口は OUT_OF_WORLD を返し、SAFETY を立てず、世界も格子も変えない。壊すは範囲を確かめず、同じ所でも 0。
#[test]
fn place_outside_the_world_is_refused_before_the_engine() {
    let h = rse_world_new();
    // 格子は (0, 0, 0) のセクションだけ。
    assert_eq!(load(h, &[cell(0, 0, 0, "stone")], 0), 0);
    changes(h);
    let mut direct = new_world(Config::default());
    assert!(direct.set_state_raw(Pos::new(0, 0, 0), StateId(id("stone") as u16)));
    let outside = [
        (0, 320, 0),
        (0, -65, 0),
        (0, i32::MAX, 0),
        (16 * 256, 1, 0),
        (0, 1, -16 * 256),
        (i32::MIN, 1, i32::MIN),
    ];
    for (x, y, z) in outside {
        for name in ["stone", "redstone_lamp"] {
            assert_eq!(place(h, x, y, z, name), status::OUT_OF_WORLD, "{x} {y} {z}");
        }
        assert_eq!(break_at(h, x, y, z), 0, "{x} {y} {z}");
        // 直に呼んだ時: 高さの外は 0、格子の枠の外は SAFETY。
        let state = StateId(id("stone") as u16);
        let pos = Pos::new(x, y, z);
        let raw = direct.input(InputSection::A, Input::Place { pos, state });
        assert!(!raw.accepted);
        let in_height = (-64..320).contains(&y);
        let expect = if in_height {
            Status::SAFETY
        } else {
            Status::OK
        };
        assert_eq!(raw.status, expect, "{x} {y} {z}");
    }
    assert_eq!(changes(h).unwrap(), []);
    // 断った置く入力は、状態コードを後に残さない。
    assert_eq!(rse_step(h, 1), 0);
    assert_eq!(changes(h).unwrap(), []);
    // 格子も広げていない: 枠の端 (255 セクション先) には置け、そこと合わせて枠を超える所は断る。
    assert_eq!(place(h, 16 * 255, 0, 0, "stone"), 0);
    assert_eq!(place(h, -1, 0, 0, "stone"), status::OUT_OF_WORLD);
    assert_eq!(changes(h).unwrap(), [cell(16 * 255, 0, 0, "stone")]);
    assert_eq!(rse_world_free(h), 0);
}

// 時計は L5 のゲーム時刻 (V01 §2.3・§4.4)。作った直後は 0、読み込みと入力では進まず、step(n) で n 進む。
// 世界ごとに別。ハンドルが無ければ -1。作業領域を書かず、広げない。
//
// B2 の時計 (Level::clock。V01 §2.2 の表) は、このエンジンでは L5 といつも同じ数だけ進む。これはメモの性質ではなく、
// このエンジンの B2 が、ゲームルール advance_time・時計の paused・rate (V01 §4.4) と、時計を書き換える入力
// (/time set・L3 の睡眠) を持たないからである。凍結中は B2 も L5 も止まるので、凍結では分かれない。
// だから今は、取り違えても窓口からは見分けられない。上の物が入ったら、ここで 2 つを比べる。
#[test]
fn game_time_counts_ticks_only() {
    let (a, b) = (rse_world_new(), rse_world_new());
    assert_eq!((rse_game_time(a), rse_game_time(b)), (0, 0));
    assert_eq!(load(a, &circuit(), 0), 0);
    assert_eq!(rse_game_time(a), 0);
    assert_eq!(use_lever(a), 0);
    assert_eq!(place(a, 2, 1, 1, "redstone_wire"), 0);
    assert_eq!(break_at(a, 2, 1, 1), 0);
    assert_eq!(rse_game_time(a), 0);
    assert_eq!(rse_step(a, 3), 0);
    assert_eq!(rse_game_time(a), 3);
    assert_eq!(rse_step(a, 0), 0);
    assert_eq!(rse_game_time(a), 3);
    assert_eq!(rse_step(a, 5), 0);
    assert_eq!(rse_game_time(a), 8);
    // 世界ごとに別。
    assert_eq!(rse_game_time(b), 0);
    assert_eq!(rse_step(b, 1), 0);
    assert_eq!((rse_game_time(a), rse_game_time(b)), (8, 1));
    // 作業領域を書かず、広げない (結果は値で返す)。
    let base = rse_scratch(16);
    let size = registry::with(|r| r.scratch_len());
    poke(base, &[0xAB; 16]);
    assert_eq!(rse_game_time(a), 8);
    assert_eq!(rse_game_time(0), -1);
    assert_eq!(registry::with(|r| r.scratch_len()), size);
    assert_eq!(
        registry::with(|r| r.scratch_mut().bytes(base.addr(), 16).map(<[u8]>::to_vec)),
        Some(vec![0xAB; 16])
    );
    // 捨てると -1。残った世界は進み続ける。
    assert_eq!(rse_world_free(a), 0);
    assert_eq!(rse_game_time(a), -1);
    assert_eq!(rse_step(b, 2), 0);
    assert_eq!(rse_game_time(b), 3);
    assert_eq!(rse_world_free(b), 0);
    assert_eq!(rse_game_time(b), -1);
}

// ---- 読むだけの口 2 つ (予約の一覧・状態の要約)。版 3 で足した ----

/// `rse_scheduled_ticks` が返した番地と件数を、その世界の予約の列と突き合わせてから写す。
fn peek_ticks(handle: u32, ptr: *const TickRec, n: usize) -> Vec<TickRec> {
    registry::with(|r| r.ticks_at(handle, ptr, n)).expect("予約の列でない番地か件数")
}

/// 2 つの 32 ビットを 64 ビットに戻す。
fn join(lo: u32, hi: i32) -> i64 {
    ((hi as i64) << 32) | lo as i64
}

/// JS の scheduledTicks と同じ: 作業領域の先頭 12 バイトに、件数と、予約順のカウンターの下と上を受ける。
fn scheduled(handle: u32) -> Option<(Vec<TickRec>, i64)> {
    let base = rse_scratch(12);
    poke(base, &[0xAB; 12]);
    let ptr = rse_scheduled_ticks(handle, base.cast());
    let [n, lo, hi] = [0, 4, 8].map(|at| peek_u32(base.wrapping_add(at)));
    if ptr.is_null() {
        assert_eq!([n, lo, hi], [0; 3]);
        return None;
    }
    Some((peek_ticks(handle, ptr, n as usize), join(lo, hi as i32)))
}

/// JS の stateSummary と同じ: 作業領域の先頭 8 バイトに、値の下と上を受ける。
fn summary(handle: u32) -> Result<u64, u32> {
    let base = rse_scratch(8);
    poke(base, &[0xAB; 8]);
    let code = rse_state_summary(handle, base.cast());
    let [lo, hi] = [0, 4].map(|at| peek_u32(base.wrapping_add(at)));
    if code != 0 {
        // 失敗した時は out に書かない。
        assert_eq!([lo, hi], [0xABAB_ABAB; 2]);
        return Err(code);
    }
    Ok(join(lo, hi as i32) as u64)
}

/// 予約 1 件: 位置・種類 (既定の StateId)・発火 tick・優先度・予約順。
type Row = ([i32; 3], u32, i64, i32, i64);

fn row(r: &TickRec) -> Row {
    (
        [r.x, r.y, r.z],
        r.block,
        join(r.trigger_lo, r.trigger_hi),
        r.priority,
        join(r.order_lo, r.order_hi),
    )
}

/// rse-core の予約から作った、[`row`] と同じ形の物。
fn row_of(t: &ScheduledTick<BlockId>) -> Row {
    (
        [t.pos.x, t.pos.y, t.pos.z],
        t.kind.default_state().0 as u32,
        t.trigger,
        t.priority as i8 as i32,
        t.sub,
    )
}

/// 世界を直に触る (窓口から起こせない予約・ブロックイベント・状態コードを作る)。
fn with_world<T>(handle: u32, f: impl FnOnce(&mut World) -> T) -> T {
    registry::with(|r| f(r.world_mut(handle).expect("世界が無い")))
}

/// ランプの予約を 1 件積む。入ったかを返す。
fn schedule_lamp(handle: u32, x: i32, delay: i32) -> bool {
    let (pos, lamp) = (Pos::new(x, 0, 0), block::REDSTONE_LAMP);
    with_world(handle, |w| {
        w.schedule_tick(pos, lamp, delay, TickPriority::Normal)
    })
}

// 64 ビットの 2 つは、下 (符号なし) と上 (符号つき) に割る。符号・32 ビットの境目・64 ビットの端で値が戻る。
#[test]
fn tick_record_splits_into_words() {
    for value in [
        0,
        1,
        -1,
        0xFFFF_FFFF,
        1 << 32,
        -(1 << 32),
        (5 << 32) | 7,
        i64::MAX,
        i64::MIN,
    ] {
        for (trigger, sub) in [(value, 3), (3, value)] {
            let tick = ScheduledTick {
                kind: block::REPEATER,
                pos: Pos::new(-1, 2, -3),
                trigger,
                priority: TickPriority::ExtremelyHigh,
                sub,
            };
            let repeater = block::REPEATER.default_state().0 as u32;
            let rec = TickRec::of(&tick);
            assert_eq!(row(&rec), ([-1, 2, -3], repeater, trigger, -3, sub));
            assert_eq!(rec.trigger_hi, (trigger >> 32) as i32);
            assert_eq!(rec.order_hi, (sub >> 32) as i32);
        }
    }
}

// 予約順のカウンターの上の桁は、窓口からは作れない (2^32 回積まないと立たない) ので、頭の 3 語を作る所を直に見る。
#[test]
fn tick_head_splits_the_counter_into_words() {
    for next in [0, 1, 0xFFFF_FFFF, 1 << 32, (5 << 32) | 7, i64::MAX, -1] {
        for count in [0, 3, 0x1_0000, 0xFFFF_FFFF] {
            let [n, lo, hi] = registry::ticks_head(count, next);
            assert_eq!((n as usize, join(lo, hi as i32)), (count, next));
        }
    }
}

// 一覧は入れ物にある予約の全部で、発火 tick → 優先度 → 予約順に並ぶ (V02 §2.4)。予約が持つ物をそのまま返す:
// 種類は今の盤面から引かず、発火 tick は残り遅延にしない。期限切れ (発火 tick ≦ 時刻。V02 §5.4) も落とさない。
#[test]
fn scheduled_ticks_list_the_queue_in_key_order() {
    let h = rse_world_new();
    assert_eq!(scheduled(h), Some((vec![], 0)));
    let (lamp, repeater) = (block::REDSTONE_LAMP, block::REPEATER);
    let id = |b: BlockId| b.default_state().0 as u32;
    // 位置のマスは空気のまま。チャンクは 3 つ。
    let at = |x: i32| Pos::new(x, -x - 7, 2 * x);
    for (x, kind, delay, p) in [
        (1, lamp, 4, -1),
        (-20, repeater, 2, 3),
        (40, lamp, 2, -3),
        (3, lamp, 4, -3),
        (4, lamp, -5, 0),
    ] {
        let p = TickPriority::by_value(p);
        assert!(with_world(h, |w| w.schedule_tick(at(x), kind, delay, p)));
    }
    // 重複は捨てられ、番号だけ進む (V02 §3.6・§4.2)。
    let again = |w: &mut World| w.schedule_tick(at(1), lamp, 9, TickPriority::Normal);
    assert!(!with_world(h, again));
    let want: Vec<Row> = [
        (4, lamp, -5, 0, 4),
        (40, lamp, 2, -3, 2),
        (-20, repeater, 2, 3, 1),
        (3, lamp, 4, -3, 3),
        (1, lamp, 4, -1, 0),
    ]
    .map(|(x, kind, trigger, p, sub)| ([x, -x - 7, 2 * x], id(kind), trigger, p, sub))
    .into();
    let rows = |list: &[TickRec]| list.iter().map(row).collect::<Vec<_>>();
    let (ticks, next) = scheduled(h).unwrap();
    assert_eq!((rows(&ticks), next), (want.clone(), 6));
    // 2 回読んでも同じ。進めても、発火 tick は絶対のまま (残り遅延にしない)。
    assert_eq!(scheduled(h), Some((ticks, 6)));
    assert_eq!(rse_step(h, 1), 0);
    let (left, next) = scheduled(h).unwrap();
    assert_eq!((rows(&left), next), (want[1..].to_vec(), 6));
    // 鍵は (位置, 種類) (V02 §4.2)。同じ位置でも種類が違えば別の予約で、2 件とも並ぶ。発火 tick と優先度が同じ 2 件は、
    // 積んだ順 (位置の順の逆) に並ぶ。種類は空気のことも (V02 §5.6)、位置は高さの外のこともある。
    for (pos, kind, delay) in [
        ((50, 1), lamp, 20),
        ((50, 1), repeater, 21),
        ((90, 1), lamp, 30),
        ((-90, 1), lamp, 30),
        ((7, 1), block::AIR, 31),
        ((7, 400), lamp, 32),
        ((7, -300), lamp, 33),
    ] {
        let pos = Pos::new(pos.0, pos.1, 2);
        let p = TickPriority::Normal;
        assert!(with_world(h, |w| w.schedule_tick(pos, kind, delay, p)));
    }
    let (all, _) = scheduled(h).unwrap();
    let tail: Vec<_> = all[4..].iter().map(|r| (r.x, r.y, r.block)).collect();
    assert_eq!(
        tail,
        [
            (50, 1, id(lamp)),
            (50, 1, id(repeater)),
            (90, 1, id(lamp)),
            (-90, 1, id(lamp)),
            (7, 1, id(block::AIR)),
            (7, 400, id(lamp)),
            (7, -300, id(lamp)),
        ]
    );
    // 座標は 32 ビットのまま (16 ビット・f32 に入らない値)。遠い先の予約と、優先度の 1 と 2 も、そのまま並ぶ。
    let far = [
        ([30_000_001, 40_000, -70_000], 200_000, 1),
        ([-70_000, -40_000, -30_000_001], 200_001, 2),
    ];
    for ([x, y, z], delay, p) in far {
        let (pos, p) = (Pos::new(x, y, z), TickPriority::by_value(p));
        assert!(with_world(h, |w| w.schedule_tick(pos, lamp, delay, p)));
    }
    let (all, next) = scheduled(h).unwrap();
    let want = [
        (far[0].0, id(lamp), 200_001, 1, next - 2),
        (far[1].0, id(lamp), 200_002, 2, next - 1),
    ];
    assert_eq!(rows(&all[all.len() - 2..]), want);
    assert_eq!(rse_world_free(h), 0);
}

// 件数の上限は無い (16 ビットでも、切りのよい数でも切らない)。
#[test]
fn the_list_has_no_limit() {
    let h = rse_world_new();
    let n = 0x1_0001;
    with_world(h, |w| {
        for i in 0..n {
            let pos = Pos::new(i % 256, 0, i / 256);
            w.schedule_tick(pos, block::REDSTONE_LAMP, 1, TickPriority::Normal);
        }
    });
    let (ticks, next) = scheduled(h).unwrap();
    assert_eq!((ticks.len(), next), (n as usize, n as i64));
    let orders = ticks.iter().map(|t| join(t.order_lo, t.order_hi));
    assert!(orders.eq(0..n as i64));
    // 先頭に来る 1 件の番号が 16 ビットを超えていても、そのまま (優先度が高いので、最後に積んで先頭に並ぶ)。
    let pos = Pos::new(0, 1, 0);
    let first = |w: &mut World| w.schedule_tick(pos, block::REPEATER, 1, TickPriority::High);
    assert!(with_world(h, first));
    let (ticks, next) = scheduled(h).unwrap();
    let repeater = block::REPEATER.default_state().0 as u32;
    assert_eq!(row(&ticks[0]), ([0, 1, 0], repeater, 1, -1, n as i64));
    assert_eq!((ticks.len(), next), (n as usize + 1, n as i64 + 1));
    assert_eq!(rse_world_free(h), 0);
}

// 読むだけ: 同じ手順の 2 つの世界の片方だけで読んでも、その後の全部が同じ。変化・予約・ブロックイベント・次の L4 を待つ
// 空の暗さ・取り出していない状態コードの全部がある所で読む。番地の誤りで断られる呼び出しも、何も動かさない。
#[test]
fn reading_moves_nothing() {
    let (read, plain) = (rse_world_new(), rse_world_new());
    // 触らない隣の世界。取り出していない変化と状態コードを持つ。
    let idle = rse_world_new();
    assert_eq!(load(idle, &circuit(), 0), 0);
    with_world(idle, |w| w.raise(Status::SAFETY));
    let look = |h: u32| {
        if h == read {
            scheduled(h).unwrap();
            summary(h).unwrap();
            assert_eq!(scheduled(0xFFFF), None);
            assert_eq!(summary(0xFFFF), Err(status::HANDLE));
            assert!(rse_scheduled_ticks(h, core::ptr::null_mut()).is_null());
            assert_eq!(
                rse_state_summary(h, core::ptr::null_mut()),
                status::ARGUMENT
            );
        }
        // 窓口を通さずに見た世界。
        with_world(h, |w| {
            let events = w.pending_block_events();
            (w.state_summary(), w.sky_darken(), w.sub_tick(), events)
        })
    };
    let run = |h: u32| {
        let mut seen = vec![(0, look(h), None)];
        assert_eq!(load(h, &circuit(), 0), 0);
        seen.push((0, look(h), None));
        // 2 回使うと、ランプの消灯の予約が残る。
        seen.push((use_lever(h), look(h), None));
        seen.push((use_lever(h), look(h), None));
        let waiting = with_world(h, |w| {
            w.block_event(Pos::new(4, 1, 0), block::REDSTONE_LAMP, 1, 2);
            w.set_sky_darken(7);
            w.raise(Status::SAFETY);
            (w.scheduled_tick_count(), w.pending_block_events())
        });
        assert_eq!(waiting, (1, 1));
        seen.push((0, look(h), None));
        for _ in 0..6 {
            seen.push((rse_step(h, 1), look(h), None));
        }
        for _ in 0..2 {
            let list = changes(h);
            seen.push((0, look(h), list));
        }
        seen
    };
    let read_seen = run(read);
    // 読んでいる間、隣の世界の変化と状態コードも動かない。
    assert_eq!(changes(idle).unwrap(), circuit());
    assert_eq!(rse_step(idle, 1), Status::SAFETY.0);
    let plain_seen = run(plain);
    assert_eq!(read_seen, plain_seen);
    // 素通りしていない: 積んだ状態コードは最初の tick が返し、変化の列は 1 回目だけにあり、空の暗さは L4 で入った。
    assert_eq!(read_seen[5].0, Status::SAFETY.0);
    let lists = read_seen[11..].iter().map(|(_, _, list)| list.clone());
    let counts: Vec<_> = lists.map(|list| list.unwrap().len()).collect();
    assert_eq!((counts[0] > 0, counts[1]), (true, 0));
    assert_eq!((read_seen[4].1.1, read_seen[5].1.1), (0, 7));
    for h in [read, plain, idle] {
        assert_eq!(rse_world_free(h), 0);
    }
}

// 要約は rse-core の値そのもの (Level::state_summary)。時刻が同じでも、世界が変われば作り直す。
#[test]
fn summary_is_the_engine_value() {
    let h = rse_world_new();
    let mut direct = new_world(Config::default());
    assert_eq!(summary(h), Ok(direct.state_summary()));
    assert_eq!(load(h, &circuit(), 0), 0);
    for c in circuit() {
        assert!(direct.set_state_raw(Pos::new(c.x, c.y, c.z), StateId(c.state as u16)));
    }
    assert_eq!(summary(h), Ok(direct.state_summary()));
    assert_eq!(rse_world_free(h), 0);
}

// 番地は作業領域の内で 4 バイトに揃い、12・8 バイトが入ること。外なら、ハンドルより先に断り、何も書かない。
// 内なら、その 12・8 バイトだけを書く。ハンドルが無ければ、一覧は 3 語に 0 を書き、要約は書かない (scheduled と summary が見る)。
#[test]
fn the_two_reads_refuse_bad_handles_and_pointers() {
    let h = rse_world_new();
    assert!(schedule_lamp(h, 0, 1));
    let base = rse_scratch(64);
    // 作業領域は縮まないので、端は今の大きさで決める。
    let size = registry::with(|r| r.scratch_len());
    let fill = || poke(base, &vec![0xCD; size]);
    // 先頭から `at` バイト目の `need` バイトの外が、埋めた値のままか。
    let only = |at: usize, need: usize| {
        registry::with(|r| {
            let all = r.scratch_mut().bytes(base.addr(), size).unwrap();
            (0..size).all(|i| (at..at + need).contains(&i) || all[i] == 0xCD)
        })
    };
    let elsewhere = [0u32; 8];
    let outside = |need: usize| {
        [
            elsewhere.as_ptr().cast_mut().cast::<u8>(),
            core::ptr::null_mut(),
            base.wrapping_add(1),
            base.wrapping_add(2),
            // 末尾をはみ出す (1 語だけ入る所も)。
            base.wrapping_add(size - need + 4),
            base.wrapping_add(size - 4),
            base.wrapping_add(size),
        ]
    };
    fill();
    for handle in [h, 0] {
        for out in outside(12) {
            assert!(rse_scheduled_ticks(handle, out.cast()).is_null());
        }
        for out in outside(8) {
            let code = rse_state_summary(handle, out.cast());
            assert_eq!(code, status::ARGUMENT);
        }
    }
    assert!(only(0, 0));
    // 0 件の世界でも、書くのは 3 語だけ。
    let empty = rse_world_new();
    for (world, n) in [(h, 1), (empty, 0)] {
        for at in [0, 4, 16, size - 12] {
            fill();
            assert!(!rse_scheduled_ticks(world, base.wrapping_add(at).cast()).is_null());
            assert_eq!(peek_u32(base.wrapping_add(at)), n);
            assert!(only(at, 12), "{at}");
        }
    }
    assert_eq!(rse_world_free(empty), 0);
    for at in [0, 4, 16, size - 8] {
        fill();
        assert_eq!(rse_state_summary(h, base.wrapping_add(at).cast()), 0);
        assert!(only(at, 8), "{at}");
    }
    let gone = rse_world_new();
    assert_eq!(rse_world_free(gone), 0);
    let out = base.wrapping_add(16).cast();
    for stale in [gone, 0, 0xFFFF] {
        assert_eq!(scheduled(stale), None);
        assert_eq!(summary(stale), Err(status::HANDLE));
        fill();
        assert!(rse_scheduled_ticks(stale, out).is_null());
        assert!(only(16, 12));
        fill();
        assert_eq!(rse_state_summary(stale, out), status::HANDLE);
        assert!(only(0, 0));
    }
    assert_eq!(rse_world_free(h), 0);
}

// 列は世界ごと。次に a の一覧を読むか a を捨てるまで、どの口を呼んでも、前に返した列 (番地・件数・中身) は動かない。
// 変化の列も同じで、次に a の変化を取り出すまで動かない (取り出すのは最後)。
#[test]
fn each_world_keeps_its_own_list() {
    let (a, b) = (rse_world_new(), rse_world_new());
    for (h, n) in [(a, 3), (b, 5)] {
        assert!((0..n).all(|x| schedule_lamp(h, x, 2)));
    }
    assert_eq!(load(a, &[cell(9, 9, 9, "stone")], 0), 0);
    let cells = rse_changes(a, rse_scratch(4).cast());
    let moved = peek_cells(a, cells, 1);
    let ptr = rse_scheduled_ticks(a, rse_scratch(12).cast());
    let first = peek_ticks(a, ptr, 3);
    let null = core::ptr::null_mut();
    let calls: [(&str, &dyn Fn()); 27] = [
        ("a の一覧を読んだだけ", &|| {}),
        ("a の step", &|| assert_eq!(rse_step(a, 1), 0)),
        ("a の step 0", &|| assert_eq!(rse_step(a, 0), 0)),
        ("a の使う", &|| assert_eq!(use_lever(a), 0)),
        ("a の置く", &|| assert_eq!(place(a, 0, 9, 0, "stone"), 0)),
        ("a の壊す", &|| assert_eq!(break_at(a, 0, 50, 0), 0)),
        ("a の断られた置く", &|| {
            assert_eq!(place(a, 0, 400, 0, "stone"), status::OUT_OF_WORLD);
        }),
        ("a の setblock", &|| {
            let r = rse_input(a, input_kind::SET_BLOCK, A, 0, 60, 0, id("stone"));
            assert_eq!(r, Status::UNIMPLEMENTED.0);
        }),
        ("a の読み込み", &|| {
            assert_eq!(load(a, &[cell(5, 5, 5, "stone")], 0), 0);
        }),
        ("a の断られた読み込み", &|| {
            let high = [cell(0, 400, 0, "stone")];
            assert_eq!(load(a, &high, 0), status::OUT_OF_WORLD);
            assert_eq!(rse_load(a, core::ptr::null(), 1, 0), status::ARGUMENT);
            let lit = [cell(0, 1, 0, "comparator[powered=true]")];
            assert_eq!(load(a, &lit, 0), Status::UNIMPLEMENTED.0);
        }),
        ("a の断られた種類と区間", &|| {
            let one = [cell(0, 0, 0, "stone")];
            let rebuild = load(a, &one, load_mode::REBUILD);
            assert_eq!(rebuild, Status::UNIMPLEMENTED.0);
            assert_eq!(load(a, &one, 9), status::ARGUMENT);
            let input = rse_input(a, input_kind::USE, 9, 0, 0, 0, 0);
            assert_eq!(input, status::ARGUMENT);
        }),
        ("a の要約", &|| assert!(summary(a).is_ok())),
        ("b の step", &|| assert_eq!(rse_step(b, 1), 0)),
        ("b の変化", &|| assert_eq!(changes(b), Some(vec![]))),
        ("b の一覧", &|| {
            let (list, next) = scheduled(b).unwrap();
            assert_eq!((list.len(), next), (5, 5));
        }),
        ("b の要約", &|| assert!(summary(b).is_ok())),
        ("b の読み込みと入力", &|| {
            assert_eq!(load(b, &[cell(70, 5, 5, "stone")], 0), 0);
            assert_eq!(break_at(b, 0, 50, 0), 0);
        }),
        ("a の時計", &|| assert_eq!(rse_game_time(a), 1)),
        ("名前の解決", &|| assert!(resolve("stone").is_ok())),
        ("名前の解決の失敗", &|| {
            assert_eq!(resolve("no_such_block"), Err(status::UNKNOWN_BLOCK));
        }),
        ("作業領域をそのまま", &|| {
            assert!(!rse_scratch(0).is_null());
        }),
        ("作業領域を広げる", &|| {
            let wider = registry::with(|r| r.scratch_len()) as u32 + 64;
            assert!(!rse_scratch(wider).is_null());
        }),
        ("番地の誤り", &|| {
            for h in [a, b] {
                assert!(rse_scheduled_ticks(h, null).is_null());
                assert_eq!(rse_state_summary(h, null), status::ARGUMENT);
                assert!(rse_changes(h, null).is_null());
            }
        }),
        ("ハンドルが無い", &|| {
            assert_eq!((scheduled(0), changes(0)), (None, None));
            assert_eq!(summary(0), Err(status::HANDLE));
            assert_eq!(rse_world_free(0), status::HANDLE);
        }),
        ("無いハンドルの step ほか", &|| {
            assert_eq!(rse_step(0, 1), status::HANDLE);
            assert_eq!(load(0, &[cell(0, 0, 0, "stone")], 0), status::HANDLE);
            let input = rse_input(0, input_kind::USE, A, 0, 0, 0, 0);
            assert_eq!(input, status::HANDLE);
        }),
        ("別の世界を作って捨てる", &|| {
            assert_eq!(rse_world_free(rse_world_new()), 0);
        }),
        // 変化の列が替わってよいのは、ここだけ。
        ("a の変化", &|| assert_eq!(changes(a).unwrap().len(), 2)),
    ];
    for (what, call) in calls {
        call();
        let now = registry::with(|r| r.ticks_at(a, ptr, 3));
        assert_eq!(now.as_ref(), Some(&first), "{what}");
        let now = registry::with(|r| r.changes_at(a, cells, 1));
        assert!(what == "a の変化" || now.as_ref() == Some(&moved), "{what}");
    }
    // 次に読むと作り直す。b は予約が走り終わり、カウンターは残る。
    assert_eq!(rse_step(b, 2), 0);
    assert_eq!(scheduled(b), Some((vec![], 5)));
    assert_eq!(scheduled(a), Some((first, 3)));
    assert_eq!(rse_world_free(a), 0);
    assert_eq!(scheduled(a), None);
    assert_eq!(rse_world_free(b), 0);
}

/// 試験の中の乱数 (線形合同。依存を足さない)。上の 32 ビットを使う。
struct Lcg(u64);

impl Lcg {
    fn below(&mut self, n: u32) -> u32 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 32) % n as u64) as u32
    }
}

// 窓口を通した置く・壊す・使うを混ぜた列が、rse-engine を直に呼んだ結果と、入力ごとの状態コード・
// tick ごとの変化の列・ゲーム時刻・予約の一覧・状態の要約まで同じになる。種と回数は固定 (回数は、palette の全部の要求が 1 度は置かれ、ボタンと
// リピーターを置く手と、リピーターを使う手が何度も通るように決めた。どれも下で数える)。
#[test]
fn abi_matches_the_engine_with_place_and_break() {
    let palette = [
        "stone",
        "redstone_wire",
        WIRE_CROSS,
        "redstone_lamp",
        "redstone_lamp[lit=true]",
        "lever[face=floor,facing=north]",
        "lever[face=floor,facing=east]",
        "lever[face=wall,facing=south]",
        "lever[face=ceiling,facing=west]",
        // 入った状態の要求 (切れて置かれる。V09 §4.1)。
        "lever[face=floor,facing=north,powered=true]",
        "lever[face=wall,facing=east,powered=true]",
        // ボタン (石・樫)。入った状態の要求も、レバーと同じく切れて置かれる (V09 §3.1・§4.1)。
        "stone_button[face=floor,facing=south]",
        "oak_button[face=wall,facing=north]",
        "stone_button[face=wall,facing=west,powered=true]",
        "oak_button[face=floor,facing=east,powered=true]",
        // リピーター。運ぶのは facing だけ (V07 §4.13)。遅延・ロック・入った状態の要求は読まれない。
        "repeater[facing=north]",
        "repeater[facing=east]",
        "repeater[facing=south]",
        "repeater[facing=west]",
        "repeater[delay=4,facing=west,locked=true,powered=true]",
        // レッドストーンブロック。置いた所で周りが受電する (V08 §4.3)。
        "redstone_block",
        // コンパレーター。運ぶのは facing だけ (V07 §4.13)。減算と点いた状態の要求は読まれず、比較・消えた状態で置かれる。
        // 点いた要求を、読み込みの断り (点いたコンパレーターは運べない) と同じに窓口が断ると、ここで状態コードが食い違う。
        "comparator[facing=north]",
        "comparator[facing=east]",
        "comparator[facing=south]",
        "comparator[facing=west]",
        "comparator[facing=east,powered=true]",
        "comparator[facing=south,mode=subtract]",
    ]
    .map(id);
    // 入った状態の要求 (レバーとボタン) と、置かれる状態 (切れた素子)。
    let powered_requests = [
        "lever[face=floor,facing=north]",
        "lever[face=wall,facing=east]",
        "stone_button[face=wall,facing=west]",
        "oak_button[face=floor,facing=east]",
    ]
    .map(|off| (id(&off.replace(']', ",powered=true]")), id(off)));
    assert!(powered_requests.iter().all(|(on, _)| palette.contains(on)));
    let sections = [
        InputSection::B5,
        InputSection::C,
        InputSection::A,
        InputSection::B1,
    ];
    let drain = |w: &mut rse_engine::World| -> Vec<CellRec> {
        w.drain_changes()
            .iter()
            .map(|c| CellRec {
                x: c.pos.x,
                y: c.pos.y,
                z: c.pos.z,
                state: c.state.0 as u32,
            })
            .collect()
    };
    let h = rse_world_new();
    let mut direct = new_world(Config::default());
    let board: Vec<CellRec> = (0..6)
        .flat_map(|x| (0..6).map(move |z| cell(x, 0, z, "stone")))
        .collect();
    assert_eq!(load(h, &board, 0), 0);
    for c in &board {
        assert!(direct.set_state_raw(Pos::new(c.x, c.y, c.z), StateId(c.state as u16)));
    }
    assert_eq!(changes(h).unwrap(), drain(&mut direct));
    let mut rng = Lcg(0x5EED_0013);
    let (mut placed, mut placed_powered, mut refused, mut unimplemented) = (0, 0, 0, 0);
    let (mut placed_buttons, mut placed_repeaters, mut turned) = (0, 0, 0);
    let (mut placed_comparators, mut switched) = (0, 0);
    let mode = StateId(id("comparator") as u16)
        .block()
        .prop("mode")
        .unwrap();
    let (mut longest, mut other_kind) = (0, 0);
    let mut placed_requests = std::collections::BTreeSet::new();
    let delay = StateId(id("repeater") as u16)
        .block()
        .prop("delay")
        .unwrap();
    for t in 1..=6400 {
        assert_eq!(rse_step(h, 1), direct.tick().0, "tick {t}");
        for _ in 0..rng.below(4) {
            let (x, y, z) = (
                rng.below(6) as i32,
                rng.below(3) as i32,
                rng.below(6) as i32,
            );
            let pos = Pos::new(x, y, z);
            let section = rng.below(4);
            let (kind, arg, input) = match rng.below(4) {
                0 | 1 => {
                    let state = palette[rng.below(palette.len() as u32) as usize];
                    let input = Input::Place {
                        pos,
                        state: StateId(state as u16),
                    };
                    (input_kind::PLACE, state, input)
                }
                2 => (input_kind::BREAK, 0, Input::Break { pos }),
                _ => (input_kind::USE, 0, Input::Use { pos }),
            };
            let before = direct.get_state(pos);
            let got = rse_input(h, kind, section, x, y, z, arg);
            let want = direct.input(sections[section as usize], input);
            assert_eq!(got, want.status.0, "tick {t} {input:?}");
            let after = direct.get_state(pos);
            if kind == input_kind::USE && before.behavior() == Behavior::Repeater {
                // 遅延だけが 1 つ進む (V07 §4.14)。ほかのプロパティは変わらない。この列で通るのは、遅延 1 と 2 からだけで、
                // ロック中は通らない。4 の次が 1 になることとロック中は、rse-blocks-diode の試験が見る。
                assert!(want.accepted, "tick {t} {input:?}");
                assert_eq!(after, before.cycle(delay), "tick {t} {input:?}");
                turned += 1;
            }
            if kind == input_kind::USE && before.behavior() == Behavior::Comparator {
                // mode が回る (V07 §4.14)。powered は、その場の決め直しで変わりうるので、mode だけを比べる。
                assert!(want.accepted, "tick {t} {input:?}");
                assert_eq!(after.value(mode), before.cycle(mode).value(mode));
                switched += 1;
            }
            if kind == input_kind::PLACE && want.accepted {
                match after.behavior() {
                    Behavior::Button => placed_buttons += 1,
                    Behavior::Repeater => {
                        placed_repeaters += 1;
                        // facing は要求のまま。delay はいつも既定の 1・powered は偽。locked は側面で決まる (V07 §4.13 の手順 1)。
                        let asked = StateId(arg as u16).to_string();
                        let facing = asked.split(',').find(|p| p.starts_with("facing=")).unwrap();
                        let text = after.to_string();
                        assert!(text.starts_with(&format!("repeater[delay=1,{facing},")));
                        assert!(text.ends_with(",powered=false]"), "{text}");
                    }
                    Behavior::Comparator => {
                        placed_comparators += 1;
                        // facing は要求のまま。mode はいつも既定の compare・powered は偽 (V07 §4.13 の手順 1)。
                        let asked = StateId(arg as u16).to_string();
                        let facing = asked.split(',').find(|p| p.contains("facing=")).unwrap();
                        let facing = facing.trim_start_matches("comparator[");
                        let want = format!("comparator[{facing},mode=compare,powered=false]");
                        assert_eq!(after.to_string(), want, "tick {t} {input:?}");
                    }
                    _ => {}
                }
            }
            if kind == input_kind::PLACE {
                if want.accepted {
                    placed_requests.insert(arg);
                }
                placed += usize::from(want.accepted);
                refused += usize::from(!want.accepted);
                if let Some(&(_, off)) = powered_requests.iter().find(|(on, _)| *on == arg)
                    && want.accepted
                {
                    placed_powered += 1;
                    assert_eq!(direct.get_state(pos).0 as u32, off, "tick {t} {input:?}");
                }
            }
            unimplemented += usize::from(want.status == Status::UNIMPLEMENTED);
        }
        // 読む 2 つは、変化を取り出す前に呼ぶ (読んでも、次の変化の列が動かない)。
        let (ticks, next) = scheduled(h).unwrap();
        assert_eq!(next, direct.sub_tick(), "tick {t}");
        assert_eq!(
            ticks.iter().map(row).collect::<Vec<_>>(),
            direct
                .scheduled_ticks()
                .iter()
                .map(row_of)
                .collect::<Vec<_>>(),
            "tick {t}"
        );
        longest = longest.max(ticks.len());
        let now = |r: &TickRec| direct.get_state(Pos::new(r.x, r.y, r.z)).block();
        let other = |r: &TickRec| now(r) != StateId(r.block as u16).block();
        other_kind += usize::from(ticks.iter().any(other));
        assert_eq!(summary(h), Ok(direct.state_summary()), "tick {t}");
        assert_eq!(changes(h).unwrap(), drain(&mut direct), "tick {t}");
        assert_eq!(rse_game_time(h), direct.game_time(), "tick {t}");
    }
    assert_eq!(rse_game_time(h), 6400);
    // 予約の一覧の比べが素通りしていない: 2 件以上並んだ tick と、予約の種類が今のブロックと違う tick (V02 §5.3) がある。
    assert!(longest >= 2, "{longest}");
    assert!(other_kind > 5, "{other_kind}");
    // 列が素通りしていない: palette の全部の要求が 1 度は置かれた。
    let missing: Vec<String> = palette
        .iter()
        .filter(|state| !placed_requests.contains(*state))
        .map(|&state| StateId(state as u16).to_string())
        .collect();
    assert!(missing.is_empty(), "1 度も置かれない要求: {missing:?}");
    // 置けた入力も、置けずに 0 を返した入力も、入った状態の要求を切れて置いた入力も通った。
    // palette の種類 (空気・石・レバー・ボタン・ダスト・ランプ・リピーター・レッドストーンブロック・コンパレーター) は、既定の
    // 組み立てでは全部に置いた時の規則があるので、UNIMPLEMENTED は立たない。今の表に、行があって腕の無い種類は無い。
    // 規則の無い種類で UNIMPLEMENTED が立つことは、rse-core の入力の試験 (試験用の Rules) と、族を外した組み立ての試験
    // (rse-engine の lib.rs) が見る。窓口が UNIMPLEMENTED を返り値に写す道は、点いたコンパレーターの読み込みの断りと
    // setblock が持つ (下の load_refuses_a_lit_comparator_… と reloading_the_same_cells_is_quiet)。
    assert!(placed > 50, "{placed}");
    assert!(refused > 50, "{refused}");
    assert!(placed_powered > 5, "{placed_powered}");
    assert!(placed_buttons > 10, "{placed_buttons}");
    assert!(placed_repeaters > 10, "{placed_repeaters}");
    assert!(turned > 5, "{turned}");
    assert!(placed_comparators > 10, "{placed_comparators}");
    assert!(switched > 5, "{switched}");
    assert_eq!(unimplemented, 0);
    assert_eq!(rse_world_free(h), 0);
}

// 点いたコンパレーターの読み込み (settled) は、1 つも置かずに UNIMPLEMENTED を返す (BE の値を運ぶ欄がまだ無い。
// docs/architecture.md §6)。変化の列は空のままで、状態コードも格子の広がりも後に残らない。
// 確かめの順は ARGUMENT → OUT_OF_WORLD → UNIMPLEMENTED。
#[test]
fn load_refuses_a_lit_comparator_without_writing() {
    let h = rse_world_new();
    let lit = "comparator[powered=true]";
    let cells = [
        cell(0, 0, 0, "stone"),
        cell(0, 1, 0, lit),
        cell(16 * 255, 0, 0, "stone"),
    ];
    assert_eq!(load(h, &cells, load_mode::SETTLED), Status::UNIMPLEMENTED.0);
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(rse_step(h, 1), 0);
    // 格子が広がっていれば、-10 のセクションは枠を超える。
    assert_eq!(load(h, &[cell(-16 * 10, 0, 0, "stone")], 0), 0);
    assert_eq!(changes(h).unwrap().len(), 1);
    assert_eq!(rse_world_free(h), 0);

    // 順: 表の外の StateId と、置けないマスが先。
    let h = rse_world_new();
    let bad = CellRec {
        x: 5,
        y: 0,
        z: 0,
        state: STATE_COUNT as u32,
    };
    assert_eq!(load(h, &[cell(0, 1, 0, lit), bad], 0), status::ARGUMENT);
    let high = cell(0, 400, 0, "stone");
    assert_eq!(
        load(h, &[cell(0, 1, 0, lit), high], 0),
        status::OUT_OF_WORLD
    );
    let far = [cell(0, 1, 0, lit), cell(4096, 1, 0, "stone")];
    assert_eq!(load(h, &far, 0), status::OUT_OF_WORLD);
    // 同じマスが 2 度出る列: 比べる相手は、その件を書く時点の状態。点いていない物 → 点いた物は断る。
    let twice = [cell(0, 1, 0, "comparator"), cell(0, 1, 0, lit)];
    assert_eq!(load(h, &twice, 0), Status::UNIMPLEMENTED.0);
    let twice = [cell(0, 1, 0, "stone"), cell(0, 1, 0, lit)];
    assert_eq!(load(h, &twice, 0), Status::UNIMPLEMENTED.0);
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(rse_world_free(h), 0);
}

// 同じ盤面の読み直しは、何も動かさない (状態コード 0・変化 0 件)。点いていないコンパレーターは値 0 の BE と一緒に入る。
// 点いた物は、窓口のどの道 (読み込み・置く・setblock) でも世界に入らない。読み込みは断り、置くは点いた要求でも消えた物を置き
// (V07 §4.13 の手順 1)、setblock は入力の種類ごと UNIMPLEMENTED を返す。
#[test]
fn reloading_the_same_cells_is_quiet() {
    let h = rse_world_new();
    let cells = [
        cell(0, 0, 0, "stone"),
        cell(1, 0, 0, "stone"),
        cell(1, 1, 0, "comparator[mode=subtract]"),
    ];
    assert_eq!(load(h, &cells, load_mode::SETTLED), 0);
    assert_eq!(changes(h).unwrap().len(), 3);
    for _ in 0..2 {
        assert_eq!(load(h, &cells, load_mode::SETTLED), 0);
        assert_eq!(changes(h).unwrap(), []);
    }
    assert_eq!(rse_step(h, 1), 0);
    assert_eq!(changes(h).unwrap(), []);
    let lit = id("comparator[powered=true]");
    let at = CellRec {
        x: 0,
        y: 1,
        z: 0,
        state: lit,
    };
    assert_eq!(load(h, &[at], load_mode::SETTLED), Status::UNIMPLEMENTED.0);
    // 置く: 状態コード 0 で、消えた物が置かれる。後ろに入力が無いので、予約は積まれない。
    assert_eq!(rse_input(h, input_kind::PLACE, 2, 0, 1, 0, lit), 0);
    assert_eq!(changes(h).unwrap(), [cell(0, 1, 0, "comparator")]);
    assert_eq!(scheduled(h).unwrap().0.len(), 0);
    let got = rse_input(h, input_kind::SET_BLOCK, 1, 0, 1, 0, lit);
    assert_eq!(got, Status::UNIMPLEMENTED.0);
    // 点いていない物の上に、点いた物 (同じ種類の別の状態) を読むのも断る。
    let over = CellRec { x: 1, y: 1, ..at };
    assert_eq!(
        load(h, &[over], load_mode::SETTLED),
        Status::UNIMPLEMENTED.0
    );
    assert_eq!(changes(h).unwrap(), []);
    assert_eq!(rse_world_free(h), 0);
}

/// その位置の BE の値。
fn be_output(handle: u32, pos: Pos) -> Option<i32> {
    with_world(handle, |w| {
        w.block_entity(pos)
            .map(|BlockEntity::Comparator { output }| *output)
    })
}

// 点いたコンパレーターのいる世界 (値 9 は窓口から作れないので、世界を直に触って値 9 の物を置く) へ、同じ盤面を読み直す:
// 状態コード 0・変化 0 件・値 9 のまま。同じマスが 2 度出る列でも同じ。
// 断るのは、その件を書く時点の状態が違う時: 違う点いた状態・[石, 同じ]・[空気, 同じ]・[点いていない物, 同じ]。
// どれも 1 つも書かず (変化 0 件)、値は 9 のまま。窓口が 1 件ずつ世界と比べる形では、後ろの 3 つが通ってしまう。
#[test]
fn reloading_a_lit_comparator_keeps_its_value() {
    let h = rse_world_new();
    let at = Pos::new(1, 1, 0);
    let same = cell(1, 1, 0, "comparator[powered=true]");
    assert_eq!(load(h, &[cell(1, 0, 0, "stone")], load_mode::SETTLED), 0);
    with_world(h, |w| {
        assert!(w.set_state_raw(at, StateId(same.state as u16)));
        *w.block_entity_mut(at).expect("BE が無い") = BlockEntity::Comparator { output: 9 };
    });
    assert_eq!(changes(h).unwrap().len(), 2);
    let before = summary(h);
    let floor = cell(1, 0, 0, "stone");
    for cells in [vec![same], vec![floor, same], vec![same, same, floor]] {
        assert_eq!(load(h, &cells, load_mode::SETTLED), 0, "{cells:?}");
        assert_eq!(changes(h).unwrap(), []);
        assert_eq!(be_output(h, at), Some(9));
    }
    let other = cell(1, 1, 0, "comparator[mode=subtract,powered=true]");
    let stone = cell(1, 1, 0, "stone");
    let air = cell(1, 1, 0, "air");
    let unlit = cell(1, 1, 0, "comparator");
    let refused = [
        vec![other],
        vec![stone, same],
        vec![air, same],
        vec![unlit, same],
        vec![same, stone, same],
        vec![floor, stone, floor, same],
    ];
    for cells in refused {
        let got = load(h, &cells, load_mode::SETTLED);
        assert_eq!(got, Status::UNIMPLEMENTED.0, "{cells:?}");
        assert_eq!(changes(h).unwrap(), [], "{cells:?}");
        assert_eq!(be_output(h, at), Some(9), "{cells:?}");
    }
    assert_eq!(summary(h), before);
    assert_eq!(rse_step(h, 1), 0);
    // tick をまたいでも値は残る (L13 は値を書き換えない)。
    assert_eq!(be_output(h, at), Some(9));
    // 点いていない物で終わる列は読める。上書きなので、値は既定の 0 に戻る。
    assert_eq!(load(h, &[stone, unlit], load_mode::SETTLED), 0);
    assert_eq!(be_output(h, at), Some(0));
    // 同じ種類の別の状態 (点いていない物) を、値 9 の点いた物の上へ直に読む: 読めて、値は保たず既定の 0 に戻る (§5 の e)。
    with_world(h, |w| {
        assert!(w.set_state_raw(at, StateId(same.state as u16)));
        *w.block_entity_mut(at).expect("BE が無い") = BlockEntity::Comparator { output: 9 };
    });
    assert_eq!(load(h, &[unlit], load_mode::SETTLED), 0);
    assert_eq!(be_output(h, at), Some(0));
    assert_eq!(rse_world_free(h), 0);
}

// settled で読んだ点いていないコンパレーターの要約 (窓口の `rse_state_summary`) は、rse-core に直に置いた世界の値と同じ。
// 値には BE の節が入っている: BE の値だけを変えると、窓口の値も変わる。
#[test]
fn unlit_comparator_summary_matches_native() {
    let h = rse_world_new();
    let cells = [
        cell(0, 0, 0, "stone"),
        cell(1, 0, 0, "stone"),
        cell(1, 1, 0, "comparator[facing=west,mode=subtract]"),
        cell(0, 1, 0, "comparator"),
    ];
    assert_eq!(load(h, &cells, load_mode::SETTLED), 0);
    let mut direct = new_world(Config::default());
    for c in cells {
        assert!(direct.set_state_raw(Pos::new(c.x, c.y, c.z), StateId(c.state as u16)));
    }
    let mut text = String::new();
    direct.write_state_summary(&mut text).unwrap();
    assert!(
        text.ends_with("be 0,1,0 comparator 0\nbe 1,1,0 comparator 0\n"),
        "{text}"
    );
    let loaded = summary(h);
    assert_eq!(loaded, Ok(direct.state_summary()));
    for step in 1..=3 {
        assert_eq!(rse_step(h, 1), 0);
        direct.tick();
        assert_eq!(summary(h), Ok(direct.state_summary()), "{step}");
    }
    let at = Pos::new(1, 1, 0);
    let poke_be = |w: &mut World| {
        *w.block_entity_mut(at).expect("BE が無い") = BlockEntity::Comparator { output: 3 };
    };
    with_world(h, poke_be);
    assert_ne!(summary(h), Ok(direct.state_summary()));
    poke_be(&mut direct);
    assert_eq!(summary(h), Ok(direct.state_summary()));
    assert_eq!(rse_world_free(h), 0);
}
