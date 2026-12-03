//! native の道具。
//!
//! コマンド:
//! - `rse fixture <ファイル>...` — fixture を回し、毎 tick の全ブロックを期待と比べる ([`fixture`])。
//!   1 つでも合わなければ、合わない tick と座標を出して、終了コード 1 で終わる。
//! - `rse states [<ファイル>]` — 状態表の JSON を書き出す ([`states`])。ファイルを書かなければ標準出力へ。
//!   engine-js が読む生成物で、追跡しない (`npm run build:engine` が呼ぶ)。
//! - `rse golden check <golden> <fixture>...` — 順序の指紋 (golden) を確かめる ([`golden`])。trace の feature で組むと
//!   全部の字を、組まないと状態の要約の列だけを比べる。合わなければ、合わない所を出して、終了コード 1 で終わる。
//! - `rse golden write <golden> <fixture>...` — golden を書き直す (trace の feature で組む時だけ)。
//! - `rse events <fixture>` — fixture を回し、毎 tick の事象の列と指紋を JSON で標準出力へ出す (trace の feature で組む時だけ)。
//! - `rse gen rest|start|live <種 (16 進)> <本数> <書き出す先>` — 乱数の回路と手順を「engine へ写す形」で 1 本 1 ファイルに出す
//!   ([`generate`]。約束の文は docs/random-circuits.md)。
//! - `rse gen check <手順のフォルダ> <F のフォルダ>` — 手順と、26.3 のオラクルで撮った F の対を比べる (docs/random-circuits.md)。
//!   1 本 1 行と合計の行を出し、全部が一致でなければ終了コード 1 で終わる。
//!
//! golden の fixture の名前は、ファイルの名前から `.json` を除いた物。名前の順に並べる。
#![forbid(unsafe_code)]

mod fixture;
mod generate;
mod golden;
mod states;

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.split_first() {
        Some((command, files)) if command == "fixture" && !files.is_empty() => run_fixtures(files),
        Some((command, rest)) if command == "states" && rest.len() <= 1 => {
            write_states(rest.first())
        }
        Some((command, rest)) if command == "golden" && rest.len() >= 3 => match rest[0].as_str() {
            "check" => check_golden(&rest[1], &rest[2..]),
            "write" => write_golden(&rest[1], &rest[2..]),
            _ => usage(),
        },
        Some((command, rest)) if command == "events" && rest.len() == 1 => print_events(&rest[0]),
        Some((command, rest)) if command == "gen" => generate::main(rest),
        _ => usage(),
    }
}

fn usage() -> ExitCode {
    eprintln!(
        "使い方: rse fixture <fixture の JSON>... | rse states [<書き出す先>] | \
         rse golden check|write <golden> <fixture の JSON>... | rse events <fixture の JSON> | \
         rse gen rest|start|live <種> <本数> <書き出す先> | rse gen check <手順のフォルダ> <F のフォルダ>"
    );
    ExitCode::from(2)
}

/// trace の feature が要るコマンドを、組まずに呼んだ時。
#[cfg(not(feature = "trace"))]
fn needs_trace(command: &str) -> ExitCode {
    eprintln!(
        "{command} は trace の feature で組む: cargo run -p rse-cli --features trace -- {command} ..."
    );
    ExitCode::from(2)
}

/// fixture のファイルを読んで回し、名前 (ファイルの名前から `.json` を除いた物) の順に並べる。
fn observe_files(files: &[String]) -> Result<Vec<(String, Vec<golden::TickRow>)>, String> {
    let mut out: Vec<(String, Vec<golden::TickRow>)> = Vec::new();
    for file in files {
        let path = std::path::Path::new(file);
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(".json"))
            .ok_or(format!("{file}: 名前が .json で終わらない"))?;
        if out.iter().any(|(n, _)| n == name) {
            return Err(format!("{file}: 同じ名前の fixture が 2 つある"));
        }
        let rows = std::fs::read_to_string(path)
            .map_err(|e| format!("読めない: {e}"))
            .and_then(|json| golden::observe(&fixture::Fixture::parse(&json)?))
            .map_err(|e| format!("{file}: {e}"))?;
        out.push((name.to_owned(), rows));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn check_golden(path: &str, files: &[String]) -> ExitCode {
    let checked = std::fs::read_to_string(path)
        .map_err(|e| vec![format!("読めない: {e}")])
        .and_then(|text| {
            let observed = observe_files(files).map_err(|e| vec![e])?;
            golden::check(&text, &observed)?;
            Ok(observed)
        });
    match checked {
        Ok(observed) => {
            let rows: usize = observed.iter().map(|(_, rows)| rows.len()).sum();
            let what = if cfg!(feature = "trace") {
                "全部の字"
            } else {
                "状態の要約の列だけ (trace の feature なし)"
            };
            println!("{path}: 一致 ({} 本・{rows} tick・{what})", observed.len());
            ExitCode::SUCCESS
        }
        Err(problems) => {
            for problem in problems {
                eprintln!("{path}: {problem}");
            }
            ExitCode::FAILURE
        }
    }
}

#[cfg(feature = "trace")]
fn write_golden(path: &str, files: &[String]) -> ExitCode {
    let written = observe_files(files).and_then(|observed| {
        std::fs::write(path, golden::render(&observed))
            .map_err(|e| format!("{path}: 書けない: {e}"))
            .map(|()| observed.len())
    });
    match written {
        Ok(n) => {
            println!("{path}: 書いた ({n} 本)");
            ExitCode::SUCCESS
        }
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(feature = "trace"))]
fn write_golden(_: &str, _: &[String]) -> ExitCode {
    needs_trace("golden write")
}

#[cfg(feature = "trace")]
fn print_events(file: &str) -> ExitCode {
    match observe_files(std::slice::from_ref(&file.to_owned())) {
        Ok(observed) => {
            let (name, rows) = &observed[0];
            match serde_json::to_string_pretty(&golden::events_json(name, rows)) {
                Ok(text) => {
                    println!("{text}");
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{file}: JSON にできない: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(feature = "trace"))]
fn print_events(_: &str) -> ExitCode {
    needs_trace("events")
}

fn write_states(file: Option<&String>) -> ExitCode {
    let text = states::table_text();
    let Some(file) = file else {
        print!("{text}");
        return ExitCode::SUCCESS;
    };
    let path = std::path::Path::new(file);
    let written = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(path, text));
    match written {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{file}: 書けない: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run_fixtures(files: &[String]) -> ExitCode {
    let mut failed = false;
    for file in files {
        let result = std::fs::read_to_string(file)
            .map_err(|e| format!("読めない: {e}"))
            .and_then(|json| fixture::run_json(&json));
        match result {
            Ok(report) => {
                println!("{report}");
                failed |= !report.passed();
            }
            Err(message) => {
                eprintln!("{file}: {message}");
                failed = true;
            }
        }
    }
    if failed {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}
