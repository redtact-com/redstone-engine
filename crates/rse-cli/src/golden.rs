//! 順序の指紋 (golden。19 §4.4) と、状態の要約。
//!
//! conformance/golden.tsv に、fixture の毎 tick を 1 行ずつ書く。1 行は「fixture・tick・順序のハッシュ・状態のハッシュ・
//! 事象の種類ごとの件数」で、tick t の行は、fixture の実行器が state[t] を読む時点までの分 (tick t の相と、tick t の入力)。
//!
//! - 順序のハッシュと件数は、rse-core の trace の事象の列から作る (`rse_core::trace::Fingerprint`)。trace の feature で
//!   組む時だけ作れる。
//! - 状態の要約は、世界の全状態 (19 §3.9 のうち、今の骨格にある物) を 1 つの字の列に書いて畳んだ FNV-1a (64 ビット)。
//!   trace あり・なしのどちらでも作れる。入れる物と並び:
//!   1. 空気でないマスの全部 (位置と blockstate の文字列。y・z・x の順)。比べる領域のマスと、変化の列に載ったマスから
//!      拾う (領域の外へ書いた物も入る)
//!   2. ゲーム時刻・時計・空の暗さ・予約順のカウンター (V01 §2.3・V02 §3.6)
//!   3. 動きを変える設定 (高さの範囲・連鎖の上限・1 tick の予約の上限・ブロックイベントの安全弁)
//!   4. 予約 tick の中身 (位置・種類・発火 tick・優先度・予約順) を、キューの鍵の順で (V02 §2.4・§5.4)
//!   5. ブロックイベントの列 (位置・種類・A・B) を、配る順で (V03 §7.3)
//!   - 入れない物: tick の境目で決まった値になる物 (handling_tick は偽・今 tick 分の予約の列と更新器のスタックは空。
//!     19 §3.9 の下の表) と、素子が世界ごとに持つ状態 (ダストの「評価中」の印。境目では偽)。BE と乱数は、
//!     入る段で足す
//! - 確かめ方は組み方で分かれる。
//!   - どちらの組み方でも、状態の要約の列を比べる (fixture の顔ぶれと、tick 0 から ticks までの行の並びも)。
//!   - trace あり: 加えて、golden の全部の字 (頭の注と列の名前も) を、作り直した字と比べる。1 字でも違えば合わない。
//!   - trace なし: 順序の列は作れないので、状態の要約の列だけ。
//!   - 2 つの組み方が同じ golden の状態の列と合うので、trace あり・なしで、全 fixture の毎 tick の状態の要約が同じになる
//!     (19 §4.4 の「2 つの版の全状態のハッシュが一致する」)。
//! - golden は自分の実装の記録で、正しさは保証しない。正しさは fixture の expect で決める。
//!   golden を変える PR は挙動の変更として扱い、典拠のメモの節を本文に書く (19 §4.4・docs/architecture.md §6)。

use crate::fixture::Fixture;
use rse_engine::{Pos, World};
use std::collections::BTreeSet;
use std::fmt::Write;

#[cfg(feature = "trace")]
use rse_engine::rse_core::trace::{Fingerprint, Kind, Record};

/// 位置の鍵 (y・z・x の順に並ぶ。fixture の実行器と同じ読む順)。
type Key = (i32, i32, i32);

fn key(pos: Pos) -> Key {
    (pos.y, pos.z, pos.x)
}

/// FNV-1a (64 ビット)。rse-core の trace の指紋と同じ式 (trace なしでも組めるよう、ここにも置く)。
struct Fnv(u64);

impl Fnv {
    fn new() -> Fnv {
        Fnv(0xcbf2_9ce4_8422_2325)
    }
}

impl Write for Fnv {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        for byte in s.bytes() {
            self.0 = (self.0 ^ byte as u64).wrapping_mul(0x0000_0100_0000_01b3);
        }
        Ok(())
    }
}

