//! `rse gen check <手順のフォルダ> <F のフォルダ>`: gen の手順 P と、26.3 のオラクルで撮った F の対を比べる
//! (docs/random-circuits.md の「確かめる命令」)。
//!
//! - 手順の名前ごとに、同じ名前の F を探す。F が無ければ「撮れなかった」(食い違いに数える)。
//! - F が実行器で読めない・回せなければ「読めない」(食い違いに数える)。
//! - F の use と break の並びが手順と違うか、F の place が手順の place の部分列でなければ「対でない」
//!   (出し直した手順と古い F を対にした時に出る。(イ) の偽の食い違いと分ける)。
//! - (ア) F を今の実行器 (`Fixture::run`。queue と orderTotal の比べを含む) で回す。合わない時は報告の全文を出す。
//! - (イ) 手順をエンジンで回し、置けた手の並び (place は前と後でマスが変わった物の (tick・座標・置いた直後の状態)。
//!   use と break はそのまま) を F の inputs と、毎 tick の region の盤面を F の初めの盤面に expect を積んだ物と比べる。
//!   初めの盤面・ticks・region・name も比べる。入力で状態コードが立てば、合わないとする (実行器の決まりと同じ)。
//!   断りの副作用 (予約・番号) は見ない (rse-core と rse-engine の置く試験が持つ)。
//! - 手順に expect を足して実行器に渡す合否は使わない (正しいエンジンでも、撮った形と要求の形が違うので落ちる)。
//! - 手順は、読んだ JSON に mcVersion ("26.3") と空の expect を足してから `Fixture::parse` に通す (入力の読みを 2 つ置かない)。
//! - 最後に合計の行と、対だった本の混ぜた手の行を出す。
use super::{family_of, press_of, prop};
use crate::fixture::{Fixture, request_of};
use rse_engine::rse_core::state::SupportType;
use rse_engine::{Config, Dir, Input, Pos, StateId, Status, new_world};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::process::ExitCode;

/// 手順に足す欄の値 (写す側が足す物と同じ)。
const PLAN_VERSION: &str = "26.3";

/// 手順の欄 (この 6 つだけ。docs/random-circuits.md)。
const PLAN_KEYS: [&str; 6] = ["name", "description", "ticks", "region", "blocks", "inputs"];

/// 置けた手の並びの 1 件。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Step {
    Place(u32, Pos, StateId),
    Use(u32, Pos),
    Break(u32, Pos),
}

impl fmt::Display for Step {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Step::Place(t, p, s) => write!(f, "tick {t} ({}, {}, {}) place {s}", p.x, p.y, p.z),
            Step::Use(t, p) => write!(f, "tick {t} ({}, {}, {}) use", p.x, p.y, p.z),
            Step::Break(t, p) => write!(f, "tick {t} ({}, {}, {}) break", p.x, p.y, p.z),
        }
    }
}

/// 手順を読む。
pub(crate) fn parse_plan(json: &str) -> Result<Fixture, String> {
    let mut value: Value =
        serde_json::from_str(json).map_err(|e| format!("JSON が読めない: {e}"))?;
    let object = value.as_object_mut().ok_or("手順がオブジェクトでない")?;
    let extra: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|k| !PLAN_KEYS.contains(k))
        .collect();
    if !extra.is_empty() {
        return Err(format!("手順に読まない欄がある: {}", extra.join(", ")));
    }
    object.insert("mcVersion".into(), Value::from(PLAN_VERSION));
    object.insert("expect".into(), Value::Array(Vec::new()));
    Fixture::parse(&value.to_string())
}

/// F の inputs を置けた手の並びにする。
fn steps_of(f: &Fixture) -> Vec<Step> {
    f.inputs
        .iter()
        .map(|(t, marked)| match marked.input {
            Input::Place { pos, state } => Step::Place(*t, pos, state),
            Input::Use { pos } => Step::Use(*t, pos),
            // setblock は実行器が読む所で断るので、ここには来ない
            Input::Break { pos } | Input::SetBlock { pos, .. } => Step::Break(*t, pos),
        })
        .collect()
}

