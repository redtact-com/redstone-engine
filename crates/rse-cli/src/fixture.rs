//! fixture の実行器 (19 §4.1・docs/architecture.md §6)。
//!
//! fixture は、実機で撮った「初めの盤面・入力・tick ごとの変化」である (conformance/fixtures/SOURCES.md)。
//! 実行器は盤面をそのまま置き、毎 tick、領域の全ブロックの blockstate の文字列を期待と比べる。
//!
//! - 規約は「state[t] は tick t の全相の後、tick t の入力の直後」
//!   (redstone-sim の tools/mc-harness/README.md の「tick 規約」・19 §4.1)。t は 0 から `ticks` まで。
//! - **初めの盤面は tick −1 の状態である**。t = 0 では tick を進めず、tick 0 の入力だけを適用して読む。
//!   tick を進めるのは t ≧ 1 だけ。26.3 のオラクル (redstone-sim の tools/gt-oracle の Driver。
//!   settle の最後に tick −1 を撮り、同じ tick の中で tick 0 の入力を入れて tick 0 を撮る) と、
//!   redstone-sim の TS の実行器 (packages/sim/src/fixture-driver.ts の runFixtureOnSim) と同じ数え方。
//!   t = 0 の前に 1 回進めると、予約を持ち込む fixture で 1 tick ずれる。
//! - 盤面は更新を出さずに置く (19 §4.2 の「そのまま」の型)。点いていないコンパレーターは、値 0 の BE と一緒に入る。
//! - **初めの盤面の点いたコンパレーターは断る** (実行器は新しい世界へ読むので、点いたコンパレーターを含む盤面は必ず断る。
//!   書く時点の状態と同じなら断らない、が効くのは窓口 rse_load の読み直しだけ)。BE の値を運ぶ欄 (comparators) をまだ
//!   読まないので、出力値が決まらない (docs/architecture.md §6)。今の表で当たるのは、点いたコンパレーターだけ (BE を持つ
//!   2 種目の行を足す PR が、文を分ける)。
//! - 期待は「変化のあった tick の差分」で書いてある。差分を積んだ盤面と、領域の全マスを比べる。
//!   書いていないマスは空気である。
//! - 期待の文字列は、書いてあるまま比べる。エンジンに合わせて直さない。
//! - 状態コードが立ったら不一致と同じに扱う (未実装の経路を黙って通らない)。
//! - 表に無いブロック・知らない入力は、エラーで止める (19 §11 の 5)。
//! - 読む入力は use・place・break で、どれもプレイヤーの操作 (区間 A。19 §4.1)。同じ tick の中は書いてある順に当てる。
//!   形は `{tick, pos, action: "place", block}` と `{tick, pos, action: "break"}` (V04 §8 と redstone-sim#458)。
//!   撮る側の欄 (hand)・setblock・範囲ほかは断る。
//! - **place の `block` は 26.3 の記録** (置いた直後に読み直した状態) で、期待である。
//!   - エンジンに渡す要求は、`block` の名前と、プレイヤーの操作で決まる値 (face・facing) だけにし、ほかは既定の値にする
//!     ([`request_of`])。記録をそのまま渡すと、答えをエンジンに教えることになる (点いて置かれるランプ・ダストの形ほか)。
//!   - 置いた後のマスを、`block` と全部の値で比べる。違えば「記録と違う place」として報告に出し、合わないとする。
//!   - 置く前と後でマスが変わらなければ、`block` と同じでも合わないとする。「(マスが変わらない)」の札が付くのは、断られた時と、
//!     受けた物がその入力の連鎖で消えた時である (V04 §4.13)。fixture の place は、26.3 で置けた物だけである。
//!   - 同じ tick の後の手に上書きされる物は、tick の終わりの盤面の比べには出ない。ここでだけ見える。
//! - 空気を壊す break は、受けて何もしない (V04 §4.14 の「空気を壊そうとした時」)。
//! - place と break の座標が領域の外・place の座標が高さの外か格子の枠の外なら、盤面を進める前に断る
//!   ([`Fixture::run_observed`])。領域の外は比べないので、そこへ置いた結果を誰も見ない。
//! - 断る順は「`ticks` を超える tick → 領域の外の入力 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠」。
//!   どれも、盤面を進める前。初めの盤面の 2 つは、1 マスも置く前に確かめ、当たれば必ずそこで止まる。
//! - startGameTime (撮った時の tick 0 の gameTime) は読むが、持つだけ。世界の時計は 0 から始まるままで、報告も変わらない。
//! - **読まない欄があれば、エラーで止める**。redstone-sim の fixture には、ここがまだ読まない欄
//!   (trustAuthored・scheduled・comparators・cooldowns・blocks の items ほか) を持つ物がある。
//!   黙って読み飛ばすと、違う比べ方のまま「一致」と出てしまう。
//! - skipUntil と skipReason は読む。skipUntil は、redstone-sim の TS の CI でその fixture を it.skip にする印
//!   (issue 番号ほかの ID)。skipReason はその理由の文で、単独では飛ばない。どちらも実機の正解ではない。
//!   文字列であることだけを確かめ、比べ方は変えない (tick 0 から `ticks` までの毎回、領域の全マス。
//!   合わなければ、印があっても合わないと出す)。
//! - 数は整数の字面だけを読む。`8.0`・`-0`・`1e1` は、tick にも座標にも使わずに断る
//!   (serde_json は 3 つとも浮動小数として読むので、整数として取り出せない)。
//!   f64 に収まらない数 (`1e400`・`2e308`・309 桁の整数ほか) は、どの欄にあっても、serde_json が JSON を読む所で断る
//!   (「JSON が読めない: number out of range at line … column …」)。
//! - `ticks` を超える tick の入力・期待・予約の列は断る。黙って読み飛ばすと、書いた期待を比べないまま「一致」と出る。
//! - queue (予約の列) と orderTotal (番号の合計) を持つ物は、予約も比べる ([`queue`])。書いてなければ比べない。
//! - wasm の実行器 (packages/engine-js/test/fixture.ts) も、同じ物を同じ文で断る。

