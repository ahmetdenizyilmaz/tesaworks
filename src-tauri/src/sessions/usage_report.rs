//! Token and cost reports from the agents' own session files, the way
//! `ccusage daily|monthly|session` (and `ccusage codex`) read them, plus the
//! structured usage TesaWorks recorded for agents that keep no readable store.
//!
//! Sources, by provider:
//! - **claude**: every `.jsonl` under each Claude home's `projects/`.
//! - **codex**: `~/.codex/sessions/**/rollout-*.jsonl`, one `token_usage_record`
//!   per API response (older rollouts: the `token_count` events).
//! - **antigravity** and anything else: TesaWorks's Activity records, so only
//!   turns made through TesaWorks since recording began.
//!
//! Every `.jsonl` under each Claude home's `projects/` is parsed once and kept
//! in memory. Agents only add lines to these files, which can hold gigabytes:
//! a report after the first one reads just the new lines. Assistant messages are
//! de-duplicated by `message.id` + `requestId`: the CLI appends a new line for
//! the same message as content streams in, and counting each line would
//! multiply the totals (on this machine more than half of the lines are such
//! repeats).
use crate::util::claude_paths;
use chrono::{DateTime, Local};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

/// USD per million tokens. Cache writes are 5-minute / 1-hour ephemeral entries.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pricing {
    pub input: f64,
    pub output: f64,
    pub cache_write_5m: f64,
    pub cache_write_1h: f64,
    pub cache_read: f64,
}
const fn price(input: f64, output: f64, cache_read: f64) -> Pricing {
    Pricing { input, output, cache_write_5m: input * 1.25, cache_write_1h: input * 2.0, cache_read }
}

/// Anthropic list prices (first-party API). Subscription use is not billed per
/// token; these are what the same tokens would cost on the API, like ccusage.
/// Longest prefix wins, so dated IDs (`claude-haiku-4-5-20251001`) match too.
/// Checked on 2027-01-01: https://platform.claude.com/docs/en/about-claude/pricing
const PRICES: &[(&str, Pricing)] = &[
    ("claude-fable-5-2", price(8.0, 40.0, 0.20)),
    ("claude-mythos-5-2", price(8.0, 40.0, 0.20)),
    ("claude-fable-5-1", price(10.0, 50.0, 0.25)),
    ("claude-mythos-5-1", price(10.0, 50.0, 0.25)),
    ("claude-fable-5", price(10.0, 50.0, 1.0)),
    ("claude-mythos-5", price(10.0, 50.0, 1.0)),
    ("claude-opus-5-6", price(4.0, 20.0, 0.20)),
    ("claude-opus-5-5", price(4.0, 20.0, 0.20)),
    ("claude-opus-5", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-8", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-7", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-6", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-5", price(5.0, 25.0, 0.50)),
    ("claude-opus-4-1", price(15.0, 75.0, 1.50)),
    ("claude-opus-4", price(15.0, 75.0, 1.50)),
    ("claude-sonnet-5-6", price(2.0, 10.0, 0.10)),
    ("claude-sonnet-5-5", price(2.0, 10.0, 0.10)),
    ("claude-sonnet-5", price(2.0, 10.0, 0.20)),
    ("claude-sonnet-4", price(3.0, 15.0, 0.30)),
    (HAIKU_5_5, price(0.10, 0.50, 0.01)),
    ("claude-haiku-4-5", price(1.0, 5.0, 0.10)),
    ("claude-haiku-4", price(1.0, 5.0, 0.10)),
    ("claude-3-5-haiku", price(0.80, 4.0, 0.08)),
];

const HAIKU_5_5: &str = "claude-haiku-5-5";

/// `prompt`: all input tokens of one request, cached ones included.
pub fn pricing_for(model: &str, prompt: u64) -> Option<Pricing> {
    let (name, price_list) = PRICES
        .iter()
        .filter(|(prefix, _)| model == *prefix || model.starts_with(&format!("{prefix}-")))
        .max_by_key(|(prefix, _)| prefix.len())?;
    // The only model with another price for long prompts.
    Some(if *name == HAIKU_5_5 && prompt > 100_000 { price(0.50, 2.50, 0.05) } else { *price_list })
}

/// Office uses the same maintained price table as Analytics. Unknown models are
/// valued separately by the game's explicitly labelled fallback configuration.
#[tauri::command]
pub fn office_prices() -> BTreeMap<String, Value> {
    PRICES.iter().map(|(model, p)| (model.to_string(), serde_json::json!({
        "input": p.input, "output": p.output, "cacheRead": p.cache_read,
        "cacheWrite": p.cache_write_5m
    }))).collect()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_write: u64,
    pub cache_read: u64,
    /// USD at list price for the priced models in this row.
    pub cost: f64,
    /// Tokens of models with no known price (gateway/local models): never costed.
    pub unpriced: u64,
}
impl Tokens {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.cache_write + self.cache_read
    }
    fn add(&mut self, other: &Tokens) {
        self.input += other.input;
        self.output += other.output;
        self.cache_write += other.cache_write;
        self.cache_read += other.cache_read;
        self.cost += other.cost;
        self.unpriced += other.unpriced;
    }
}

/// One de-duplicated model response.
#[derive(Clone, Debug)]
pub struct Entry {
    pub at: DateTime<Local>,
    /// claude | codex | antigravity | …
    pub provider: Arc<str>,
    // Shared: there are hundreds of thousands of entries, but few sessions.
    pub model: Arc<str>,
    pub session_id: Arc<str>,
    pub project: Arc<str>,
    pub tokens: Tokens,
    key: Option<Arc<str>>,
}