/// fixture の 1 tick 分。
#[derive(Clone, Debug)]
pub struct TickRow {
    pub tick: u32,
    /// 状態の要約。
    pub state: u64,
    /// その tick の事象の列 (実行した順)。
    #[cfg(feature = "trace")]
    pub records: Vec<Record>,
}

/// 世界の状態の要約の字 (冒頭の注の 1〜5)。`seen` は空気でないマスを含みうる位置の全部 (読む順に並ぶ)。
fn state_text(world: &World, seen: &BTreeSet<Key>) -> String {
    let mut out = String::new();
    // 1. マス。String への書き込みは失敗しない。
    for &(y, z, x) in seen {
        let state = world.get_state(Pos::new(x, y, z));
        if !state.is_air() {
            let _ = writeln!(out, "{x},{y},{z} {state}");
        }
    }
    // 2. 時刻とカウンター。
    let _ = writeln!(
        out,
        "time {} clock {} sky {} sub {}",
        world.game_time(),
        world.clock(),
        world.sky_darken(),
        world.sub_tick()
    );
    // 3. 設定。
    let config = world.config();
    let safety = config
        .block_event_safety
        .map_or("-".to_owned(), |n| n.to_string());
    let _ = writeln!(
        out,
        "config {} {} {} {} {safety}",
        config.min_y, config.height, config.max_chained_updates, config.max_ticks_per_tick
    );
    // 4. 予約 tick。
    for tick in world.scheduled_ticks() {
        let _ = writeln!(
            out,
            "tick {},{},{} {} {} {} {}",
            tick.pos.x,
            tick.pos.y,
            tick.pos.z,
            tick.kind.name(),
            tick.trigger,
            tick.priority as i8,
            tick.sub
        );
    }
    // 5. ブロックイベント。
    for event in world.block_event_queue() {
        let _ = writeln!(
            out,
            "event {},{},{} {} {} {}",
            event.pos.x,
            event.pos.y,
            event.pos.z,
            event.block.name(),
            event.a,
            event.b
        );
    }
    out
}

/// 世界の状態の要約 (冒頭の注)。[`state_text`] の字の FNV-1a。
fn state_summary(world: &World, seen: &BTreeSet<Key>) -> u64 {
    let mut hash = Fnv::new();
    // Fnv の書き込みは失敗しない。
    let _ = hash.write_str(&state_text(world, seen));
    hash.0
}

/// fixture 1 本を回し、毎 tick の行を作る。比べ方は実行器のまま (合わない fixture も、行は作る)。
pub fn observe(fixture: &Fixture) -> Result<Vec<TickRow>, String> {
    let mut seen: BTreeSet<Key> = BTreeSet::new();
    for y in fixture.from.y..=fixture.to.y {
        for z in fixture.from.z..=fixture.to.z {
            for x in fixture.from.x..=fixture.to.x {
                seen.insert((y, z, x));
            }
        }
    }
    let mut rows = Vec::new();
    fixture.run_observed(|tick, world| {
        // 変化の列に載ったマス (初めの盤面を含む) を拾う。取り出しても世界の挙動は変わらない。
        for change in world.drain_changes() {
            seen.insert(key(change.pos));
        }
        rows.push(TickRow {
            tick,
            state: state_summary(world, &seen),
            #[cfg(feature = "trace")]
            records: world.take_trace(),
        });
    })?;
    Ok(rows)
}

/// golden の頭 (注と列の名前)。作り直した字と比べるので、ここを変えると golden も書き直しになる。
#[cfg(feature = "trace")]
const HEADER: &str = "\
# 順序の指紋 (golden。19 §4.4)。手で直さない。書くのは
# `cargo run -p rse-cli --features trace -- golden write conformance/golden.tsv conformance/fixtures/*.json`。
# 1 行は fixture の 1 tick。state[t] を読む時点までの分 (tick t の相と、tick t の入力)。
# order: 事象の列のハッシュ (rse-core の trace の正規の文を 1 件 1 行で並べた字の FNV-1a 64)。
# state: 状態の要約 (空気でないマスの全部・時刻とカウンター・設定・予約 tick の中身・ブロックイベントの列の FNV-1a 64)。
# nc〜input: 事象の種類ごとの件数。
# golden を変える PR は挙動の変更として扱い、典拠のメモの節を本文に書く (docs/architecture.md §6)。
";