use rse_engine::rse_core::input::{MarkedInput, sort_by_section};
use rse_engine::rse_core::state::block;
use rse_engine::{Config, Input, InputSection, Pos, StateId, Status, World, new_world};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;

mod queue;
use queue::{Queue, QueueReport, Watch};

/// 位置の鍵 (y・z・x の順に並ぶ)。
type Key = (i32, i32, i32);

fn key(pos: Pos) -> Key {
    (pos.y, pos.z, pos.x)
}

/// 読み込んだ fixture。
#[derive(Clone, Debug)]
pub struct Fixture {
    pub name: String,
    /// 撮った版 (例: "1.21.1")。入力の並べ方に使う。
    pub mc_version: String,
    /// 最後の tick。0 からこの値までを比べる。
    pub ticks: u32,
    /// 比べる領域の角 (両端を含む。成分ごとに from ≦ to)。
    pub from: Pos,
    pub to: Pos,
    /// 初めの盤面。
    pub blocks: Vec<(Pos, StateId)>,
    /// 入力。fixture に書いてある並びのまま持つ。place の状態は、書いてある記録のまま (要求に削るのは [`apply`])。
    pub inputs: Vec<(u32, MarkedInput)>,
    /// 期待。tick ごとの「位置と blockstate の文字列」。
    pub expect: Vec<(u32, Vec<(Pos, String)>)>,
    /// 撮った時の tick 0 の gameTime (startGameTime)。持つだけで、何にも使わない (冒頭の注)。
    #[cfg_attr(
        not(test),
        expect(dead_code, reason = "持つだけ。使う所ができたら、この印を外す")
    )]
    pub start_game_time: Option<u64>,
    /// 予約の列。書いてなければ比べない。
    pub queue: Option<Queue>,
}

/// 1 マスの不一致。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Mismatch {
    pub tick: u32,
    pub pos: Pos,
    pub expect: String,
    pub actual: String,
}

