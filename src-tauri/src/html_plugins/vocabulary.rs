//! Local, opt-in word counts. Only words in the host's embedded dictionary
//! can ever cross the app boundary. Apps cannot supply paths or search terms.
use chrono::{DateTime, Days, Local, NaiveDate};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};
use tokio::sync::Semaphore;

const BANK: &str = include_str!("../../../examples/html-apps/contextle/words.js");
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Options {
    days: Option<u64>,
    start_date: Option<String>,
    end_date: Option<String>,
    language: Option<String>,
    word_length: Option<usize>,
    user_messages_only: Option<bool>,
}

struct Filter {
    start: NaiveDate,
    end: NaiveDate,
    turkish: bool,
    length: usize,
}

impl Filter {
    fn parse(params: Value, today: NaiveDate) -> Result<Self, &'static str> {
        let options: Options =
            serde_json::from_value(params).map_err(|_| "Invalid vocabulary options.")?;
        let turkish = match options.language.as_deref().unwrap_or("en") {
            "en" => false,
            "tr" => true,
            _ => return Err("Choose en or tr."),
        };
        let length = options.word_length.unwrap_or(5);
        if !(4..=10).contains(&length) || options.user_messages_only == Some(false) {
            return Err("Choose 4 to 10 letters and user messages only.");
        }
        let date =
            |s: String| NaiveDate::parse_from_str(&s, "%Y-%m-%d").map_err(|_| "Invalid date.");
        let (start, end) = match (
            options.start_date.map(date).transpose()?,
            options.end_date.map(date).transpose()?,
            options.days,
        ) {
            (Some(start), Some(end), None) if start <= end && end <= today => (start, end),
            (None, None, Some(0)) => (NaiveDate::MIN, today),
            (None, None, n) if n.unwrap_or(30) <= 3650 => {
                (today - Days::new(n.unwrap_or(30) - 1), today)
            }
            _ => return Err("Choose days or a valid startDate and endDate."),
        };
        Ok(Self {
            start,
            end,
            turkish,
            length,
        })
    }
}

pub struct History {
    // Validation builds inject a disposable profile. Production resolves the
    // current user's CLI homes on the worker, only after consent.
    home: Option<PathBuf>,
    slots: Arc<Semaphore>,
}

impl History {
    pub fn local() -> Self {
        Self {
            home: None,
            slots: Arc::new(Semaphore::new(1)),
        }
    }

    pub fn from_home(home: PathBuf) -> Self {
        Self {
            home: Some(home),
            ..Self::local()
        }
    }

    pub async fn query(&self, params: Value) -> Result<Value, String> {
        let filter = Filter::parse(params, Local::now().date_naive())?;
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| "Vocabulary is busy. Try again shortly.")?;
        let home = self.home.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            collect(&paths(home.as_deref()), &filter)
        })
        .await
        .map_err(|_| "Could not count words.".into())
    }
}

fn paths(profile: Option<&Path>) -> Vec<PathBuf> {
    let Some(home) = profile.map(Path::to_owned).or_else(dirs::home_dir) else {
        return vec![];
    };
    let mut codex = home.join(".codex");
    let mut claude = vec![home.join(".claude").join("history.jsonl")];
    if profile.is_none() {
        if let Some(dir) = std::env::var_os("CODEX_HOME").filter(|dir| !dir.is_empty()) {
            codex = PathBuf::from(dir);
        }
        claude = crate::util::claude_paths::history_jsonl_paths();
    }
    let mut result = vec![
        codex.join("history.jsonl"),
        home.join(".gemini/antigravity-cli/history.jsonl"),
    ];
    for path in claude {
        if !result.contains(&path) {
            result.push(path);
        }
    }
    result
}

fn dictionary(turkish: bool) -> &'static HashSet<String> {
    static WORDS: OnceLock<[HashSet<String>; 2]> = OnceLock::new();
    let words = WORDS.get_or_init(|| {
        let (_, data) = BANK.split_once('=').expect("Embedded word bank");
        let bank: HashMap<String, Vec<String>> =
            serde_json::from_str(data.trim().trim_end_matches(';')).expect("Embedded word lists");
        ["en", "tr"].map(|language| {
            bank[language]
                .iter()
                .flat_map(|line| line.split_whitespace())
                .map(str::to_owned)
                .collect()
        })
    });
    &words[usize::from(turkish)]
}

