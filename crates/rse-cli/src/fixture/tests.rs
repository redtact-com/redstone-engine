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

/// SOURCES.md の表の 1 列目に書いた fixture の名前 (`.json` を除く) と、「予約の列」の列が「あり」か (名前の順)。
/// 列は頭の行の名前で探す (列の並びが変わっても読める)。値は「あり」か「なし」で、ほかの字なら落ちる。
fn listed_in_sources() -> Vec<(String, bool)> {
    let text = std::fs::read_to_string(fixture_dir().join("SOURCES.md")).unwrap();
    let rows: Vec<Vec<&str>> = text
        .lines()
        .filter_map(|line| line.strip_prefix("| ")?.strip_suffix(" |"))
        .map(|rest| rest.split(" | ").collect())
        .collect();
    let head = rows.iter().find(|row| row[0] == "ファイル").unwrap();
    let queue = head.iter().position(|cell| *cell == "予約の列").unwrap();
    let mut out: Vec<(String, bool)> = rows
        .iter()
        .filter_map(|row| {
            let name = row[0].strip_suffix(".json")?;
            let queued = match row[queue] {
                "あり" => true,
                "なし" => false,
                other => panic!("{name}: 予約の列の値が「あり」か「なし」でない: {other}"),
            };
            Some((name.to_owned(), queued))
        })
        .collect();
    out.sort();
    out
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
    let fixtures = all_fixtures();
    let listed = listed_in_sources();
    let names: Vec<&str> = fixtures.iter().map(|(name, _)| name.as_str()).collect();
    let rows: Vec<&str> = listed.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, rows);
    assert!(names.len() >= 4, "{names:?}");
    // 「予約の列」の列と、JSON の queue・orderTotal の有無が同じ。写しから 2 つが落ちても (足されても)、
    // 実行器は「比べない」(「比べる」) として回り、ほかの試験と golden は気づかないため。
    for ((name, json), (_, queued)) in fixtures.iter().zip(&listed) {
        let root: serde_json::Value = serde_json::from_str(json).unwrap();
        let has = ["queue", "orderTotal"].map(|key| root.get(key).is_some());
        assert_eq!(
            has, [*queued; 2],
            "{name}: SOURCES.md の予約の列と、queue・orderTotal の有無"
        );
    }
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
// name → mcVersion → ticks → skipUntil → skipReason → startGameTime で、回す前に inputs → expect の ticks、その後に盤面を置く
// (place・break の項目と、領域・高さと枠の検査は、place_and_break_report_the_first_broken_spot が見る)。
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
        fixture.queue = Some(Queue::default());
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
        let described =
            run_json(&small_json(&[]).replacen('{', &format!(r#"{{"description": {value}, "#), 1));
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

// `ticks` を超える tick の入力・期待・予約の列は、黙って読み飛ばさずに断る。`ticks` と同じ tick は読む。
// 予約の列の分は、queue/tests.rs の bad_queues_are_refused で見る。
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
    let err = with("[]", r#"[{"tick":0,"pos":[0,0,0],"action":"setblock"}]"#).unwrap_err();
    assert_eq!(err, "対応していない入力: setblock");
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
// fixture のファイルは変えない。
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

// ---- 入力の place・break と startGameTime (#51)。wasm の実行器の試験も、同じ盤面と同じ文を見る ----
//
// 期待は自分で書いた物で、「実行器が崩れを見つけるか」だけに使う。26.3 の記録の fixture は conformance に入れる (#45 の PR 13 から)。

/// 穴 (`VERSION`・`TICKS`・`REGION`・`BLOCKS`・`INPUTS`・`EXPECT`) の一部だけを替えた盤面の JSON。
/// 既定は、石の床 (x 0〜2・y 0・z 0〜1) の (0, 1, 0) に入った床置きのレバー・領域 (0,0,0)〜(2,1,1)・ticks 0・入力も期待も無し。
fn board(holes: &[(&str, &str)]) -> String {
    let mut json = String::from(
        r#"{"name":"x","mcVersion":VERSION,"ticks":TICKS,"region":REGION,"blocks":BLOCKS,"inputs":INPUTS,"expect":EXPECT}"#,
    );
    for (hole, default) in [
        ("VERSION", r#""26.3""#),
        ("TICKS", "0"),
        ("REGION", r#"{"from":[0,0,0],"to":[2,1,1]}"#),
        ("BLOCKS", &blocks(&[])),
        ("INPUTS", "[]"),
        ("EXPECT", "[]"),
    ] {
        let value = holes
            .iter()
            .find(|(h, _)| *h == hole)
            .map_or(default, |(_, v)| *v);
        json = json.replace(hole, value);
    }
    json
}

/// 既定の盤面のブロックに、`extra` (座標と名前) を足した列。
fn blocks(extra: &[(&str, &str)]) -> String {
    let floor = ["0,0,0", "0,0,1", "1,0,0", "1,0,1", "2,0,0", "2,0,1"].map(|p| (p, "stone"));
    let lever = ("0,1,0", "lever[face=floor,facing=east,powered=true]");
    let all: Vec<String> = floor
        .iter()
        .chain([&lever])
        .chain(extra)
        .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#))
        .collect();
    list_of(&all)
}

fn list_of(items: &[String]) -> String {
    format!("[{}]", items.join(","))
}

fn place(tick: i32, pos: &str, block: &str) -> String {
    format!(r#"{{"tick":{tick},"pos":[{pos}],"action":"place","block":"{block}"}}"#)
}

/// place 以外の入力 (use・break ほか)。
fn act(tick: i32, pos: &str, action: &str) -> String {
    format!(r#"{{"tick":{tick},"pos":[{pos}],"action":"{action}"}}"#)
}

/// 期待の 1 tick 分。
fn changes(tick: u32, cells: &[(&str, &str)]) -> String {
    let cells: Vec<String> = cells
        .iter()
        .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#))
        .collect();
    format!(r#"{{"tick":{tick},"changes":{}}}"#, list_of(&cells))
}

/// 回した報告の全文か、断りの文。
fn text_of(json: &str) -> String {
    run_json(json).map_or_else(|e| e, |report| report.to_string())
}

/// 既定の盤面に入力だけを入れた報告の全文か、断りの文。
fn with_inputs(inputs: &[String]) -> String {
    text_of(&board(&[("INPUTS", &list_of(inputs))]))
}

fn wire(east: &str, north: &str, power: u8, south: &str, west: &str) -> String {
    format!("redstone_wire[east={east},north={north},power={power},south={south},west={west}]")
}

const LIT: &str = "redstone_lamp[lit=true]";
const UNLIT: &str = "redstone_lamp[lit=false]";
const LEVER_OFF: &str = "lever[face=floor,facing=east,powered=false]";
const REPEATER: &str = "repeater[delay=1,facing=west,locked=false,powered=false]";
const PASSED: &str = "x: 一致 (tick 0〜0・12 マス)";

// 同じ tick の入力は、書いてある順に当たる。順を替えると結果が変わる盤面で見る。
// ダスト (1,1,0) は入ったレバーの東。ランプ (2,1,0) はその東で、ダスト (1,1,1) が無い間は直線の延長に指される。
// ダスト (1,1,1) を置くと、1 本目の形が西と南になり、ランプを指さなくなる (V06 §2.1・§4.3)。
// 置く状態は、置く前の盤面で決まる (V04 §4.13 の手順 4・V11 §4.1)。点いて置かれたランプは 4 gt 後に消える (V11 §4.1)。
#[test]
fn inputs_run_in_written_order() {
    let straight = wire("side", "none", 15, "none", "side");
    let (bent, second) = (
        wire("none", "none", 15, "side", "side"),
        wire("none", "side", 14, "side", "none"),
    );
    let first = place(0, "1,1,0", &straight);
    let last = place(0, "1,1,1", &second);
    let run = |lamp: &str, inputs: &[String]| {
        let mut at_0 = vec![("1,1,0", bent.as_str()), ("1,1,1", second.as_str())];
        at_0.push(("2,1,0", lamp));
        let expect = [changes(0, &at_0), changes(4, &[("2,1,0", UNLIT)])];
        text_of(&board(&[
            ("TICKS", "4"),
            ("INPUTS", &list_of(inputs)),
            ("EXPECT", &list_of(&expect)),
        ]))
    };
    let lit = place(0, "2,1,0", LIT);
    let unlit = place(0, "2,1,0", UNLIT);
    let passed = "x: 一致 (tick 0〜4・60 マス)";
    assert_eq!(
        run(LIT, &[first.clone(), lit.clone(), last.clone()]),
        passed
    );
    assert_eq!(
        run(UNLIT, &[first.clone(), last.clone(), unlit.clone()]),
        passed
    );
    // 順だけを替えると、ランプの記録と、tick 0〜3 のランプのマスが合わない。
    let swapped = run(LIT, &[first.clone(), last.clone(), lit]);
    let cell = |t| format!("\n  tick {t} (2, 1, 0): 期待 {LIT} / 実際 {UNLIT}");
    let want = format!(
        "x: 不一致 4 マス・状態コード 0 件・記録と違う place 1 件{}{}{}{}\n  tick 0 の place (2, 1, 0): 期待 {LIT} / 実際 {UNLIT}",
        cell(0),
        cell(1),
        cell(2),
        cell(3)
    );
    assert_eq!(swapped, want);

    // use と place・break と place の前後。どれも区間 A なので、26.3 の fixture でも並べ替えない。
    let (use_lever, break_lever) = (act(0, "0,1,0", "use"), act(0, "0,1,0", "break"));
    let lamp = |lamp: &str| place(0, "1,1,0", lamp);
    for (inputs, lever, lamp) in [
        ([use_lever.clone(), lamp(UNLIT)], LEVER_OFF, UNLIT),
        ([lamp(LIT), use_lever], LEVER_OFF, LIT),
        ([break_lever.clone(), lamp(UNLIT)], "air", UNLIT),
        ([lamp(LIT), break_lever], "air", LIT),
    ] {
        let expect = changes(0, &[("0,1,0", lever), ("1,1,0", lamp)]);
        let json = board(&[
            ("INPUTS", &list_of(&inputs)),
            ("EXPECT", &list_of(&[expect])),
        ]);
        assert_eq!(text_of(&json), PASSED, "{inputs:?}");
    }

    // tick 1 に置いて tick 2 に切ると、4 gt 後の tick 6 に消える。リピーターは、入力のある所に置くと 1 gt 後に点く (V07 §4.13)。
    let late = [place(1, "1,1,0", LIT), act(2, "0,1,0", "use")];
    let expect = [
        changes(1, &[("1,1,0", LIT)]),
        changes(2, &[("0,1,0", LEVER_OFF)]),
        changes(6, &[("1,1,0", UNLIT)]),
    ];
    let json = board(&[
        ("TICKS", "6"),
        ("INPUTS", &list_of(&late)),
        ("EXPECT", &list_of(&expect)),
    ]);
    assert_eq!(text_of(&json), "x: 一致 (tick 0〜6・84 マス)");
    let on = "repeater[delay=1,facing=west,locked=false,powered=true]";
    let expect = list_of(&[
        changes(0, &[("1,1,0", REPEATER)]),
        changes(1, &[("1,1,0", on)]),
    ]);
    // 1.21.1 の fixture でも place を読む。block は `minecraft:` つきで、値を省いてもよい (blocks と同じ読み方。省いた値は既定)。
    for (version, block) in [
        (r#""26.3""#, REPEATER),
        (r#""1.21.1""#, REPEATER),
        (r#""26.3""#, "minecraft:repeater[facing=west]"),
    ] {
        let json = board(&[
            ("VERSION", version),
            ("TICKS", "1"),
            ("INPUTS", &list_of(&[place(0, "1,1,0", block)])),
            ("EXPECT", &expect),
        ]);
        assert_eq!(text_of(&json), "x: 一致 (tick 0〜1・24 マス)", "{block}");
    }
}

// 既定でない face と facing の物 (壁付きのレバー・天井付きのボタン) も、記録のとおりに置かれる。
#[test]
fn face_and_facing_reach_the_engine() {
    let lever = "lever[face=wall,facing=south,powered=false]";
    let button = "stone_button[face=ceiling,facing=east,powered=false]";
    let json = board(&[
        ("REGION", r#"{"from":[0,0,0],"to":[2,2,1]}"#),
        ("BLOCKS", &blocks(&[("1,1,0", "stone"), ("2,2,0", "stone")])),
        (
            "INPUTS",
            &list_of(&[place(0, "1,1,1", lever), place(0, "2,1,0", button)]),
        ),
        (
            "EXPECT",
            &list_of(&[changes(0, &[("1,1,1", lever), ("2,1,0", button)])]),
        ),
    ]);
    assert_eq!(text_of(&json), "x: 一致 (tick 0〜0・18 マス)");
}

// エンジンに渡す要求は、ブロックと face・facing だけが記録のとおりで、ほかは既定の値 (状態表の全部)。
#[test]
fn request_keeps_only_what_the_player_decides() {
    use rse_engine::rse_core::state::STATE_COUNT;
    let mut kept = 0;
    for id in 0..STATE_COUNT as u16 {
        let record = StateId(id);
        let request = request_of(record);
        let block = record.block();
        assert_eq!(request.block(), block, "{record}");
        for (prop, def) in block.def().props.iter().enumerate() {
            let from = match def.name {
                "face" | "facing" => record,
                _ => block.default_state(),
            };
            assert_eq!(
                request.value(prop),
                from.value(prop),
                "{record} {}",
                def.name
            );
            kept += usize::from(request.value(prop) != block.default_state().value(prop));
        }
    }
    assert!(kept > 0);
    let parse = |text| StateId::parse(text).unwrap();
    for (record, request) in [
        (LIT, UNLIT),
        (
            "redstone_wire[east=side,north=up,power=15,south=side,west=side]",
            "redstone_wire",
        ),
        (
            "repeater[delay=4,facing=east,locked=true,powered=true]",
            "repeater[delay=1,facing=east,locked=false,powered=false]",
        ),
        (
            "lever[face=ceiling,facing=south,powered=true]",
            "lever[face=ceiling,facing=south,powered=false]",
        ),
        (
            "oak_button[face=floor,facing=west,powered=true]",
            "oak_button[face=floor,facing=west,powered=false]",
        ),
    ] {
        assert_eq!(request_of(parse(record)), parse(request), "{record}");
    }
}

// trace の入力の事象に載る状態 (エンジンに渡した物) も、削った要求である。tick 1 からも同じで、区間はどれも A。
#[cfg(feature = "trace")]
#[test]
fn traced_input_is_the_request() {
    use rse_engine::rse_core::trace::Event;
    let records = [
        (
            "1,1,0",
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]",
            "redstone_wire",
        ),
        ("2,1,0", LIT, UNLIT),
        (
            "2,1,1",
            "repeater[delay=4,facing=south,locked=true,powered=true]",
            "repeater[facing=south]",
        ),
    ];
    let inputs: Vec<String> = (0..)
        .zip(records)
        .map(|(t, (pos, record, _))| place(t, pos, record))
        .collect();
    let json = board(&[("TICKS", "2"), ("INPUTS", &list_of(&inputs))]);
    let fixture = Fixture::parse(&json).unwrap();
    let rows = crate::golden::observe(&fixture).unwrap();
    let given: Vec<StateId> = rows
        .iter()
        .flat_map(|row| &row.records)
        .filter_map(|record| match record.event {
            Event::Input(Input::Place { state, .. }) if record.section == Some(InputSection::A) => {
                Some(state)
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        given,
        records.map(|(_, _, request)| StateId::parse(request).unwrap())
    );
    // 記録のままの状態は、要求と違う (上の比べが同じ物どうしにならない)。
    assert_ne!(given[1], StateId::parse(LIT).unwrap());
}

/// 支えの無いリピーター (1, 2, 0) の真下に、天井付きのレバーを置く盤面。エンジンは受ける (リピーターの下面は支える) が、
/// 連鎖でリピーターが落ち、レバーも支えを失って消える (V04 §4.13 の「書き込みが真を返した後で…消えた場合」)。
fn vanishing() -> String {
    board(&[
        ("REGION", r#"{"from":[0,0,0],"to":[2,2,1]}"#),
        ("BLOCKS", &blocks(&[("1,2,0", REPEATER)])),
        (
            "INPUTS",
            &list_of(&[place(
                0,
                "1,1,0",
                "lever[face=ceiling,facing=north,powered=false]",
            )]),
        ),
        ("EXPECT", &list_of(&[changes(0, &[("1,2,0", "air")])])),
    ])
}

// 置いた後のマスを記録と全部の値で比べる。置く前と後で変わらなければ、記録と同じでも合わないとする。
#[test]
fn place_result_is_compared_with_the_record() {
    // マスが変わらない: 支えが無い・ほかのブロックがある・同じブロックがある・受けた物が連鎖で消える。
    let air = "x: 不一致 0 マス・状態コード 0 件・記録と違う place 1 件\n  tick 0 の place";
    let cross = wire("side", "side", 0, "side", "side");
    let no_support = board(&[
        ("BLOCKS", "[]"),
        ("INPUTS", &list_of(&[place(0, "1,1,0", &cross)])),
    ]);
    assert_eq!(
        text_of(&no_support),
        format!("{air} (1, 1, 0) (マスが変わらない): 期待 {cross} / 実際 air")
    );
    assert_eq!(
        with_inputs(&[place(0, "0,0,0", UNLIT)]),
        format!("{air} (0, 0, 0) (マスが変わらない): 期待 {UNLIT} / 実際 stone")
    );
    assert_eq!(
        with_inputs(&[place(0, "0,0,0", "stone")]),
        format!("{air} (0, 0, 0) (マスが変わらない): 期待 stone / 実際 stone")
    );
    assert_eq!(
        text_of(&vanishing()),
        format!(
            "{air} (1, 1, 0) (マスが変わらない): 期待 lever[face=ceiling,facing=north,powered=false] / 実際 air"
        )
    );

    // 値が違う: ランプの lit・ダストの形・リピーターの delay・locked。種類は同じ。盤面の期待は、エンジンの答えに合わせてある。
    let values = [
        ("1,1,0", UNLIT, LIT),
        (
            "1,1,0",
            "redstone_wire[east=none,north=none,power=15,south=none,west=side]",
            "redstone_wire[east=side,north=none,power=15,south=none,west=side]",
        ),
        (
            "1,1,0",
            "repeater[delay=4,facing=west,locked=false,powered=false]",
            REPEATER,
        ),
        (
            "1,1,0",
            "repeater[delay=1,facing=west,locked=true,powered=false]",
            REPEATER,
        ),
    ];
    for (pos, record, actual) in values {
        let json = board(&[
            ("INPUTS", &list_of(&[place(0, pos, record)])),
            ("EXPECT", &list_of(&[changes(0, &[(pos, actual)])])),
        ]);
        assert_eq!(
            text_of(&json),
            format!(
                "x: 不一致 0 マス・状態コード 0 件・記録と違う place 1 件\n  tick 0 の place (1, 1, 0): 期待 {record} / 実際 {actual}"
            )
        );
        assert!(!run_json(&json).unwrap().passed());
    }

    // 行には、その入力の tick と座標が出る。2 件あれば 2 行で、当てた順。盤面の不一致があれば、その後に出る。
    let json = board(&[
        ("TICKS", "3"),
        (
            "INPUTS",
            &list_of(&[place(3, "2,0,1", "stone"), place(1, "1,0,0", UNLIT)]),
        ),
        ("EXPECT", &list_of(&[changes(3, &[("2,1,1", "stone")])])),
    ]);
    assert_eq!(
        text_of(&json),
        format!(
            "x: 不一致 1 マス・状態コード 0 件・記録と違う place 2 件\n  tick 3 (2, 1, 1): 期待 stone / 実際 air\n  tick 1 の place (1, 0, 0) (マスが変わらない): 期待 {UNLIT} / 実際 stone\n  tick 3 の place (2, 0, 1) (マスが変わらない): 期待 stone / 実際 stone"
        )
    );
    // 同じ tick の 2 件目からも、同じマスの 2 件目も、後の手に上書きされた手も、当てた順に全部出る (startGameTime があっても、1.21.1 でも同じ)。
    // 記録は、JSON に書いてある字でなく、状態の名前で書く。
    for version in [r#""26.3""#, r#""1.21.1""#] {
        let json = board(&[
            ("VERSION", version),
            (
                "INPUTS",
                &list_of(&[
                    place(0, "1,1,0", "minecraft:redstone_lamp"),
                    act(0, "1,1,0", "break"),
                    place(0, "1,1,0", "stone"),
                    place(0, "1,0,0", UNLIT),
                    place(0, "0,0,0", "stone"),
                    place(0, "0,0,0", UNLIT),
                ]),
            ),
            ("EXPECT", &list_of(&[changes(0, &[("1,1,0", "stone")])])),
        ])
        .replacen('{', r#"{"startGameTime": 7, "#, 1);
        assert_eq!(
            text_of(&json),
            format!(
                "x: 不一致 0 マス・状態コード 0 件・記録と違う place 4 件\n  tick 0 の place (1, 1, 0): 期待 {UNLIT} / 実際 {LIT}\n  tick 0 の place (1, 0, 0) (マスが変わらない): 期待 {UNLIT} / 実際 stone\n  tick 0 の place (0, 0, 0) (マスが変わらない): 期待 stone / 実際 stone\n  tick 0 の place (0, 0, 0) (マスが変わらない): 期待 {UNLIT} / 実際 stone"
            )
        );
    }
    // 変わらない place の後も続けて回す (同じ tick の次の入力も、次の tick も)。
    let json = board(&[
        ("TICKS", "1"),
        (
            "INPUTS",
            &list_of(&[
                place(0, "1,0,0", "stone"),
                place(0, "1,1,0", "stone"),
                place(1, "2,1,0", "stone"),
            ]),
        ),
        (
            "EXPECT",
            &list_of(&[
                changes(0, &[("1,1,0", "stone")]),
                changes(1, &[("2,1,0", "stone")]),
            ]),
        ),
    ]);
    assert_eq!(
        text_of(&json),
        "x: 不一致 0 マス・状態コード 0 件・記録と違う place 1 件\n  tick 0 の place (1, 0, 0) (マスが変わらない): 期待 stone / 実際 stone"
    );
}

// 報告の 6 種の行。頭の 3 つ目からの項は違いがある時だけで、行の並びは頭と同じ。wasm の試験も同じ字を見る。
#[test]
fn report_lines_are_in_the_order_of_the_head() {
    let at = Pos::new(1, -2, 3);
    let parse = |text| StateId::parse(text).unwrap();
    let place = |tick, unchanged| PlaceMismatch {
        tick,
        pos: at,
        expect: parse(LIT),
        actual: parse("stone"),
        unchanged,
    };
    let mut report = Report {
        name: "r".to_owned(),
        ticks: 9,
        ticked: 9,
        compared: 120,
        mismatches: vec![Mismatch {
            tick: 5,
            pos: at,
            expect: "stone".to_owned(),
            actual: "air".to_owned(),
        }],
        statuses: vec![(6, Status::CHAIN_LIMIT | Status::SAFETY)],
        places: vec![place(7, false), place(8, true)],
        queue: None,
    };
    assert_eq!(
        report.to_string(),
        "r: 不一致 1 マス・状態コード 1 件・記録と違う place 2 件\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY\n  tick 7 の place (1, -2, 3): 期待 redstone_lamp[lit=true] / 実際 stone\n  tick 8 の place (1, -2, 3) (マスが変わらない): 期待 redstone_lamp[lit=true] / 実際 stone"
    );
    let queue = super::queue::QueueReport {
        compared: 4,
        wrong: vec![super::queue::Wrong {
            tick: 3,
            pos: at,
            kind: "repeater".to_owned(),
            expect: Some(super::queue::Due {
                delay: 2,
                priority: -1,
                order: 3,
            }),
            actual: None,
        }],
        base: 1,
        total: (5, 6),
    };
    report.queue = Some(queue.clone());
    report.places.truncate(1);
    assert_eq!(
        report.to_string(),
        "r: 不一致 1 マス・状態コード 1 件・記録と違う place 1 件・合わない予約 1 件・番号の基準が違う・番号の合計が違う\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY\n  tick 7 の place (1, -2, 3): 期待 redstone_lamp[lit=true] / 実際 stone\n  tick 3 の予約 (1, -2, 3) repeater: 期待 残り 2・優先度 -1・番号 3 / 実際 なし\n  番号の基準: 期待 0 / 実際 1\n  番号の合計: 期待 5 / 実際 6"
    );
    report.queue = None;
    report.places.clear();
    assert!(!report.passed());
    assert_eq!(
        report.to_string(),
        "r: 不一致 1 マス・状態コード 1 件\n  tick 5 (1, -2, 3): 期待 stone / 実際 air\n  tick 6: 状態コード CHAIN_LIMIT | SAFETY"
    );
    // どの 1 種だけでも、合わないとする。
    report.mismatches.clear();
    assert!(!report.passed());
    report.statuses.clear();
    assert!(report.passed());
    assert_eq!(report.to_string(), "r: 一致 (tick 0〜9・120 マス)");
    report.places.push(place(0, false));
    assert!(!report.passed());
    report.places.clear();
    let same = super::queue::QueueReport {
        compared: 4,
        total: (5, 5),
        ..Default::default()
    };
    let with_wrong = super::queue::QueueReport {
        wrong: queue.wrong.clone(),
        ..same.clone()
    };
    let with_base = |base| super::queue::QueueReport {
        base,
        ..same.clone()
    };
    let (below, above) = (with_base(-2), with_base(1));
    let with_total = super::queue::QueueReport {
        total: (5, 6),
        ..same.clone()
    };
    for (queue, want) in [
        (
            same,
            "r: 一致 (tick 0〜9・120 マス・予約 4 件・番号の合計 5)",
        ),
        (
            with_wrong,
            "r: 不一致 0 マス・状態コード 0 件・合わない予約 1 件\n  tick 3 の予約 (1, -2, 3) repeater: 期待 残り 2・優先度 -1・番号 3 / 実際 なし",
        ),
        (
            below,
            "r: 不一致 0 マス・状態コード 0 件・番号の基準が違う\n  番号の基準: 期待 0 / 実際 -2",
        ),
        (
            above,
            "r: 不一致 0 マス・状態コード 0 件・番号の基準が違う\n  番号の基準: 期待 0 / 実際 1",
        ),
        (
            with_total,
            "r: 不一致 0 マス・状態コード 0 件・番号の合計が違う\n  番号の合計: 期待 5 / 実際 6",
        ),
    ] {
        report.queue = Some(queue);
        assert_eq!(report.passed(), want.contains("一致 ("), "{want}");
        assert_eq!(report.to_string(), want);
    }
}

// 入力が立てた状態コードを捨てない。連鎖の上限 0 の世界では、ダストの place と break・レバーの use が CHAIN_LIMIT を立てる
// (置けた手でも立つ。盤面が合っていれば、捨てると黙って一致になる)。
#[test]
fn statuses_of_place_and_break_are_kept() {
    let pos = Pos::new(1, 1, 0);
    let marked = |input| MarkedInput {
        section: InputSection::A,
        input,
    };
    for (limit, want) in [(0, Status::CHAIN_LIMIT), (1000, Status::OK)] {
        let mut world = new_world(Config {
            max_chained_updates: limit,
            ..Config::default()
        });
        world.set_state_raw(Pos::new(1, 0, 0), block::STONE.default_state());
        let cross = StateId::parse(&wire("side", "side", 0, "side", "side")).unwrap();
        let (status, wrong) = apply(&mut world, 0, marked(Input::Place { pos, state: cross }));
        assert_eq!((status, wrong), (want, None), "place {limit}");
        let (status, wrong) = apply(&mut world, 0, marked(Input::Break { pos }));
        assert_eq!((status, wrong), (want, None), "break {limit}");
        assert!(world.get_state(pos).is_air());
        let (lever, off) = (Pos::new(1, 1, 1), StateId::parse(LEVER_OFF).unwrap());
        world.set_state_raw(Pos::new(1, 0, 1), block::STONE.default_state());
        world.set_state_raw(lever, off);
        let (status, wrong) = apply(&mut world, 0, marked(Input::Use { pos: lever }));
        assert_eq!((status, wrong), (want, None), "use {limit}");
    }
    // 回す所も、入力が立てた分を、その tick の状態コードとして報告に出す (読んだ写しの 1 手目を、いつも UNIMPLEMENTED を
    // 立てる setblock に替えて見る)。同じ tick の後の手 (空気への use) が 0 を返しても残る。
    let json = board(&[
        ("TICKS", "2"),
        (
            "INPUTS",
            &list_of(&[act(1, "1,1,0", "break"), act(1, "2,1,0", "use")]),
        ),
    ]);
    let mut fixture = Fixture::parse(&json).unwrap();
    fixture.inputs[0].1.input = Input::SetBlock {
        pos,
        state: block::STONE.default_state(),
        strict: false,
    };
    let report = fixture.run().unwrap();
    assert_eq!(report.statuses, [(1, Status::UNIMPLEMENTED)]);
    assert_eq!(
        report.to_string(),
        "x: 不一致 0 マス・状態コード 1 件\n  tick 1: 状態コード UNIMPLEMENTED"
    );
    // 状態コードが立った tick の予約も比べる。
    let queue = r#"{"queue":[{"tick":1,"entries":[{"pos":[0,1,0],"block":"stone","delay":1,"priority":0,"order":0}]}],"orderTotal":0}"#;
    fixture.queue = Queue::read(&serde_json::from_str(queue).unwrap()).unwrap();
    assert_eq!(
        fixture.run().unwrap().to_string(),
        "x: 不一致 0 マス・状態コード 1 件・合わない予約 1 件\n  tick 1: 状態コード UNIMPLEMENTED\n  tick 1 の予約 (0, 1, 0) stone: 期待 残り 1・優先度 0・番号 0 / 実際 なし"
    );
}

// 「マスが変わったか」は、孤立した所 (周りに落ちる物が無い所) では、エンジンの答え (accepted) と同じ。
// 同じでない盤面が 1 つある (vanishing)。受けた物が、その入力の連鎖で消える。
#[test]
fn unchanged_means_not_accepted_on_isolated_cells() {
    use rse_engine::rse_core::state::STATE_COUNT;
    let (mut accepted, mut refused) = (0, 0);
    for id in 0..STATE_COUNT as u16 {
        let state = request_of(StateId(id));
        if state.is_air() {
            continue;
        }
        // 床の上・床の中・支えの無い宙・天井の下。
        for pos in [
            Pos::new(1, 1, 1),
            Pos::new(1, 0, 1),
            Pos::new(1, 2, 1),
            Pos::new(5, 2, 5),
        ] {
            let mut world = new_world(Config::default());
            for (x, z) in (0..3).flat_map(|x| (0..3).map(move |z| (x, z))) {
                world.set_state_raw(Pos::new(x, 0, z), block::STONE.default_state());
            }
            world.set_state_raw(Pos::new(5, 3, 5), block::STONE.default_state());
            let before = world.get_state(pos);
            let out = world.input(InputSection::A, Input::Place { pos, state });
            assert_eq!(
                out.accepted,
                world.get_state(pos) != before,
                "{state} {pos:?}"
            );
            *(if out.accepted {
                &mut accepted
            } else {
                &mut refused
            }) += 1;
        }
    }
    assert!(accepted > 100 && refused > 100, "{accepted} {refused}");

    let fixture = Fixture::parse(&vanishing()).unwrap();
    let mut world = new_world(Config::default());
    for (pos, state) in &fixture.blocks {
        world.set_state_raw(*pos, *state);
    }
    let Input::Place { pos, .. } = fixture.inputs[0].1.input else {
        panic!("place でない")
    };
    let out = world.input(InputSection::A, fixture.inputs[0].1.input);
    assert!(out.accepted && out.status.is_ok());
    assert!(world.get_state(pos).is_air() && world.get_state(Pos::new(1, 2, 0)).is_air());
}

// 空気を壊す break は、受けて何もしない (V04 §4.14)。高さの外でも、領域の中なら同じ。壊して同じ物を置くのは、置けた手である。
#[test]
fn breaking_air_does_nothing() {
    assert_eq!(with_inputs(&[act(0, "1,1,0", "break")]), PASSED);
    let tall = board(&[
        ("REGION", r#"{"from":[0,-70,0],"to":[0,400,0]}"#),
        ("BLOCKS", "[]"),
        (
            "INPUTS",
            &list_of(&[act(0, "0,320,0", "break"), act(0, "0,-65,0", "break")]),
        ),
    ]);
    assert_eq!(text_of(&tall), "x: 一致 (tick 0〜0・471 マス)");
    assert_eq!(
        with_inputs(&[act(0, "1,0,1", "break"), place(0, "1,0,1", "stone")]),
        PASSED
    );
    let late = [act(2, "1,0,1", "break"), place(2, "1,0,1", "stone")];
    let json = board(&[("TICKS", "2"), ("INPUTS", &list_of(&late))]);
    assert_eq!(text_of(&json), "x: 一致 (tick 0〜2・36 マス)");
    // 壊せば空気になる。
    let lever = board(&[
        ("INPUTS", &list_of(&[act(0, "0,1,0", "break")])),
        ("EXPECT", &list_of(&[changes(0, &[("0,1,0", "air")])])),
    ]);
    assert_eq!(text_of(&lever), PASSED);
}

// 領域の外の place と break は断る (6 面とも)。領域の外の use と blocks は、今のまま通る。
#[test]
fn places_and_breaks_outside_the_region_are_refused() {
    for pos in [
        "-1, 0, 0", "3, 0, 0", "0, -1, 0", "0, 2, 0", "0, 0, -1", "0, 0, 2",
    ] {
        assert_eq!(
            with_inputs(&[place(0, pos, "stone")]),
            format!("inputs の place ({pos}) が領域の外にある")
        );
        assert_eq!(
            with_inputs(&[act(0, pos, "break")]),
            format!("inputs の break ({pos}) が領域の外にある")
        );
        assert_eq!(with_inputs(&[act(0, pos, "use")]), PASSED);
    }
    // 領域の角は中。
    for pos in ["0,0,0", "2,1,1"] {
        assert_eq!(
            text_of(&board(&[
                ("BLOCKS", "[]"),
                ("INPUTS", &list_of(&[place(0, pos, "stone")])),
                ("EXPECT", &list_of(&[changes(0, &[(pos, "stone")])])),
            ])),
            PASSED
        );
    }
    // 端が 0 でない領域。断るのは 3 手目。
    for (action, pos, input) in [
        ("place", "4, 0, 3", place(0, "4, 0, 3", "stone")),
        ("break", "5, 0, 2", act(0, "5, 0, 2", "break")),
    ] {
        let json = board(&[
            ("REGION", r#"{"from":[5,0,3],"to":[7,1,4]}"#),
            ("BLOCKS", "[]"),
            (
                "INPUTS",
                &list_of(&[act(0, "5,0,3", "use"), act(0, "7,1,4", "break"), input]),
            ),
        ]);
        assert_eq!(
            text_of(&json),
            format!("inputs の {action} ({pos}) が領域の外にある")
        );
    }
    let outside = board(&[("BLOCKS", &blocks(&[("9,9,9", "stone")]))]);
    assert_eq!(text_of(&outside), PASSED);
    // 2 つとも外なら、書いてある先の方 (種類にも tick にも依らない)。
    let (far, near) = (place(0, "8,0,0", "stone"), act(0, "0,9,0", "break"));
    assert_eq!(
        with_inputs(&[near.clone(), far.clone()]),
        "inputs の break (0, 9, 0) が領域の外にある"
    );
    assert_eq!(
        with_inputs(&[far, near]),
        "inputs の place (8, 0, 0) が領域の外にある"
    );
    let by_tick = [place(2, "8,0,0", "stone"), place(0, "7,0,0", "stone")];
    let json = board(&[("TICKS", "2"), ("INPUTS", &list_of(&by_tick))]);
    assert_eq!(text_of(&json), "inputs の place (8, 0, 0) が領域の外にある");
}

/// 長い領域 (x 0〜4096・y -70〜400 の 1 列ずつ) の JSON。ブロックは `blocks`、入力は `inputs`。
fn long(region: &str, blocks: &[(&str, &str)], inputs: &[String]) -> String {
    let cells: Vec<String> = blocks
        .iter()
        .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#))
        .collect();
    board(&[
        ("REGION", region),
        ("BLOCKS", &list_of(&cells)),
        ("INPUTS", &list_of(inputs)),
        ("TICKS", "1"),
    ])
}
const TALL: &str = r#"{"from":[0,-70,0],"to":[0,400,0]}"#;
const WIDE: &str = r#"{"from":[0,0,0],"to":[4096,0,0]}"#;

// 高さの外・格子の枠 (1 辺 256 セクション) の外の place は断る。枠は、初めの盤面と、書いてある順に足した place のマスの箱で見る。
#[test]
fn places_outside_the_height_or_the_grid_are_refused() {
    let refused = |pos: &str| format!("inputs の place ({pos}) に置けない (高さか格子の枠の外)");
    for pos in ["0, 320, 0", "0, -65, 0"] {
        let inputs = [place(0, pos, "stone")];
        assert_eq!(text_of(&long(TALL, &[], &inputs)), refused(pos));
    }
    for pos in ["0,319,0", "0,-64,0"] {
        let report = run_json(&long(TALL, &[], &[place(0, pos, "stone")])).unwrap();
        assert!(
            report.places.is_empty() && report.statuses.is_empty(),
            "{pos}"
        );
    }
    // 初めの盤面と合わせて枠を超える。
    let one = |pos: &str| vec![place(0, pos, "stone")];
    assert_eq!(
        text_of(&long(WIDE, &[("4096,0,0", "stone")], &one("1, 0, 0"))),
        refused("1, 0, 0")
    );
    // 初めの盤面の空気は、枠に数えない。
    let air = long(WIDE, &[("4096,0,0", "air")], &one("1,0,0"));
    assert!(run_json(&air).unwrap().places.is_empty());
    // place どうしで超える。書いてある先から足して、初めて超えた物を言う (tick の順に足さない)。
    let pair = |a: String, b: String| text_of(&long(WIDE, &[], &[a, b]));
    assert_eq!(
        pair(place(0, "4095,0,0", "stone"), place(0, "0,0,0", "stone")),
        "x: 不一致 4 マス・状態コード 0 件\n  tick 0 (0, 0, 0): 期待 air / 実際 stone\n  tick 0 (4095, 0, 0): 期待 air / 実際 stone\n  tick 1 (0, 0, 0): 期待 air / 実際 stone\n  tick 1 (4095, 0, 0): 期待 air / 実際 stone"
    );
    assert_eq!(
        pair(
            place(0, "4096, 0, 0", "stone"),
            place(0, "0, 0, 0", "stone")
        ),
        refused("0, 0, 0")
    );
    assert_eq!(
        pair(
            place(1, "0, 0, 0", "stone"),
            place(0, "4096, 0, 0", "stone")
        ),
        refused("4096, 0, 0")
    );
    // 高さの外が 2 つなら、書いてある先の方。
    let two = [
        place(1, "0, 320, 0", "stone"),
        place(0, "0, -65, 0", "stone"),
    ];
    assert_eq!(text_of(&long(TALL, &[], &two)), refused("0, 320, 0"));
}

// 領域と、高さと枠は、回す所 (run_observed) で見る。読んだ後に写しを変えても、golden でも、黙って残さない。
#[test]
fn ranges_are_checked_where_the_fixture_runs() {
    let json = board(&[(
        "INPUTS",
        &list_of(&[place(0, "1,1,0", UNLIT), act(0, "1,1,0", "break")]),
    )]);
    let base = Fixture::parse(&json).unwrap();
    let check = |fixture: &Fixture, want: &str| {
        assert_eq!(fixture.run().unwrap_err(), want);
        assert_eq!(fixture.run_observed(|_, _| {}).unwrap_err(), want);
        assert_eq!(crate::golden::observe(fixture).unwrap_err(), want);
    };
    let far = Pos::new(3, 1, 0);
    let state = block::STONE.default_state();
    let mut moved = base.clone();
    moved.inputs[0].1.input = Input::Place { pos: far, state };
    check(&moved, "inputs の place (3, 1, 0) が領域の外にある");
    let mut moved = base.clone();
    moved.inputs[1].1.input = Input::Break { pos: far };
    check(&moved, "inputs の break (3, 1, 0) が領域の外にある");
    let mut moved = base.clone();
    moved.to = Pos::new(2, 400, 1);
    let pos = Pos::new(0, 320, 0);
    moved.inputs[0].1.input = Input::Place { pos, state };
    check(
        &moved,
        "inputs の place (0, 320, 0) に置けない (高さか格子の枠の外)",
    );
    assert!(base.run().is_ok());
}

// place・break の項目の検査。1 項目の中は pos → action → 読まない欄 → block → 空気 → tick の順に見る。
#[test]
fn place_and_break_items_are_checked() {
    let item = |fields: &str| with_inputs(&[format!("{{{fields}}}")]);
    let place_of = |rest: &str| item(&format!(r#""tick":0,"pos":[1,1,0],"action":"place"{rest}"#));
    let break_of = |rest: &str| item(&format!(r#""tick":0,"pos":[1,1,0],"action":"break"{rest}"#));
    let hand = r#","hand":{"on":[1,0,0],"face":"up","item":"stone"}"#;
    let stone = r#","block":"stone""#;
    for (got, want) in [
        // 読まない欄。撮る側の欄 (hand)・ばらの撮る側の欄・断られた印・strict。
        (
            place_of(&format!("{stone}{hand}")),
            "inputs の項目 (place) に読まない欄がある: hand",
        ),
        (
            break_of(r#","hand":{"mode":"creative"}"#),
            "inputs の項目 (break) に読まない欄がある: hand",
        ),
        (
            place_of(&format!(
                r#"{stone},"yaw":0,"on":[1,0,0],"item":"stone","face":"up""#
            )),
            "inputs の項目 (place) に読まない欄がある: face, item, on, yaw",
        ),
        (
            break_of(r#","mode":"creative""#),
            "inputs の項目 (break) に読まない欄がある: mode",
        ),
        (
            place_of(&format!(r#"{stone},"refused":true"#)),
            "inputs の項目 (place) に読まない欄がある: refused",
        ),
        (
            place_of(&format!(r#"{stone},"strict":true"#)),
            "inputs の項目 (place) に読まない欄がある: strict",
        ),
        (
            break_of(stone),
            "inputs の項目 (break) に読まない欄がある: block",
        ),
        (
            item(&format!(r#""tick":0,"pos":[1,1,0],"action":"use"{stone}"#)),
            "inputs の項目 (use) に読まない欄がある: block",
        ),
        // block。
        (place_of(""), "欄 block が無い"),
        (place_of(r#","block":1"#), "欄 block が文字列でない"),
        (
            place_of(r#","block":"air""#),
            "inputs の place の block が空気",
        ),
        (
            place_of(r#","block":"minecraft:air""#),
            "inputs の place の block が空気",
        ),
        // tick と pos。
        (
            item(r#""tick":-1,"pos":[1,1,0],"action":"break""#),
            "欄 tick が 0 以上の整数でない",
        ),
        (
            item(r#""tick":1.0,"pos":[1,1,0],"action":"place","block":"stone""#),
            "欄 tick が 0 以上の整数でない",
        ),
        (
            item(r#""tick":0,"action":"place","block":"stone""#),
            "欄 pos が無い",
        ),
        (item(r#""tick":0,"pos":[1,1,0]"#), "欄 action が無い"),
    ] {
        assert_eq!(got, want);
    }
    // 知らない名前・プロパティ・値・形は、全部の入力を読んでから、出た順に 1 回ずつ。
    let named =
        |names: &[&str]| -> Vec<String> { names.iter().map(|n| place(0, "1,1,0", n)).collect() };
    assert_eq!(
        with_inputs(&named(&[
            "no_such_block",
            "another_unknown",
            "no_such_block"
        ])),
        "inputs の place に状態表に無いブロック: no_such_block, another_unknown"
    );
    assert_eq!(
        with_inputs(&named(&[
            "stone[x=1]",
            "redstone_lamp[lit=maybe]",
            "lever["
        ])),
        "inputs の place に状態表に無いブロック: stone[x=1], redstone_lamp[lit=maybe], lever["
    );
    // 読む入力は use・place・break だけ。
    for action in [
        "setblock", "item", "lectern", "summon", "kill", "step", "tp", "fill", "Place", "",
    ] {
        assert_eq!(
            with_inputs(&[act(0, "1,1,0", action)]),
            format!("対応していない入力: {action}")
        );
    }
}

// place・break・startGameTime の 2 か所が崩れた写しは、読む順で先に当たる方の文を出す。
// 1 項目の中は pos → action → 読まない欄 → block → 空気 → tick。入力を読み終えた直後に知らない名前。その後に expect。
// 一番後が skipUntil → skipReason → startGameTime。回す前は ticks → 領域 → 初めの盤面 → 高さと枠。回してから領域の外の期待。
#[test]
fn place_and_break_report_the_first_broken_spot() {
    let item = |fields: &str| with_inputs(&[format!("{{{fields}}}")]);
    let unknown = || place(0, "1,1,0", "no_such_block");
    let stone = |pos: &str| place(0, pos, "stone");
    let inputs = |items: &[String]| list_of(items);
    let tall = |pos: &str| format!(r#"{{"from":[0,0,0],"to":[{pos}]}}"#);
    let too_high = r#"{"pos":[0,400,0],"block":"stone"}"#;
    let bad_board = |region: &str, input: String| {
        text_of(&board(&[
            ("REGION", region),
            ("BLOCKS", &format!("[{too_high}]")),
            ("INPUTS", &inputs(&[input])),
        ]))
    };
    let region = tall("2,400,1");
    for (got, want) in [
        (
            item(r#""tick":0,"pos":[1,1],"action":"setblock""#),
            "欄 pos が整数 3 つの配列でない",
        ),
        (
            item(r#""tick":0,"pos":[1,1,0],"action":"setblock","hand":{}"#),
            "対応していない入力: setblock",
        ),
        (
            item(r#""tick":0,"pos":[1,1,0],"action":"place","hand":{}"#),
            "inputs の項目 (place) に読まない欄がある: hand",
        ),
        (
            item(r#""tick":-1,"pos":[1,1,0],"action":"place","block":"stone","hand":{}"#),
            "inputs の項目 (place) に読まない欄がある: hand",
        ),
        (
            item(r#""tick":-1,"pos":[1,1,0],"action":"break","hand":{}"#),
            "inputs の項目 (break) に読まない欄がある: hand",
        ),
        (
            item(r#""tick":-1,"pos":[1,1,0],"action":"place""#),
            "欄 block が無い",
        ),
        (
            with_inputs(&[place(-1, "1,1,0", "air")]),
            "inputs の place の block が空気",
        ),
        (
            with_inputs(&[place(-1, "1,1,0", "no_such_block")]),
            "欄 tick が 0 以上の整数でない",
        ),
        (
            with_inputs(&[unknown(), place(0, "1,1,0", "air")]),
            "inputs の place の block が空気",
        ),
        (
            with_inputs(&[unknown(), act(0, "1,1,0", "setblock")]),
            "対応していない入力: setblock",
        ),
        (
            text_of(&board(&[
                ("INPUTS", &inputs(&[unknown()])),
                ("EXPECT", r#"[{"tick":-1,"changes":[]}]"#),
            ])),
            "inputs の place に状態表に無いブロック: no_such_block",
        ),
        (
            text_of(&board(&[
                ("BLOCKS", r#"[{"pos":[0,0,0],"block":"another_unknown"}]"#),
                ("INPUTS", &inputs(&[unknown()])),
            ])),
            "状態表に無いブロック: another_unknown",
        ),
        (
            with_inputs(&[stone("9,9,9"), place(1, "1,1,0", "stone")]),
            "inputs の tick 1 が ticks (0) を超える",
        ),
        (
            text_of(&board(&[
                ("INPUTS", &inputs(&[stone("9,9,9")])),
                ("EXPECT", &list_of(&[changes(1, &[])])),
            ])),
            "expect の tick 1 が ticks (0) を超える",
        ),
        (
            bad_board(&region, stone("9, 0, 0")),
            "inputs の place (9, 0, 0) が領域の外にある",
        ),
        (
            bad_board(&region, stone("0, 320, 0")),
            "(0, 400, 0) に置けない (高さか格子の枠の外)",
        ),
        (
            text_of(&board(&[
                ("REGION", &region),
                ("INPUTS", &inputs(&[stone("0, 320, 0"), stone("9, 0, 0")])),
            ])),
            "inputs の place (9, 0, 0) が領域の外にある",
        ),
        (
            text_of(&board(&[
                ("REGION", &region),
                ("INPUTS", &inputs(&[stone("0, 320, 0")])),
                ("EXPECT", &list_of(&[changes(0, &[("9,9,9", "stone")])])),
            ])),
            "inputs の place (0, 320, 0) に置けない (高さか格子の枠の外)",
        ),
        (
            text_of(&board(&[]).replacen('{', r#"{"skipReason": 1, "startGameTime": -1, "#, 1)),
            "欄 skipReason が文字列でない",
        ),
    ] {
        assert_eq!(got, want);
    }
}

// startGameTime は読むが、持つだけ。報告は 1 字も変わらない。26.3 の fixture の形 (redstone-sim#449) も、そのまま読める。
#[test]
fn start_game_time_is_only_kept() {
    let with =
        |value: &str| board(&[]).replacen('{', &format!(r#"{{"startGameTime": {value}, "#), 1);
    let kept = |value: &str| Fixture::parse(&with(value)).map(|f| f.start_game_time);
    for (text, value) in [
        ("0", 0),
        ("100", 100),
        ("4294967296", 1 << 32),
        ("9007199254740991", (1 << 53) - 1),
    ] {
        assert_eq!(kept(text).unwrap(), Some(value), "{text}");
        assert_eq!(text_of(&with(text)), PASSED);
    }
    assert_eq!(Fixture::parse(&board(&[])).unwrap().start_game_time, None);
    for value in [
        "-1",
        "-0",
        "100.0",
        "1e2",
        "null",
        "\"100\"",
        "[100]",
        "true",
        "9007199254740992",
        "9007199254740993",
        "18446744073709551616",
    ] {
        assert_eq!(
            kept(value).unwrap_err(),
            "欄 startGameTime が 0 以上の整数でない",
            "{value}"
        );
    }
    // 一致する全部と、合わない写し。26.3 の fixture の形 (版・startGameTime・採取系の欄) にする。
    let mut sources = all_fixtures();
    sources.push(("lamp-off-delay から t14 を抜いた写し".into(), without_t14()));
    for (name, json) in sources {
        let mut root: Value = serde_json::from_str(&json).unwrap();
        root["mcVersion"] = "26.3".into();
        root["startGameTime"] = 123.into();
        root["generated"] = serde_json::json!({
            "at": "2026-12-01T00:00:00Z", "mc": "26.3", "carpet": "none",
            "oracle": {"name": "gt-oracle", "commit": "0000000"}
        });
        let fixture = Fixture::parse(&root.to_string()).unwrap();
        assert_eq!(fixture.start_game_time, Some(123), "{name}");
        let (got, plain) = (fixture.run().unwrap(), run_json(&json).unwrap());
        assert_eq!(got.to_string(), plain.to_string(), "{name}");
        assert_eq!(got.passed(), plain.passed(), "{name}");
    }
}

// 読まない欄は、名前の UTF-8 のバイト順に並べて出す。BMP の外の字 (😀) は、UTF-16 の順では ～ (U+FF5E) より前になる。
#[test]
fn unread_fields_are_listed_in_utf8_order() {
    let root = board(&[]).replacen('{', r#"{"😀":1,"～":2,"z":3,"9":4,"10":5,"#, 1);
    assert_eq!(
        text_of(&root),
        "fixture に読まない欄がある: 10, 9, z, ～, 😀"
    );
    let item = r#"{"tick":0,"pos":[1,1,0],"action":"break","😀":1,"～":2}"#;
    assert_eq!(
        with_inputs(&[item.to_owned()]),
        "inputs の項目 (break) に読まない欄がある: ～, 😀"
    );
}

// ---- 初めの盤面の BE (点いたコンパレーターの断り・点いていない物の読み込み) ----

const LIT_CMP: &str = "comparator[facing=north,mode=compare,powered=true]";
const UNLIT_CMP: &str = "comparator[facing=north,mode=compare,powered=false]";
const SMALL: &str = r#"{"from":[0,0,0],"to":[0,1,0]}"#;

/// 断りの文 (点いたコンパレーター)。
fn unloadable(pos: &str) -> String {
    format!("({pos}) の点いたコンパレーターを読み込めない (BE の値を運ぶ欄がまだ無い)")
}

/// 断りの文 (置けないマス)。
fn unplaceable(pos: &str) -> String {
    format!("({pos}) に置けない (高さか格子の枠の外)")
}

/// 領域・ブロック・入力・ticks だけを決めた盤面を回した報告の全文か、断りの文。
fn loaded(ticks: &str, region: &str, blocks: &[(&str, &str)], inputs: &[String]) -> String {
    let cells: Vec<String> = blocks
        .iter()
        .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#))
        .collect();
    text_of(&board(&[
        ("REGION", region),
        ("BLOCKS", &list_of(&cells)),
        ("INPUTS", &list_of(inputs)),
        ("TICKS", ticks),
    ]))
}

// 初めの盤面の点いたコンパレーターは、盤面を進める前に断る (BE の値を運ぶ欄をまだ読まない。docs/architecture.md §6)。
// 8 つの点いた状態のどれでも。2 つあれば、書いてある先の方。wasm の実行器も、同じ fixture を同じ字で断る。
#[test]
fn lit_comparator_in_blocks_is_refused_before_running() {
    let floor = ("0,0,0", "stone");
    assert_eq!(
        loaded("0", SMALL, &[floor, ("0,1,0", LIT_CMP)], &[]),
        unloadable("0, 1, 0")
    );
    let mut lit = 0;
    for facing in ["north", "south", "west", "east"] {
        for mode in ["compare", "subtract"] {
            let state = format!("comparator[facing={facing},mode={mode},powered=true]");
            let got = loaded("0", SMALL, &[floor, ("0,1,0", &state)], &[]);
            assert_eq!(got, unloadable("0, 1, 0"), "{state}");
            lit += 1;
        }
    }
    assert_eq!(lit, 8);
    let two = [
        floor,
        ("0,1,0", UNLIT_CMP),
        ("0,5,-3", LIT_CMP),
        ("0,1,0", LIT_CMP),
    ];
    assert_eq!(loaded("0", SMALL, &two, &[]), unloadable("0, 5, -3"));
}

// 点いていないコンパレーターは読み込めて、値 0 の BE と一緒に入り、8 tick 動かない (状態コードも立たない)。
#[test]
fn unlit_comparator_loads_and_stays_quiet() {
    let json = board(&[
        ("REGION", SMALL),
        (
            "BLOCKS",
            &format!(
                r#"[{{"pos":[0,0,0],"block":"stone"}},{{"pos":[0,1,0],"block":"{UNLIT_CMP}"}}]"#
            ),
        ),
        ("TICKS", "8"),
    ]);
    let fixture = Fixture::parse(&json).unwrap();
    let mut summaries = Vec::new();
    let report = fixture
        .run_observed(|_, world| {
            let mut text = String::new();
            world.write_state_summary(&mut text).unwrap();
            summaries.push(text);
        })
        .unwrap();
    assert!(report.passed(), "{report}");
    assert_eq!((report.compared, report.statuses.len()), (9 * 2, 0));
    assert_eq!(summaries.len(), 9);
    for (t, text) in summaries.iter().enumerate() {
        let expect = format!(
            "0,0,0 stone\n0,1,0 {UNLIT_CMP}\ntime {t} clock {t} sky 0 sub 0\nconfig -64 384 1000000 65536 -\nbe 0,1,0 comparator 0\n"
        );
        assert_eq!(*text, expect, "tick {t}");
    }
}

// 断りの順は「ticks → 領域 → 初めの盤面 (置けないマス → 点いたコンパレーター) → place の高さと枠」。
// 初めの盤面の 2 つは、1 マスも置く前に確かめる: 置けないマスがあれば、点いた物より先にそれを言い、点いた物を値 0 で
// 読み込んで進むことは無い。wasm の実行器の対の試験 (packages/engine-js/test/fixture.test.ts) が、同じ fixture を同じ字で見る。
#[test]
fn unplaceable_cell_is_reported_before_the_lit_comparator() {
    let lit = ("0,1,0", LIT_CMP);
    // 置けないマスが先 (空気でも、高さの外は置けない)。2 つあれば、書いてある先の方。
    assert_eq!(
        loaded("1", SMALL, &[("0,400,0", "air")], &[]),
        unplaceable("0, 400, 0")
    );
    assert_eq!(
        loaded("1", SMALL, &[lit, ("0,400,0", "air")], &[]),
        unplaceable("0, 400, 0")
    );
    assert_eq!(
        loaded("1", SMALL, &[("0,-65,0", "air"), lit], &[]),
        unplaceable("0, -65, 0")
    );
    let two = [lit, ("0,400,0", "stone"), ("0,-65,0", "stone")];
    assert_eq!(loaded("1", SMALL, &two, &[]), unplaceable("0, 400, 0"));

    // ticks を超える入力 + 点いた物: ticks が先。
    assert_eq!(
        loaded("1", SMALL, &[lit], &[act(5, "0,0,0", "use")]),
        "inputs の tick 5 が ticks (1) を超える"
    );
    // 領域の外の break + 点いた物: 領域が先。
    assert_eq!(
        loaded("1", SMALL, &[lit], &[act(0, "3, 0, 0", "break")]),
        "inputs の break (3, 0, 0) が領域の外にある"
    );
    // 点いた物 + 高さの外の place: 初めの盤面が先。
    assert_eq!(
        loaded("1", TALL, &[lit], &[place(0, "0, 320, 0", "stone")]),
        unloadable("0, 1, 0")
    );
    // 領域の外の blocks にある点いた物も断る。
    assert_eq!(
        loaded("1", SMALL, &[("7,1,7", LIT_CMP)], &[]),
        unloadable("7, 1, 7")
    );
    // 枠の外: 点いた物が格子の端でも、置けないマスを見失わない。
    assert_eq!(
        loaded(
            "1",
            SMALL,
            &[("0,0,0", LIT_CMP), ("4096,0,0", "stone")],
            &[]
        ),
        unplaceable("4096, 0, 0")
    );
    let three = [
        ("-16,0,0", LIT_CMP),
        ("0,0,0", "stone"),
        ("4080,0,0", "stone"),
    ];
    assert_eq!(loaded("1", SMALL, &three, &[]), unplaceable("4080, 0, 0"));
    assert_eq!(
        loaded(
            "1",
            SMALL,
            &[("0,0,0", LIT_CMP), ("4096,0,0", LIT_CMP)],
            &[]
        ),
        unplaceable("4096, 0, 0")
    );
    // 何も無い所の空気は、枠に数えない (空気まで数えると、(8192, 0, 0) を言う)。
    let airy = [
        ("0,0,0", "stone"),
        ("8192,0,0", "air"),
        ("0,400,0", "stone"),
    ];
    assert_eq!(loaded("1", SMALL, &airy, &[]), unplaceable("0, 400, 0"));
    // 同じマスに、点いていない物 → 点いた物。
    assert_eq!(
        loaded("1", SMALL, &[("0,1,0", UNLIT_CMP), lit], &[]),
        unloadable("0, 1, 0")
    );
    // 同じマスに、同じ点いた状態が続く 2 件目は断らない (断るのは 1 件目)。最後の読めないマスではなく、最初を言う。
    let last = [
        ("0,1,0", UNLIT_CMP),
        ("5,1,0", LIT_CMP),
        ("0,1,0", LIT_CMP),
        ("0,1,0", LIT_CMP),
    ];
    assert_eq!(loaded("1", SMALL, &last, &[]), unloadable("5, 1, 0"));
}

// ---- コンパレーターを置く手 (BE を作る手。native と wasm で同じ盤面・同じ文・同じ 16 桁) ----

const CMP_OFF: &str = "comparator[facing=west,mode=compare,powered=false]";
const CMP_ON: &str = "comparator[facing=west,mode=compare,powered=true]";
const CMP_SUBTRACT: &str = "comparator[facing=west,mode=subtract,powered=false]";
const CEILING_LEVER: &str = "lever[face=ceiling,facing=north,powered=false]";

/// 石の床の (0, 1, 0) にレッドストーンブロックがある盤面で、tick 0 に (1, 1, 0) へ `record` を置く。2 tick 回す。
/// 期待は、置いた所では消えていて、1 tick 後に点く。
fn comparator_beside_rb(record: &str) -> String {
    let floor = ["0,0,0", "0,0,1", "1,0,0", "1,0,1", "2,0,0", "2,0,1"].map(|p| (p, "stone"));
    let cells: Vec<String> = floor
        .iter()
        .chain([&("0,1,0", "redstone_block")])
        .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#))
        .collect();
    board(&[
        ("TICKS", "2"),
        ("BLOCKS", &list_of(&cells)),
        ("INPUTS", &list_of(&[place(0, "1,1,0", record)])),
        (
            "EXPECT",
            &list_of(&[
                changes(0, &[("1,1,0", CMP_OFF)]),
                changes(1, &[("1,1,0", CMP_ON)]),
            ]),
        ),
    ])
}

/// 真下 (1, 0, 0) が天井付きのレバー (上の面が支えにならない) の所へ、コンパレーターを置く盤面。1 tick 回す。
fn comparator_without_support() -> String {
    let cells = [
        ("0,0,0", "stone"),
        ("1,0,0", CEILING_LEVER),
        ("2,0,0", "stone"),
        ("0,1,0", "redstone_block"),
    ]
    .map(|(pos, block)| format!(r#"{{"pos":[{pos}],"block":"{block}"}}"#));
    board(&[
        ("TICKS", "1"),
        ("BLOCKS", &list_of(&cells)),
        ("INPUTS", &list_of(&[place(0, "1,1,0", CMP_OFF)])),
    ])
}

/// 回した報告の全文と、毎 tick の状態の要約 (16 桁)。
fn text_and_summaries(json: &str) -> (String, Vec<String>) {
    let mut summaries = Vec::new();
    let report = Fixture::parse(json)
        .unwrap()
        .run_observed(|_, world| summaries.push(format!("{:016x}", world.state_summary())))
        .unwrap();
    (report.to_string(), summaries)
}

/// レッドストーンブロックの隣に置いた盤面の、tick 0〜2 の要約。wasm の側 (fixture.test.ts の CMP_PLACED) と同じ字。
const CMP_PLACED: [&str; 3] = ["4aed81b0d83eed91", "deef34c8478d2dd6", "a5e5ce16a37544c2"];
/// 支えの無い所へ置いた盤面の、tick 0〜1 の要約。wasm の側 (CMP_REFUSED) と同じ字。
const CMP_REFUSED: [&str; 2] = ["b7d7691326013bdb", "3d30fe6f59ac38b3"];

// 1. レッドストーンブロックの隣にコンパレーターを置く。置いた所では消えていて値 0 (BE が作られる)、1 tick 後に点く。
// 2. 記録の値を変えた place (mode=subtract の記録・powered=true の記録) は、盤面が合っていても「記録と違う place」で落ちる
//    (要求に残すのは face と facing だけで、置いた時の状態は facing だけを読む。世界は 1 と同じなので、要約も同じ)。
// 3. 支えの無い所への place は、マスが変わらないで落ちる。BE も作られない。
// wasm の実行器の対の試験 (packages/engine-js/test/fixture.test.ts) が、同じ盤面を、同じ文と同じ 16 桁で見る。
#[test]
fn placed_comparator_matches_the_record_and_the_summaries() {
    let (text, summaries) = text_and_summaries(&comparator_beside_rb(CMP_OFF));
    assert_eq!(text, "x: 一致 (tick 0〜2・36 マス)");
    assert_eq!(summaries, CMP_PLACED);

    for record in [CMP_SUBTRACT, CMP_ON] {
        let (text, summaries) = text_and_summaries(&comparator_beside_rb(record));
        assert_eq!(
            text,
            format!(
                "x: 不一致 0 マス・状態コード 0 件・記録と違う place 1 件\n  tick 0 の place (1, 1, 0): 期待 {record} / 実際 {CMP_OFF}"
            )
        );
        assert_eq!(summaries, CMP_PLACED, "{record}");
    }

    let (text, summaries) = text_and_summaries(&comparator_without_support());
    assert_eq!(
        text,
        format!(
            "x: 不一致 0 マス・状態コード 0 件・記録と違う place 1 件\n  tick 0 の place (1, 1, 0) (マスが変わらない): 期待 {CMP_OFF} / 実際 air"
        )
    );
    assert_eq!(summaries, CMP_REFUSED);

    // 要約の字: 置いた所では BE の値が 0 で予約が 1 件、1 tick 後は値 15 で予約なし。
    let mut texts = Vec::new();
    Fixture::parse(&comparator_beside_rb(CMP_OFF))
        .unwrap()
        .run_observed(|_, world| {
            let mut text = String::new();
            world.write_state_summary(&mut text).unwrap();
            texts.push(text);
        })
        .unwrap();
    assert!(texts[0].contains("be 1,1,0 comparator 0\n"), "{}", texts[0]);
    assert!(
        texts[1].contains("be 1,1,0 comparator 15\n"),
        "{}",
        texts[1]
    );
    assert!(
        texts[2].contains("be 1,1,0 comparator 15\n"),
        "{}",
        texts[2]
    );
}