/// 記録と違う結果になった place (冒頭の注)。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct PlaceMismatch {
    pub tick: u32,
    pub pos: Pos,
    /// 記録 (fixture の `block`)。
    pub expect: StateId,
    /// 置いた後のマス。
    pub actual: StateId,
    /// 置く前と後で、マスが変わらない。
    pub unchanged: bool,
}

/// 実行の結果。
#[derive(Clone, Debug)]
pub struct Report {
    pub name: String,
    pub ticks: u32,
    /// tick を進めた回数。t = 0 では進めないので、`ticks` と同じになる。
    pub ticked: u32,
    /// 比べたマスの数 (tick ごとの領域の全マスの合計)。
    pub compared: usize,
    pub mismatches: Vec<Mismatch>,
    /// 状態コードが立った tick と、その値。
    pub statuses: Vec<(u32, Status)>,
    /// 記録と違う結果になった place (当てた順)。
    pub places: Vec<PlaceMismatch>,
    /// 予約の列の比べ (queue を持つ fixture だけ)。
    pub queue: Option<QueueReport>,
}

impl Report {
    /// 毎 tick の全マスが一致し、状態コードも立たず、place も記録と同じで、予約の列も合ったか (queue を持つ物だけ)。
    pub fn passed(&self) -> bool {
        self.mismatches.is_empty()
            && self.statuses.is_empty()
            && self.places.is_empty()
            && self.queue.as_ref().is_none_or(QueueReport::passed)
    }
}

/// 合わない tick と座標が分かる形で書く。行の並びは、頭の項と同じ (不一致 → 状態コード → place → 予約 → 番号の基準 → 番号の合計)。
/// 頭の 3 つ目からの項は、その違いがある時だけ書く。一致の時は、queue を持つ物だけ、予約の件数と番号の合計も書く。
impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.passed() {
            write!(
                f,
                "{}: 一致 (tick 0〜{}・{} マス",
                self.name, self.ticks, self.compared
            )?;
            if let Some(q) = &self.queue {
                write!(f, "・予約 {} 件・番号の合計 {}", q.compared, q.total.1)?;
            }
            return write!(f, ")");
        }
        write!(
            f,
            "{}: 不一致 {} マス・状態コード {} 件",
            self.name,
            self.mismatches.len(),
            self.statuses.len()
        )?;
        if !self.places.is_empty() {
            write!(f, "・記録と違う place {} 件", self.places.len())?;
        }
        if let Some(q) = &self.queue {
            if !q.wrong.is_empty() {
                write!(f, "・合わない予約 {} 件", q.wrong.len())?;
            }
            if q.base != 0 {
                write!(f, "・番号の基準が違う")?;
            }
            if q.total.0 != q.total.1 {
                write!(f, "・番号の合計が違う")?;
            }
        }
        for m in &self.mismatches {
            write!(
                f,
                "\n  tick {} ({}, {}, {}): 期待 {} / 実際 {}",
                m.tick, m.pos.x, m.pos.y, m.pos.z, m.expect, m.actual
            )?;
        }
        for (tick, status) in &self.statuses {
            let names: Vec<&str> = Status::ALL
                .iter()
                .filter(|(bit, _)| status.contains(*bit))
                .map(|(_, name)| *name)
                .collect();
            write!(f, "\n  tick {tick}: 状態コード {}", names.join(" | "))?;
        }
        for p in &self.places {
            let mark = if p.unchanged {
                " (マスが変わらない)"
            } else {
                ""
            };
            write!(
                f,
                "\n  tick {} の place ({}, {}, {}){mark}: 期待 {} / 実際 {}",
                p.tick, p.pos.x, p.pos.y, p.pos.z, p.expect, p.actual
            )?;
        }
        if let Some(q) = &self.queue {
            let show =
                |due: &Option<queue::Due>| due.map_or("なし".to_owned(), |d| d.to_string());
            for w in &q.wrong {
                write!(
                    f,
                    "\n  tick {} の予約 ({}, {}, {}) {}: 期待 {} / 実際 {}",
                    w.tick,
                    w.pos.x,
                    w.pos.y,
                    w.pos.z,
                    w.kind,
                    show(&w.expect),
                    show(&w.actual)
                )?;
            }
            if q.base != 0 {
                write!(f, "\n  番号の基準: 期待 0 / 実際 {}", q.base)?;
            }
            if q.total.0 != q.total.1 {
                write!(f, "\n  番号の合計: 期待 {} / 実際 {}", q.total.0, q.total.1)?;
            }
        }
        Ok(())
    }
}

