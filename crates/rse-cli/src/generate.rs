//! 乱数の回路と手順を「engine へ写す形」で出す (`rse gen`。19 §7.1 の層 11・§10.3 の V-5)。
//!
//! 約束の文 (欄・並び・型・出す手と出さない手・rest の盤面・写す道具との境目) は docs/random-circuits.md にある。
//! 26.3 のオラクルに当てるのは redstone-sim の側で、ここは手順 (P) を書くだけ。比べるのは `rse gen check` ([`check`])。
//!
//! - 1 本 1 ファイル。欄は name・description・ticks・region・blocks・inputs の 6 つで、expect・mcVersion・queue は書かない
//!   (26.3 の記録でないため。mcVersion は写す側が足す)。
//! - place の `block` は**要求** (名前と、操作で決まる値 face・facing のほかは既定の値)。自分のエンジンの読み直しを書かない。
//!   断られる手も落とさない (断りは `rse gen check` の (イ) で 26.3 と比べる)。
//! - 乱数は SplitMix64 (公開の定数) で、整数だけで選ぶ。1 本の中身は (種・型・候補の番号) とエンジンの挙動で決まり、
//!   本数やほかの本に依らない。
//! - 手を出すかは、その時のエンジンの世界を読んで決める (押すマスが空気の手・押す面が頑丈でないレバーとボタンは出さない)。
//!   手の中身は要求のままで、エンジンの答えは書かない。だから出す物はエンジンの挙動に依り、束は P と F を対で持つ。
//! - 置いた瞬間に locked になるリピーターと天井付きのレバー・ボタンは、rest の初めの盤面に「組む」
//!   (探すだけでは、2,000 本で数手しか出ない)。
//! - rest の盤面は、オラクルの settle と同じ NC を配っても 8 tick 変わらず、予約が無く、番号を使わない物だけを出す ([`settles`])。
#![deny(clippy::float_arithmetic)]

mod check;
#[cfg(test)]
mod tests;

use rse_engine::rse_core::state::SupportType;
use rse_engine::{Config, Dir, Input, InputSection, Pos, StateId, World, new_world};
use std::fmt::Write as _;
use std::process::ExitCode;

/// SplitMix64 (足す定数と 2 つの掛ける定数は公開の物)。外の crate を使わない (版で列が変わりうるため)。
pub(crate) struct Rng(u64);

impl Rng {
    pub(crate) fn new(state: u64) -> Rng {
        Rng(state)
    }

    pub(crate) fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// 0 以上 `n` 未満。上の 32 ビットに `n` を掛けた上の 32 ビット (浮動小数を使わない)。
    fn below(&mut self, n: u32) -> u32 {
        (((self.next_u64() >> 32) * u64::from(n)) >> 32) as u32
    }

    fn chance(&mut self, num: u32, den: u32) -> bool {
        self.below(den) < num
    }

    fn pick<T: Copy>(&mut self, xs: &[T]) -> T {
        xs[self.below(xs.len() as u32) as usize]
    }
}

/// 型 (docs/random-circuits.md)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind {
    /// 組んだ静かな盤面に、散らした入力。
    Rest,
    /// 床だけの盤面に、全部 tick 0 の入力。
    Start,
    /// 床だけの盤面に、散らした入力。
    Live,
}

impl Kind {
    pub(crate) const ALL: [Kind; 3] = [Kind::Rest, Kind::Start, Kind::Live];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Kind::Rest => "rest",
            Kind::Start => "start",
            Kind::Live => "live",
        }
    }

    fn tag(self) -> u64 {
        match self {
            Kind::Rest => 1,
            Kind::Start => 2,
            Kind::Live => 3,
        }
    }

    fn ticks(self) -> u32 {
        match self {
            Kind::Rest => 40,
            Kind::Start => 32,
            Kind::Live => 48,
        }
    }
}