fn prompt(value: &Value) -> Option<(NaiveDate, &str)> {
    if value.get("type").is_some_and(|t| t != "user") {
        return None;
    }
    // Codex stores seconds + text, Claude and Antigravity use ms + display.
    let (stamp, text) = if let Some(stamp) = value["ts"].as_i64() {
        (stamp, value["text"].as_str()?)
    } else {
        (value["timestamp"].as_i64()?, value["display"].as_str()?)
    };
    let stamp = if stamp > 10_000_000_000 {
        stamp / 1000
    } else {
        stamp
    };
    if !(0..=253402300799).contains(&stamp) {
        return None;
    }
    let date = DateTime::from_timestamp(stamp, 0)?
        .with_timezone(&Local)
        .date_naive();
    let text = text.trim();
    if text.starts_with(['/', '<', '!'])
        || text.starts_with("[panel-message")
        || text.contains("<INSTRUCTIONS>")
    {
        return None;
    }
    Some((date, text))
}

fn count_words(text: &str, filter: &Filter, counts: &mut HashMap<&'static str, u32>) {
    let words = dictionary(filter.turkish);
    let mut fenced = false;
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || line.contains(['/', '\\', '@', '=', '`']) {
            continue;
        }
        let lower = if filter.turkish {
            line.replace('I', "ı").replace('İ', "i").to_lowercase()
        } else {
            line.to_lowercase()
        };
        if [
            "password",
            "passphrase",
            "api key",
            "api_key",
            "secret",
            "bearer ",
            "private key",
            "access token",
            "şifre",
            "parola",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
        {
            continue;
        }
        for token in lower.split_whitespace() {
            let word = token.trim_matches(|c: char| ".,;:!?()[]{}\"'“”‘’".contains(c));
            if word.chars().count() == filter.length {
                if let Some(known) = words.get(word) {
                    *counts.entry(known.as_str()).or_default() += 1;
                }
            }
        }
    }
}