/// 対か: F の use・break の並びが手順と同じで、F の place が手順の place の部分列 (tick・座標・名前)。
pub(crate) fn paired(plan: &Fixture, f: &Fixture) -> Result<(), String> {
    let (p, q) = (steps_of(plan), steps_of(f));
    let others = |xs: &[Step]| -> Vec<Step> {
        xs.iter()
            .copied()
            .filter(|s| !matches!(s, Step::Place(..)))
            .collect()
    };
    if others(&p) != others(&q) {
        return Err("F の use と break の並びが手順と違う".into());
    }
    let mut want = p.iter().filter_map(|s| match s {
        Step::Place(t, pos, st) => Some((*t, *pos, st.block())),
        _ => None,
    });
    for s in &q {
        if let Step::Place(t, pos, st) = s {
            let key = (*t, *pos, st.block());
            if !want.any(|w| w == key) {
                return Err(format!("F の place ({s}) が手順に無い"));
            }
        }
    }
    Ok(())
}

/// 混ぜた手の数 (名前 → 数)。支えの無い手は手順の手、置いた瞬間に locked は F の place の `locked=true`、
/// 床付き・壁付き・天井付き (レバーとボタン) は置けた手を、押したマスの素子ごとに数える (docs/random-circuits.md の「本文に書く数」)。
pub(crate) type Mix = BTreeMap<String, usize>;

/// 付き方の名前 (混ぜた手の行の字)。
fn mount_name(face: &str) -> &'static str {
    match face {
        "floor" => "床",
        "wall" => "壁",
        _ => "天井",
    }
}

/// 混ぜた手の行で、0 でも出す組 (押したマスの素子 × 付き方)。押せる面を持つのは今の表の満杯の物だけ。
const MOUNT_SUPPORTS: [&str; 3] = ["redstone_block", "redstone_lamp", "stone"];

/// (イ) の結果。
pub(crate) struct Pair {
    pub(crate) placed: usize,
    pub(crate) problems: Vec<String>,
    pub(crate) mix: Mix,
}

/// (イ) 手順をエンジンで回し、F と比べる。
pub(crate) fn compare(plan: &Fixture, f: &Fixture) -> Pair {
    let mut problems = Vec::new();
    if plan.name != f.name {
        problems.push(format!("name が違う: 手順 {} / 記録 {}", plan.name, f.name));
    }
    if plan.ticks != f.ticks {
        problems.push(format!(
            "ticks が違う: 手順 {} / 記録 {}",
            plan.ticks, f.ticks
        ));
    }
    if (plan.from, plan.to) != (f.from, f.to) {
        problems.push("region が違う".into());
    }
    let start = |x: &Fixture| -> BTreeMap<(i32, i32, i32), StateId> {
        x.blocks
            .iter()
            .filter(|(_, s)| !s.is_air())
            .map(|(p, s)| ((p.y, p.z, p.x), *s))
            .collect()
    };
    if start(plan) != start(f) {
        problems.push("初めの盤面が違う".into());
    }
    let mut world = new_world(Config::default());
    for (p, s) in &plan.blocks {
        world.set_state_raw(*p, *s);
    }
    // 記録の盤面 (初めの盤面に expect を積む)
    let mut recorded: BTreeMap<(i32, i32, i32), String> = f
        .blocks
        .iter()
        .map(|(p, s)| ((p.y, p.z, p.x), s.to_string()))
        .collect();
    let air = StateId::AIR.to_string();
    let mut got: Vec<Step> = Vec::new();
    let mut mix = Mix::new();
    let mut statuses: Vec<(u32, Status)> = Vec::new();
    let mut wrong_cells = 0usize;
    let mut first_wrong: Option<String> = None;
    for t in 0..=plan.ticks {
        let mut status = Status::OK;
        if t > 0 {
            status |= world.tick();
        }
        for marked in plan.inputs_at(t) {
            match marked.input {
                Input::Place { pos, state } => {
                    let before = world.get_state(pos);
                    let (on, face) = press_of(state, pos);
                    let pressed = world.get_state(on);
                    if family_of(state).is_some_and(|f| f.needs_floor)
                        && face == Dir::Up
                        && !pressed.is_air()
                        && !pressed.is_face_sturdy(Dir::Up, SupportType::Full)
                    {
                        *mix.entry("支えの無い手".into()).or_default() += 1;
                    }
                    let request = Input::Place {
                        pos,
                        state: request_of(state),
                    };
                    status |= world.input(marked.section, request).status;
                    let after = world.get_state(pos);
                    if after != before {
                        got.push(Step::Place(t, pos, after));
                        if let Some(mount) = prop(after, "face") {
                            let key =
                                format!("{}付き ({})", mount_name(mount), pressed.block().name());
                            *mix.entry(key).or_default() += 1;
                        }
                    }
                }
                Input::Use { pos } => {
                    status |= world.input(marked.section, marked.input).status;
                    got.push(Step::Use(t, pos));
                }
                Input::Break { pos } | Input::SetBlock { pos, .. } => {
                    status |= world.input(marked.section, marked.input).status;
                    got.push(Step::Break(t, pos));
                }
            }
        }
        if !status.is_ok() {
            statuses.push((t, status));
        }
        for (tick, changes) in &f.expect {
            if *tick == t {
                for (p, block) in changes {
                    recorded.insert((p.y, p.z, p.x), block.clone());
                }
            }
        }
        for y in plan.from.y..=plan.to.y {
            for z in plan.from.z..=plan.to.z {
                for x in plan.from.x..=plan.to.x {
                    let actual = world.get_state(Pos::new(x, y, z)).to_string();
                    let expect = recorded.get(&(y, z, x)).unwrap_or(&air);
                    if *expect != actual {
                        wrong_cells += 1;
                        first_wrong.get_or_insert_with(|| {
                            format!("tick {t} ({x}, {y}, {z}): 記録 {expect} / 手順 {actual}")
                        });
                    }
                }
            }
        }
    }
    let want = steps_of(f);
    let locked = want
        .iter()
        .filter(|s| matches!(s, Step::Place(_, _, st) if prop(*st, "locked") == Some("true")))
        .count();
    if locked > 0 {
        mix.insert("置いた瞬間に locked".into(), locked);
    }
    if got != want {
        let n = got.iter().zip(&want).take_while(|(a, b)| a == b).count();
        let show = |s: Option<&Step>| s.map_or("なし".to_owned(), |s| s.to_string());
        problems.push(format!(
            "置けた手の並びが {} 手目から違う (手順 {} / 記録 {})",
            n + 1,
            show(got.get(n)),
            show(want.get(n))
        ));
    }
    if wrong_cells > 0 {
        problems.push(format!(
            "盤面が {wrong_cells} マス違う (最初: {})",
            first_wrong.unwrap_or_default()
        ));
    }
    for (t, status) in &statuses {
        let names: Vec<&str> = Status::ALL
            .iter()
            .filter(|(bit, _)| status.contains(*bit))
            .map(|(_, name)| *name)
            .collect();
        problems.push(format!("tick {t}: 状態コード {}", names.join(" | ")));
    }
    Pair {
        placed: got.len(),
        problems,
        mix,
    }
}