/// 素子の表の 1 行 (docs/random-circuits.md)。素子を足す時は、ここに 1 行足す。
#[derive(Clone, Copy, Debug)]
pub(crate) struct Family {
    pub(crate) name: &'static str,
    /// 置く手で選ばれる重み (表の和は 100)。
    pub(crate) weight: u32,
    /// 床・壁・天井に付く (レバーとボタン)。押す面が頑丈でなければ出さない。
    pub(crate) attach: bool,
    /// facing を選ぶ。
    pub(crate) facing: bool,
    /// 床の支えが要る (上の面が頑丈でない物の上に置く手を、支えの無い手として混ぜる)。
    pub(crate) needs_floor: bool,
    /// 横から locked にする出力を持つ (ダイオード)。locked の所を探す時の隣と、組む時の A (点いて出力する側) に使う。
    pub(crate) locks_side: bool,
    /// 横から locked になる (ダイオード)。locked の所へ置く手と、組む時の X に置く物に使う。
    pub(crate) lockable: bool,
}

const fn plain(name: &'static str, weight: u32) -> Family {
    Family {
        name,
        weight,
        attach: false,
        facing: false,
        needs_floor: false,
        locks_side: false,
        lockable: false,
    }
}

const fn attached(name: &'static str, weight: u32) -> Family {
    Family {
        attach: true,
        facing: true,
        ..plain(name, weight)
    }
}

/// 今の素子 + RB。
pub(crate) const FAMILIES: [Family; 8] = [
    Family {
        needs_floor: true,
        ..plain("redstone_wire", 22)
    },
    Family {
        facing: true,
        needs_floor: true,
        locks_side: true,
        lockable: true,
        ..plain("repeater", 18)
    },
    plain("redstone_lamp", 12),
    plain("redstone_block", 14),
    plain("stone", 8),
    attached("lever", 12),
    attached("stone_button", 7),
    attached("oak_button", 7),
];

/// 天井付きの組で、2 層目に直に書く満杯の物。
const CEILING_BLOCKS: [&str; 3] = ["stone", "redstone_lamp", "redstone_block"];

const FACINGS: [Dir; 4] = Dir::HORIZONTAL;

fn facing_name(d: Dir) -> &'static str {
    match d {
        Dir::North => "north",
        Dir::South => "south",
        Dir::West => "west",
        Dir::East => "east",
        Dir::Up => "up",
        Dir::Down => "down",
    }
}

fn dir_of(name: &str) -> Option<Dir> {
    FACINGS.into_iter().find(|d| facing_name(*d) == name)
}

/// 付き方 (レバーとボタンの face)。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Mount {
    Floor,
    Wall,
    Ceiling,
}

impl Mount {
    fn name(self) -> &'static str {
        match self {
            Mount::Floor => "floor",
            Mount::Wall => "wall",
            Mount::Ceiling => "ceiling",
        }
    }
}

/// 要求の状態 (名前と face・facing だけ。ほかは既定の値)。
pub(crate) fn request(family: &Family, mount: Mount, facing: Dir) -> StateId {
    let text = if family.attach {
        format!(
            "{}[face={},facing={}]",
            family.name,
            mount.name(),
            facing_name(facing)
        )
    } else if family.facing {
        format!("{}[facing={}]", family.name, facing_name(facing))
    } else {
        family.name.to_owned()
    };
    StateId::parse(&text).unwrap_or_else(|_| panic!("素子の表の要求が状態表で読めない: {text}"))
}

pub(crate) fn family_of(state: StateId) -> Option<&'static Family> {
    FAMILIES.iter().find(|f| f.name == state.block().name())
}

pub(crate) fn prop(state: StateId, name: &str) -> Option<&'static str> {
    state.block().prop(name).map(|i| state.value_name(i))
}

/// 1 手。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Move {
    Place(Pos, StateId),
    Use(Pos),
    Break(Pos),
}

/// 窓と層。region は窓 × y 0〜層 (y = 0 は床)。
#[derive(Clone, Copy, Debug)]
pub(crate) struct Layout {
    pub(crate) ox: i32,
    pub(crate) oz: i32,
    pub(crate) w: i32,
    pub(crate) d: i32,
    pub(crate) layers: i32,
}