/// 列の名前 (頭の最後の行)。
const COLUMNS: [&str; 10] = [
    "fixture", "t", "order", "state", "nc", "su", "cu", "tick", "event", "input",
];

/// golden の全部の字を作る。`fixtures` は名前の順。
#[cfg(feature = "trace")]
pub fn render(fixtures: &[(String, Vec<TickRow>)]) -> String {
    let mut out = String::from(HEADER);
    out.push_str(&COLUMNS.join("\t"));
    out.push('\n');
    for (name, rows) in fixtures {
        for row in rows {
            let print = Fingerprint::of(&row.records);
            let _ = write!(
                out,
                "{name}\t{}\t{:016x}\t{:016x}",
                row.tick, print.hash, row.state
            );
            for kind in Kind::ALL {
                let _ = write!(out, "\t{}", print.count(kind));
            }
            out.push('\n');
        }
    }
    out
}

/// golden の 1 行 (データの行)。
struct Line<'a> {
    /// ファイルの中の行番号 (1 から)。
    number: usize,
    fixture: &'a str,
    tick: u32,
    state: &'a str,
}

/// データの行を読む (注の行と列の名前の行は飛ばす)。形が崩れた行は断る。
fn parse(text: &str) -> Result<Vec<Line<'_>>, String> {
    let mut lines = Vec::new();
    let mut columns = false;
    for (i, raw) in text.lines().enumerate() {
        let number = i + 1;
        if raw.starts_with('#') {
            continue;
        }
        let cells: Vec<&str> = raw.split('\t').collect();
        if !columns {
            if cells != COLUMNS {
                return Err(format!("golden の {number} 行目: 列の名前の行でない"));
            }
            columns = true;
            continue;
        }
        let tick = cells.get(1).and_then(|t| t.parse::<u32>().ok());
        let (Some(tick), 10) = (tick, cells.len()) else {
            return Err(format!("golden の {number} 行目: 10 列の行でない"));
        };
        lines.push(Line {
            number,
            fixture: cells[0],
            tick,
            state: cells[3],
        });
    }
    if !columns {
        return Err("golden に列の名前の行が無い".to_owned());
    }
    Ok(lines)
}

/// fixture の顔ぶれが golden と同じかを見る。違えば、違いを全部書く。
fn same_fixtures(lines: &[Line<'_>], fixtures: &[(String, Vec<TickRow>)]) -> Vec<String> {
    let in_golden: BTreeSet<&str> = lines.iter().map(|l| l.fixture).collect();
    let given: BTreeSet<&str> = fixtures.iter().map(|(name, _)| name.as_str()).collect();
    let mut problems = Vec::new();
    for name in given.difference(&in_golden) {
        problems.push(format!("{name}: golden に無い (golden write で足す)"));
    }
    for name in in_golden.difference(&given) {
        problems.push(format!("{name}: golden にあるが、渡した fixture に無い"));
    }
    problems
}

/// 状態の要約の列を比べる (どちらの組み方でも)。fixture の顔ぶれと、tick の行の並びも見る。
fn check_states(lines: &[Line<'_>], fixtures: &[(String, Vec<TickRow>)]) -> Vec<String> {
    let mut problems = same_fixtures(lines, fixtures);
    for (name, rows) in fixtures {
        let golden: Vec<&Line<'_>> = lines.iter().filter(|l| l.fixture == name).collect();
        if golden.is_empty() {
            continue;
        }
        if golden.len() != rows.len() || golden.iter().zip(rows).any(|(l, r)| l.tick != r.tick) {
            problems.push(format!(
                "{name}: golden の tick の並びが、回した tick (0〜{}) と違う",
                rows.len().saturating_sub(1)
            ));
            continue;
        }
        for (line, row) in golden.iter().zip(rows) {
            let actual = format!("{:016x}", row.state);
            if line.state != actual {
                problems.push(format!(
                    "{name}: tick {} (golden の {} 行目) の状態の要約が違う: golden {} / 実際 {actual}",
                    row.tick, line.number, line.state
                ));
            }
        }
    }
    problems
}

/// golden を確かめる。合わなければ、合わない所を全部 (行が違う所は、初めの 10 行まで) 返す。`fixtures` は名前の順。
///
/// 状態の要約の列は、どちらの組み方でも比べる。trace ありなら、全部の字も比べる (冒頭の注)。
pub fn check(golden: &str, fixtures: &[(String, Vec<TickRow>)]) -> Result<(), Vec<String>> {
    let lines = parse(golden).map_err(|e| vec![e])?;
    let mut problems = check_states(&lines, fixtures);
    problems.extend(text_differences(golden, fixtures));
    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems)
    }
}