/// 今読む欄 (上の段)。description・generated・skipUntil・skipReason は中身を使わないが、
/// 比べ方を変えない欄なので通す (skipUntil と skipReason は文字列であることだけを確かめる)。startGameTime は持つだけ。
const ROOT_KEYS: &[&str] = &[
    "name",
    "description",
    "mcVersion",
    "skipUntil",
    "skipReason",
    "ticks",
    "region",
    "blocks",
    "inputs",
    "expect",
    "queue",
    "orderTotal",
    "startGameTime",
    "generated",
];
const REGION_KEYS: &[&str] = &["from", "to"];
const BLOCK_KEYS: &[&str] = &["pos", "block"];
/// 入力の項目 (action が use の時)。
const USE_INPUT_KEYS: &[&str] = &["tick", "pos", "action"];
/// 入力の項目 (action が place の時)。撮る側の欄 (hand) は読まない。
const PLACE_INPUT_KEYS: &[&str] = &["tick", "pos", "action", "block"];
/// 入力の項目 (action が break の時)。
const BREAK_INPUT_KEYS: &[&str] = &["tick", "pos", "action"];
const EXPECT_KEYS: &[&str] = &["tick", "changes"];
const CHANGE_KEYS: &[&str] = &["pos", "block"];

/// 読まない欄があれば断る。`place` は、エラーに出す場所の名前。
/// 読まない欄は、名前の UTF-8 のバイト順に並べて出す (serde_json の Map の順)。wasm の実行器も同じ順。
fn only_known(value: &Value, place: &str, known: &[&str]) -> Result<(), String> {
    let object = value
        .as_object()
        .ok_or(format!("{place} がオブジェクトでない"))?;
    let extra: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|k| !known.contains(k))
        .collect();
    if extra.is_empty() {
        Ok(())
    } else {
        Err(format!("{place} に読まない欄がある: {}", extra.join(", ")))
    }
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a Value, String> {
    value.get(name).ok_or(format!("欄 {name} が無い"))
}

fn text(value: &Value, name: &str) -> Result<String, String> {
    field(value, name)?
        .as_str()
        .map(str::to_owned)
        .ok_or(format!("欄 {name} が文字列でない"))
}

/// 書いてなくてもよい文字列の欄。書いてあれば文字列であること (中身は使わない)。
fn optional_text(value: &Value, name: &str) -> Result<(), String> {
    match value.get(name) {
        None => Ok(()),
        Some(_) => text(value, name).map(drop),
    }
}

fn list<'a>(value: &'a Value, name: &str) -> Result<&'a Vec<Value>, String> {
    field(value, name)?
        .as_array()
        .ok_or(format!("欄 {name} が配列でない"))
}

/// tick の欄。0 以上の整数の字面で、u32 に収まる物だけを読む。
/// `8.0`・`-0`・`1e1` は serde_json が浮動小数として読むので、`as_u64` が値を返さず、ここで断る。
fn tick_of(value: &Value, name: &str) -> Result<u32, String> {
    field(value, name)?
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(format!("欄 {name} が 0 以上の整数でない"))
}

/// 大きな整数の欄 (startGameTime と、queue の order・orderTotal) の上限 (2^53 − 1)。
/// wasm の実行器の数 (f64) が、どの整数も字面のとおりに持てる所まで。
const MAX_SAFE: u64 = (1 << 53) - 1;