impl Layout {
    pub(crate) fn from(self) -> Pos {
        Pos::new(self.ox, 0, self.oz)
    }

    pub(crate) fn to(self) -> Pos {
        Pos::new(self.ox + self.w - 1, self.layers, self.oz + self.d - 1)
    }

    fn inside(self, p: Pos) -> bool {
        p.x >= self.ox
            && p.x < self.ox + self.w
            && p.z >= self.oz
            && p.z < self.oz + self.d
            && p.y >= 0
            && p.y <= self.layers
    }

    /// 手を当てるマス (y ≧ 1)。y・z・x の順。
    fn cells(self) -> Vec<Pos> {
        let mut out = Vec::new();
        for y in 1..=self.layers {
            for z in self.oz..self.oz + self.d {
                for x in self.ox..self.ox + self.w {
                    out.push(Pos::new(x, y, z));
                }
            }
        }
        out
    }
}

/// region の空気でないマス (y・z・x の順)。
pub(crate) fn board(world: &World, from: Pos, to: Pos) -> Vec<(Pos, StateId)> {
    let mut out = Vec::new();
    for y in from.y..=to.y {
        for z in from.z..=to.z {
            for x in from.x..=to.x {
                let p = Pos::new(x, y, z);
                let s = world.get_state(p);
                if !s.is_air() {
                    out.push((p, s));
                }
            }
        }
    }
    out
}

/// 押すマスと、押す面 (押すマスから見た向き)。redstone-sim#460 §6 の表と同じ。
pub(crate) fn press_of(state: StateId, pos: Pos) -> (Pos, Dir) {
    match prop(state, "face") {
        Some("wall") => {
            let facing = prop(state, "facing").and_then(dir_of).unwrap_or(Dir::North);
            (pos.offset(facing.opposite()), facing)
        }
        Some("ceiling") => (pos.offset(Dir::Up), Dir::Down),
        _ => (pos.offset(Dir::Down), Dir::Up),
    }
}

/// 手を出すか (docs/random-circuits.md の表)。None = 出さない。Some(true) = 支えの無い手。
pub(crate) fn allowed(world: &World, lay: Layout, mv: Move) -> Option<bool> {
    match mv {
        Move::Use(p) => (lay.inside(p) && !world.get_state(p).is_air()).then_some(false),
        Move::Break(p) => lay.inside(p).then_some(false),
        Move::Place(p, s) => {
            let family = family_of(s)?;
            if !lay.inside(p) {
                return None;
            }
            let (on, face) = press_of(s, p);
            if !lay.inside(on) {
                return None;
            }
            let pressed = world.get_state(on);
            if pressed.is_air() {
                return None;
            }
            let sturdy = pressed.is_face_sturdy(face, SupportType::Full);
            if family.attach {
                // 押す面が頑丈でなければ、26.3 は別の面を探して付く。エンジンは断る。どちらも 1 つに決まらないので出さない。
                return sturdy.then_some(false);
            }
            Some(family.needs_floor && !sturdy)
        }
    }
}

fn apply(world: &mut World, mv: Move) {
    let input = match mv {
        Move::Place(pos, state) => Input::Place { pos, state },
        Move::Use(pos) => Input::Use { pos },
        Move::Break(pos) => Input::Break { pos },
    };
    world.input(InputSection::A, input);
}

/// 横から点いたダイオードが向いている空気のマスと、そこへ置くと locked になる向き。
fn locked_spots(world: &World, lay: Layout) -> Vec<(Pos, Dir)> {
    let mut out = Vec::new();
    for c in lay.cells() {
        if !world.get_state(c).is_air()
            || !world
                .get_state(c.offset(Dir::Down))
                .is_face_sturdy(Dir::Up, SupportType::Full)
        {
            continue;
        }
        for f in FACINGS {
            let sides = [rotate(f), rotate(f).opposite()];
            let hit = sides.iter().any(|&d| {
                let n = world.get_state(c.offset(d));
                family_of(n).is_some_and(|fam| fam.locks_side)
                    && prop(n, "powered") == Some("true")
                    && prop(n, "facing").and_then(dir_of) == Some(d)
            });
            if hit {
                out.push((c, f));
            }
        }
    }
    out
}