/// 作り直した字と違う行 (初めの 10 行まで)。
#[cfg(feature = "trace")]
fn text_differences(golden: &str, fixtures: &[(String, Vec<TickRow>)]) -> Vec<String> {
    let actual = render(fixtures);
    let (want, got): (Vec<&str>, Vec<&str>) = (golden.lines().collect(), actual.lines().collect());
    let mut problems = Vec::new();
    let mut differ = 0;
    for i in 0..want.len().max(got.len()) {
        let (w, g) = (want.get(i).copied(), got.get(i).copied());
        if w == g {
            continue;
        }
        differ += 1;
        if differ <= 10 {
            problems.push(format!(
                "golden の {} 行目が違う:\n    golden {}\n    実際   {}",
                i + 1,
                w.unwrap_or("(無い)"),
                g.unwrap_or("(無い)")
            ));
        }
    }
    if differ > 10 {
        problems.push(format!("ほかに {} 行が違う", differ - 10));
    }
    // 行の終わりの改行の数だけが違う時も、字が違う。
    if differ == 0 && golden != actual {
        problems.push("golden の字が、行の終わりの改行で違う".to_owned());
    }
    problems
}

/// trace なしでは、字の全部は作れない (順序の列が無い)。
#[cfg(not(feature = "trace"))]
fn text_differences(_: &str, _: &[(String, Vec<TickRow>)]) -> Vec<String> {
    Vec::new()
}

