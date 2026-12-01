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
//! - 盤面は更新を出さずに置く (19 §4.2 の「そのまま」の型)。
//! - 期待は「変化のあった tick の差分」で書いてある。差分を積んだ盤面と、領域の全マスを比べる。
//!   書いていないマスは空気である。
//! - 期待の文字列は、書いてあるまま比べる。エンジンに合わせて直さない。
//! - 状態コードが立ったら不一致と同じに扱う (未実装の経路を黙って通らない)。
//! - 表に無いブロック・知らない入力は、エラーで止める (19 §11 の 5)。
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
//! - `ticks` を超える tick の入力と期待は断る。黙って読み飛ばすと、書いた期待を比べないまま「一致」と出る。
//! - wasm の実行器 (packages/engine-js/test/fixture.ts) も、同じ物を同じ文で断る。

use rse_engine::rse_core::input::{MarkedInput, sort_by_section};
use rse_engine::{Config, Input, InputSection, Pos, StateId, Status, World, new_world};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;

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
    /// 入力。fixture に書いてある並びのまま持つ。
    pub inputs: Vec<(u32, MarkedInput)>,
    /// 期待。tick ごとの「位置と blockstate の文字列」。
    pub expect: Vec<(u32, Vec<(Pos, String)>)>,
}

/// 1 マスの不一致。
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Mismatch {
    pub tick: u32,
    pub pos: Pos,
    pub expect: String,
    pub actual: String,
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
}

impl Report {
    /// 毎 tick の全マスが一致し、状態コードも立たなかったか。
    pub fn passed(&self) -> bool {
        self.mismatches.is_empty() && self.statuses.is_empty()
    }
}

/// 合わない tick と座標が分かる形で書く。
impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.passed() {
            return write!(
                f,
                "{}: 一致 (tick 0〜{}・{} マス)",
                self.name, self.ticks, self.compared
            );
        }
        write!(
            f,
            "{}: 不一致 {} マス・状態コード {} 件",
            self.name,
            self.mismatches.len(),
            self.statuses.len()
        )?;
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
        Ok(())
    }
}

/// 今読む欄 (上の段)。description・generated・skipUntil・skipReason は中身を使わないが、
/// 比べ方を変えない欄なので通す (skipUntil と skipReason は文字列であることだけを確かめる)。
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
    "generated",
];
const REGION_KEYS: &[&str] = &["from", "to"];
const BLOCK_KEYS: &[&str] = &["pos", "block"];
/// 入力の項目 (action が use の時)。
const USE_INPUT_KEYS: &[&str] = &["tick", "pos", "action"];
const EXPECT_KEYS: &[&str] = &["tick", "changes"];
const CHANGE_KEYS: &[&str] = &["pos", "block"];