/// 水平の向きを 90° 回す。
fn rotate(d: Dir) -> Dir {
    match d {
        Dir::North => Dir::East,
        Dir::East => Dir::South,
        Dir::South => Dir::West,
        Dir::West => Dir::North,
        other => other,
    }
}

/// 付けられる所 (付き方ごと)。
fn mount_spots(world: &World, lay: Layout, family: &Family, mount: Mount) -> Vec<(Pos, Dir)> {
    let mut out = Vec::new();
    for c in lay.cells() {
        if !world.get_state(c).is_air() {
            continue;
        }
        for f in FACINGS {
            let s = request(family, mount, f);
            if allowed(world, lay, Move::Place(c, s)) == Some(false) {
                out.push((c, f));
            }
        }
    }
    out
}

/// 手の選び方の割合 (place・use の百分率。残りが break)。
#[derive(Clone, Copy)]
struct Mix {
    place: u32,
    used: u32,
}

/// 置く要求を 1 つ選ぶ。
fn random_place(rng: &mut Rng, world: &World, lay: Layout, at: Pos) -> Move {
    let mut r = rng.below(100);
    let family = FAMILIES
        .iter()
        .find(|f| {
            if r < f.weight {
                true
            } else {
                r -= f.weight;
                false
            }
        })
        .unwrap_or(&FAMILIES[0]);
    let facing = rng.pick(&FACINGS);
    if family.lockable && rng.chance(1, 6) {
        let spots = locked_spots(world, lay);
        if !spots.is_empty() {
            let (c, f) = rng.pick(&spots);
            return Move::Place(c, request(family, Mount::Floor, f));
        }
    }
    if family.attach {
        let k = rng.below(20);
        let mount = if k < 10 {
            Mount::Floor
        } else if k < 17 || lay.layers < 2 {
            Mount::Wall
        } else {
            Mount::Ceiling
        };
        if mount != Mount::Floor {
            // 壁と天井は、付けられる所を探してから選ぶ (マスを先に選ぶと、ほとんど出ない)
            let spots = mount_spots(world, lay, family, mount);
            if !spots.is_empty() {
                let (c, f) = rng.pick(&spots);
                return Move::Place(c, request(family, mount, f));
            }
        }
        return Move::Place(at, request(family, Mount::Floor, facing));
    }
    Move::Place(at, request(family, Mount::Floor, facing))
}

/// 手を 1 つ選ぶ。出せる物が無ければ None。
fn random_move(rng: &mut Rng, world: &World, lay: Layout, mix: Mix) -> Option<Move> {
    let cells = lay.cells();
    for _ in 0..40 {
        let r = rng.below(100);
        let at = rng.pick(&cells);
        let mv = if r < mix.place {
            random_place(rng, world, lay, at)
        } else if r < mix.place + mix.used {
            let busy: Vec<Pos> = cells
                .iter()
                .copied()
                .filter(|c| !world.get_state(*c).is_air())
                .collect();
            if busy.is_empty() {
                continue;
            }
            Move::Use(rng.pick(&busy))
        } else {
            if world.get_state(at).is_air() && !rng.chance(1, 10) {
                continue;
            }
            Move::Break(at)
        };
        match allowed(world, lay, mv) {
            None => continue,
            // 支えの無い手は、出会った時に半分だけ残す
            Some(true) if !rng.chance(1, 2) => continue,
            Some(_) => return Some(mv),
        }
    }
    None
}