/// What is known about one file, and how to go on reading it.
struct FileData {
    modified: Option<SystemTime>,
    len: u64,
    /// After the last line that was read.
    offset: u64,
    /// Its first bytes. Another start means that it is another file.
    head: Vec<u8>,
    reader: Reader,
    entries: Vec<Entry>,
    seen: HashSet<Arc<str>>,
}

enum Reader { Claude { session: Arc<str>, project: Arc<str> }, Codex(Box<CodexReader>) }

static CACHE: Mutex<Option<HashMap<PathBuf, FileData>>> = Mutex::new(None);

fn file_stamp(path: &Path) -> (Option<SystemTime>, u64) {
    std::fs::metadata(path).map(|m| (m.modified().ok(), m.len())).unwrap_or((None, 0))
}

impl FileData {
    fn new(path: &Path, codex: bool) -> Self {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let reader = if codex { Reader::Codex(Box::new(CodexReader::new(stem))) } else {
            Reader::Claude { session: stem.into(), project: path.parent().and_then(|p| p.file_name()).and_then(|s| s.to_str()).unwrap_or("").into() }
        };
        Self { modified: None, len: 0, offset: 0, head: vec![], reader, entries: vec![], seen: HashSet::new() }
    }

    fn update(&mut self, path: &Path) {
        let (modified, len) = file_stamp(path);
        if modified.is_some() && modified == self.modified && len == self.len { return; }
        if self.read(path).is_none() { *self = Self::new(path, matches!(self.reader, Reader::Codex(_))); }
        (self.modified, self.len) = (modified, len);
    }

    /// The lines that are new. `None`: the file is gone or cannot be read.
    fn read(&mut self, path: &Path) -> Option<()> {
        let mut file = std::fs::File::open(path).ok()?;
        let mut head = vec![];
        file.by_ref().take(256).read_to_end(&mut head).ok()?;
        if file.metadata().ok()?.len() < self.offset || !head.starts_with(&self.head) {
            *self = Self::new(path, matches!(self.reader, Reader::Codex(_)));
        }
        file.seek(SeekFrom::Start(self.offset)).ok()?;
        let mut reader = std::io::BufReader::with_capacity(256 * 1024, file);
        let mut bytes = vec![];
        loop {
            bytes.clear();
            if reader.read_until(b'\n', &mut bytes).ok()? == 0 { break; }
            // The agent may still be writing the last line.
            if !bytes.ends_with(b"\n") && serde_json::from_slice::<serde::de::IgnoredAny>(&bytes).is_err() { break; }
            self.offset += bytes.len() as u64;
            self.line(&String::from_utf8_lossy(&bytes));
        }
        head.truncate(self.offset.min(256) as usize);
        self.head = head;
        Some(())
    }

    fn line(&mut self, line: &str) {
        let entry = match &mut self.reader {
            Reader::Claude { session, project } => entry_from_line(line, session, project),
            Reader::Codex(codex) => {
                let found = codex.line(line);
                // Records say more than the older counters; never add up both.
                if found.as_ref().is_some_and(|(_, record)| *record) && !codex.has_records { codex.has_records = true; self.entries.clear(); }
                found.filter(|(_, record)| *record || !codex.has_records).map(|(entry, _)| entry)
            }
        };
        let Some(mut entry) = entry else { return };
        if let Some(key) = &entry.key { if !self.seen.insert(key.clone()) { return; } }
        if let Some(last) = self.entries.last() {
            for (new, old) in [(&mut entry.provider, &last.provider), (&mut entry.model, &last.model), (&mut entry.session_id, &last.session_id), (&mut entry.project, &last.project)] {
                if new == old { *new = old.clone(); }
            }
        }
        self.entries.push(entry);
    }
}

fn cached_file<'a>(cache: &'a mut HashMap<PathBuf, FileData>, path: &Path, codex: bool) -> &'a FileData {
    let data = cache.entry(path.to_path_buf()).or_insert_with(|| FileData::new(path, codex));
    data.update(path);
    data
}

pub fn entry_from_line(line: &str, fallback_session: &str, fallback_project: &str) -> Option<Entry> {
    // Cheap pre-check: most lines are user turns, tool results, or metadata.
    if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
        return None;
    }
    let value: Value = serde_json::from_str(line).ok()?;
    if value["type"] != "assistant" {
        return None;
    }
    let message = &value["message"];
    let usage = message.get("usage")?.as_object()?;
    let model = message["model"].as_str().unwrap_or("").to_string();
    if model.is_empty() || model == "<synthetic>" {
        return None;
    }
    let at = DateTime::parse_from_rfc3339(value["timestamp"].as_str()?).ok()?.with_timezone(&Local);
    let get = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
    // A missing key on a Map would panic; older files have no `cache_creation` object.
    let cache_1h = usage.get("cache_creation").and_then(|c| c["ephemeral_1h_input_tokens"].as_u64()).unwrap_or(0);
    let cache_write = get("cache_creation_input_tokens");
    let cache_5m = cache_write.saturating_sub(cache_1h);
    let (input, output, cache_read) = (get("input_tokens"), get("output_tokens"), get("cache_read_input_tokens"));
    let mut tokens = Tokens { input, output, cache_write, cache_read, cost: 0.0, unpriced: 0 };
    match pricing_for(&model, input + cache_write + cache_read) {
        Some(p) => {
            tokens.cost = (input as f64 * p.input + output as f64 * p.output + cache_5m as f64 * p.cache_write_5m
                + cache_1h as f64 * p.cache_write_1h + cache_read as f64 * p.cache_read) / 1_000_000.0;
        }
        None => tokens.unpriced = tokens.total(),
    }
    let key = match (message["id"].as_str(), value["requestId"].as_str()) {
        (Some(id), Some(request)) => Some(format!("{id}:{request}").into()),
        _ => None,
    };
    Some(Entry {
        at,
        provider: "claude".into(),
        model: model.into(),
        session_id: value["sessionId"].as_str().unwrap_or(fallback_session).into(),
        project: value["cwd"].as_str().unwrap_or(fallback_project).into(),
        tokens,
        key,
    })
}