/// 書いてなくてもよい時刻の欄。書いてあれば、0 以上で [`MAX_SAFE`] 以下の整数の字面であること (null も断る)。
fn optional_game_time(value: &Value, name: &str) -> Result<Option<u64>, String> {
    let Some(value) = value.get(name) else {
        return Ok(None);
    };
    match value.as_u64() {
        Some(n) if n <= MAX_SAFE => Ok(Some(n)),
        _ => Err(format!("欄 {name} が 0 以上の整数でない")),
    }
}

/// place の記録 (置いた直後に読み直した状態) から、エンジンに渡す要求を作る (冒頭の注)。
/// 残すのは、ブロックと、プレイヤーの操作で決まる値 (面に付く素子の face と facing・リピーターの facing。V09 §4.1・V07 §4.13) だけで、
/// ほかは既定の値にする。操作で決まる値がほかにある素子を入れる時に、ここへ足す
/// (足し忘れると、置いた後のマスが記録と合わない)。
pub(crate) fn request_of(record: StateId) -> StateId {
    let block = record.block();
    ["face", "facing"]
        .into_iter()
        .filter_map(|name| block.prop(name))
        .fold(block.default_state(), |request, prop| {
            request.with_value(prop, record.value(prop))
        })
}

/// 入力 1 件を世界に当てる。立った状態コードと、記録と違う結果になった place (あれば) を返す。
fn apply(world: &mut World, tick: u32, marked: MarkedInput) -> (Status, Option<PlaceMismatch>) {
    let MarkedInput { section, input } = marked;
    let Input::Place { pos, state: expect } = input else {
        return (world.input(section, input).status, None);
    };
    let before = world.get_state(pos);
    let state = request_of(expect);
    let status = world.input(section, Input::Place { pos, state }).status;
    let actual = world.get_state(pos);
    let unchanged = actual == before;
    let wrong = PlaceMismatch {
        tick,
        pos,
        expect,
        actual,
        unchanged,
    };
    (status, (unchanged || actual != expect).then_some(wrong))
}

/// 座標の欄。i32 に収まる整数の字面 3 つだけを読む (`-0` ほかは、上の `tick_of` と同じく断る)。
fn pos_of(value: &Value, name: &str) -> Result<Pos, String> {
    let bad = || format!("欄 {name} が整数 3 つの配列でない");
    let parts = field(value, name)?.as_array().ok_or_else(bad)?;
    let coords: Vec<i32> = parts
        .iter()
        .filter_map(|n| n.as_i64().and_then(|n| i32::try_from(n).ok()))
        .collect();
    match (parts.len(), coords.as_slice()) {
        (3, [x, y, z]) => Ok(Pos::new(*x, *y, *z)),
        _ => Err(bad()),
    }
}