/// 1 本の結果。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Verdict {
    Same,
    /// (ア) か (イ) か両方。
    Differs {
        a: bool,
        b: bool,
    },
    NotCaptured,
    Unreadable,
    NotPaired,
}

/// 合計の数え方。
#[derive(Default, Debug, PartialEq, Eq)]
pub(crate) struct Tally {
    pub(crate) total: usize,
    pub(crate) same: usize,
    pub(crate) only_a: usize,
    pub(crate) only_b: usize,
    pub(crate) both: usize,
    pub(crate) not_captured: usize,
    pub(crate) unreadable: usize,
    pub(crate) not_paired: usize,
    pub(crate) orphans: usize,
    /// 対だった本の混ぜた手の和。
    pub(crate) mix: Mix,
}

impl Tally {
    pub(crate) fn add(&mut self, v: Verdict) {
        self.total += 1;
        match v {
            Verdict::Same => self.same += 1,
            Verdict::Differs { a: true, b: true } => self.both += 1,
            Verdict::Differs { a: true, b: false } => self.only_a += 1,
            Verdict::Differs { .. } => self.only_b += 1,
            Verdict::NotCaptured => self.not_captured += 1,
            Verdict::Unreadable => self.unreadable += 1,
            Verdict::NotPaired => self.not_paired += 1,
        }
    }

    pub(crate) fn passed(&self) -> bool {
        self.same == self.total && self.orphans == 0
    }

    /// 混ぜた手の行。(押したマスの素子 × 付き方) の 9 組は、0 でも出す (0 の組を見えるようにする)。
    pub(crate) fn mix_line(&self) -> String {
        let mut all = self.mix.clone();
        for face in ["floor", "wall", "ceiling"] {
            for support in MOUNT_SUPPORTS {
                all.entry(format!("{}付き ({support})", mount_name(face)))
                    .or_default();
            }
        }
        let parts: Vec<String> = all.iter().map(|(k, n)| format!("{k} {n}")).collect();
        let body = if parts.is_empty() {
            "なし".to_owned()
        } else {
            parts.join("・")
        };
        format!("混ぜた手: {body}")
    }
}