fn layout(rng: &mut Rng) -> Layout {
    let layers = if rng.chance(2, 5) { 2 } else { 1 };
    let w = 3 + rng.below(4) as i32;
    let d = 3 + rng.below(4) as i32;
    // 1/4 の本は、窓がチャンクの境目 (x か z の 15|16) をまたぐ
    let cross = rng.below(8);
    let ox = if cross == 0 {
        15 - rng.below((w - 1) as u32) as i32
    } else {
        rng.below((17 - w) as u32) as i32
    };
    let oz = if cross == 1 {
        15 - rng.below((d - 1) as u32) as i32
    } else {
        rng.below((17 - d) as u32) as i32
    };
    Layout {
        ox,
        oz,
        w,
        d,
        layers,
    }
}

fn floor_world(lay: Layout) -> World {
    let mut world = new_world(Config::default());
    for z in lay.oz..lay.oz + lay.d {
        for x in lay.ox..lay.ox + lay.w {
            world.set_state_raw(
                Pos::new(x, 0, z),
                StateId::parse("stone").unwrap_or(StateId::AIR),
            );
        }
    }
    world
}

/// 盤面が 8 tick 続けて変わらず、予約が無くなるまで回す (96 tick まで)。静まれば true。
pub(crate) fn wait_quiet(world: &mut World, from: Pos, to: Pos) -> bool {
    let mut quiet = 0;
    let mut last = board(world, from, to);
    for _ in 0..96 {
        world.tick();
        let now = board(world, from, to);
        quiet = if now == last && world.scheduled_ticks().is_empty() {
            quiet + 1
        } else {
            0
        };
        last = now;
        if quiet >= 8 {
            return true;
        }
    }
    false
}

/// rest の盤面の確かめ (docs/random-circuits.md。条件は書く盤面そのもの)。
///
/// 1. 盤面を新しい世界へ更新なしで置き、予約順のカウンターを読む。
/// 2. オラクルの settle と同じく、region の空気でないマスへ x → y → z の順に、そのマス自身を送り元にした NC を 1 回ずつ配る
///    (送り元は、その時のマスの種類)。
/// 3. 8 tick 回す。region の全マスが盤面と同じ・予約が無い・カウンターが 1 の時から進まない物だけが真。
pub(crate) fn settles(blocks: &[(Pos, StateId)], from: Pos, to: Pos) -> bool {
    let mut world = new_world(Config::default());
    for (p, s) in blocks {
        world.set_state_raw(*p, *s);
    }
    let order = world.sub_tick();
    for x in from.x..=to.x {
        for y in from.y..=to.y {
            for z in from.z..=to.z {
                let p = Pos::new(x, y, z);
                let s = world.get_state(p);
                if !s.is_air() {
                    world.neighbor_changed(p, s.block(), None);
                }
            }
        }
    }
    for _ in 0..8 {
        world.tick();
    }
    let mut want: Vec<(Pos, StateId)> = blocks
        .iter()
        .copied()
        .filter(|(p, s)| !s.is_air() && within(*p, from, to))
        .collect();
    want.sort_by_key(|(p, _)| (p.y, p.z, p.x));
    board(&world, from, to) == want
        && world.scheduled_ticks().is_empty()
        && world.sub_tick() == order
}

fn within(p: Pos, from: Pos, to: Pos) -> bool {
    (from.x..=to.x).contains(&p.x)
        && (from.y..=to.y).contains(&p.y)
        && (from.z..=to.z).contains(&p.z)
}

/// 出す 1 本。
pub(crate) struct Circuit {
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) ticks: u32,
    pub(crate) lay: Layout,
    pub(crate) blocks: Vec<(Pos, StateId)>,
    pub(crate) inputs: Vec<(u32, Move)>,
    /// inputs のうち、rest に組んだ所への手 (書き出さない。試験が組の中身を数えるため)。
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "試験だけが読む (組の中身を数える)")
    )]
    pub(crate) planned: Vec<(u32, Move)>,
}