impl Fixture {
    /// fixture の JSON を読む。
    pub fn parse(json: &str) -> Result<Fixture, String> {
        let root: Value =
            serde_json::from_str(json).map_err(|e| format!("JSON が読めない: {e}"))?;
        only_known(&root, "fixture", ROOT_KEYS)?;
        let region = field(&root, "region")?;
        only_known(region, "region", REGION_KEYS)?;
        let (a, b) = (pos_of(region, "from")?, pos_of(region, "to")?);

        // 表に無いブロックは、全部集めてから断る (19 §3.1 の「未知」の段)。
        let mut blocks = Vec::new();
        let mut unknown: Vec<String> = Vec::new();
        for entry in list(&root, "blocks")? {
            only_known(entry, "blocks の項目", BLOCK_KEYS)?;
            let name = text(entry, "block")?;
            match StateId::parse(&name) {
                Ok(state) => blocks.push((pos_of(entry, "pos")?, state)),
                Err(_) => {
                    if !unknown.contains(&name) {
                        unknown.push(name);
                    }
                }
            }
        }
        if !unknown.is_empty() {
            return Err(format!("状態表に無いブロック: {}", unknown.join(", ")));
        }

        // use (右クリック)・place・break は、どれもプレイヤーの操作 (区間 A。19 §4.1)。
        // place の表に無いブロックは、blocks と同じく、全部の入力を読んでから断る (expect を読む前)。
        let mut inputs = Vec::new();
        for entry in list(&root, "inputs")? {
            let pos = pos_of(entry, "pos")?;
            let input = match text(entry, "action")?.as_str() {
                "use" => {
                    only_known(entry, "inputs の項目 (use)", USE_INPUT_KEYS)?;
                    Some(Input::Use { pos })
                }
                "place" => {
                    only_known(entry, "inputs の項目 (place)", PLACE_INPUT_KEYS)?;
                    let name = text(entry, "block")?;
                    match StateId::parse(&name) {
                        Ok(state) if state.is_air() => {
                            return Err("inputs の place の block が空気".to_owned());
                        }
                        Ok(state) => Some(Input::Place { pos, state }),
                        Err(_) => {
                            if !unknown.contains(&name) {
                                unknown.push(name);
                            }
                            None
                        }
                    }
                }
                "break" => {
                    only_known(entry, "inputs の項目 (break)", BREAK_INPUT_KEYS)?;
                    Some(Input::Break { pos })
                }
                other => return Err(format!("対応していない入力: {other}")),
            };
            let tick = tick_of(entry, "tick")?;
            let section = InputSection::A;
            inputs.extend(input.map(|input| (tick, MarkedInput { section, input })));
        }
        if !unknown.is_empty() {
            return Err(format!(
                "inputs の place に状態表に無いブロック: {}",
                unknown.join(", ")
            ));
        }

        let mut expect = Vec::new();
        for entry in list(&root, "expect")? {
            only_known(entry, "expect の項目", EXPECT_KEYS)?;
            let mut changes = Vec::new();
            for change in list(entry, "changes")? {
                only_known(change, "changes の項目", CHANGE_KEYS)?;
                changes.push((pos_of(change, "pos")?, text(change, "block")?));
            }
            expect.push((tick_of(entry, "tick")?, changes));
        }

        let queue = Queue::read(&root)?;

        // 読む順は wasm の実行器と同じにする (どちらの欄も崩れている時に、同じ文で断るため)。
        let name = text(&root, "name")?;
        let mc_version = text(&root, "mcVersion")?;
        let ticks = tick_of(&root, "ticks")?;
        // TS の CI の飛ばす印と、その理由の文。中身は使わず、比べ方を変えない (冒頭の注)。
        optional_text(&root, "skipUntil")?;
        optional_text(&root, "skipReason")?;
        let start_game_time = optional_game_time(&root, "startGameTime")?;
        Ok(Fixture {
            name,
            mc_version,
            ticks,
            from: Pos::new(a.x.min(b.x), a.y.min(b.y), a.z.min(b.z)),
            to: Pos::new(a.x.max(b.x), a.y.max(b.y), a.z.max(b.z)),
            blocks,
            inputs,
            expect,
            start_game_time,
            queue,
        })
    }

    /// tick `t` の入力を、適用する順で返す。
    ///
    /// 26.3 の読みでは、同じ境界の入力はコマンド (C) → プレイヤーの操作 (A) の順である。
    /// ただし 1.21.1 で撮った fixture は到着順で適用されていたので、26.3 で撮り直すまでは
    /// 書いてある並びのまま適用する (V01 §2.4 の「同じ境界の中の C と A の前後」)。
    pub(crate) fn inputs_at(&self, t: u32) -> Vec<MarkedInput> {
        let mut now: Vec<MarkedInput> = self
            .inputs
            .iter()
            .filter(|(tick, _)| *tick == t)
            .map(|(_, input)| *input)
            .collect();
        if !self.mc_version.starts_with("1.21") {
            sort_by_section(&mut now);
        }
        now
    }