/// 読まない欄があれば断る。`place` は、エラーに出す場所の名前。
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

        let mut inputs = Vec::new();
        for entry in list(&root, "inputs")? {
            let pos = pos_of(entry, "pos")?;
            let marked = match text(entry, "action")?.as_str() {
                // 右クリックはプレイヤーの操作 (区間 A。19 §4.1)。
                "use" => {
                    only_known(entry, "inputs の項目 (use)", USE_INPUT_KEYS)?;
                    MarkedInput {
                        section: InputSection::A,
                        input: Input::Use { pos },
                    }
                }
                other => return Err(format!("対応していない入力: {other}")),
            };
            inputs.push((tick_of(entry, "tick")?, marked));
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

        // 読む順は wasm の実行器と同じにする (どちらの欄も崩れている時に、同じ文で断るため)。
        let name = text(&root, "name")?;
        let mc_version = text(&root, "mcVersion")?;
        let ticks = tick_of(&root, "ticks")?;
        // TS の CI の飛ばす印と、その理由の文。中身は使わず、比べ方を変えない (冒頭の注)。
        optional_text(&root, "skipUntil")?;
        optional_text(&root, "skipReason")?;
        Ok(Fixture {
            name,
            mc_version,
            ticks,
            from: Pos::new(a.x.min(b.x), a.y.min(b.y), a.z.min(b.z)),
            to: Pos::new(a.x.max(b.x), a.y.max(b.y), a.z.max(b.z)),
            blocks,
            inputs,
            expect,
        })
    }

    /// tick `t` の入力を、適用する順で返す。
    ///
    /// 26.3 の読みでは、同じ境界の入力はコマンド (C) → プレイヤーの操作 (A) の順である。
    /// ただし 1.21.1 で撮った fixture は到着順で適用されていたので、26.3 で撮り直すまでは
    /// 書いてある並びのまま適用する (V01 §2.4 の「同じ境界の中の C と A の前後」)。
    fn inputs_at(&self, t: u32) -> Vec<MarkedInput> {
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

    /// `ticks` を超える tick の入力と期待を断る (冒頭の注)。入力・期待の順に見て、最初の 1 つを出す。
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
        Ok(())
    }

    /// 回して、毎 tick の領域の全マスを期待と比べる。
    ///
    /// `ticks` を超える tick は、読んだ時でなく、ここで盤面を置く前に断る。回す所で確かめるので、
    /// 読んだ後に写しを変えた試験でも、tick の繰り返しが届かない入力と期待を黙って残さない。
    pub fn run(&self) -> Result<Report, String> {
        self.run_observed(|_, _| {})
    }

    /// [`Fixture::run`] と同じに回し、毎 tick、状態を読む時点 (tick t の相と、tick t の入力の後) で
    /// `observe` を呼ぶ。golden (crate::golden) が、その tick の事象の列と状態の要約を取る。
    pub fn run_observed(&self, mut observe: impl FnMut(u32, &mut World)) -> Result<Report, String> {
        self.check_ticks()?;
        let mut world = new_world(Config::default());
        // 期待の盤面。領域の全マスを空気で埋め、初めの盤面を載せる。
        let mut board: BTreeMap<Key, String> = self
            .region()
            .map(|pos| (key(pos), StateId::AIR.to_string()))
            .collect();
        for (pos, state) in &self.blocks {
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

        let mut report = Report {
            name: self.name.clone(),
            ticks: self.ticks,
            ticked: 0,
            compared: 0,
            mismatches: Vec::new(),
            statuses: Vec::new(),
        };
        for t in 0..=self.ticks {
            // 初めの盤面は tick −1 の状態。t = 0 では進めず、tick 0 の入力だけを適用する (冒頭の注)。
            let mut status = Status::OK;
            if t > 0 {
                status |= world.tick();
                report.ticked += 1;
            }
            for marked in self.inputs_at(t) {
                status |= world.input(marked.section, marked.input).status;
            }
            if !status.is_ok() {
                report.statuses.push((t, status));
            }
            observe(t, &mut world);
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
        Ok(report)
    }
}

/// JSON を読んで回す。
pub fn run_json(json: &str) -> Result<Report, String> {
    Fixture::parse(json)?.run()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// conformance/fixtures の置き場。
    fn fixture_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../conformance/fixtures")
    }

    /// conformance/fixtures の全部 (ファイルの名前から `.json` を除いた物と中身。名前の順)。
    /// 試験の時にフォルダを読むので、足した fixture も名指しせずに回る (wasm の実行器の試験と同じ読み方)。
    fn all_fixtures() -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = std::fs::read_dir(fixture_dir())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter_map(|path| {
                let file = path.file_name()?.to_str()?;
                let name = file.strip_suffix(".json")?.to_owned();
                Some((name, std::fs::read_to_string(&path).unwrap()))
            })
            .collect();
        out.sort();
        out
    }

    /// conformance/fixtures の 1 本の中身。
    fn read_fixture(name: &str) -> String {
        std::fs::read_to_string(fixture_dir().join(format!("{name}.json"))).unwrap()
    }

    /// SOURCES.md の表の 1 列目に書いた fixture の名前 (`.json` を除く。名前の順)。
    fn listed_in_sources() -> Vec<String> {
        let text = std::fs::read_to_string(fixture_dir().join("SOURCES.md")).unwrap();
        let mut names: Vec<String> = text
            .lines()
            .filter_map(|line| line.strip_prefix("| "))
            .filter_map(|rest| rest.split(" |").next())
            .filter_map(|cell| cell.strip_suffix(".json"))
            .map(str::to_owned)
            .collect();
        names.sort();
        names
    }

    /// lamp-off-delay の期待から t14 の消灯を抜いた JSON。合わない写しで、t14 から最後までランプの 1 マスが合わない
    /// (読んだ写しを変えるだけで、ファイルには触れない)。
    fn without_t14() -> String {
        let mut root: serde_json::Value =
            serde_json::from_str(&read_fixture("lamp-off-delay")).unwrap();
        root["expect"]
            .as_array_mut()
            .unwrap()
            .retain(|entry| entry["tick"] != 14);
        root.to_string()
    }

    /// 小さな fixture を、穴 (`TICKS`・`FROM`・`POS`・`INPUTS`・`EXPECT`) の一部だけ替えて回す。
    /// 替えない穴は既定の値で、既定のままなら一致する (石が 1 つ・t1 に空気を使う・t2 の期待は変化なし)。
    /// wasm の実行器の試験も、同じ形の物を使う。
    fn small(holes: &[(&str, &str)]) -> Result<Report, String> {
        run_json(&small_json(holes))
    }

    /// `small` の JSON (回さない)。
    fn small_json(holes: &[(&str, &str)]) -> String {
        let mut json = String::from(
            r#"{"name":"x","mcVersion":"26.3","ticks":TICKS,"region":{"from":FROM,"to":[1,0,0]},
            "blocks":[{"pos":POS,"block":"stone"}],"inputs":INPUTS,"expect":EXPECT}"#,
        );
        for (hole, default) in [
            ("TICKS", "2"),
            ("FROM", "[0,0,0]"),
            ("POS", "[0,0,0]"),
            ("INPUTS", r#"[{"tick":1,"pos":[1,0,0],"action":"use"}]"#),
            ("EXPECT", r#"[{"tick":2,"changes":[]}]"#),
        ] {
            let value = holes
                .iter()
                .find(|(h, _)| *h == hole)
                .map_or(default, |(_, v)| *v);
            json = json.replace(hole, value);
        }
        json
    }

    // 読むフォルダの顔ぶれは、SOURCES.md の表と同じ。実行器が 1 本を飛ばしても、表に書き忘れても落ちる。
    #[test]
    fn every_fixture_is_listed_in_sources() {
        let names: Vec<String> = all_fixtures().into_iter().map(|(name, _)| name).collect();
        assert_eq!(names, listed_in_sources());
        assert!(names.len() >= 4, "{names:?}");
    }

    // conformance/fixtures の全部が、毎 tick・領域の全マスで一致する。合わない物は、全部の報告を出してから落ちる。
    // tick を進めるのは t ≧ 1 だけで、比べるのは tick 0〜ticks の毎回、領域の全マス。
    #[test]
    fn every_fixture_matches_every_tick() {
        let mut failed = Vec::new();
        for (name, json) in all_fixtures() {
            let report = match run_json(&json) {
                Ok(report) => report,
                Err(e) => {
                    failed.push(format!("{name}: {e}"));
                    continue;
                }
            };
            if !report.passed() {
                failed.push(report.to_string());
            }
            let cells = Fixture::parse(&json).unwrap().region().count();
            assert_eq!(report.ticked, report.ticks, "{name}");
            assert_eq!(
                report.compared,
                (report.ticks as usize + 1) * cells,
                "{name}"
            );
        }
        assert!(failed.is_empty(), "{}", failed.join("\n"));
    }

    // 比べたマスの数。wasm の実行器の試験も同じ数を見る。
    // - lever-wire-lamp: レバー → ダスト 3 本 → ランプ。t2 に入れると、同じ tick にダストが 15・14・13 になり、ランプが点く。
    //   tick 0〜8 の 9 回 × 領域 5 × 2 × 2 = 20 マス。
    // - lamp-off-delay: 同じ回路。t2 に入れ、t10 に戻す。ダストは t10 に 0 へ戻り、ランプは 4gt 後の t14 に消える。
    //   tick 0〜18 の 19 回 × 20 マス。
    //   [実機 fixture。上の 2 本は、26.3 のオラクルで撮り直しても expect は同じ]
    // - attenuation-15-16: レバーに続くダスト 16 本。t2 に入れると、同じ tick に x=1〜15 が 15〜1 になり、x=16 は 0 のまま
    //   (ダストは隣のダストから 1 引いて読む。V06 §4.10 の手順 3)。t8 に戻すと、同じ tick に全部 0 へ戻る。
    //   tick 0〜12 の 13 回 × 領域 17 × 2 × 2 = 68 マス。
    // - instant-wire: レバーに続くダスト 15 本。t2 に入れると、同じ tick に全部が最後の値 (15〜1) になる
    //   (既定の評価器は近隣更新の連鎖の中で値を決め、予約 tick を使わない。V06 §4.12)。t8 に戻すと、同じ tick に全部 0。
    //   tick 0〜14 の 15 回 × 領域 16 × 2 × 2 = 64 マス。
    //   [実機 fixture。下の 2 本は 1.21.1 で撮り、26.3 では撮り直していない (SOURCES.md)]
    #[test]
    fn compared_counts_of_each_fixture() {
        for (name, count) in [
            ("lever-wire-lamp", 9 * 20),
            ("lamp-off-delay", 19 * 20),
            ("attenuation-15-16", 13 * 68),
            ("instant-wire", 15 * 64),
        ] {
            let report = run_json(&read_fixture(name)).unwrap();
            assert!(report.passed(), "{report}");
            assert_eq!(report.compared, count, "{name}");
        }
    }

    // 合わない時は、tick と座標と両方の文字列が出る。
    // 期待から t14 の消灯を抜くと、t14 から最後まで、ランプの 1 マスだけが合わない。
    // (読み込んだ fixture の写しを変えるだけで、ファイルの expect には触れない。)
    #[test]
    fn mismatch_reports_tick_and_position() {
        let mut fixture = Fixture::parse(&read_fixture("lamp-off-delay")).unwrap();
        fixture.expect.retain(|(tick, _)| *tick != 14);
        let report = fixture.run().unwrap();
        assert!(!report.passed());
        let ticks: Vec<u32> = report.mismatches.iter().map(|m| m.tick).collect();
        assert_eq!(ticks, [14, 15, 16, 17, 18]);
        for m in &report.mismatches {
            assert_eq!(m.pos, Pos::new(4, 1, 0));
            assert_eq!(m.expect, "redstone_lamp[lit=true]");
            assert_eq!(m.actual, "redstone_lamp[lit=false]");
        }
        let shown = report.to_string();
        assert!(shown.contains(
            "tick 14 (4, 1, 0): 期待 redstone_lamp[lit=true] / 実際 redstone_lamp[lit=false]"
        ));
    }

    // tick 0 と、領域の端の面 (z の上端・y の下端) も比べる。比べたマスの数 (compared) は比べる前に数えるので、
    // 数だけでは、端を比べ損ねても分からない。不一致が出る所を直に見る (読んだ写しを変えるだけで、ファイルには触れない)。
    // - 入力を t0 に動かすと、期待 (t2 に変わる) と、tick 0・1 にレバー・ダスト 3 本・ランプの 5 マスが合わない。
    // - 期待に z の上端 (2, 1, 1) を石に、y の下端 (2, 0, 0) を空気にする変化を t2 に足すと、t2 から最後まで、その 2 マスが合わない。
    // 領域は x 0〜4・y 0〜1・z 0〜1。x の両端・y の上端・z の下端は、下の late_input_is_caught と mismatch_reports_tick_and_position が見る。
    #[test]
    fn tick_zero_and_region_edges_are_compared() {
        let at = |report: &Report| -> Vec<(u32, Pos)> {
            report.mismatches.iter().map(|m| (m.tick, m.pos)).collect()
        };
        let mut early = Fixture::parse(&read_fixture("lever-wire-lamp")).unwrap();
        early.inputs[0].0 = 0;
        let want: Vec<(u32, Pos)> = [0, 1]
            .into_iter()
            .flat_map(|t| (0..=4).map(move |x| (t, Pos::new(x, 1, 0))))
            .collect();
        assert_eq!(at(&early.run().unwrap()), want);

        let mut edges = Fixture::parse(&read_fixture("lever-wire-lamp")).unwrap();
        edges.expect.push((
            2,
            vec![
                (Pos::new(2, 1, 1), "stone".to_owned()),
                (Pos::new(2, 0, 0), "air".to_owned()),
            ],
        ));
        let want: Vec<(u32, Pos)> = (2..=8)
            .flat_map(|t| [(t, Pos::new(2, 0, 0)), (t, Pos::new(2, 1, 1))])
            .collect();
        assert_eq!(at(&edges.run().unwrap()), want);
    }

    // 2 か所が崩れた写しは、読む順で先に当たる方の文を出す。読む順は、上の段の読まない欄 → region → blocks → inputs → expect →
    // name → mcVersion → ticks → skipUntil → skipReason で、回す前に inputs → expect の ticks、その後に盤面を置く。
    // ticks を超える入力が 2 つなら、書いてある並びの先の方 (小さい方ではない)。wasm の実行器の試験も同じ写しを見る。
    #[test]
    fn two_broken_spots_report_the_first_in_reading_order() {
        let json = read_fixture("lever-wire-lamp");
        let edit = |pairs: &[(&str, &str)]| {
            let mut copy = json.clone();
            for (from, to) in pairs {
                assert!(copy.contains(from), "{from}");
                copy = copy.replacen(from, to, 1);
            }
            run_json(&copy).unwrap_err()
        };
        let over = |tick: u32| format!(r#"{{"tick": {tick}, "pos": [0, 1, 0], "action": "use"}},"#);
        assert_eq!(
            edit(&[("{", r#"{"skipUntil": 1, "skipReason": 2, "#)]),
            "欄 skipUntil が文字列でない"
        );
        assert_eq!(
            edit(&[(r#""ticks": 8,"#, r#""ticks": 2.0, "skipUntil": 1,"#)]),
            "欄 ticks が 0 以上の整数でない"
        );
        assert_eq!(
            edit(&[
                (r#""name": "lever-wire-lamp","#, r#""name": 1,"#),
                (r#""ticks": 8,"#, r#""ticks": 8.0,"#)
            ]),
            "欄 name が文字列でない"
        );
        assert_eq!(
            edit(&[(
                r#""inputs": ["#,
                &format!(r#""inputs": [{}{}"#, over(10), over(9))
            )]),
            "inputs の tick 10 が ticks (8) を超える"
        );
        assert_eq!(
            edit(&[
                (r#""inputs": ["#, &format!(r#""inputs": [{}"#, over(9))),
                (
                    r#""blocks": ["#,
                    r#""blocks": [{"pos": [0, 400, 0], "block": "stone"},"#
                )
            ]),
            "inputs の tick 9 が ticks (8) を超える"
        );
    }

    // 入力を 1 tick 遅らせると、その tick の全部の変化が合わなくなる (入力の位相を見ている)。
    #[test]
    fn late_input_is_caught() {
        let mut fixture = Fixture::parse(&read_fixture("lever-wire-lamp")).unwrap();
        fixture.inputs[0].0 = 3;
        let report = fixture.run().unwrap();
        let at_tick_2: Vec<Pos> = report
            .mismatches
            .iter()
            .filter(|m| m.tick == 2)
            .map(|m| m.pos)
            .collect();
        assert_eq!(
            at_tick_2,
            (0..=4).map(|x| Pos::new(x, 1, 0)).collect::<Vec<_>>()
        );
        assert!(report.mismatches.iter().all(|m| m.tick == 2));
    }

    // 初めの盤面は tick −1 の状態で、t = 0 では tick を進めない。進めるのは t ≧ 1 の `ticks` 回だけ。
    // 今の素子 (レバー・ボタン・ダスト・ランプ・リピーター) は、予約 tick が無ければ tick を進めても変わらない。fixture は予約を
    // 持ち込めないので、t = 0 の前に 1 回進めても盤面に差が出ない。だから、進めた回数を直に確かめる。
    #[test]
    fn tick_zero_applies_inputs_without_ticking() {
        assert_eq!(
            run_json(&read_fixture("lever-wire-lamp")).unwrap().ticked,
            8
        );
        assert_eq!(
            run_json(&read_fixture("lamp-off-delay")).unwrap().ticked,
            18
        );
        // t0 に入れる。ticks = 0 なら 1 回も進めずに、入力の直後の盤面を比べる。
        let mut fixture = Fixture::parse(&read_fixture("lever-wire-lamp")).unwrap();
        fixture.inputs[0].0 = 0;
        fixture.expect[0].0 = 0;
        fixture.ticks = 0;
        let report = fixture.run().unwrap();
        assert!(report.passed(), "{report}");
        assert_eq!(report.ticked, 0);
        assert_eq!(report.compared, 20);
    }

    // 19 §4.2 の「点検」: 初めの盤面を置き、入力なしで 8 tick 空回しして、何も変わらないことを確かめる。
    // 「そのまま」の読み込みは、初めの盤面が静かであることが前提である。状態コードも立たない。
    // conformance/fixtures の全部で見る。
    #[test]
    fn initial_boards_are_quiet_for_eight_ticks() {
        for (name, json) in all_fixtures() {
            let mut fixture = Fixture::parse(&json).unwrap();
            fixture.inputs.clear();
            fixture.expect.clear();
            fixture.ticks = 8;
            let report = fixture.run().unwrap();
            assert!(report.passed(), "{report}");
            assert_eq!(report.compared, 9 * fixture.region().count(), "{name}");
        }
    }

    // 読まない欄があれば、エラーで止める。黙って読み飛ばさない。
    #[test]
    fn unread_fields_are_refused() {
        let json = read_fixture("lever-wire-lamp");
        let with = |from: &str, to: &str| {
            assert!(json.contains(from), "{from}");
            run_json(&json.replacen(from, to, 1)).unwrap_err()
        };
        assert_eq!(
            with(
                r#""ticks": 8,"#,
                r#""ticks": 8, "trustAuthored": true, "scheduled": [],"#
            ),
            "fixture に読まない欄がある: scheduled, trustAuthored"
        );
        assert_eq!(
            with(r#""block": "stone""#, r#""block": "stone", "items": []"#),
            "blocks の項目 に読まない欄がある: items"
        );
        assert_eq!(
            with(r#""action": "use""#, r#""action": "use", "face": "up""#),
            "inputs の項目 (use) に読まない欄がある: face"
        );
        for extra in ["trustAuthored", "scheduled", "comparators", "cooldowns"] {
            let err = with(r#""ticks": 8,"#, &format!(r#""ticks": 8, "{extra}": [],"#));
            assert_eq!(err, format!("fixture に読まない欄がある: {extra}"));
        }
    }

    // skipUntil と skipReason は読むが、比べ方を変えない。足しても報告は 1 字も変わらず、合否も変わらない
    // (一致する物は一致のまま、合わない物は合わないまま)。
    // 中身は文字列であることだけを確かめる。足した fixture でも、読まない欄 (trustAuthored) は今のまま断る。
    // (読み込む前の JSON の写しを変えるだけで、ファイルには触れない。)
    #[test]
    fn skip_fields_do_not_change_the_report() {
        let marks = r#"{"skipUntil": "I2", "skipReason": "TS の sim は不一致", "#;
        // 一致する全部に、合わない写し (lamp-off-delay から t14 を抜いた物) を足す。印があっても、合わない物は
        // 合わないと出す (TS の CI の「付けると飛ばす」を持ち込まない)。
        let mut sources = all_fixtures();
        sources.push(("lamp-off-delay から t14 を抜いた写し".into(), without_t14()));
        for (name, json) in sources {
            let plain = run_json(&json).unwrap();
            let marked = json.replacen('{', marks, 1);
            let got = run_json(&marked).unwrap();
            assert_eq!(got.to_string(), plain.to_string(), "{name}");
            assert_eq!(got.passed(), plain.passed(), "{name}");
            let reason_only = json.replacen('{', r#"{"skipReason": "x", "#, 1);
            let got = run_json(&reason_only).unwrap();
            assert_eq!(got.to_string(), plain.to_string(), "{name}");
            assert_eq!(got.passed(), plain.passed(), "{name}");
            let trusted = marked.replacen('{', r#"{"trustAuthored": true, "#, 1);
            assert_eq!(
                run_json(&trusted).unwrap_err(),
                "fixture に読まない欄がある: trustAuthored"
            );
        }
        // 合わない写しは、本当に合わない (上の比べが一致どうしの比べにならない)。
        let broken = run_json(&without_t14().replacen('{', marks, 1)).unwrap();
        assert!(!broken.passed());
        assert_eq!(broken.mismatches.len(), 5);
        let json = read_fixture("lever-wire-lamp");
        for (field, value) in [
            ("skipUntil", "146"),
            ("skipUntil", "null"),
            ("skipReason", "[]"),
        ] {
            let bad = json.replacen('{', &format!(r#"{{"{field}": {value}, "#), 1);
            assert_eq!(
                run_json(&bad).unwrap_err(),
                format!("欄 {field} が文字列でない")
            );
        }
    }

    // 数は整数の字面だけを読む。8.0・-0・1e1 は、tick にも座標にも使わずに断る。
    #[test]
    fn numbers_must_be_integer_literals() {
        assert!(small(&[]).unwrap().passed());
        for ticks in ["2.0", "-0", "2e0", "-1", "4294967296"] {
            assert_eq!(
                small(&[("TICKS", ticks)]).unwrap_err(),
                "欄 ticks が 0 以上の整数でない",
                "{ticks}"
            );
        }
        let input = |tick: &str| format!(r#"[{{"tick":{tick},"pos":[1,0,0],"action":"use"}}]"#);
        let expect = |tick: &str| format!(r#"[{{"tick":{tick},"changes":[]}}]"#);
        for tick in ["1.0", "-0", "1e0"] {
            assert_eq!(
                small(&[("INPUTS", &input(tick))]).unwrap_err(),
                "欄 tick が 0 以上の整数でない"
            );
            assert_eq!(
                small(&[("EXPECT", &expect(tick))]).unwrap_err(),
                "欄 tick が 0 以上の整数でない"
            );
        }
        for pos in ["[0,-0,0]", "[0.0,0,0]", "[0,0,1e0]", "[0,0,2147483648]"] {
            assert_eq!(
                small(&[("POS", pos)]).unwrap_err(),
                "欄 pos が整数 3 つの配列でない",
                "{pos}"
            );
            assert_eq!(
                small(&[("FROM", pos)]).unwrap_err(),
                "欄 from が整数 3 つの配列でない",
                "{pos}"
            );
        }
        // 負の整数と 0 の字面は読む (領域の外の石は置くだけで、比べない)。
        assert!(small(&[("POS", "[-1,0,-2147483648]")]).unwrap().passed());
        assert!(small(&[("INPUTS", &input("0"))]).unwrap().passed());
    }

    // f64 に収まらない数は、読む欄 (ticks) でも読まない欄 (description) でも、JSON を読む所で断る。
    // 下に 0 へ潰れる数 (1e-400) は読める (読む欄では、整数の字面でないので断る)。wasm の実行器の試験も同じ値を見る。
    #[test]
    fn numbers_out_of_f64_range_are_refused_when_reading_json() {
        let huge = "9".repeat(309);
        for value in ["1e400", "2e308", "-1e400", huge.as_str()] {
            let in_ticks = small(&[("TICKS", value)]).unwrap_err();
            let described = run_json(&small_json(&[]).replacen(
                '{',
                &format!(r#"{{"description": {value}, "#),
                1,
            ));
            for err in [in_ticks, described.unwrap_err()] {
                assert!(
                    err.starts_with("JSON が読めない: number out of range at line "),
                    "{value}: {err}"
                );
            }
        }
        assert_eq!(
            small(&[("TICKS", "1e-400")]).unwrap_err(),
            "欄 ticks が 0 以上の整数でない"
        );
        let described = small_json(&[]).replacen('{', r#"{"description": 1e-400, "#, 1);
        assert!(run_json(&described).unwrap().passed());
    }

    // `ticks` を超える tick の入力と期待は、黙って読み飛ばさずに断る。`ticks` と同じ tick は読む。
    #[test]
    fn ticks_beyond_ticks_are_refused() {
        let input = |tick: u32| format!(r#"[{{"tick":{tick},"pos":[1,0,0],"action":"use"}}]"#);
        let expect = |tick: u32| format!(r#"[{{"tick":{tick},"changes":[]}}]"#);
        assert_eq!(
            small(&[("INPUTS", &input(3))]).unwrap_err(),
            "inputs の tick 3 が ticks (2) を超える"
        );
        assert_eq!(
            small(&[("EXPECT", &expect(3))]).unwrap_err(),
            "expect の tick 3 が ticks (2) を超える"
        );
        // 両方が超える時は、入力の方を出す。
        assert_eq!(
            small(&[("INPUTS", &input(4)), ("EXPECT", &expect(3))]).unwrap_err(),
            "inputs の tick 4 が ticks (2) を超える"
        );
        assert!(small(&[("INPUTS", &input(2))]).unwrap().passed());
        // 読んだ後に写しの ticks を縮めても、回す所で断る (t2 の入力を残したまま ticks を 1 にする)。
        let mut fixture = Fixture::parse(&read_fixture("lever-wire-lamp")).unwrap();
        fixture.ticks = 1;
        assert_eq!(
            fixture.run().unwrap_err(),
            "inputs の tick 2 が ticks (1) を超える"
        );
    }

    // 表に無いブロックと知らない入力は、エラーで止める。
    #[test]
    fn unknown_blocks_and_inputs_are_refused() {
        let base = r#"{"name":"x","mcVersion":"26.3","ticks":1,
            "region":{"from":[0,0,0],"to":[0,0,0]},"blocks":BLOCKS,"inputs":INPUTS,"expect":[]}"#;
        let with = |blocks: &str, inputs: &str| {
            run_json(&base.replace("BLOCKS", blocks).replace("INPUTS", inputs))
        };
        let err = with(
            r#"[{"pos":[0,0,0],"block":"no_such_block"},
                {"pos":[0,1,0],"block":"another_unknown"},
                {"pos":[0,2,0],"block":"no_such_block"}]"#,
            "[]",
        )
        .unwrap_err();
        // 名前は出た順に並べ、重なりは 1 回 (名前順と逆に並べた盤面で見る)。
        assert_eq!(err, "状態表に無いブロック: no_such_block, another_unknown");
        let err = with("[]", r#"[{"tick":0,"pos":[0,0,0],"action":"place"}]"#).unwrap_err();
        assert_eq!(err, "対応していない入力: place");
        assert!(with("[]", "[]").unwrap().passed());
        assert!(run_json("{").is_err());
    }

    /// 0 から n-1 までの並べ替えを全部作る (辞書順)。
    fn permutations(n: usize) -> Vec<Vec<usize>> {
        if n == 0 {
            return vec![Vec::new()];
        }
        let mut out = Vec::new();
        for rest in permutations(n - 1) {
            for at in 0..n {
                let mut next = rest.clone();
                next.insert(at, n - 1);
                out.push(next);
            }
        }
        out.sort();
        out
    }

    // 初めの盤面を、置く入力で組む。fixture 2 本とも、床 (y=0) の 10 マスを更新なしで置いてから、
    // 上 (y=1) の 5 個 (レバー・ダスト 3 本・ランプ) を 120 通りの順で置く。
    // - どの順でも、領域の全マスが fixture の初めの盤面と文字列まで同じになる。予約は 0 で、状態コードも立たない。
    //   ダストの要求は既定の状態 (4 方向 none) で、形は置いた時の規則と形状更新が決める。
    // - そこから fixture の入力で回すと、更新なしで読んだ世界 (上の試験が expect と比べている世界) と、
    //   毎 tick 全マスが同じになる。
    // fixture のファイルは変えない。入力の action に置くを足さない (実機のハーネスに無い)。
    #[test]
    fn initial_boards_can_be_built_by_placing_in_any_order() {
        let orders = permutations(5);
        // 120 通りが全部違う順であること (数だけでは、同じ順が重なっても通る)。
        let distinct: std::collections::BTreeSet<&Vec<usize>> = orders.iter().collect();
        assert_eq!((orders.len(), distinct.len()), (120, 120));
        assert!(orders.iter().all(|o| {
            let mut sorted = o.clone();
            sorted.sort();
            sorted == [0, 1, 2, 3, 4]
        }));
        for name in ["lever-wire-lamp", "lamp-off-delay"] {
            let fixture = Fixture::parse(&read_fixture(name)).unwrap();
            let (floor, upper): (Vec<_>, Vec<_>) = fixture
                .blocks
                .iter()
                .copied()
                .partition(|(pos, _)| pos.y == 0);
            assert_eq!((floor.len(), upper.len()), (10, 5));
            let read_region = |world: &rse_engine::World| -> Vec<String> {
                fixture
                    .region()
                    .map(|pos| world.get_state(pos).to_string())
                    .collect()
            };
            // 比べる相手: 盤面をそのまま置いた世界。
            let settled = || {
                let mut world = new_world(Config::default());
                for (pos, state) in &fixture.blocks {
                    assert!(world.set_state_raw(*pos, *state));
                }
                world
            };
            let initial = read_region(&settled());
            for order in &orders {
                let mut world = new_world(Config::default());
                for (pos, state) in &floor {
                    assert!(world.set_state_raw(*pos, *state));
                }
                for i in order {
                    let (pos, state) = upper[*i];
                    // 周りで決まる値を捨てた要求にする。レバーは face と facing を運ぶので、そのまま。
                    let requested = if state.block() == rse_engine::rse_core::state::block::LEVER {
                        state
                    } else {
                        state.block().default_state()
                    };
                    let out = world.input(
                        InputSection::A,
                        Input::Place {
                            pos,
                            state: requested,
                        },
                    );
                    assert!(out.accepted, "{} {order:?}", fixture.name);
                    assert!(out.status.is_ok(), "{} {order:?}", fixture.name);
                }
                assert_eq!(read_region(&world), initial, "{} {order:?}", fixture.name);
                assert_eq!(world.scheduled_tick_count(), 0);
                assert_eq!(world.game_time(), 0);

                let mut twin = settled();
                for t in 0..=fixture.ticks {
                    if t > 0 {
                        assert!(world.tick().is_ok() && twin.tick().is_ok());
                    }
                    for marked in fixture.inputs_at(t) {
                        let a = world.input(marked.section, marked.input);
                        let b = twin.input(marked.section, marked.input);
                        assert_eq!(a, b);
                        assert!(a.status.is_ok());
                    }
                    assert_eq!(
                        read_region(&world),
                        read_region(&twin),
                        "{} {order:?} tick {t}",
                        fixture.name
                    );
                    assert_eq!(world.scheduled_tick_count(), twin.scheduled_tick_count());
                }
            }
        }
    }
}