pub fn codex_sessions_dir() -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".codex"))
        .join("sessions")
}

/// Codex counts cached input inside `input_tokens`; split it out like Activity does.
fn codex_tokens(usage: &Value) -> Option<Tokens> {
    let reported = usage["input_tokens"].as_u64()?;
    let output = usage["output_tokens"].as_u64().unwrap_or(0);
    let cache_read = usage["cached_input_tokens"].as_u64().unwrap_or(0).min(reported);
    let cache_write = usage["cache_write_input_tokens"].as_u64().unwrap_or(0).min(reported - cache_read);
    let input = reported - cache_read - cache_write;
    let mut tokens = Tokens { input, output, cache_write, cache_read, cost: 0.0, unpriced: 0 };
    tokens.unpriced = tokens.total();
    Some(tokens)
}

/// A Codex rollout. `token_usage_record` lines carry one API response each with a
/// unique `response_id`; rollouts written before that record existed are read
/// from their `token_count` events, taking each change of the running total once.
///
/// The session is the first `session_meta`'s `session_id`: a sub-agent rollout
/// names the thread that spawned it there (and appends that thread's meta
/// later), so its usage counts under the panel's thread; a fork names itself.
struct CodexReader {
    session: Arc<str>,
    session_known: bool,
    project: Arc<str>,
    model: Arc<str>,
    last_total: Option<Value>,
    has_records: bool,
}
impl CodexReader {
    fn new(stem: &str) -> Self {
        Self { session: stem.rsplit('-').next().unwrap_or(stem).into(), session_known: false, project: "".into(), model: "".into(), last_total: None, has_records: false }
    }
    /// An entry, and whether it comes from a `token_usage_record`.
    fn line(&mut self, line: &str) -> Option<(Entry, bool)> {
        if !line.contains("token_usage_record") && !line.contains("token_count") && !line.contains("turn_context") && !line.contains("session_meta") {
            return None;
        }
        let value: Value = serde_json::from_str(line).ok()?;
        let payload = &value["payload"];
        let at = value["timestamp"].as_str().and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|t| t.with_timezone(&Local));
        let entry = |reader: &Self, usage: &Value, key: Option<Arc<str>>| Some(Entry { at: at?, provider: "codex".into(), model: reader.model.clone(),
            session_id: reader.session.clone(), project: reader.project.clone(), tokens: codex_tokens(usage)?, key });
        match value["type"].as_str()? {
            kind @ ("session_meta" | "turn_context") => {
                if kind == "session_meta" && !self.session_known {
                    if let Some(id) = payload["session_id"].as_str().or(payload["id"].as_str()) {
                        self.session = id.into();
                        self.session_known = true;
                    }
                }
                if let Some(cwd) = payload["cwd"].as_str() { self.project = cwd.into(); }
                if let Some(model) = payload["model"].as_str() { self.model = model.into(); }
                None
            }
            "token_usage_record" => Some((entry(self, &payload["usage"], payload["response_id"].as_str().map(|r| format!("codex:{r}").into()))?, true)),
            "event_msg" if payload["type"] == "token_count" => {
                let total = &payload["info"]["total_token_usage"];
                if total.is_null() || self.last_total.as_ref() == Some(total) { return None; }
                self.last_total = Some(total.clone());
                Some((entry(self, &payload["info"]["last_token_usage"], None)?, false))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
fn parse_codex_file(path: &Path) -> Vec<Entry> {
    let mut data = FileData::new(path, true);
    data.update(path);
    data.entries
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
}

/// Every session file's entries, re-reading only files that changed.
fn all_entries() -> Vec<Entry> {
    let mut files = vec![];
    for root in claude_paths::projects_dirs() {
        walk(&root, &mut files);
    }
    let codex_root = codex_sessions_dir();
    walk(&codex_root, &mut files);
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    let files: HashSet<_> = files.into_iter().collect();
    cache.retain(|path, _| files.contains(path));
    for path in &files {
        cached_file(cache, path, path.starts_with(&codex_root));
    }
    // Global de-duplication, then oldest first.
    let mut seen = HashSet::new();
    let mut entries: Vec<Entry> = cache
        .values()
        .flat_map(|data| data.entries.iter())
        .filter(|entry| entry.key.as_ref().is_none_or(|key| seen.insert(key.clone())))
        .cloned()
        .collect();
    entries.sort_by_key(|entry| entry.at);
    entries
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodRow {
    pub period: String,
    pub models: Vec<String>,
    pub messages: u64,
    #[serde(flatten)]
    pub tokens: Tokens,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRow {
    pub provider: String,
    pub sessions: u64,
    pub messages: u64,
    #[serde(flatten)]
    pub tokens: Tokens,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRow {
    pub provider: String,
    pub model: String,
    pub priced: bool,
    pub messages: u64,
    #[serde(flatten)]
    pub tokens: Tokens,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub provider: String,
    pub session_id: String,
    pub project: String,
    pub models: Vec<String>,
    pub first_at: i64,
    pub last_at: i64,
    pub messages: u64,
    #[serde(flatten)]
    pub tokens: Tokens,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub project: String,
    pub sessions: u64,
    pub messages: u64,
    #[serde(flatten)]
    pub tokens: Tokens,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub daily: Vec<PeriodRow>,
    pub monthly: Vec<PeriodRow>,
    pub models: Vec<ModelRow>,
    pub sessions: Vec<SessionRow>,
    pub projects: Vec<ProjectRow>,
    pub providers: Vec<ProviderRow>,
    pub totals: Tokens,
    pub messages: u64,
    pub files: usize,
    pub timezone: String,
}

fn group_periods(entries: &[&Entry], key: impl Fn(&Entry) -> String) -> Vec<PeriodRow> {
    let mut rows: BTreeMap<String, (BTreeSet<String>, u64, Tokens)> = BTreeMap::new();
    for entry in entries {
        let row = rows.entry(key(entry)).or_default();
        row.0.insert(entry.model.to_string());
        row.1 += 1;
        row.2.add(&entry.tokens);
    }
    rows.into_iter()
        .map(|(period, (models, messages, tokens))| PeriodRow { period, models: models.into_iter().collect(), messages, tokens })
        .collect()
}

pub fn build_report(entries: &[Entry], start: &str, end: &str) -> Report {
    let day = |entry: &Entry| entry.at.format("%Y-%m-%d").to_string();
    let selected: Vec<&Entry> = entries.iter().filter(|e| { let d = day(e); d.as_str() >= start && d.as_str() <= end }).collect();
    let mut models: BTreeMap<(Arc<str>, Arc<str>), (u64, Tokens)> = BTreeMap::new();
    let mut providers: BTreeMap<Arc<str>, (BTreeSet<Arc<str>>, u64, Tokens)> = BTreeMap::new();
    let mut sessions: BTreeMap<String, SessionRow> = BTreeMap::new();
    let mut projects: BTreeMap<Arc<str>, (BTreeSet<Arc<str>>, u64, Tokens)> = BTreeMap::new();
    let mut totals = Tokens::default();
    for entry in &selected {
        totals.add(&entry.tokens);
        let model = models.entry((entry.provider.clone(), entry.model.clone())).or_default();
        model.0 += 1;
        model.1.add(&entry.tokens);
        let provider = providers.entry(entry.provider.clone()).or_default();
        provider.0.insert(entry.session_id.clone());
        provider.1 += 1;
        provider.2.add(&entry.tokens);
        let at = entry.at.timestamp_millis();
        let session = sessions.entry(format!("{}:{}", entry.provider, entry.session_id)).or_insert_with(|| SessionRow {
            provider: entry.provider.to_string(), session_id: entry.session_id.to_string(), project: entry.project.to_string(), models: vec![], first_at: at, last_at: at, messages: 0, tokens: Tokens::default(),
        });
        if !session.models.iter().any(|m| **m == *entry.model) {
            session.models.push(entry.model.to_string());
        }
        session.first_at = session.first_at.min(at);
        session.last_at = session.last_at.max(at);
        session.messages += 1;
        session.tokens.add(&entry.tokens);
        let project = projects.entry(entry.project.clone()).or_default();
        project.0.insert(entry.session_id.clone());
        project.1 += 1;
        project.2.add(&entry.tokens);
    }
    let mut sessions: Vec<SessionRow> = sessions.into_values().collect();
    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_at));
    let mut models: Vec<ModelRow> = models
        .into_iter()
        .map(|((provider, model), (messages, tokens))| ModelRow { priced: tokens.unpriced == 0 && tokens.total() > 0, provider: provider.to_string(), model: model.to_string(), messages, tokens })
        .collect();
    models.sort_by(|a, b| b.tokens.cost.partial_cmp(&a.tokens.cost).unwrap_or(std::cmp::Ordering::Equal).then(b.tokens.total().cmp(&a.tokens.total())));
    let mut projects: Vec<ProjectRow> = projects
        .into_iter()
        .map(|(project, (sessions, messages, tokens))| ProjectRow { project: project.to_string(), sessions: sessions.len() as u64, messages, tokens })
        .collect();
    projects.sort_by(|a, b| b.tokens.cost.partial_cmp(&a.tokens.cost).unwrap_or(std::cmp::Ordering::Equal).then(b.tokens.total().cmp(&a.tokens.total())));
    let providers = providers
        .into_iter()
        .map(|(provider, (sessions, messages, tokens))| ProviderRow { provider: provider.to_string(), sessions: sessions.len() as u64, messages, tokens })
        .collect();
    Report {
        daily: group_periods(&selected, day),
        monthly: group_periods(&selected, |e| e.at.format("%Y-%m").to_string()),
        models,
        sessions,
        projects,
        providers,
        totals,
        messages: selected.len() as u64,
        files: CACHE.lock().map(|c| c.as_ref().map(HashMap::len).unwrap_or(0)).unwrap_or(0),
        timezone: Local::now().format("%Z").to_string(),
    }
}

/// Agents without a readable session store (Antigravity): the turns TesaWorks recorded.
/// Claude and Codex are read from their own files above, so they are excluded here.
fn activity_entries(db: &crate::db::Database) -> Result<Vec<Entry>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT started_at, data FROM activity_records WHERE kind='turn' AND json_extract(data,'$.actor.provider') NOT IN ('claude','codex') AND json_extract(data,'$.usage') IS NOT NULL")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    let mut entries = vec![];
    for row in rows {
        let (started_at, data) = row.map_err(|e| e.to_string())?;
        let value: Value = serde_json::from_str(&data).map_err(|e| e.to_string())?;
        let Some(at) = DateTime::from_timestamp_millis(started_at) else { continue };
        let usage = &value["usage"];
        let mut tokens = Tokens {
            input: usage["input"].as_u64().unwrap_or(0),
            output: usage["output"].as_u64().unwrap_or(0),
            cache_write: usage["cacheWrite"].as_u64().unwrap_or(0),
            cache_read: usage["cacheRead"].as_u64().unwrap_or(0),
            cost: 0.0,
            unpriced: 0,
        };
        tokens.unpriced = tokens.total();
        entries.push(Entry {
            at: at.with_timezone(&Local),
            provider: value["actor"]["provider"].as_str().unwrap_or("unknown").into(),
            model: value["actor"]["model"].as_str().unwrap_or("").into(),
            session_id: value["sessionId"].as_str().unwrap_or("").into(),
            project: value["actor"]["name"].as_str().map(|n| format!("(panel) {n}")).unwrap_or_default().into(),
            tokens,
            key: value["id"].as_str().map(|id| format!("activity:{id}").into()),
        });
    }
    Ok(entries)
}

fn valid_date(value: &str) -> bool {
    value.len() == 10 && value.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() })
}

/// Local-day inclusive range. Parsing happens off the async runtime.
#[tauri::command]
pub async fn usage_report(start_date: String, end_date: String, db: tauri::State<'_, crate::db::Database>) -> Result<Report, String> {
    if !valid_date(&start_date) || !valid_date(&end_date) {
        return Err("Dates must be YYYY-MM-DD.".into());
    }
    let recorded = activity_entries(&db)?;
    tokio::task::spawn_blocking(move || {
        let mut entries = all_entries();
        entries.extend(recorded);
        entries.sort_by_key(|entry| entry.at);
        build_report(&entries, &start_date, &end_date)
    })
    .await
    .map_err(|e| e.to_string())
}

// The first metadata row identifies the owner, including a sub-agent rollout
// whose filename is its own ID. Unknown and older formats use the full parser.
fn rollout_owner(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut line = Vec::new();
    std::io::BufReader::new(file.take(128 * 1024)).read_until(b'\n', &mut line).ok()?;
    let value: Value = serde_json::from_slice(&line).ok()?;
    if value["type"] != "session_meta" { return None; }
    let meta = &value["payload"];
    meta["session_id"].as_str().or(meta["id"].as_str()).map(str::to_owned)
}

type SessionUsage = super::usage_parser::UsageInfo;

fn codex_totals(root: &Path, ids: &[String], cache: &mut HashMap<PathBuf, FileData>) -> HashMap<String, SessionUsage> {
    let mut totals: HashMap<_, _> = ids.iter().map(|id| (id.clone(), SessionUsage::default())).collect();
    let mut files = Vec::new();
    walk(root, &mut files);
    files.sort();
    let mut seen = HashSet::new();
    for path in files {
        if rollout_owner(&path).is_some_and(|id| !totals.contains_key(&id)) { continue; }
        for entry in &cached_file(cache, &path, true).entries {
            let Some(info) = totals.get_mut(&*entry.session_id) else { continue };
            if entry.key.as_ref().is_some_and(|key| !seen.insert(key.clone())) { continue; }
            info.input_tokens += entry.tokens.input;
            info.output_tokens += entry.tokens.output;
            info.cache_read_tokens += entry.tokens.cache_read;
            info.cache_write_tokens += entry.tokens.cache_write;
            info.message_count += 1;
            if !entry.model.is_empty() && !info.models.iter().any(|m| **m == *entry.model) {
                info.models.push(entry.model.to_string());
            }
        }
    }
    for info in totals.values_mut() { info.models.sort(); }
    totals
}

#[tauri::command]
pub async fn codex_sessions_usage(thread_ids: Vec<String>) -> Result<HashMap<String, SessionUsage>, String> {
    if thread_ids.iter().any(|id| id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
        return Err("Invalid Codex thread ID.".into());
    }
    if thread_ids.is_empty() { return Ok(HashMap::new()); }
    tokio::task::spawn_blocking(move || {
        let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        codex_totals(&codex_sessions_dir(), &thread_ids, guard.get_or_insert_with(HashMap::new))
    }).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn codex_session_usage(thread_id: String) -> Result<super::usage_parser::UsageInfo, String> {
    Ok(codex_sessions_usage(vec![thread_id.clone()]).await?.remove(&thread_id).unwrap_or_default())
}

/// Totals for one session, de-duplicated and priced like the report.
pub fn session_totals(path: &Path) -> super::usage_parser::UsageInfo {
    let mut seen = HashSet::new();
    let mut info = super::usage_parser::UsageInfo::default();
    let mut models = BTreeSet::new();
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    for entry in &cached_file(guard.get_or_insert_with(HashMap::new), path, false).entries {
        if !entry.key.as_ref().is_none_or(|key| seen.insert(key.clone())) {
            continue;
        }
        info.input_tokens += entry.tokens.input;
        info.output_tokens += entry.tokens.output;
        info.cache_read_tokens += entry.tokens.cache_read;
        info.cache_write_tokens += entry.tokens.cache_write;
        info.total_cost_usd += entry.tokens.cost;
        info.message_count += 1;
        info.priced = info.priced || entry.tokens.unpriced == 0;
        models.insert(entry.model.to_string());
    }
    info.models = models.into_iter().collect();
    info
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(id: &str, request: &str, model: &str, at: &str, usage: Value) -> String {
        json!({"type":"assistant","timestamp":at,"requestId":request,"sessionId":"s1","cwd":"C:\\p",
            "message":{"id":id,"model":model,"usage":usage}}).to_string()
    }

    #[test]
    fn prices_known_models_by_longest_prefix_and_leaves_others_unpriced() {
        assert_eq!(pricing_for("claude-opus-5-5", 0).unwrap().input, 4.0);
        assert_eq!(pricing_for("claude-opus-5", 0).unwrap().input, 5.0);
        assert_eq!(pricing_for("claude-haiku-4-5-20251001", 0).unwrap().output, 5.0);
        assert_eq!(pricing_for("claude-fable-5-1", 0).unwrap().cache_read, 0.25);
        assert_eq!(pricing_for("claude-fable-5", 0).unwrap().cache_read, 1.0);
        // Newer than the entry their name starts with.
        for (model, input, output, cache_read) in [("claude-fable-5-2", 8.0, 40.0, 0.20), ("claude-opus-5-6", 4.0, 20.0, 0.20),
            ("claude-sonnet-5-6", 2.0, 10.0, 0.10), ("claude-sonnet-5-5", 2.0, 10.0, 0.10), ("claude-haiku-5-5", 0.10, 0.50, 0.01)] {
            assert_eq!(pricing_for(model, 100_000), Some(price(input, output, cache_read)), "{model}");
        }
        assert_eq!(pricing_for("claude-haiku-5-5", 100_001), Some(price(0.50, 2.50, 0.05)));
        assert_eq!(pricing_for("claude-opus-5-6", 900_000).unwrap().input, 4.0);
        assert!(pricing_for("gemini-3.8-flash", 0).is_none());
        assert!(pricing_for("qwen3.8:27b", 0).is_none());
        assert!(pricing_for("claude-sonnet-50", 0).is_none(), "prefix must end at a dash");
    }

    #[test]
    fn costs_every_token_class_and_marks_unpriced_models() {
        let usage = json!({"input_tokens":1000,"output_tokens":2000,"cache_creation_input_tokens":4000,"cache_read_input_tokens":8000,
            "cache_creation":{"ephemeral_5m_input_tokens":1000,"ephemeral_1h_input_tokens":3000}});
        let entry = entry_from_line(&line("m1", "r1", "claude-opus-5-5", "2026-10-02T19:35:45.947Z", usage.clone()), "s", "p").unwrap();
        // 1000*4 + 2000*20 + 1000*5 + 3000*8 + 8000*0.20 = 4000+40000+5000+24000+1600 = 74600 per M
        assert!((entry.tokens.cost - 0.0746).abs() < 1e-9, "{}", entry.tokens.cost);
        assert_eq!(entry.tokens.total(), 15000);
        assert_eq!(entry.tokens.unpriced, 0);
        let local = entry_from_line(&line("m2", "r2", "qwen3.8:27b", "2026-10-02T19:35:45.947Z", usage), "s", "p").unwrap();
        assert_eq!((local.tokens.cost, local.tokens.unpriced), (0.0, 15000));
        assert!(entry_from_line(&line("m3", "r3", "<synthetic>", "2026-10-02T19:35:45.947Z", json!({"input_tokens":1})), "s", "p").is_none());
        assert!(entry_from_line(r#"{"type":"user","message":{"content":"usage assistant"}}"#, "s", "p").is_none());
    }

    #[test]
    fn report_deduplicates_streamed_repeats_and_buckets_by_local_day_and_month() {
        let usage = json!({"input_tokens":100,"output_tokens":10,"cache_creation_input_tokens":0,"cache_read_input_tokens":0});
        let mut entries: Vec<Entry> = [
            line("m1", "r1", "claude-sonnet-5-5", "2026-09-30T23:30:00Z", usage.clone()),
            line("m1", "r1", "claude-sonnet-5-5", "2026-09-30T23:30:05Z", usage.clone()),
            line("m1", "r1", "claude-sonnet-5-5", "2026-09-30T23:30:09Z", usage.clone()),
            line("m2", "r2", "claude-opus-5-5", "2026-10-01T10:00:00Z", usage.clone()),
            json!({"type":"assistant","timestamp":"2026-10-01T11:00:00Z","sessionId":"s2","cwd":"D:\\q","message":{"model":"claude-opus-5-5","usage":usage}}).to_string(),
        ]
        .iter()
        .filter_map(|l| entry_from_line(l, "fallback", "p"))
        .collect();
        // Same global de-duplication as all_entries().
        let mut seen = HashSet::new();
        entries.retain(|e| e.key.as_ref().is_none_or(|k| seen.insert(k.clone())));
        assert_eq!(entries.len(), 3, "three streamed lines of one message count once; a line without ids still counts");
        let report = build_report(&entries, "2020-01-01", "2030-01-01");
        assert_eq!(report.messages, 3);
        assert_eq!(report.totals.input, 300);
        assert_eq!(report.daily.iter().map(|d| d.messages).sum::<u64>(), 3);
        let september: Vec<_> = report.monthly.iter().filter(|m| m.period == "2026-09").collect();
        let local_day = entries[0].at.format("%Y-%m-%d").to_string();
        assert!(report.daily.iter().any(|d| d.period == local_day && d.models.contains(&"claude-sonnet-5-5".to_string())), "days are local, not UTC");
        assert!(september.len() <= 1);
        assert_eq!(report.sessions.len(), 2);
        assert_eq!(report.sessions[0].session_id, "s2", "newest session first");
        assert_eq!(report.providers.len(), 1);
        assert_eq!((report.providers[0].provider.as_str(), report.providers[0].sessions, report.providers[0].messages), ("claude", 2, 3));
        assert_eq!(report.projects.len(), 2);
        assert_eq!(report.models.len(), 2);
        let narrow = build_report(&entries, &local_day, &local_day);
        assert!(narrow.messages >= 1 && narrow.messages <= 3 && narrow.daily.len() == 1);
        assert_eq!(build_report(&entries, "2027-01-01", "2027-12-31").messages, 0);
    }

    #[test]
    fn a_growing_file_is_read_on_from_where_it_ended() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("tesaworks-usage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let add = |path: &Path, text: &str| std::fs::OpenOptions::new().create(true).append(true).open(path).unwrap().write_all(text.as_bytes()).unwrap();
        let same = |path: &Path, data: &mut FileData, codex: bool| {
            let before = data.offset;
            data.update(path);
            let mut whole = FileData::new(path, codex);
            whole.update(path);
            let list = |d: &FileData| d.entries.iter().map(|e| (e.at, e.model.to_string(), e.session_id.to_string(), e.tokens.clone(), e.key.clone())).collect::<Vec<_>>();
            assert_eq!(list(data), list(&whole));
            (data.offset - before.min(data.offset), data.entries.len())
        };
        let usage = || json!({"input_tokens": 10, "output_tokens": 5});
        let at = "2026-10-02T19:35:45.947Z";
        let (one, two, three) = (line("m1", "r1", "claude-opus-5-5", at, usage()), line("m2", "r2", "claude-opus-5-5", at, usage()), line("m3", "r3", "claude-opus-5-5", at, usage()));

        let path = dir.join("session.jsonl");
        add(&path, &format!("{one}\n{one}\n"));
        let mut data = FileData::new(&path, false);
        assert_eq!(same(&path, &mut data, false).1, 1);
        // Only the new lines, and a repeat of an old message still counts once.
        add(&path, &format!("{two}\n{one}\n{}", &three[..40]));
        assert_eq!(same(&path, &mut data, false), ((two.len() + one.len() + 2) as u64, 2));
        // The line that was still being written, now complete but without its end.
        add(&path, &three[40..]);
        assert_eq!(same(&path, &mut data, false).1, 3);
        add(&path, "\n");
        assert_eq!(same(&path, &mut data, false), (1, 3));
        // Another, longer file under the same name.
        std::fs::write(&path, format!("{{\"type\":\"summary\",\"text\":\"{}\"}}\n{three}\n", "x".repeat(4000))).unwrap();
        assert_eq!(same(&path, &mut data, false).1, 1);

        // Codex: once real records appear, the older counters no longer count.
        let path = dir.join("rollout-abc.jsonl");
        let count = |n: u64| json!({"timestamp": at, "type":"event_msg", "payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":n},"last_token_usage":{"input_tokens":n,"output_tokens":1}}}});
        add(&path, &format!("{}\n{}\n", json!({"timestamp": at,"type":"session_meta","payload":{"session_id":"s-1","cwd":"C:/w","model":"gpt-6-astra"}}), count(5)));
        let mut data = FileData::new(&path, true);
        assert_eq!(same(&path, &mut data, true).1, 1);
        add(&path, &format!("{}\n{}\n", json!({"timestamp": at,"type":"token_usage_record","payload":{"response_id":"a","usage":{"input_tokens":7,"output_tokens":2}}}), count(9)));
        assert_eq!(same(&path, &mut data, true).1, 1);
        assert!(data.entries[0].tokens.input == 7 && &*data.entries[0].session_id == "s-1");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn session_totals_follow_the_same_rules() {
        let dir = std::env::temp_dir().join(format!("tessera-usage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("abc.jsonl");
        let usage = json!({"input_tokens":5,"output_tokens":7,"cache_creation_input_tokens":11,"cache_read_input_tokens":13});
        std::fs::write(&path, [
            line("m1", "r1", "claude-haiku-4-5-20251001", "2026-10-02T10:00:00Z", usage.clone()),
            line("m1", "r1", "claude-haiku-4-5-20251001", "2026-10-02T10:00:01Z", usage.clone()),
            line("m2", "r2", "gemini-3.8-flash", "2026-10-02T10:00:02Z", usage),
        ].join("\n")).unwrap();
        let info = session_totals(&path);
        assert_eq!((info.message_count, info.input_tokens, info.output_tokens, info.cache_write_tokens, info.cache_read_tokens), (2, 10, 14, 22, 26));
        assert!(info.priced);
        assert!(info.total_cost_usd > 0.0);
        assert_eq!(info.models, ["claude-haiku-4-5-20251001", "gemini-3.8-flash"]);
        assert_eq!(session_totals(&dir.join("missing.jsonl")).message_count, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Line shapes recorded from Codex 0.154 rollouts.
    #[test]
    fn codex_rollouts_count_each_response_once_with_cached_input_split_out() {
        let dir = std::env::temp_dir().join(format!("tessera-codex-usage-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-2026-10-03T18-44-48-01a10270-7a06-7c91-8d3a-fd0d4b372b7c.jsonl");
        let usage = json!({"input_tokens":15219,"cached_input_tokens":12288,"cache_write_input_tokens":0,"output_tokens":302,"reasoning_output_tokens":0,"total_tokens":15521});
        let record = |response: &str, at: &str| json!({"timestamp":at,"type":"token_usage_record","payload":{"thread_id":"01a10270-7a06-7c91-8d3a-fd0d4b372b7c","response_id":response,"usage":usage}}).to_string();
        std::fs::write(&path, [
            json!({"timestamp":"2026-10-03T15:44:48Z","type":"session_meta","payload":{"id":"01a10270-7a06-7c91-8d3a-fd0d4b372b7c","cwd":"C:\\Users\\ady\\tessera","originator":"codex-tui"}}).to_string(),
            json!({"timestamp":"2026-10-03T15:44:49Z","type":"turn_context","payload":{"model":"gpt-6-astra","cwd":"C:\\Users\\ady\\tessera"}}).to_string(),
            json!({"timestamp":"2026-10-03T15:45:26Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":usage,"last_token_usage":usage}}}).to_string(),
            record("resp_a", "2026-10-03T15:45:26.639Z"),
            record("resp_a", "2026-10-03T15:45:26.639Z"),
            record("resp_b", "2026-10-03T15:46:00Z"),
        ].join("\n")).unwrap();
        let entries = parse_codex_file(&path);
        assert_eq!(entries.len(), 2, "records win over token_count events; the repeat counts once");
        assert!(entries.iter().all(|e| &*e.provider == "codex" && &*e.model == "gpt-6-astra" && &*e.session_id == "01a10270-7a06-7c91-8d3a-fd0d4b372b7c" && e.project.ends_with("tessera")));
        assert_eq!((entries[0].tokens.input, entries[0].tokens.cache_read, entries[0].tokens.output, entries[0].tokens.unpriced), (2931, 12288, 302, 15521));
        let mut seen = HashSet::new();
        let unique: Vec<Entry> = entries.into_iter().filter(|e| e.key.as_ref().is_none_or(|k| seen.insert(k.clone()))).collect();
        assert_eq!(unique.len(), 2);
        let report = build_report(&unique, "2020-01-01", "2030-01-01");
        assert_eq!((report.providers[0].provider.as_str(), report.providers[0].messages), ("codex", 2));
        assert_eq!(report.models[0].priced, false);
        assert_eq!(report.totals.cost, 0.0);
        assert_eq!(report.totals.unpriced, 31042);
        // An older rollout without records falls back to distinct token_count totals.
        let old = dir.join("rollout-2026-09-01T10-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
        let total1 = json!({"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"total_tokens":110});
        let total2 = json!({"input_tokens":300,"cached_input_tokens":100,"output_tokens":30,"total_tokens":330});
        std::fs::write(&old, [
            json!({"timestamp":"2026-09-01T10:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":total1,"last_token_usage":total1}}}).to_string(),
            json!({"timestamp":"2026-09-01T10:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":total1,"last_token_usage":total1}}}).to_string(),
            json!({"timestamp":"2026-09-01T10:00:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":total2,"last_token_usage":{"input_tokens":200,"cached_input_tokens":100,"output_tokens":20,"total_tokens":220}}}}).to_string(),
        ].join("\n")).unwrap();
        // A sub-agent rollout counts under the thread that spawned it; a fork under itself.
        let sub = dir.join("rollout-2026-10-03T23-48-17-01a10386-5281-79d0-b73f-26205c14ac57.jsonl");
        std::fs::write(&sub, [
            json!({"timestamp":"2026-10-03T20:48:17Z","type":"session_meta","payload":{"session_id":"01a10270-7a06-7c91-8d3a-fd0d4b372b7c","id":"01a10386-5281-79d0-b73f-26205c14ac57","thread_source":"subagent","cwd":"C:/x"}}).to_string(),
            record("resp_sub", "2026-10-03T20:49:00Z"),
            json!({"timestamp":"2026-10-03T20:50:00Z","type":"session_meta","payload":{"session_id":"01a10270-7a06-7c91-8d3a-fd0d4b372b7c","id":"01a10270-7a06-7c91-8d3a-fd0d4b372b7c"}}).to_string(),
        ].join("
")).unwrap();
        assert_eq!(&*parse_codex_file(&sub)[0].session_id, "01a10270-7a06-7c91-8d3a-fd0d4b372b7c");
        let fork = dir.join("rollout-2026-10-03T23-50-00-ffffffff-1111-2222-3333-444444444444.jsonl");
        std::fs::write(&fork, [
            json!({"timestamp":"2026-10-03T20:50:00Z","type":"session_meta","payload":{"session_id":"ffffffff-1111-2222-3333-444444444444","id":"ffffffff-1111-2222-3333-444444444444","originator":"tessera"}}).to_string(),
            record("resp_fork", "2026-10-03T20:51:00Z"),
        ].join("
")).unwrap();
        assert_eq!(&*parse_codex_file(&fork)[0].session_id, "ffffffff-1111-2222-3333-444444444444");
        let fallback = parse_codex_file(&old);
        assert_eq!(fallback.len(), 2);
        assert_eq!(fallback.iter().map(|e| e.tokens.total()).sum::<u64>(), 330);
        assert_eq!(&*fallback[0].session_id, "eeeeeeeeeeee", "without session_meta the file name's last segment is the best id available");
        let parent = "01a10270-7a06-7c91-8d3a-fd0d4b372b7c".to_string();
        let requested = [parent.clone(), "eeeeeeeeeeee".into(), "empty".into()];
        let mut cache = HashMap::new();
        let totals = codex_totals(&dir, &requested, &mut cache);
        assert_eq!(totals[&parent].message_count, 3, "include sub-agents and deduplicate responses");
        assert_eq!(totals["eeeeeeeeeeee"].message_count, 2);
        assert_eq!(totals["empty"].message_count, 0);
        assert!(!cache.contains_key(&fork), "unrelated rollouts never enter the parser");
        std::fs::write(&sub, "").unwrap();
        assert_eq!(codex_totals(&dir, &requested, &mut cache)[&parent].message_count, 2);
        let _ = std::fs::remove_dir_all(dir);
    }
}