    /// 領域の全マス。
    fn region(&self) -> impl Iterator<Item = Pos> + '_ {
        (self.from.y..=self.to.y).flat_map(move |y| {
            (self.from.z..=self.to.z)
                .flat_map(move |z| (self.from.x..=self.to.x).map(move |x| Pos::new(x, y, z)))
        })
    }

    /// `ticks` を超える tick の入力・期待・予約の列を断る (冒頭の注)。入力・期待・予約の列の順に見て、最初の 1 つを出す。
    fn check_ticks(&self) -> Result<(), String> {
        if let Some((tick, _)) = self.inputs.iter().find(|(tick, _)| *tick > self.ticks) {
            return Err(format!(
                "inputs の tick {tick} が ticks ({}) を超える",
                self.ticks
            ));
        }
        if let Some((tick, _)) = self.expect.iter().find(|(tick, _)| *tick > self.ticks) {
            return Err(format!(
                "expect の tick {tick} が ticks ({}) を超える",
                self.ticks
            ));
        }
        let columns = self.queue.iter().flat_map(|q| &q.columns);
        if let Some((tick, _)) = columns.into_iter().find(|(tick, _)| *tick > self.ticks) {
            return Err(format!(
                "queue の tick {tick} が ticks ({}) を超える",
                self.ticks
            ));
        }
        Ok(())
    }

    /// 領域の外の place と break を断る (冒頭の注)。書いてある順に見て、最初の 1 つを出す。
    /// use と、初めの盤面のブロックは、領域の外でもよい。
    fn check_region(&self) -> Result<(), String> {
        for (_, marked) in &self.inputs {
            let (action, pos) = match marked.input {
                Input::Place { pos, .. } => ("place", pos),
                Input::Break { pos } => ("break", pos),
                _ => continue,
            };
            let inside = (self.from.x..=self.to.x).contains(&pos.x)
                && (self.from.y..=self.to.y).contains(&pos.y)
                && (self.from.z..=self.to.z).contains(&pos.z);
            if !inside {
                return Err(format!(
                    "inputs の {action} ({}, {}, {}) が領域の外にある",
                    pos.x, pos.y, pos.z
                ));
            }
        }
        Ok(())
    }

    /// 初めの盤面を、1 マスも置く前に確かめる (冒頭の注)。確かめは 2 つで、当たれば必ず Err で戻る。
    ///
    /// - ア: 置けないマス (高さの外・格子の枠の外)。全部は書けない時に、先頭から伸ばした列で、最初に書けなくなるマスを出す
    ///   (1 マスずつ書いていった時に、最初に断られるマスと同じ)。
    /// - イ: 点いたコンパレーター (書く時点の状態が同じ物を除く。`first_unloadable_raw`)。アを通った時だけ見る。
    fn check_blocks(&self, world: &World) -> Result<(), String> {
        if !world.can_set_all_raw(self.blocks.iter().copied()) {
            let first = (1..=self.blocks.len())
                .find(|n| !world.can_set_all_raw(self.blocks[..*n].iter().copied()))
                .map_or(self.blocks.len(), |n| n - 1);
            let pos = self.blocks.get(first).map_or(Pos::new(0, 0, 0), |b| b.0);
            return Err(format!(
                "({}, {}, {}) に置けない (高さか格子の枠の外)",
                pos.x, pos.y, pos.z
            ));
        }
        if let Some(pos) = world.first_unloadable_raw(self.blocks.iter().copied()) {
            return Err(format!(
                "({}, {}, {}) の点いたコンパレーターを読み込めない (BE の値を運ぶ欄がまだ無い)",
                pos.x, pos.y, pos.z
            ));
        }
        Ok(())
    }

    /// 高さの外・格子の枠の外の place を断る (冒頭の注)。書いてある順に見て、最初の 1 つを出す。
    ///
    /// 枠 (1 辺 256 セクション) は、初めの盤面を置いた `world` に、place のマスを書いてある順に足した箱で見る
    /// (入力は世界の格子を広げるだけで、縮めない)。聞く時の状態は、空気でない決まった 1 つ (石) にする。
    fn check_room(&self, world: &World) -> Result<(), String> {
        let mut cells = Vec::new();
        for (_, marked) in &self.inputs {
            let Input::Place { pos, .. } = marked.input else {
                continue;
            };
            cells.push((pos, block::STONE.default_state()));
            if !world.can_set_all_raw(cells.iter().copied()) {
                return Err(format!(
                    "inputs の place ({}, {}, {}) に置けない (高さか格子の枠の外)",
                    pos.x, pos.y, pos.z
                ));
            }
        }
        Ok(())
    }

    /// 回して、毎 tick の領域の全マスを期待と比べる。
    ///
    /// `ticks` を超える tick・領域の外の place と break・初めの盤面の置けないマスと点いたコンパレーター・高さか格子の枠の外の
    /// place は、読んだ時でなく、ここで盤面を進める前に断る
    /// (ticks → 領域 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠の順)。回す所で確かめるので、読んだ後に写しを変えた試験でも、
    /// tick の繰り返しが届かない入力と期待や、比べない所への入力を黙って残さない。golden と events もここを通る。
    pub fn run(&self) -> Result<Report, String> {
        self.run_observed(|_, _| {})
    }

    /// [`Fixture::run`] と同じに回し、毎 tick、状態を読む時点 (tick t の相と、tick t の入力の後) で
    /// `observe` を呼ぶ。golden (crate::golden) が、その tick の事象の列と状態の要約を取る。
    pub fn run_observed(&self, mut observe: impl FnMut(u32, &mut World)) -> Result<Report, String> {
        self.check_ticks()?;
        self.check_region()?;
        let mut world = new_world(Config::default());
        // 期待の盤面。領域の全マスを空気で埋め、初めの盤面を載せる。
        let mut board: BTreeMap<Key, String> = self
            .region()
            .map(|pos| (key(pos), StateId::AIR.to_string()))
            .collect();
        self.check_blocks(&world)?;
        for (pos, state) in &self.blocks {
            // 上で全部書けると確かめたので、ここで断られることは無い。
            if !world.set_state_raw(*pos, *state) {
                return Err(format!(
                    "({}, {}, {}) に置けない (高さか格子の枠の外)",
                    pos.x, pos.y, pos.z
                ));
            }
            // 領域の外のブロックは置くだけで、比べない。
            let shown = state.to_string();
            if let Some(cell) = board.get_mut(&key(*pos)) {
                *cell = shown;
            }
        }

        self.check_room(&world)?;

        let mut report = Report {
            name: self.name.clone(),
            ticks: self.ticks,
            ticked: 0,
            compared: 0,
            mismatches: Vec::new(),
            statuses: Vec::new(),
            places: Vec::new(),
            queue: None,
        };
        let mut watch = self.queue.as_ref().map(|queue| Watch::new(queue, &world));
        for t in 0..=self.ticks {
            // 初めの盤面は tick −1 の状態。t = 0 では進めず、tick 0 の入力だけを適用する (冒頭の注)。
            let mut status = Status::OK;
            if t > 0 {
                status |= world.tick();
                report.ticked += 1;
            }
            for marked in self.inputs_at(t) {
                let (raised, wrong) = apply(&mut world, t, marked);
                status |= raised;
                report.places.extend(wrong);
            }
            if !status.is_ok() {
                report.statuses.push((t, status));
            }
            observe(t, &mut world);
            if let Some(watch) = &mut watch {
                watch.tick(t, &world);
            }
            for (tick, changes) in &self.expect {
                if *tick != t {
                    continue;
                }
                for (pos, block) in changes {
                    match board.get_mut(&key(*pos)) {
                        Some(cell) => *cell = block.clone(),
                        None => {
                            return Err(format!(
                                "tick {t} の期待 ({}, {}, {}) が領域の外にある",
                                pos.x, pos.y, pos.z
                            ));
                        }
                    }
                }
            }
            for pos in self.region() {
                let expect = &board[&key(pos)];
                let actual = world.get_state(pos).to_string();
                report.compared += 1;
                if *expect != actual {
                    report.mismatches.push(Mismatch {
                        tick: t,
                        pos,
                        expect: expect.clone(),
                        actual,
                    });
                }
            }
        }
        report.queue = watch.map(|watch| watch.finish(&world));
        Ok(report)
    }
}

/// JSON を読んで回す。
pub fn run_json(json: &str) -> Result<Report, String> {
    Fixture::parse(json)?.run()
}

#[cfg(test)]
mod tests;