fn circuit_rng(seed: u64, kind: Kind, index: u32) -> Rng {
    let mut outer = Rng::new(seed);
    let mut rng = Rng::new(outer.next_u64() ^ (kind.tag() << 40) ^ u64::from(index));
    rng.next_u64();
    rng
}

/// 表の素子を 1 つ選ぶ。候補が 1 つの時は乱数を引かない (素子を足すまで、出す字を変えないため)。
fn choose<'a>(rng: &mut Rng, list: &[&'a Family]) -> &'a Family {
    match list {
        [one] => one,
        _ => list[rng.below(list.len() as u32) as usize],
    }
}

/// rest の組 (locked の所と天井付きの所)。入力で使う手を返す。
fn compose(rng: &mut Rng, world: &mut World, lay: Layout) -> Vec<Move> {
    let mut planned = Vec::new();
    // locked: RB で点くリピーター A と、A の出力の先の空気のマス X。X へ A と直交する向きのリピーターを置く手を後で出す。
    if rng.chance(1, 2) {
        let sources: Vec<&Family> = FAMILIES.iter().filter(|f| f.locks_side).collect();
        let targets: Vec<&Family> = FAMILIES.iter().filter(|f| f.lockable).collect();
        let (source_diode, target) = (choose(rng, &sources), choose(rng, &targets));
        let source = StateId::parse("redstone_block").unwrap_or(StateId::AIR);
        let mut spots = Vec::new();
        for a in lay.cells().into_iter().filter(|c| c.y == 1) {
            for f in FACINGS {
                let (input, out) = (a.offset(f), a.offset(f.opposite()));
                if [a, input, out]
                    .iter()
                    .all(|c| lay.inside(*c) && world.get_state(*c).is_air())
                {
                    spots.push((a, f));
                }
            }
        }
        if !spots.is_empty() {
            let (a, f) = rng.pick(&spots);
            apply(world, Move::Place(a.offset(f), source));
            apply(
                world,
                Move::Place(a, request(source_diode, Mount::Floor, f)),
            );
            let across = if rng.chance(1, 2) {
                rotate(f)
            } else {
                rotate(f).opposite()
            };
            planned.push(Move::Place(
                a.offset(f.opposite()),
                request(target, Mount::Floor, across),
            ));
        }
    }
    // 天井付き: 真下が空気の 2 層目の満杯の物を直に書き、その下へ天井付きのレバー・ボタンを置く手を後で出す。
    if lay.layers >= 2 && rng.chance(1, 2) {
        let spots: Vec<Pos> = lay
            .cells()
            .into_iter()
            .filter(|c| {
                c.y == 1
                    && world.get_state(*c).is_air()
                    && world.get_state(c.offset(Dir::Up)).is_air()
            })
            .collect();
        if !spots.is_empty() {
            let c = rng.pick(&spots);
            let top = StateId::parse(rng.pick(&CEILING_BLOCKS)).unwrap_or(StateId::AIR);
            apply(world, Move::Place(c.offset(Dir::Up), top));
            let attach: Vec<&Family> = FAMILIES.iter().filter(|f| f.attach).collect();
            let family = attach[rng.below(attach.len() as u32) as usize];
            planned.push(Move::Place(
                c,
                request(family, Mount::Ceiling, rng.pick(&FACINGS)),
            ));
        }
    }
    planned
}