impl fmt::Display for Tally {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "合計: {} 本・一致 {}・合わない {} ((ア) だけ {}・(イ) だけ {}・両方 {})・撮れなかった {}・読めない {}・対でない {}・手順の無い F {}",
            self.total,
            self.same,
            self.only_a + self.only_b + self.both,
            self.only_a,
            self.only_b,
            self.both,
            self.not_captured,
            self.unreadable,
            self.not_paired,
            self.orphans
        )
    }
}

/// 1 本の結果と、出す行と、対だった本の混ぜた手。
pub(crate) struct One {
    pub(crate) verdict: Verdict,
    pub(crate) lines: Vec<String>,
    pub(crate) mix: Mix,
}

fn one(verdict: Verdict, line: String) -> One {
    One {
        verdict,
        lines: vec![line],
        mix: Mix::new(),
    }
}

/// 1 本を比べる。`f_json` が None なら撮れなかった。
pub(crate) fn check_one(name: &str, plan_json: &str, f_json: Option<&str>) -> One {
    let plan = match parse_plan(plan_json) {
        Ok(plan) => plan,
        Err(e) => return one(Verdict::Unreadable, format!("{name}: 読めない (手順): {e}")),
    };
    let Some(f_json) = f_json else {
        return one(
            Verdict::NotCaptured,
            format!("{name}: 撮れなかった (F が無い)"),
        );
    };
    let f = match Fixture::parse(f_json) {
        Ok(f) => f,
        Err(e) => return one(Verdict::Unreadable, format!("{name}: 読めない (F): {e}")),
    };
    if let Err(e) = paired(&plan, &f) {
        return one(Verdict::NotPaired, format!("{name}: 対でない: {e}"));
    }
    let report = match f.run() {
        Ok(report) => report,
        Err(e) => {
            return one(
                Verdict::Unreadable,
                format!("{name}: 読めない (F を回せない): {e}"),
            );
        }
    };
    let pair = compare(&plan, &f);
    let (a, b) = (!report.passed(), !pair.problems.is_empty());
    if !a && !b {
        let line = format!(
            "{name}: 一致 (置けた手 {}・{} tick)",
            pair.placed,
            plan.ticks + 1
        );
        return One {
            verdict: Verdict::Same,
            lines: vec![line],
            mix: pair.mix,
        };
    }
    let which = match (a, b) {
        (true, true) => "(ア)・(イ)",
        (true, false) => "(ア)",
        _ => "(イ)",
    };
    let mut lines = vec![format!("{name}: 合わない {which}")];
    if a {
        lines.push(report.to_string());
    }
    for p in &pair.problems {
        lines.push(format!("  (イ) {p}"));
    }
    One {
        verdict: Verdict::Differs { a, b },
        lines,
        mix: pair.mix,
    }
}

fn names_in(dir: &str) -> Result<Vec<String>, String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| format!("{dir}: 読めない: {e}"))?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .filter_map(|n| n.strip_suffix(".json").map(str::to_owned))
        .collect();
    names.sort();
    Ok(names)
}

/// `rse gen check` の入口。
pub(crate) fn run(plans: &str, fixtures: &str) -> ExitCode {
    let (plan_names, f_names) = match (names_in(plans), names_in(fixtures)) {
        (Ok(p), Ok(f)) => (p, f),
        (Err(e), _) | (_, Err(e)) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let mut tally = Tally::default();
    for name in &plan_names {
        let read = |dir: &str| std::fs::read_to_string(format!("{dir}/{name}.json")).ok();
        let result = match read(plans) {
            Some(plan) => check_one(name, &plan, read(fixtures).as_deref()),
            None => one(
                Verdict::Unreadable,
                format!("{name}: 読めない (手順のファイル)"),
            ),
        };
        tally.add(result.verdict);
        for (k, n) in result.mix {
            *tally.mix.entry(k).or_default() += n;
        }
        for line in result.lines {
            println!("{line}");
        }
    }
    for name in f_names
        .iter()
        .filter(|n| plan_names.binary_search(n).is_err())
    {
        tally.orphans += 1;
        println!("{name}: 手順の無い F");
    }
    println!("{tally}");
    println!("{}", tally.mix_line());
    if tally.passed() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