fn collect(paths: &[PathBuf], filter: &Filter) -> Value {
    let mut counts = HashMap::new();
    let mut budget = MAX_TOTAL_BYTES;
    for path in paths.iter().take(64) {
        if budget == 0 {
            break;
        }
        let Ok(meta) = path.symlink_metadata() else {
            continue;
        };
        if !meta.is_file() || super::package::is_link(&meta) {
            continue;
        }
        let Ok(mut file) = File::open(path) else {
            continue;
        };
        let bytes = budget.min(MAX_FILE_BYTES).min(meta.len());
        budget -= bytes;
        let offset = meta.len() - bytes;
        if file.seek(SeekFrom::Start(offset)).is_err() {
            continue;
        }
        let mut reader = BufReader::new(file.take(bytes));
        let mut line = Vec::new();
        if offset != 0 {
            let _ = reader.skip_until(b'\n');
        }
        loop {
            line.clear();
            match reader.by_ref().take(65536).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(65536) if !line.ends_with(b"\n") => {
                    let _ = reader.skip_until(b'\n');
                    continue;
                }
                _ => {}
            }
            let Ok(value) = serde_json::from_slice::<Value>(&line) else {
                continue;
            };
            if let Some((date, text)) = prompt(&value) {
                if (filter.start..=filter.end).contains(&date) {
                    count_words(text, filter, &mut counts);
                }
            }
        }
    }
    let mut pairs: Vec<_> = counts.into_iter().collect();
    pairs.sort_unstable_by_key(|&(word, n)| (std::cmp::Reverse(n), word));
    Value::Array(
        pairs
            .into_iter()
            .map(|(word, frequency)| json!({"word":word,"frequency":frequency}))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::super::{bundled, Grants};
    use super::*;
    use std::fs;

    #[test]
    fn permission_must_be_declared_and_granted() {
        let manifest = bundled::sample("contextle").unwrap().manifest;
        assert!(manifest.permissions.vocabulary);
        let old: Grants =
            serde_json::from_value(json!({"network":[],"panels":[],"targets":[]})).unwrap();
        assert!(!old.vocabulary);
        assert!(serde_json::to_value(&old)
            .unwrap()
            .get("vocabulary")
            .is_none());
        let grants = Grants {
            vocabulary: true,
            ..Default::default()
        };
        assert!(grants.validate(&manifest).is_ok());
        assert!(grants
            .validate(&bundled::sample("sudoku").unwrap().manifest)
            .is_err());
    }

    #[test]
    fn profile_history_is_filtered_locally() {
        let home = std::env::temp_dir().join(format!("Kelime testi ğ-{}", uuid::Uuid::new_v4()));
        let files = paths(Some(&home));
        let now = Local::now();
        let filter = Filter::parse(json!({"days":1}), now.date_naive()).unwrap();
        assert_eq!(collect(&files, &filter), json!([]));
        for path in &files {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
        }
        let lines = [
            json!({"ts":now.timestamp(),"text":"Cache cache! model. privateIdentifier", "session_id":"must-not-leak"}),
            json!({"ts":now.timestamp(),"text":"[panel-message from test] cache"}),
            json!({"ts":now.timestamp(),"text":"api key cache"}),
            json!({"ts":now.timestamp(),"text":"C:/Users/cache"}),
            json!({"ts":now.timestamp(),"text":"cache@example.com"}),
            json!({"ts":now.timestamp(),"text":"apple","type":"assistant"}),
            json!({"ts":now.timestamp()-172800,"text":"model"}),
            json!({"ts":now.timestamp(),"text":"İŞLEM ırmak IRMAK"}),
        ].map(|v|v.to_string()).join("\n");
        fs::write(
            &files[0],
            format!("garbage\n{}\n{}", "x".repeat(70000), lines),
        )
        .unwrap();
        for path in &files[1..] {
            fs::write(
                path,
                json!({"display":"CACHE","timestamp":now.timestamp_millis(),"project":"no paths"})
                    .to_string(),
            )
            .unwrap();
        }
        assert_eq!(
            collect(&files, &filter),
            json!([{"word":"cache","frequency":4},{"word":"model","frequency":1}])
        );
        let filter = Filter::parse(
            json!({"language":"tr","wordLength":5,"days":0}),
            now.date_naive(),
        )
        .unwrap();
        // "model" is present in both dictionaries, including the earlier prompt.
        assert_eq!(
            collect(&files, &filter),
            json!([{"word":"model","frequency":2},{"word":"ırmak","frequency":2},{"word":"işlem","frequency":1}])
        );
        let day = (now - chrono::Duration::days(2)).date_naive().to_string();
        let filter =
            Filter::parse(json!({"startDate":day,"endDate":day}), now.date_naive()).unwrap();
        assert_eq!(
            collect(&files, &filter),
            json!([{"word":"model","frequency":1}])
        );
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn only_supported_queries_and_playable_words() {
        let today = Local::now().date_naive();
        for bad in [
            json!({"wordLength":3}),
            json!({"days":9999999}),
            json!({"userMessagesOnly":false}),
            json!({"language":"de"}),
            json!({"path":"private"}),
            json!({"startDate":"2023-01-01"}),
        ] {
            assert!(Filter::parse(bad, today).is_err());
        }
        for tr in [false, true] {
            let chars = if tr {
                "abcçdefgğhıijklmnoöprsştuüvyz"
            } else {
                "abcdefghijklmnopqrstuvwxyz"
            };
            for word in dictionary(tr) {
                assert!(word.chars().all(|c| chars.contains(c)), "{word}");
            }
            for n in 4..=10 {
                assert!(
                    dictionary(tr)
                        .iter()
                        .filter(|w| w.chars().count() == n)
                        .count()
                        >= 10
                );
            }
        }
    }
}