/// 候補 `index` の 1 本。rest の候補が確かめを通らなければ None (欠番)。
pub(crate) fn candidate(kind: Kind, seed: u64, index: u32) -> Option<Circuit> {
    let mut rng = circuit_rng(seed, kind, index);
    let lay = layout(&mut rng);
    let (from, to) = (lay.from(), lay.to());
    let ticks = kind.ticks();
    let mut world = floor_world(lay);
    let mut blocks = board(&world, from, to);
    let mut inputs: Vec<(u32, Move)> = Vec::new();
    let mut planned: Vec<Move> = Vec::new();
    let mut composed_out: Vec<(u32, Move)> = Vec::new();
    if kind == Kind::Start {
        for _ in 0..8 + rng.below(17) {
            if let Some(mv) = random_move(
                &mut rng,
                &world,
                lay,
                Mix {
                    place: 80,
                    used: 15,
                },
            ) {
                apply(&mut world, mv);
                inputs.push((0, mv));
            }
        }
    } else {
        if kind == Kind::Rest {
            for _ in 0..6 + rng.below(15) {
                if let Some(mv) = random_move(
                    &mut rng,
                    &world,
                    lay,
                    Mix {
                        place: 75,
                        used: 25,
                    },
                ) {
                    apply(&mut world, mv);
                }
            }
            planned = compose(&mut rng, &mut world, lay);
            if !wait_quiet(&mut world, from, to) {
                return None;
            }
            blocks = board(&world, from, to);
            if !settles(&blocks, from, to) {
                return None;
            }
            world = new_world(Config::default());
            for (p, s) in &blocks {
                world.set_state_raw(*p, *s);
            }
        }
        let n = if kind == Kind::Live {
            10 + rng.below(21)
        } else {
            4 + rng.below(11)
        };
        let mut at: Vec<u32> = (0..n).map(|_| rng.below(ticks - 7)).collect();
        // 組んだ所への手は tick 0〜4 に
        let planned_at: Vec<u32> = planned.iter().map(|_| rng.below(5)).collect();
        at.extend(&planned_at);
        at.sort_unstable();
        let mut pending: Vec<(u32, Move)> = planned_at.into_iter().zip(planned).collect();
        pending.sort_by_key(|(t, _)| *t);
        let mut t = 0;
        let mut planned_left = pending.into_iter().peekable();
        for tick in at {
            while t < tick {
                t += 1;
                world.tick();
            }
            let mut composed = false;
            let mv = match planned_left.peek() {
                Some((pt, mv)) if *pt == tick => {
                    let mv = *mv;
                    planned_left.next();
                    composed = true;
                    allowed(&world, lay, mv).map(|_| mv)
                }
                _ => random_move(
                    &mut rng,
                    &world,
                    lay,
                    Mix {
                        place: 55,
                        used: 25,
                    },
                ),
            };
            if let Some(mv) = mv {
                apply(&mut world, mv);
                inputs.push((tick, mv));
                if composed {
                    composed_out.push((tick, mv));
                }
            }
        }
    }
    let name = format!("{}-{seed:x}-{index:05}", kind.name());
    let description = format!(
        "rse gen {} 種 0x{seed:x} の候補 {index} ({} 層・{} × {} の窓 ({}, {})・手 {})",
        kind.name(),
        lay.layers,
        lay.w,
        lay.d,
        lay.ox,
        lay.oz,
        inputs.len()
    );
    Some(Circuit {
        name,
        description,
        ticks,
        lay,
        blocks,
        inputs,
        planned: composed_out,
    })
}

fn pos_json(p: Pos) -> String {
    format!("[{}, {}, {}]", p.x, p.y, p.z)
}

/// 1 本の字 (欄の並び・1 行 1 ブロック・1 行 1 手・LF・末尾の改行 1 つ)。
pub(crate) fn render(c: &Circuit) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "{{");
    let _ = writeln!(s, "  \"name\": \"{}\",", c.name);
    let _ = writeln!(s, "  \"description\": \"{}\",", c.description);
    let _ = writeln!(s, "  \"ticks\": {},", c.ticks);
    let _ = writeln!(
        s,
        "  \"region\": {{\"from\": {}, \"to\": {}}},",
        pos_json(c.lay.from()),
        pos_json(c.lay.to())
    );
    let _ = writeln!(s, "  \"blocks\": [");
    for (i, (p, st)) in c.blocks.iter().enumerate() {
        let comma = if i + 1 < c.blocks.len() { "," } else { "" };
        let _ = writeln!(
            s,
            "    {{\"pos\": {}, \"block\": \"{st}\"}}{comma}",
            pos_json(*p)
        );
    }
    let _ = writeln!(s, "  ],");
    let _ = writeln!(s, "  \"inputs\": [");
    for (i, (t, mv)) in c.inputs.iter().enumerate() {
        let comma = if i + 1 < c.inputs.len() { "," } else { "" };
        let body = match mv {
            Move::Place(p, st) => format!(
                "\"pos\": {}, \"action\": \"place\", \"block\": \"{st}\"",
                pos_json(*p)
            ),
            Move::Use(p) => format!("\"pos\": {}, \"action\": \"use\"", pos_json(*p)),
            Move::Break(p) => format!("\"pos\": {}, \"action\": \"break\"", pos_json(*p)),
        };
        let _ = writeln!(s, "    {{\"tick\": {t}, {body}}}{comma}");
    }
    let _ = writeln!(s, "  ]");
    let _ = writeln!(s, "}}");
    s
}