/// 事象の列の JSON (`rse events`)。tick ごとに、指紋と、事象を実行した順で並べる。
#[cfg(feature = "trace")]
pub fn events_json(name: &str, rows: &[TickRow]) -> serde_json::Value {
    use rse_engine::Input;
    use rse_engine::rse_core::trace::{Event, dir_name, input_name, section_name};
    use serde_json::{Value, json};

    let at = |pos: Pos| json!([pos.x, pos.y, pos.z]);
    let event_json = |record: &Record| -> Value {
        let mut out = json!({
            "section": record.section.map(section_name),
            "kind": record.event.kind().name(),
        });
        let fields = match record.event {
            Event::Input(input) => {
                let mut fields = json!({ "input": input_name(&input) });
                match input {
                    Input::Use { pos } | Input::Break { pos } => fields["pos"] = at(pos),
                    Input::Place { pos, state } => {
                        fields["pos"] = at(pos);
                        fields["state"] = json!(state.to_string());
                    }
                    Input::SetBlock { pos, state, strict } => {
                        fields["pos"] = at(pos);
                        fields["state"] = json!(state.to_string());
                        fields["strict"] = json!(strict);
                    }
                }
                fields
            }
            Event::Nc {
                pos,
                state,
                src,
                moved,
            }
            | Event::Cu {
                pos,
                state,
                src,
                moved,
            } => json!({
                "pos": at(pos),
                "state": state.to_string(),
                "src": src.name(),
                "moved": moved,
            }),
            Event::Su {
                pos,
                state,
                dir,
                src,
                src_state,
            } => json!({
                "pos": at(pos),
                "state": state.to_string(),
                "dir": dir_name(dir),
                "src": at(src),
                "srcState": src_state.to_string(),
            }),
            Event::Tick {
                pos,
                state,
                priority,
            } => json!({ "pos": at(pos), "state": state.to_string(), "priority": priority as i8 }),
            Event::BlockEvent {
                pos,
                state,
                a,
                b,
                handled,
            } => json!({
                "pos": at(pos),
                "state": state.to_string(),
                "a": a,
                "b": b,
                "handled": handled,
            }),
        };
        if let (Value::Object(out), Value::Object(fields)) = (&mut out, fields) {
            out.extend(fields);
        }
        out
    };
    let ticks: Vec<Value> = rows
        .iter()
        .map(|row| {
            let print = Fingerprint::of(&row.records);
            let counts: serde_json::Map<String, Value> = Kind::ALL
                .iter()
                .map(|k| (k.name().to_owned(), json!(print.count(*k))))
                .collect();
            json!({
                "tick": row.tick,
                "order": format!("{:016x}", print.hash),
                "state": format!("{:016x}", row.state),
                "counts": counts,
                "events": row.records.iter().map(event_json).collect::<Vec<Value>>(),
            })
        })
        .collect();
    json!({ "fixture": name, "ticks": ticks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn conformance() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../conformance")
    }

    fn golden_text() -> String {
        std::fs::read_to_string(conformance().join("golden.tsv")).unwrap()
    }

    /// conformance/fixtures の全部を回した行 (ファイルの名前から `.json` を除いた名前の順)。
    fn observed() -> Vec<(String, Vec<TickRow>)> {
        let mut out: Vec<(String, Vec<TickRow>)> =
            std::fs::read_dir(conformance().join("fixtures"))
                .unwrap()
                .filter_map(|entry| {
                    let path = entry.unwrap().path();
                    let name = path
                        .file_name()?
                        .to_str()?
                        .strip_suffix(".json")?
                        .to_owned();
                    let json = std::fs::read_to_string(&path).unwrap();
                    Some((name, observe(&Fixture::parse(&json).unwrap()).unwrap()))
                })
                .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out
    }

    /// golden の `number` 行目 (1 から) の `column` 列目 (0 から) を `value` にした字。
    fn with_cell(text: &str, number: usize, column: usize, value: &str) -> String {
        let mut lines: Vec<String> = text.lines().map(str::to_owned).collect();
        let mut cells: Vec<&str> = lines[number - 1].split('\t').collect();
        cells[column] = value;
        lines[number - 1] = cells.join("\t");
        lines.join("\n") + "\n"
    }

    /// 初めのデータの行の行番号 (1 から)。
    fn first_data_line(text: &str) -> usize {
        parse(text).unwrap()[0].number
    }

    // conformance/fixtures の全部に golden の行があり、毎 tick合う。
    // trace ありは全部の字、trace なしは状態の要約の列を比べる。どちらも同じ golden と合うので、
    // trace あり・なしの状態の要約が、全 fixture の毎 tick で同じになる。
    #[test]
    fn golden_matches_every_fixture() {
        let fixtures = observed();
        assert!(!fixtures.is_empty());
        let text = golden_text();
        if let Err(problems) = check(&text, &fixtures) {
            panic!(
                "golden が合わない (挙動を変えたなら、典拠を書いて golden write で書き直す)\n{}",
                problems.join("\n")
            );
        }
        // fixture ごとに、tick 0 から ticks までの全部の行がある。
        let lines = parse(&text).unwrap();
        for (name, rows) in &fixtures {
            let ticks: Vec<u32> = lines
                .iter()
                .filter(|l| l.fixture == name)
                .map(|l| l.tick)
                .collect();
            let want: Vec<u32> = rows.iter().map(|r| r.tick).collect();
            assert_eq!(ticks, want, "{name}");
            assert_eq!(want.first(), Some(&0), "{name}");
        }
    }

    // 状態の要約の 1 字を変えると合わない (trace あり・なしのどちらでも)。
    #[test]
    fn a_changed_state_cell_fails() {
        let text = golden_text();
        let at = first_data_line(&text);
        let broken = with_cell(&text, at, 3, "0000000000000000");
        let problems = check(&broken, &observed()).unwrap_err();
        assert!(
            problems.iter().any(|p| p.contains(&format!("{at} 行目"))),
            "{problems:?}"
        );
    }

    // fixture の顔ぶれが違うと合わない。golden に無い fixture も、golden にだけある fixture も、名前を出す。
    #[test]
    fn a_missing_or_extra_fixture_fails() {
        let mut fixtures = observed();
        let (name, rows) = fixtures.remove(0);
        let problems = check(&golden_text(), &fixtures).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|p| p.starts_with(&format!("{name}: golden にあるが")))
        );
        fixtures.push(("zz-new".to_owned(), rows));
        let problems = check(&golden_text(), &fixtures).unwrap_err();
        assert!(
            problems
                .iter()
                .any(|p| p.starts_with("zz-new: golden に無い"))
        );
    }

    // 形の崩れた golden は断る (行の数を数え違えて、黙って通さない)。
    #[test]
    fn malformed_golden_is_refused() {
        let fixtures = observed();
        let text = golden_text();
        let at = first_data_line(&text);
        let mut lines: Vec<&str> = text.lines().collect();
        lines[at - 1] = "lever-wire-lamp\t0\tx";
        let broken = lines.join("\n");
        assert_eq!(
            check(&broken, &fixtures).unwrap_err(),
            [format!("golden の {at} 行目: 10 列の行でない")]
        );
        assert_eq!(
            check("# 注だけ\n", &fixtures).unwrap_err(),
            ["golden に列の名前の行が無い"]
        );
    }

    // 状態の要約は、領域の外のマスとゲーム時刻も見る。
    #[test]
    fn state_summary_sees_outside_the_region_and_the_time() {
        let json = |extra: &str| {
            format!(
                r#"{{"name":"s","mcVersion":"1.21.1","ticks":2,"region":{{"from":[0,0,0],"to":[0,0,0]}},
                "blocks":[{{"pos":[0,0,0],"block":"minecraft:stone"}}{extra}],"inputs":[],
                "expect":[]}}"#
            )
        };
        let rows = |extra: &str| -> Vec<u64> {
            observe(&Fixture::parse(&json(extra)).unwrap())
                .unwrap()
                .iter()
                .map(|r| r.state)
                .collect()
        };
        let plain = rows("");
        let outside = rows(r#",{"pos":[5,0,0],"block":"minecraft:stone"}"#);
        assert_eq!(plain.len(), 3);
        // tick ごとにゲーム時刻が進むので、静かな盤面でも要約は毎 tick 変わる。
        assert!(plain[0] != plain[1] && plain[1] != plain[2]);
        assert!(plain.iter().zip(&outside).all(|(a, b)| a != b));
    }

    // 状態の要約の字は、マス・時刻とカウンター・設定・予約 tick の中身 (キューの鍵の順)・ブロックイベントの列を持つ。
    #[test]
    fn state_text_holds_the_whole_state() {
        use rse_engine::rse_core::TickPriority;
        use rse_engine::rse_core::state::block::REDSTONE_LAMP;
        use rse_engine::{Config, StateId, new_world};
        let mut world = new_world(Config::default());
        let (a, b) = (Pos::new(1, 0, 0), Pos::new(2, 0, 0));
        world.set_state_raw(a, StateId::parse("redstone_lamp[lit=true]").unwrap());
        world.schedule_tick(a, REDSTONE_LAMP, 4, TickPriority::Normal);
        world.schedule_tick(b, REDSTONE_LAMP, 2, TickPriority::High);
        world.block_event(a, REDSTONE_LAMP, 1, 2);
        let seen = BTreeSet::from([key(a), key(b)]);
        assert_eq!(
            state_text(&world, &seen),
            "1,0,0 redstone_lamp[lit=true]\n\
             time 0 clock 0 sky 0 sub 2\n\
             config -64 384 1000000 65536 -\n\
             tick 2,0,0 redstone_lamp 2 -1 1\n\
             tick 1,0,0 redstone_lamp 4 0 0\n\
             event 1,0,0 redstone_lamp 1 2\n"
        );
        // 重複で捨てた予約も予約順のカウンターを進める (V02 §3.6)。予約の中身が同じでも、要約が変わる。
        let before = state_summary(&world, &seen);
        assert!(!world.schedule_tick(a, REDSTONE_LAMP, 4, TickPriority::Normal));
        assert_ne!(state_summary(&world, &seen), before);
    }

    // trace ありでは、順序の列と件数の 1 字・頭の注の 1 字を変えても合わない。
    #[cfg(feature = "trace")]
    #[test]
    fn a_changed_order_count_or_comment_fails() {
        let text = golden_text();
        let fixtures = observed();
        let at = first_data_line(&text);
        for column in [2, 4, 9] {
            let cell = text
                .lines()
                .nth(at - 1)
                .unwrap()
                .split('\t')
                .nth(column)
                .unwrap();
            let other = if cell == "1" { "2" } else { "1" };
            let problems = check(&with_cell(&text, at, column, other), &fixtures).unwrap_err();
            assert!(
                problems.iter().any(|p| p.contains(&format!("{at} 行目"))),
                "列 {column}: {problems:?}"
            );
        }
        let problems = check(&text.replacen("手で直さない", "手で直す", 1), &fixtures).unwrap_err();
        assert!(
            problems.iter().any(|p| p.contains("1 行目")),
            "{problems:?}"
        );
    }

    // 件数の列の名前は、trace の事象の種類 (Kind::ALL) の名前と同じ並び。
    #[cfg(feature = "trace")]
    #[test]
    fn count_columns_follow_the_event_kinds() {
        let names: Vec<&str> = Kind::ALL.iter().map(|k| k.name()).collect();
        assert_eq!(COLUMNS[4..], names[..]);
    }

    // 作り直した golden は、件数が事象の列の数と合う。
    #[cfg(feature = "trace")]
    #[test]
    fn rendered_counts_follow_the_records() {
        let fixtures = observed();
        let text = render(&fixtures);
        let rows: Vec<&TickRow> = fixtures.iter().flat_map(|(_, rows)| rows).collect();
        let data: Vec<&str> = text.lines().skip(first_data_line(&text) - 1).collect();
        assert_eq!(data.len(), rows.len());
        for (line, row) in data.iter().zip(rows) {
            let counts: Vec<u32> = line
                .split('\t')
                .skip(4)
                .map(|c| c.parse().unwrap())
                .collect();
            assert_eq!(
                counts.iter().sum::<u32>() as usize,
                row.records.len(),
                "{line}"
            );
        }
    }

    // 事象の列の JSON: 入力の tick は、入力の事象 (区間 A) が相の事象の後に来て、その後の連鎖も区間 A を持つ。
    #[cfg(feature = "trace")]
    #[test]
    fn events_json_marks_the_input_span() {
        let fixtures = observed();
        let (name, rows) = fixtures
            .iter()
            .find(|(n, _)| n == "lever-wire-lamp")
            .unwrap();
        let json = events_json(name, rows);
        assert_eq!(json["fixture"], "lever-wire-lamp");
        let ticks = json["ticks"].as_array().unwrap();
        assert_eq!(ticks.len(), rows.len());
        let with_input: Vec<&serde_json::Value> =
            ticks.iter().filter(|t| t["counts"]["input"] != 0).collect();
        assert_eq!(with_input.len(), 1);
        let events = with_input[0]["events"].as_array().unwrap();
        let first = events.iter().position(|e| e["kind"] == "input").unwrap();
        assert!(events[..first].iter().all(|e| e["section"].is_null()));
        assert_eq!(events[first]["section"], "A");
        assert_eq!(events[first]["input"], "use");
        assert!(events[first..].iter().all(|e| e["section"] == "A"));
        assert!(events.len() > first + 1);
        // 入力の無い tick の事象は、どれも区間の印を持たない。
        for tick in ticks.iter().filter(|t| t["counts"]["input"] == 0) {
            let events = tick["events"].as_array().unwrap();
            assert!(events.iter().all(|e| e["section"].is_null()));
        }
    }
}