/// `本数` 本を出す。候補の番号を 0 から順に試し、捨てた番号は欠番になる。候補 8 × 本数で届かなければ Err。
pub(crate) fn generate(
    kind: Kind,
    seed: u64,
    count: u32,
) -> (Vec<Circuit>, u32, Result<(), String>) {
    let mut out = Vec::new();
    let mut tried = 0;
    while (out.len() as u32) < count {
        if tried >= count.saturating_mul(8) {
            let message = format!(
                "{}: 候補 {tried} 本で {count} 本に届かない ({} 本)",
                kind.name(),
                out.len()
            );
            return (out, tried, Err(message));
        }
        if let Some(c) = candidate(kind, seed, tried) {
            out.push(c);
        }
        tried += 1;
    }
    (out, tried, Ok(()))
}

fn parse_seed(text: &str) -> Option<u64> {
    let digits = text.strip_prefix("0x").unwrap_or(text);
    (!digits.is_empty())
        .then(|| u64::from_str_radix(digits, 16).ok())
        .flatten()
}

fn usage() -> ExitCode {
    eprintln!(
        "使い方: rse gen rest|start|live <種 (16 進)> <本数> <書き出す先のフォルダ> | \
         rse gen check <手順のフォルダ> <F のフォルダ>"
    );
    ExitCode::from(2)
}

/// `rse gen` の入口。
pub fn main(args: &[String]) -> ExitCode {
    match args {
        [check, plans, fixtures] if check == "check" => check::run(plans, fixtures),
        [kind, seed, count, out] => {
            let Some(kind) = Kind::ALL.into_iter().find(|k| k.name() == kind) else {
                return usage();
            };
            let (Some(seed), Ok(count)) = (parse_seed(seed), count.parse::<u32>()) else {
                return usage();
            };
            if count == 0 {
                return usage();
            }
            write_all(kind, seed, count, out)
        }
        _ => usage(),
    }
}

fn write_all(kind: Kind, seed: u64, count: u32, out: &str) -> ExitCode {
    let dir = std::path::Path::new(out);
    if let Err(e) = std::fs::create_dir_all(dir) {
        eprintln!("{out}: 作れない: {e}");
        return ExitCode::FAILURE;
    }
    let (circuits, tried, reached) = generate(kind, seed, count);
    // 1 つでも同じ名前があれば、何も書かずに止まる (別の種の束を混ぜない)
    if let Some(c) = circuits
        .iter()
        .find(|c| dir.join(format!("{}.json", c.name)).exists())
    {
        eprintln!("{out}: {}.json がもうある (上書きしない)", c.name);
        return ExitCode::FAILURE;
    }
    for c in &circuits {
        let path = dir.join(format!("{}.json", c.name));
        if let Err(e) = std::fs::write(&path, render(c)) {
            eprintln!("{}: 書けない: {e}", path.display());
            return ExitCode::FAILURE;
        }
    }
    println!(
        "{}: 候補 {tried} 本のうち {} 本を書いた (捨てた {} 本)",
        kind.name(),
        circuits.len(),
        tried as usize - circuits.len()
    );
    match reached {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
