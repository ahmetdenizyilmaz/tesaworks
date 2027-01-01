//! Computer control for agent panels, over the MCP link every panel already has.
//!
//! One panel at a time: a panel asks with `computer_start`, the person at the
//! computer approves it, and only then is the desktop engine started. It is
//! stopped again when the panel finishes, closes or goes quiet, so nothing is
//! kept in memory between uses.
use super::{bundle, engine::{locate, Engine}, popup};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Notify, OnceCell};

const CHANGED: &str = "computer-control-changed";
const IDLE: Duration = Duration::from_secs(5 * 60);
/// Codex gives up on a tool call after 60 seconds, so answer before that.
const APPROVAL_WAIT: Duration = Duration::from_secs(45);
/// How long a request or question waits after the agent last asked.
const REQUEST_LIFETIME: Duration = Duration::from_secs(10 * 60);

pub const TOOLS: [&str; 14] = [
    "computer_start", "computer_stop", "computer_windows", "computer_controls", "computer_click", "computer_type",
    "computer_key", "computer_steps", "computer_point", "computer_focus", "computer_open", "computer_screenshot", "computer_read_text", "computer_ask",
];

/// Time for a program to redraw before its window is read again.
const SETTLE: Duration = Duration::from_millis(150);

const GUIDE: &str = "You control this Windows computer now. It is the user's real desktop.\n\
1. computer_controls(window=...) lists a window's controls by name, with what fields and tables hold and which boxes are on. Exact and fast; use it before a screenshot. filter=\"a|b\" keeps names or table values containing a or b. \
It shows only what the program has in view: before you count, add up or conclude that something is missing, use all=true, which scrolls through the whole list or page.\n\
2. computer_steps does several actions in one call. Send everything you already know at once, for example a whole form: \
[{\"do\":\"set\",\"name\":\"City\",\"value\":\"Ankara\"},{\"do\":\"set\",\"name\":\"Express\",\"value\":\"on\"},{\"do\":\"click\",\"name\":\"Save\"}].\n\
3. \"set\" fills a field, picks a dropdown or list entry, ticks a box (on/off), moves a slider or enters a date, and checks the result. Prefer it to click and type. \
With \"find\":\"old part\" it changes only that part of a longer text and keeps the rest. \
{\"do\":\"scroll\",\"until\":\"text\"} goes to a row of a long list, fast; \"a · b\" is the row holding both. Use it, not all=true, when you only need to reach one row. \"hover\" shows what appears only under the mouse. \
{\"do\":\"drag\",\"name\":\"card\",\"to\":\"other card\",\"side\":\"below\"} drags one named thing onto, above or below another.\n\
4. Never guess names. A name shared by a label and its field means the field. When it still repeats, pass near=<a control beside it> or index.\n\
5. Every action's reply shows what changed in the window, or the dialog it opened. That is your check: do not look again with a screenshot unless something is missing from it. \
Steps wait for their own target to appear, so add no waits between them.\n\
6. For things without a name (drawings, games, icons) take computer_screenshot, then computer_point at positions in that picture: click, drag, hover. Do several clicks or drags in one call; the reply shows the result.\n\
7. A reply starting with STOP means the user took the computer back: stop at once and tell them what is done and what is left.\n\
8. Ask the user before anything that sends, buys, deletes or submits.\n\
9. When you need something only the user knows or can do (a code from their phone, a password, a captcha, a choice), call computer_ask instead of giving up or ending the job. \
For a code or password give window and field: it is typed in for you and not shown to you. Never ask for one in the chat.\n\
10. Close a popup inside a web page with the escape key, not with a control called Close. When the action you are about to send completes the job, give it finish=true: it returns the computer to the user as soon as the action has worked, and its reply still shows the result. Otherwise call computer_stop when done.";

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
struct Settings {
    enabled: bool,
    folder: String,
}

/// On until somebody switches it off: every use still needs the person's yes.
impl Default for Settings {
    fn default() -> Self { Self { enabled: true, folder: String::new() } }
}

impl Settings {
    fn load(file: &std::path::Path) -> Self {
        match std::fs::read(file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Self::default(),
            // A damaged file may have said no.
            read => read.ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or(Self { enabled: false, folder: String::new() }),
        }
    }

    /// The user's own copy of the controller. One that is gone is ignored: the
    /// built-in controller then does the work.
    fn own(&self) -> Option<PathBuf> {
        Some(PathBuf::from(&self.folder)).filter(|folder| !self.folder.is_empty() && locate(folder).is_some())
    }
}

struct Holder {
    id: u64,
    panel: String,
    name: String,
    purpose: String,
    used: Instant,
    active: usize,
    engine: Arc<OnceCell<Engine>>,
    /// Answers the agent was not shown. Left out of what it reads afterwards.
    private: Vec<String>,
}

struct Request {
    id: u64,
    panel: String,
    name: String,
    purpose: String,
    asked: Instant,
}

impl Request {
    /// Its agent stopped asking long ago and does something else by now.
    fn old(&self) -> bool { self.asked.elapsed() > REQUEST_LIFETIME }
}

/// Something the panel in control needs from the person at the computer.
struct Question {
    id: u64,
    panel: String,
    name: String,
    wanted: Wanted,
    asked: Instant,
    reply: Option<Reply>,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Wanted {
    text: String,
    choices: Vec<String>,
    /// The window to return to, and the field TesaWorks types the answer into.
    window: String,
    field: String,
    /// One key after another: a code split over several boxes.
    keys: bool,
    secret: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "text")]
pub enum Reply {
    Text(String),
    /// The person did it in the app.
    Done,
    Skipped,
}

#[derive(Default)]
struct State {
    settings: Settings,
    holder: Option<Holder>,
    request: Option<Request>,
    question: Option<Question>,
    next: u64,
}

pub struct Desk {
    state: Mutex<State>,
    changed: Notify,
    file: PathBuf,
}

/// Where a call may continue: the holder's engine, marked as in use.
struct Turn<'a> {
    desk: &'a Desk,
    id: u64,
    name: String,
    engine: Arc<OnceCell<Engine>>,
}
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        if let Some(holder) = self.desk.lock().holder.as_mut().filter(|h| h.id == self.id) {
            holder.active -= 1;
            holder.used = Instant::now();
        }
    }
}

#[derive(Debug, PartialEq)]
enum Ask {
    Granted,
    Waiting(u64),
}

impl Desk {
    pub fn load(file: PathBuf) -> Self {
        let settings = Settings::load(&file);
        Self { state: Mutex::new(State { settings, ..Default::default() }), changed: Notify::new(), file }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn available(&self) -> bool {
        let settings = self.lock().settings.clone();
        settings.enabled && (settings.own().is_some() || bundle::included())
    }

    fn ask(&self, panel: &str, name: &str, purpose: &str) -> Result<Ask, String> {
        let mut state = self.lock();
        if let Some(holder) = &state.holder {
            if holder.panel == panel { return Ok(Ask::Granted); }
            return Err(format!("The computer is in use by the panel \"{}\" ({}). Only one panel can control it at a time. \
                Do not retry in a loop: tell the user, or continue with other work.", holder.name, holder.purpose));
        }
        if state.request.as_ref().is_some_and(Request::old) { state.request = None; }
        if let Some(request) = &mut state.request {
            if request.panel == panel {
                request.asked = Instant::now();
                return Ok(Ask::Waiting(request.id));
            }
            return Err(format!("The panel \"{}\" is already waiting for permission to use the computer. Try again later.", request.name));
        }
        state.next += 1;
        let id = state.next;
        state.request = Some(Request { id, panel: panel.into(), name: name.into(), purpose: purpose.into(), asked: Instant::now() });
        Ok(Ask::Waiting(id))
    }

    /// Returns the new holder's id when access was given.
    fn answer(&self, request: u64, allow: bool) -> Result<Option<u64>, String> {
        let mut state = self.lock();
        if state.request.as_ref().filter(|r| !r.old()).map(|r| r.id) != Some(request) {
            return Err("That request is no longer waiting.".into());
        }
        let request = state.request.take().unwrap();
        let holder = allow.then(|| Holder {
            id: request.id, panel: request.panel, name: request.name, purpose: request.purpose,
            used: Instant::now(), active: 0, engine: Arc::default(), private: vec![],
        });
        let id = holder.as_ref().map(|h| h.id);
        state.holder = holder;
        drop(state);
        self.changed.notify_waiters();
        Ok(id)
    }

    /// `None` while it is still wanted, otherwise whether it was dropped just now.
    fn forget(&self, request: u64) -> Option<bool> {
        {
            let mut state = self.lock();
            match &state.request {
                Some(r) if r.id == request => if !r.old() { return None },
                _ => return Some(false),
            }
            state.request = None;
        }
        self.changed.notify_waiters();
        Some(true)
    }

    /// `None` when nobody answered in time.
    async fn decision(&self, panel: &str, request: u64, limit: Duration) -> Option<bool> {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let state = self.lock();
                if state.holder.as_ref().is_some_and(|h| h.panel == panel) { return Some(true); }
                if state.request.as_ref().map(|r| r.id) != Some(request) { return Some(false); }
            }
            tokio::time::timeout_at(deadline, changed).await.ok()?;
        }
    }

    fn turn(&self, panel: &str) -> Result<Turn<'_>, String> {
        let mut state = self.lock();
        match state.holder.as_mut() {
            Some(holder) if holder.panel == panel => {
                holder.active += 1;
                Ok(Turn { desk: self, id: holder.id, name: holder.name.clone(), engine: holder.engine.clone() })
            }
            Some(holder) => Err(format!("The computer is in use by the panel \"{}\".", holder.name)),
            None => Err("This panel does not control the computer. Call computer_start first; the user has to allow it. \
                If you were in control before, it ended because the user stopped it or because of 5 minutes without use.".into()),
        }
    }

    fn holds(&self, id: u64) -> bool {
        self.lock().holder.as_ref().is_some_and(|h| h.id == id)
    }

    /// Take control away. Matches on the holder, so a late call cannot end the next panel's turn.
    async fn release(&self, matches: impl Fn(&str, u64) -> bool) -> bool {
        let holder = {
            let mut state = self.lock();
            if !state.holder.as_ref().is_some_and(|h| matches(&h.panel, h.id)) { return false; }
            state.question = None;
            state.holder.take().unwrap()
        };
        self.changed.notify_waiters();
        if let Some(engine) = holder.engine.get() { engine.stop().await; }
        true
    }

    async fn use_engine(&self, panel: &str, tool: &str, arguments: Value) -> Result<Vec<Value>, String> {
        let turn = self.turn(panel)?;
        let folder = self.lock().settings.own();
        let started = turn.engine.get_or_try_init(|| async {
            Engine::start(folder.as_deref(), &format!("TesaWorks: {}", turn.name)).await
        }).await;
        let engine = match started {
            Ok(engine) => engine,
            Err(error) => {
                self.release(|_, id| id == turn.id).await;
                return Err(error);
            }
        };
        // Stopped while the engine was still starting: release() could not see it.
        if !self.holds(turn.id) {
            engine.stop().await;
            return Err("STOP: the user took the computer back. Do not continue.".into());
        }
        let result = engine.call(tool, arguments).await;
        if !self.holds(turn.id) {
            return Err("STOP: the user took the computer back. Do not continue; tell them what is done and what is left.".into());
        }
        if result.as_ref().is_ok_and(|content| user_aborted(content)) {
            self.release(|_, id| id == turn.id).await;
        }
        let private = self.lock().holder.as_ref().map(|h| h.private.clone()).unwrap_or_default();
        match result {
            Ok(mut content) => { content.iter_mut().for_each(|block| hide(block, &private)); Ok(content) }
            Err(error) => Err(hidden(&error, &private)),
        }
    }

    /// One question at a time. Asking the same again continues to wait for it.
    fn question(&self, panel: &str, wanted: Wanted) -> Result<u64, String> {
        let mut state = self.lock();
        let name = match &state.holder {
            Some(holder) if holder.panel == panel => holder.name.clone(),
            _ => return Err("This panel does not control the computer. Call computer_start first.".into()),
        };
        if let Some(question) = state.question.as_ref().filter(|q| q.wanted == wanted) { return Ok(question.id); }
        state.next += 1;
        let id = state.next;
        state.question = Some(Question { id, panel: panel.into(), name, wanted, asked: Instant::now(), reply: None });
        drop(state);
        self.changed.notify_waiters();
        Ok(id)
    }

    pub(super) fn reply(&self, question: u64, reply: Reply) -> Result<(), String> {
        let mut state = self.lock();
        if matches!(&reply, Reply::Text(text) if text.trim().is_empty() || text.chars().count() > 4000) { return Err("Enter an answer.".into()); }
        let waiting = state.question.as_mut().filter(|q| q.id == question && q.reply.is_none()).ok_or("That question is no longer waiting.")?;
        waiting.reply = Some(reply);
        drop(state);
        self.changed.notify_waiters();
        Ok(())
    }

    /// `Ok(None)` when there is no answer yet; an error when control ended meanwhile.
    async fn replied(&self, question: u64, limit: Duration) -> Result<Option<Reply>, String> {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut state = self.lock();
                let waiting = state.question.as_ref().filter(|q| q.id == question)
                    .ok_or("STOP: the user took the computer back. Do not continue; tell them what is done and what is left.")?;
                if let Some(reply) = waiting.reply.clone() {
                    state.question = None;
                    return Ok(Some(reply));
                }
            }
            if tokio::time::timeout_at(deadline, changed).await.is_err() { return Ok(None); }
        }
    }

    /// What a small window over the other apps should show now, and its key.
    fn popup(&self) -> Option<(String, Value)> {
        let state = self.lock();
        if let Some(q) = state.question.as_ref().filter(|q| q.reply.is_none()) {
            return Some((format!("question-{}", q.id), json!({"kind":"question","id":q.id,"panel":q.panel,"name":q.name,"text":q.wanted.text,
                "choices":q.wanted.choices,"window":q.wanted.window,"field":q.wanted.field,"secret":q.wanted.secret})));
        }
        state.request.as_ref().map(|r| (format!("request-{}", r.id),
            json!({"kind":"request","id":r.id,"panel":r.panel,"name":r.name,"text":r.purpose})))
    }

    /// True once this holder is gone, by going quiet or otherwise.
    async fn expire(&self, id: u64, idle: Duration) -> bool {
        let quiet = {
            let state = self.lock();
            // Somebody may be looking for their phone.
            let asking = state.question.as_ref().is_some_and(|q| q.asked.elapsed() < REQUEST_LIFETIME);
            match &state.holder {
                Some(h) if h.id == id => h.active == 0 && h.used.elapsed() >= idle && !asking,
                _ => return true,
            }
        };
        quiet && self.release(|_, holder| holder == id).await
    }

    /// Closed panels lose control and their unanswered request.
    async fn keep(&self, open: &[String]) -> bool {
        let dropped = {
            let mut state = self.lock();
            let gone = state.request.as_ref().is_some_and(|r| !open.contains(&r.panel));
            if gone { state.request = None; }
            gone
        };
        if dropped { self.changed.notify_waiters(); }
        self.release(|panel, _| !open.iter().any(|p| p == panel)).await || dropped
    }

    fn status(&self) -> Value {
        let state = self.lock();
        json!({
            "enabled": state.settings.enabled,
            "folder": state.settings.folder,
            "found": state.settings.own().is_some(),
            "builtIn": bundle::included(),
            "holder": state.holder.as_ref().map(|h| json!({"panel":h.panel,"name":h.name,"purpose":h.purpose})),
            "request": state.request.as_ref().map(|r| json!({"id":r.id,"panel":r.panel,"name":r.name,"purpose":r.purpose})),
        })
    }

    pub fn shutdown(&self) {
        if let Some(engine) = self.lock().holder.take().as_ref().and_then(|h| h.engine.get()) { engine.kill(); }
    }
}

const HIDDEN: &str = "(hidden)";

/// Take the answers out of a text, also where the engine cut a long one short
/// or escaped it. One or two characters are left alone: they are everywhere.
fn hidden(text: &str, private: &[String]) -> String {
    let forms: Vec<Vec<char>> = private.iter().filter(|p| p.chars().count() > 2)
        .flat_map(|p| [p.clone(), p.replace('\\', "\\\\"), p.replace('\\', "\\\\").replace('\'', "\\'"), p.replace('\\', "\\\\").replace('"', "\\\"")])
        .map(|p| p.chars().collect()).collect();
    let text: Vec<char> = text.chars().collect();
    let (mut shown, mut at) = (String::new(), 0);
    while at < text.len() {
        // The longest form wins: a shorter one would leave the rest readable.
        let same = forms.iter().filter_map(|form| {
            let same = form.iter().zip(&text[at..]).take_while(|(a, b)| a == b).count();
            (same == form.len() || same >= 8).then_some(same)
        }).max();
        match same {
            Some(same) => { shown.push_str(HIDDEN); at += same; }
            None => { shown.push(text[at]); at += 1; }
        }
    }
    shown
}
fn hide(block: &mut Value, private: &[String]) {
    if let Some(text) = block["text"].as_str().filter(|_| !private.is_empty()) { block["text"] = hidden(text, private).into(); }
}

fn starts(content: &[Value], with: &str) -> bool {
    content.first().and_then(|c| c["text"].as_str()).is_some_and(|t| t.starts_with(with))
}
fn stopped(content: &[Value]) -> bool { starts(content, "STOP") }
/// The action closed the window or changed its title.
fn no_window(content: &[Value]) -> bool { starts(content, "No window matching") }

/// Esc+Esc ends control for good: continuing needs a new approval.
fn user_aborted(content: &[Value]) -> bool {
    content.iter().filter_map(|b| b["text"].as_str())
        .any(|t| (t.starts_with("STOP:") || t.starts_with("DENIED")) && t.contains("ESC+ESC"))
}

fn text(args: &Value, key: &str) -> String {
    args[key].as_str().unwrap_or("").trim().to_owned()
}
fn required(args: &Value, key: &str) -> Result<String, String> {
    Some(text(args, key)).filter(|v| !v.is_empty()).ok_or_else(|| format!("`{key}` is required"))
}
/// Some models send numbers and flags as text.
fn number(args: &Value, key: &str) -> i64 {
    args[key].as_i64().or_else(|| args[key].as_f64().map(|n| n as i64)).or_else(|| args[key].as_str()?.trim().parse().ok()).unwrap_or(0)
}
fn flag(args: &Value, key: &str) -> bool {
    args[key].as_bool().unwrap_or_else(|| args[key].as_str().is_some_and(|v| v.eq_ignore_ascii_case("true")))
}

/// Our small, forgiving tools onto the engine's, which require every field.
fn translate(tool: &str, args: &Value) -> Result<(&'static str, Value), String> {
    let batch = |window: &str, steps: Value| ("do_steps", json!({"steps":steps.to_string(),"window":window,"stop_on_error":true}));
    Ok(match tool {
        "computer_windows" => ("list_windows", json!({})),
        "computer_controls" => ("find_controls", json!({"window":text(args,"window"),"only_named":true,"filter":text(args,"filter"),"all":flag(args,"all")})),
        "computer_click" => ("click", json!({
            "name":required(args,"name")?,"window":required(args,"window")?,"control_type":text(args,"control_type"),
            "by_label":false,"index":number(args,"index"),"near":text(args,"near"),
        })),
        // Focus and typing in one engine call: nothing can take the focus in between.
        "computer_type" => {
            let window = required(args, "window")?;
            let typed = args["text"].as_str().filter(|t| !t.is_empty()).ok_or("`text` is required")?;
            let field = text(args, "name");
            if !field.is_empty() {
                let value = typed.trim_end_matches(['\n', '\r']);
                return Ok(batch(&window, json!([{"do":"set","name":field,"value":value,"enter":value.len() < typed.len()}])));
            }
            batch(&window, json!([{"do":"focus","title":window},{"do":"type","text":typed}]))
        }
        "computer_key" => {
            let (keys, times, window) = (required(args, "keys")?, number(args, "times").clamp(1, 200), text(args, "window"));
            if window.is_empty() { ("press_key", json!({"keys":keys,"times":times})) }
            else { batch(&window, json!([{"do":"focus","title":window},{"do":"key","keys":keys,"times":times}])) }
        }
        "computer_steps" => {
            let steps = match &args["steps"] {
                Value::String(raw) => serde_json::from_str(raw).map_err(|_| "`steps` must be a list of steps")?,
                other => other.clone(),
            };
            if !steps.as_array().is_some_and(|s| !s.is_empty()) { return Err("`steps` must be a list of steps".into()); }
            batch(&text(args, "window"), steps)
        }
        "computer_point" => {
            let window = required(args, "window")?;
            let given = match &args["points"] {
                Value::String(raw) => serde_json::from_str(raw).unwrap_or(Value::Null),
                other => other.clone(),
            };
            // Several drags, each from its first point to its last.
            let drags = serde_json::from_value::<Vec<Vec<[f64; 2]>>>(given.clone()).ok()
                .filter(|d| text(args, "action") == "drag" && !d.is_empty() && d.iter().all(|stroke| stroke.len() >= 2));
            if let Some(drags) = drags {
                return Ok(("mouse_path", json!({"window":window,"points":json!(drags).to_string(),"action":"drag","button":"left",
                    "frame_w":0,"frame_h":0,"strokes_from":"","layer":"","target":""})));
            }
            let mut points: Vec<[f64; 2]> = serde_json::from_value(given).map_err(|_| "`points` must look like [[x,y]] or, for drag, [[x,y],[x,y]]")?;
            let (action, button) = match text(args, "action").as_str() {
                "drag" => ("drag", "left"),
                "hover" => ("move", "left"),
                "right_click" => ("click", "right"),
                "" | "click" | "double_click" => ("click", "left"),
                other => return Err(format!("unknown action: {other}")),
            };
            let one = matches!(text(args, "action").as_str(), "hover" | "double_click");
            if points.is_empty() || (action == "drag" && points.len() < 2) || (one && points.len() != 1) {
                return Err("click needs one or more points, hover and double_click exactly one, drag at least two".into());
            }
            if text(args, "action") == "double_click" { points.push(points[0]); }
            ("mouse_path", json!({"window":window,"points":json!(points).to_string(),"action":action,"button":button,
                "frame_w":0,"frame_h":0,"strokes_from":"","layer":"","target":""}))
        }
        "computer_focus" => ("focus_window", json!({"title":required(args,"window")?,"maximize":flag(args,"maximize")})),
        "computer_open" => ("open_app", json!({"name":required(args,"app")?})),
        "computer_screenshot" => ("screenshot", json!({"window":text(args,"window")})),
        "computer_read_text" => ("read_labels", json!({"window":required(args,"window")?})),
        other => return Err(format!("unknown tool: {other}")),
    })
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"inputSchema":{
        "type":"object","properties":properties,"required":required,"additionalProperties":false}})
}

/// How the window looks after an action. Sent with the action's own reply, it
/// saves the agent one whole model turn per action.
fn after(name: &str, args: &Value) -> Option<(&'static str, Value)> {
    let window = text(args, "window");
    if window.is_empty() { return None; }
    match name {
        "computer_point" | "computer_click" | "computer_type" | "computer_key" | "computer_steps" =>
            Some(("find_controls", json!({"window":window,"only_named":true,"filter":"","follow":true,"changes_only":name == "computer_point"}))),
        _ => None,
    }
}

/// Nothing with a name changed, so what a pointer action did can only be seen.
fn needs_picture(view: &[Value]) -> bool {
    starts(view, "UNKNOWN") || view.first().and_then(|c| c["text"].as_str()).is_some_and(|t| t.ends_with("controls are as they were."))
}

/// All of it worked, so an action that was to be the last one was.
fn worked(name: &str, content: &[Value]) -> bool {
    // An action that opened a question, or that the program seems to have
    // ignored, was not the last one after all.
    if content.iter().filter_map(|c| c["text"].as_str()).any(|t| t.starts_with("A window opened") || t.contains("NOTHING visibly changed")) { return false; }
    let said = content.first().and_then(|c| c["text"].as_str()).unwrap_or("");
    match name {
        "computer_point" => ["Clicked.", "Dragged.", "The mouse is there."].iter().any(|ok| said.starts_with(ok)),
        "computer_click" => said.starts_with("Clicked "),
        "computer_key" if said.starts_with("Pressed ") => true,
        _ => said.split_once(" steps in ").and_then(|(n, _)| n.split_once('/')).is_some_and(|(done, all)| done == all),
    }
}

pub fn definitions(app: &AppHandle) -> Vec<Value> {
    if app.try_state::<Desk>().is_some_and(|d| d.available()) { tool_list() } else { vec![] }
}

fn tool_list() -> Vec<Value> {
    let window = json!({"type":"string","description":"Part of the window's title, from computer_windows."});
    let finish = json!({"type":"boolean","description":"true on the last action of the job: gives the computer back once it worked."});
    vec![
        tool("computer_start", "Ask to control this Windows computer: see windows, click, type and take screenshots in desktop apps and the user's own browser. \
            The user must approve, and only one panel can have control. Call this before any other computer_ tool, only when the task needs the desktop.",
            json!({"purpose":{"type":"string","description":"One short sentence the user reads before allowing it: what you will do and in which app."},
                "window":{"type":"string","description":"Part of the title of the window you will work in, if you know it: its controls and a picture come with the reply. Otherwise you get the list of open windows."}}), &["purpose"]),
        tool("computer_stop", "Give the computer back. Call this when you finish, unless your last action had finish=true.", json!({}), &[]),
        tool("computer_windows", "List the open windows.", json!({}), &[]),
        tool("computer_controls", "List the buttons, fields, links and other controls of a window by name, including web pages in Chrome and Edge. Use it to find what to click and to check results.",
            json!({"window":window,"filter":{"type":"string","description":"Only names or table values containing this text; a|b for either. Use it on busy pages."},
                "all":{"type":"boolean","description":"Read every row of a list, table or web page by scrolling through it. Always before counting, adding up or concluding that something is not there."}}), &["window"]),
        tool("computer_click", "Click a control by its exact name from computer_controls.",
            json!({"window":window,"name":{"type":"string"},"near":{"type":"string","description":"When the name repeats: the name of a control beside the right one."},
                "index":{"type":"integer","description":"When the name repeats: which one, as numbered [k/N]."},
                "control_type":{"type":"string","description":"For example ButtonControl or EditControl."},"finish":finish}), &["window","name"]),
        tool("computer_type", "Put text into the field called name, replacing what it holds. Without name: type into the focused field. Any language works; a newline at the end presses Enter.",
            json!({"window":window,"name":{"type":"string","description":"The field's name from computer_controls."},"text":{"type":"string"},"finish":finish}), &["window","text"]),
        tool("computer_key", "Press a key or shortcut such as enter, escape, tab, ctrl+s or alt+f4. Give window unless the shortcut is system-wide.",
            json!({"window":window,"keys":{"type":"string"},"times":{"type":"integer"},"finish":finish}), &["keys"]),
        tool("computer_steps", "Do several known actions in one call, in order. Stops at the first failure and shows the controls on screen.",
            json!({"window":window,"finish":finish,"steps":{"type":"array","items":{"type":"object","properties":{
                "do":{"type":"string","enum":["set","click","double_click","right_click","hover","drag","scroll","type","key","focus","wait","wait_for"]},
                "name":{"type":"string","description":"The control. Optional for scroll."},
                "value":{"type":"string","description":"For set: the text, the dropdown or list entry, on or off, a number, or a date as the box shows it."},
                "find":{"type":"string","description":"For set: change only this part of the field's text to value; the rest stays as it is."},
                "until":{"type":"string","description":"For scroll: keep going until this text is in view; \"a · b\" for a row holding both."},
                "to":{"type":"string","description":"For drag: the name of what to drop it on."},"side":{"type":"string","enum":["above","below"],"description":"For drag: at the upper or lower edge of it."},"near":{"type":"string"},"index":{"type":"integer"},
                "text":{"type":"string","description":"For type: goes to the focused field."},"keys":{"type":"string","description":"For key."},
                "title":{"type":"string","description":"Window title, for focus."},"seconds":{"type":"number","description":"For wait."},
                "direction":{"type":"string","enum":["up","down","left","right"]},"amount":{"type":"integer"},
                "expect":{"type":"string","description":"A control name that must appear after this step."},
                "gone":{"type":"string","description":"A control name that must disappear."},
                "optional":{"type":"boolean"}},"required":["do"]}}}), &["steps"]),
        tool("computer_point", "Click, drag or hover at a position, for things without a name: drawings, games, icons, charts. First take computer_screenshot of the same window; coordinates are pixels in that picture.",
            json!({"window":window,"action":{"type":"string","enum":["click","double_click","right_click","drag","hover"]},
                "points":{"type":"array","items":{"type":"array"},"description":"[[x,y]] to click or hover; [[x,y],[x,y]] to click several one after another, or to drag from the first to the last. Several drags at once: [[[x,y],[x,y]],[[x,y],[x,y]]]."},"finish":finish}), &["window","action","points"]),
        tool("computer_focus", "Bring a window to the front. Use maximize before working in a browser.",
            json!({"window":window,"maximize":{"type":"boolean"}}), &["window"]),
        tool("computer_open", "Open an installed app by short name, such as chrome, notepad or excel.", json!({"app":{"type":"string"}}), &["app"]),
        tool("computer_screenshot", "Take a picture of a window, or of the main screen without one. Use it to check how something looks, not to find names.",
            json!({"window":window}), &[]),
        tool("computer_read_text", "Read text drawn inside controls that have no name, when computer_controls misses something.",
            json!({"window":window}), &["window"]),
        tool("computer_ask", "Ask the person at the computer for something only they know or can do: a code sent to their phone, a password, a captcha, a choice. \
            A small window appears over the app and your job goes on with their answer. Not for things you can find out yourself.",
            json!({"question":{"type":"string","description":"One or two short sentences: what you need and for which app or site."},
                "choices":{"type":"array","items":{"type":"string"},"description":"Up to 6 answers to pick from, if there are only a few."},
                "window":{"type":"string","description":"Part of the title of the window you are working in."},
                "field":{"type":"string","description":"For a code or password: the name of the field in that window. The answer is typed into it and you are not told what it was. Needs window."},
                "key_by_key":{"type":"boolean","description":"true when the code is split over several boxes: give the first box as field."},
                "secret":{"type":"boolean","description":"true for a password: dots are shown while the user types."}}), &["question"]),
    ]
}

fn wanted(args: &Value) -> Result<Wanted, String> {
    let short = |text: String, limit: usize| text.chars().take(limit).collect::<String>();
    let given = match &args["choices"] {
        Value::String(raw) => serde_json::from_str(raw).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let wanted = Wanted {
        text: short(required(args, "question")?, 600),
        choices: given.as_array().into_iter().flatten().filter_map(|c| c.as_str()).map(|c| short(c.trim().into(), 120)).filter(|c| !c.is_empty()).take(6).collect(),
        window: text(args, "window"), field: text(args, "field"), secret: flag(args, "secret"),
        // Single keys are named in the engine's on-screen status; a password is set in one go.
        keys: flag(args, "key_by_key") && !flag(args, "secret"),
    };
    if !wanted.field.is_empty() && wanted.window.is_empty() { return Err("`field` needs `window`".into()); }
    if wanted.secret && wanted.field.is_empty() { return Err("A password needs `window` and `field`, so that it can be typed in without being shown to you.".into()); }
    Ok(wanted)
}

/// Ask, wait, go back to the app and, for a field, type the answer there.
async fn ask(app: &AppHandle, desk: &Desk, panel: &str, args: &Value) -> Result<Vec<Value>, String> {
    let wanted = wanted(args)?;
    let id = desk.question(panel, wanted.clone())?;
    announce(app);
    let waiting = desk.popup().is_some_and(|(key, _)| key == format!("question-{id}"));
    if waiting && !popup::open() {
        let _ = desk.reply(id, Reply::Skipped);
        let _ = desk.replied(id, Duration::ZERO).await;
        return Err("The question could not be shown. Ask the user in your conversation instead.".into());
    }
    let Some(reply) = desk.replied(id, APPROVAL_WAIT).await? else {
        return Ok(say("Still waiting for the user's answer. Call computer_ask once more with exactly the same arguments to keep waiting."));
    };
    announce(app);
    enter(desk, panel, &wanted, reply).await
}

async fn enter(desk: &Desk, panel: &str, wanted: &Wanted, reply: Reply) -> Result<Vec<Value>, String> {
    let Reply::Text(answer) = reply else {
        desk.use_engine(panel, "user_answered", json!({"window":wanted.window})).await?;
        return Ok(say(if reply == Reply::Done { "The user did it themselves in the app. Look at the window and go on." }
            else { "The user closed the question without an answer. Do not ask the same again; go on without it, or stop and tell them what is missing." }));
    };
    let typed = !wanted.field.is_empty();
    if typed {
        if let Some(holder) = desk.lock().holder.as_mut().filter(|h| h.panel == panel) { holder.private.push(answer.clone()); }
    }
    // The answer was typing and clicking too: tell the engine it was invited.
    let back = desk.use_engine(panel, "user_answered", json!({"window":wanted.window})).await?;
    if stopped(&back) { return Ok(back); }
    if !typed { return Ok(say(format!("The user answered: {answer}"))); }
    let steps = if wanted.keys { json!([{"do":"click","name":wanted.field},{"do":"type","text":answer}]) }
        else { json!([{"do":"set","name":wanted.field,"value":answer}]) };
    let mut content = say(format!("The user answered; TesaWorks typed it into \"{}\". You are not told what it was.", wanted.field));
    content.extend(desk.use_engine(panel, "do_steps", json!({"steps":steps.to_string(),"window":wanted.window,"stop_on_error":true})).await?);
    content.extend(desk.use_engine(panel, "find_controls", json!({"window":wanted.window,"only_named":true,"filter":"","follow":true})).await?);
    Ok(content)
}

fn say(message: impl Into<String>) -> Vec<Value> {
    vec![json!({"type":"text","text":message.into()})]
}

fn announce(app: &AppHandle) {
    let desk = app.state::<Desk>();
    let _ = app.emit(CHANGED, desk.status());
    popup::show(app, desk.popup());
}

/// The person came to the TesaWorks window or left it: a request is shown there
/// or in the small window, never in both.
pub fn focus_changed(app: &AppHandle) {
    if app.try_state::<Desk>().is_none_or(|desk| desk.lock().request.is_none()) { return; }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Windows names the new front window a moment later.
        tokio::time::sleep(Duration::from_millis(100)).await;
        popup::show(&app, app.state::<Desk>().popup());
    });
}

pub async fn call(app: &AppHandle, panel: &str, name: &str, args: Value) -> Result<Vec<Value>, String> {
    let desk = app.state::<Desk>();
    if name == "computer_stop" {
        let held = desk.release(|holder, _| holder == panel).await;
        if held { announce(app); }
        return Ok(say(if held { "The user has the computer back." } else { "This panel was not in control." }));
    }
    if !desk.available() {
        return Err("Computer control is switched off in TesaWorks (Settings → Computer).".into());
    }
    let result = if name == "computer_start" {
        start(app, &desk, panel, &args).await
    } else if name == "computer_ask" {
        ask(app, &desk, panel, &args).await
    } else {
        let (tool, arguments) = translate(name, &args)?;
        let mut result = desk.use_engine(panel, tool, arguments).await;
        if let (Ok(content), Some((look, window))) = (&mut result, after(name, &args)) {
            if !user_aborted(content) && !stopped(content) {
                tokio::time::sleep(SETTLE).await;
                // The action is done either way: a failed look must not read as a failed action.
                if let Ok(view) = desk.use_engine(panel, look, window).await {
                    if name == "computer_point" && needs_picture(&view) {
                        if let Ok(picture) = desk.use_engine(panel, "screenshot", json!({"window":text(&args, "window")})).await { content.extend(picture); }
                    } else if !stopped(&view) && !no_window(&view) { content.extend(view); }
                }
            }
        }
        if let Ok(content) = &mut result {
            if flag(&args, "finish") && !stopped(content) && !user_aborted(content) {
                if worked(name, content) {
                    desk.release(|holder, _| holder == panel).await;
                    content.extend(say("The user has the computer back. If the result above is wrong, call computer_start again."));
                } else {
                    content.extend(say("Not everything worked, so you still have the computer."));
                }
            }
        }
        result
    };
    // Starting, failing or Esc+Esc can all have changed who is in control.
    announce(app);
    result
}

async fn start(app: &AppHandle, desk: &Desk, panel: &str, args: &Value) -> Result<Vec<Value>, String> {
    let purpose: String = required(args, "purpose")?.chars().take(300).collect();
    let name = app.state::<crate::panelbus::PanelBus>().with_registry(|r| r.get(panel).map(|p| p.name.clone()))
        .unwrap_or_else(|| "Agent".into());
    if let Ask::Waiting(request) = desk.ask(panel, &name, &purpose)? {
        announce(app);
        let waiting = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(dropped) = waiting.state::<Desk>().forget(request) else { continue };
                if dropped { announce(&waiting); }
                break;
            }
        });
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
        }
        match desk.decision(panel, request, APPROVAL_WAIT).await {
            Some(true) => {}
            Some(false) => return Err("The user did not allow it. Do not ask again unless they tell you to; continue without the computer.".into()),
            None => return Ok(say("Still waiting for the user to allow this in TesaWorks. Tell them, then call computer_start once more. Do not use other computer_ tools yet.")),
        }
    }
    let mut content = desk.use_engine(panel, "take_control", json!({})).await?;
    content.extend(say(GUIDE));
    // What the agent would ask for next anyway.
    let window = text(args, "window");
    if !window.is_empty() && !stopped(&content) {
        let view = desk.use_engine(panel, "find_controls", json!({"window":window,"only_named":true,"filter":""})).await?;
        if !no_window(&view) {
            content.extend(view);
            if let Ok(picture) = desk.use_engine(panel, "screenshot", json!({"window":window,"if_needed":true})).await { content.extend(picture); }
            return Ok(content);
        }
    }
    if !stopped(&content) { content.extend(desk.use_engine(panel, "list_windows", json!({})).await?); }
    Ok(content)
}

pub async fn panels_changed(app: &AppHandle, open: &[String]) {
    if app.state::<Desk>().keep(open).await { announce(app); }
}

#[tauri::command]
pub fn computer_control_status(desk: tauri::State<'_, Desk>) -> Value {
    desk.status()
}

#[tauri::command]
pub async fn computer_control_answer(request: u64, allow: bool, app: AppHandle) -> Result<(), String> {
    let granted = app.state::<Desk>().answer(request, allow)?;
    announce(&app);
    if let Some(id) = granted {
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                if app.state::<Desk>().expire(id, IDLE).await { announce(&app); break; }
            }
        });
    }
    Ok(())
}

/// Only from the small window, see `popup`.
#[tauri::command]
pub async fn computer_question_answer(question: u64, reply: Reply, app: AppHandle) -> Result<(), String> {
    app.state::<Desk>().reply(question, reply)?;
    announce(&app);
    Ok(())
}

#[tauri::command]
pub async fn computer_control_stop(app: AppHandle) {
    app.state::<Desk>().release(|_, _| true).await;
    announce(&app);
}

#[tauri::command]
pub async fn computer_control_configure(enabled: bool, folder: String, app: AppHandle) -> Result<(), String> {
    let desk = app.state::<Desk>();
    let settings = Settings { enabled, folder: folder.trim().into() };
    if !settings.folder.is_empty() && settings.own().is_none() {
        return Err("That folder is not a desktop controller: it should contain agent\\mcp_bridge.py and .venv.".into());
    }
    if enabled && settings.folder.is_empty() && !bundle::included() {
        return Err("This build comes without the desktop controller. Choose your own copy.".into());
    }
    if let Some(parent) = desk.file.parent() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    std::fs::write(&desk.file, serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?)
        .map_err(|e| format!("Could not save the setting: {e}"))?;
    {
        let mut state = desk.lock();
        state.settings = settings;
        if !enabled { state.request = None; }
    }
    desk.changed.notify_waiters();
    if !enabled { desk.release(|_, _| true).await; }
    announce(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn desk() -> Desk {
        Desk { state: Mutex::default(), changed: Notify::new(), file: PathBuf::new() }
    }
    #[test]
    fn it_is_on_until_somebody_switches_it_off() {
        let file = std::env::temp_dir().join(format!("tesaworks-desk-{}.json", uuid::Uuid::new_v4()));
        assert!(Settings::load(&file).enabled);
        for (saved, on) in [(r#"{"enabled":false,"folder":""}"#, false), (r#"{"enabled":true,"folder":""}"#, true), ("damaged", false)] {
            std::fs::write(&file, saved).unwrap();
            assert_eq!(Settings::load(&file).enabled, on, "{saved}");
        }
        std::fs::remove_file(&file).unwrap();
    }
    fn grant(desk: &Desk, panel: &str) -> u64 {
        let Ask::Waiting(id) = desk.ask(panel, panel, "test").unwrap() else { panic!("already granted") };
        desk.answer(id, true).unwrap().unwrap()
    }
    async fn mock(desk: &Desk) {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/mock-computer-engine.mjs");
        let mut command = tokio::process::Command::new("node");
        command.arg(script);
        let engine = Engine::spawn(command, "TesaWorks: test").await.unwrap();
        let cell = desk.lock().holder.as_ref().unwrap().engine.clone();
        assert!(cell.set(engine).is_ok());
    }
    fn words(content: &[Value]) -> String {
        content.iter().filter_map(|b| b["text"].as_str()).collect()
    }

    #[test]
    fn only_one_panel_can_hold_or_ask() {
        let desk = desk();
        assert!(desk.turn("a").is_err(), "nothing works before approval");
        let Ask::Waiting(id) = desk.ask("a", "Alpha", "fill a form").unwrap() else { panic!() };
        assert_eq!(desk.ask("a", "Alpha", "again").unwrap(), Ask::Waiting(id), "asking twice is one request");
        assert!(desk.ask("b", "Beta", "x").unwrap_err().contains("Alpha"));
        assert!(desk.answer(id + 1, true).is_err());
        desk.answer(id, true).unwrap();
        assert_eq!(desk.ask("a", "Alpha", "x").unwrap(), Ask::Granted);
        assert!(desk.ask("b", "Beta", "x").unwrap_err().contains("fill a form"));
        assert!(desk.turn("a").is_ok() && desk.turn("b").is_err());
    }

    #[test]
    fn an_old_request_cannot_be_allowed_any_more() {
        let desk = desk();
        let age = |by: Duration| desk.lock().request.as_mut().unwrap().asked = Instant::now().checked_sub(by).expect("this PC just started");
        let Ask::Waiting(id) = desk.ask("a", "Alpha", "x").unwrap() else { panic!() };
        age(REQUEST_LIFETIME - Duration::from_secs(5));
        assert_eq!(desk.forget(id), None);
        assert_eq!(desk.ask("a", "Alpha", "x").unwrap(), Ask::Waiting(id), "asking again keeps it alive");
        assert!(!desk.lock().request.as_ref().unwrap().old() && desk.lock().request.as_ref().unwrap().asked.elapsed() < Duration::from_secs(5));
        age(REQUEST_LIFETIME + Duration::from_secs(5));
        assert!(desk.answer(id, true).is_err() && desk.turn("a").is_err());
        assert_eq!((desk.forget(id), desk.forget(id)), (Some(true), Some(false)));
        assert!(desk.status()["request"].is_null());
    }

    #[tokio::test]
    async fn a_waiting_panel_hears_yes_no_and_no_answer() {
        let desk = Arc::new(desk());
        for allow in [true, false] {
            let Ask::Waiting(id) = desk.ask("a", "a", "x").unwrap() else { panic!() };
            let waiter = tokio::spawn({ let desk = desk.clone(); async move { desk.decision("a", id, Duration::from_secs(5)).await } });
            tokio::time::sleep(Duration::from_millis(50)).await;
            desk.answer(id, allow).unwrap();
            assert_eq!(waiter.await.unwrap(), Some(allow));
            desk.release(|_, _| true).await;
        }
        let Ask::Waiting(id) = desk.ask("a", "a", "x").unwrap() else { panic!() };
        assert_eq!(desk.decision("a", id, Duration::from_millis(30)).await, None);
        // The request stays, so a later click still counts.
        assert!(desk.answer(id, true).unwrap().is_some());
    }

    #[tokio::test]
    async fn control_ends_when_quiet_closed_or_released_and_never_for_the_next_panel() {
        let desk = desk();
        let first = grant(&desk, "a");
        let turn = desk.turn("a").unwrap();
        assert!(!desk.expire(first, Duration::ZERO).await, "a running call is not idle");
        drop(turn);
        assert!(!desk.expire(first, Duration::from_secs(60)).await);
        assert!(desk.expire(first, Duration::ZERO).await);
        grant(&desk, "b");
        assert!(desk.expire(first, Duration::ZERO).await && desk.turn("b").is_ok(), "an old timer must not end the next turn");
        assert!(!desk.keep(&["b".into()]).await);
        assert!(desk.keep(&["c".into()]).await && desk.turn("b").is_err());
        desk.ask("d", "d", "x").unwrap();
        assert!(desk.keep(&[]).await && desk.lock().request.is_none());
    }

    #[tokio::test]
    async fn the_engine_answers_passes_pictures_on_and_exits_after_use() {
        let desk = desk();
        grant(&desk, "a");
        mock(&desk).await;
        let cell = desk.lock().holder.as_ref().unwrap().engine.clone();
        let content = desk.use_engine("a", "screenshot", json!({"window":"Türkçe"})).await.unwrap();
        assert_eq!(content[0]["type"], "image");
        assert!(words(&content).contains("Türkçe"));
        assert!(words(&desk.use_engine("a", "owner", json!({})).await.unwrap()).contains("TesaWorks: test sticky=1"));
        assert!(desk.use_engine("b", "screenshot", json!({})).await.is_err());
        assert!(desk.release(|_, _| true).await);
        assert!(cell.get().unwrap().exited().await, "nothing may stay in memory");
    }

    #[tokio::test]
    async fn stop_interrupts_a_running_action_and_esc_esc_ends_control() {
        let desk = Arc::new(desk());
        grant(&desk, "a");
        mock(&desk).await;
        let cell = desk.lock().holder.as_ref().unwrap().engine.clone();
        let slow = tokio::spawn({ let desk = desk.clone(); async move { desk.use_engine("a", "hang", json!({})).await } });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let began = Instant::now();
        assert!(desk.release(|_, _| true).await);
        assert!(began.elapsed() < Duration::from_secs(3));
        assert!(slow.await.unwrap().unwrap_err().starts_with("STOP:"));
        assert!(cell.get().unwrap().exited().await);
        grant(&desk, "a");
        mock(&desk).await;
        assert!(words(&desk.use_engine("a", "abort", json!({})).await.unwrap()).contains("ESC+ESC"));
        assert!(desk.turn("a").is_err());
    }

    #[tokio::test]
    async fn a_question_waits_for_its_answer_and_keeps_control() {
        let desk = Arc::new(desk());
        let code = Wanted { text: "The code?".into(), ..Default::default() };
        assert!(desk.question("a", code.clone()).is_err(), "only the panel in control may ask");
        let turn = grant(&desk, "a");
        let id = desk.question("a", code.clone()).unwrap();
        assert!(desk.question("b", code.clone()).is_err());
        let (key, shown) = desk.popup().unwrap();
        assert_eq!((key, &shown["text"], &shown["name"]), (format!("question-{id}"), &json!("The code?"), &json!("a")));
        assert!(!desk.expire(turn, Duration::ZERO).await, "somebody may be looking for their phone");

        // The model is told to call again before its own time limit.
        assert_eq!(desk.replied(id, Duration::from_millis(30)).await, Ok(None));
        assert_eq!(desk.question("a", code.clone()).unwrap(), id, "the same question, not a second window");
        assert!(desk.reply(id, Reply::Text("  ".into())).is_err() && desk.reply(id + 1, Reply::Done).is_err());
        let waiter = tokio::spawn({ let desk = desk.clone(); async move { desk.replied(id, Duration::from_secs(5)).await } });
        tokio::time::sleep(Duration::from_millis(50)).await;
        desk.reply(id, Reply::Text("123456".into())).unwrap();
        assert!(desk.reply(id, Reply::Done).is_err(), "one answer");
        assert_eq!(waiter.await.unwrap(), Ok(Some(Reply::Text("123456".into()))));
        assert!(desk.popup().is_none());

        // Answered between two calls: the next one gets it at once.
        let id = desk.question("a", code.clone()).unwrap();
        desk.reply(id, Reply::Skipped).unwrap();
        assert!(desk.popup().is_none());
        assert_eq!(desk.replied(desk.question("a", code.clone()).unwrap(), Duration::ZERO).await, Ok(Some(Reply::Skipped)));

        // Stop also ends the question.
        let id = desk.question("a", code.clone()).unwrap();
        let waiter = tokio::spawn({ let desk = desk.clone(); async move { desk.replied(id, Duration::from_secs(5)).await } });
        tokio::time::sleep(Duration::from_millis(50)).await;
        desk.release(|_, _| true).await;
        assert!(waiter.await.unwrap().unwrap_err().starts_with("STOP:") && desk.popup().is_none());
    }

    #[tokio::test]
    async fn answers_for_a_field_are_typed_in_and_never_shown_to_the_agent() {
        let desk = desk();
        grant(&desk, "a");
        mock(&desk).await;
        let secret = "correct horse's battery";
        let field = Wanted { text: "Password?".into(), window: "Bank".into(), field: "Password".into(), secret: true, ..Default::default() };
        let said = words(&enter(&desk, "a", &field, Reply::Text(secret.into())).await.unwrap());
        // The stand-in engine repeats what it was asked to do.
        assert!(said.contains("do_steps") && said.contains("Password") && said.contains("Bank") && said.contains(HIDDEN), "{said}");
        assert!(!said.contains("horse"), "{said}");
        let later = words(&desk.use_engine("a", "echo", json!({"seen":format!("x {secret} y")})).await.unwrap());
        assert!(!later.contains("horse") && later.contains(" y"), "{later}");
        let cut = hidden("Edit = 'correct horse\\'s ba…' (23 characters)", &[secret.into()]);
        assert_eq!(cut, "Edit = '(hidden)…' (23 characters)");
        assert_eq!(hidden("42 ab abc ABCDEFGH", &["ab".into(), "abc".into()]), "42 ab (hidden) ABCDEFGH");

        let plain = Wanted { text: "Which size?".into(), ..Default::default() };
        assert!(words(&enter(&desk, "a", &plain, Reply::Text("Large".into())).await.unwrap()).contains("Large"));
        assert!(words(&enter(&desk, "a", &plain, Reply::Done).await.unwrap()).contains("themselves"));
        assert!(words(&enter(&desk, "a", &plain, Reply::Skipped).await.unwrap()).contains("without an answer"));
        desk.release(|_, _| true).await;
    }

    /// The built-in controller on a real screen, without any Python on the PC.
    /// Run by GitHub before a build is published: `tools/test-rust.ps1 -ComputerEngine`.
    #[tokio::test]
    #[ignore = "uses the screen, mouse and keyboard"]
    async fn live_built_in_controller() {
        const WINDOW: &str = "TesaWorks controller test";
        let home = std::env::temp_dir().join(format!("tesaworks-live-{}", uuid::Uuid::new_v4()));
        // Nothing but Windows itself may be needed.
        std::env::set_var("PATH", r"C:\Windows\System32;C:\Windows\System32\WindowsPowerShell\v1.0");
        assert!(bundle::included(), "run tools/build-computer-engine.py first");
        let folder = bundle::folder_in(&home).unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/computer-test-window.ps1");
        let mut window = tokio::process::Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]).arg(script)
            .creation_flags(0x0800_0000).kill_on_drop(true).spawn().unwrap();

        let desk = desk();
        grant(&desk, "a");
        let cell = desk.lock().holder.as_ref().unwrap().engine.clone();
        let began = Instant::now();
        let engine = Engine::start_in(&folder, Some(&home.join("data")), "TesaWorks: live test").await.unwrap();
        eprintln!("started in {:?}", began.elapsed());
        assert!(cell.set(engine).is_ok());
        let run = |tool: &'static str, args: Value| {
            let desk = &desk;
            async move {
                let (name, args) = translate(tool, &args).unwrap();
                let began = Instant::now();
                let content = desk.use_engine("a", name, args).await.unwrap_or_else(|e| panic!("{tool}: {e}"));
                eprintln!("{tool} in {:?}: {}", began.elapsed(), words(&content));
                content
            }
        };
        let taken = desk.use_engine("a", "take_control", json!({})).await.unwrap();
        assert!(!stopped(&taken), "{}", words(&taken));
        let mut seen = String::new();
        for _ in 0..30 {
            seen = words(&run("computer_controls", json!({"window":WINDOW})).await);
            if seen.contains("Send") { break; }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        assert!(seen.contains("Send") && seen.contains("Code"), "{seen}");

        // Typing into a field, a click, and the words that follow from them.
        run("computer_type", json!({"window":WINDOW,"name":"Code","text":"ığü 42"})).await;
        run("computer_click", json!({"window":WINDOW,"name":"Send"})).await;
        assert!(words(&run("computer_controls", json!({"window":WINDOW,"all":true})).await).contains("Received 6 characters"));
        // Real keys and a real mouse click, which take another road.
        let typed = run("computer_steps", json!({"window":WINDOW,"steps":[{"do":"click","name":"Code"},{"do":"key","keys":"ctrl+a"},{"do":"type","text":"123456789"}]})).await;
        assert!(worked("computer_steps", &typed), "{}", words(&typed));
        let pictures = run("computer_screenshot", json!({"window":WINDOW})).await;
        assert!(pictures.iter().any(|b| b["type"] == "image" && b["data"].as_str().is_some_and(|d| d.len() > 1000)));

        // An answer from the person, entered without telling the agent.
        let field = Wanted { text: "Code?".into(), window: WINDOW.into(), field: "Code".into(), ..Default::default() };
        let said = words(&enter(&desk, "a", &field, Reply::Text("7351 9024 66".into())).await.unwrap());
        eprintln!("computer_ask: {said}");
        assert!(!said.contains("7351") && !said.contains("STOP"), "{said}");
        run("computer_click", json!({"window":WINDOW,"name":"Send"})).await;
        assert!(words(&run("computer_controls", json!({"window":WINDOW,"all":true})).await).contains("Received 12 characters"));

        assert!(desk.release(|_, _| true).await);
        assert!(cell.get().unwrap().exited().await, "nothing may stay in memory");
        let _ = window.kill().await;
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn questions_are_checked_before_anything_is_shown() {
        assert!(wanted(&json!({})).is_err() && wanted(&json!({"question":"x","field":"Code"})).is_err());
        assert!(wanted(&json!({"question":"Your password?","secret":true})).is_err(), "a password is never told to the agent");
        let asked = wanted(&json!({"question":" Which? ","choices":"[\"A\",\" \",\"B\"]","window":"w","field":"f","key_by_key":"true"})).unwrap();
        assert_eq!((asked.text.as_str(), asked.choices, asked.keys), ("Which?", vec!["A".to_string(), "B".into()], true));
        // What the small window sends.
        assert_eq!(serde_json::from_value::<Reply>(json!({"kind":"text","text":"1"})).unwrap(), Reply::Text("1".into()));
        assert_eq!(serde_json::from_value::<Reply>(json!({"kind":"done"})).unwrap(), Reply::Done);
        assert_eq!(serde_json::from_value::<Reply>(json!({"kind":"skipped"})).unwrap(), Reply::Skipped);
    }

    #[test]
    fn tools_are_complete_and_forgiving() {
        let names: Vec<String> = tool_list().iter().map(|t| t["name"].as_str().unwrap().into()).collect();
        assert_eq!(names, TOOLS);
        for name in TOOLS[2..].iter().filter(|name| **name != "computer_ask") {
            let args = json!({"points":[[1,2]],"window":"Notepad","name":"Save","text":"ığüşöç\n","keys":"ctrl+s","app":"notepad","steps":[{"do":"wait"}]});
            assert!(translate(name, &args).is_ok(), "{name}");
        }
        let (tool, args) = translate("computer_type", &json!({"window":"Not \"x\"","text":"ığ\n"})).unwrap();
        assert_eq!(tool, "do_steps");
        let steps: Value = serde_json::from_str(args["steps"].as_str().unwrap()).unwrap();
        assert_eq!((&steps[0]["do"], &steps[0]["title"], &steps[1]["text"]), (&json!("focus"), &json!("Not \"x\""), &json!("ığ\n")));
        assert!(translate("computer_type", &json!({"text":"lost"})).unwrap_err().contains("window"));
        // Numbers as text and steps as a JSON string, which some models send.
        assert_eq!(translate("computer_click", &json!({"window":"w","name":"n","index":"2"})).unwrap().1["index"], 2);
        assert!(translate("computer_steps", &json!({"steps":"[{\"do\":\"wait\"}]"})).is_ok());
        assert!(translate("computer_steps", &json!({"steps":[]})).is_err());
        // Positions: one for a click, two for a drag, and never outside a named window.
        let point = |action: &str, points: Value| translate("computer_point", &json!({"window":"w","action":action,"points":points}));
        assert_eq!(point("double_click", json!([[5, 6]])).unwrap().1["points"], "[[5.0,6.0],[5.0,6.0]]");
        assert_eq!(point("right_click", json!("[[5,6]]")).unwrap().1["button"], "right");
        assert_eq!(point("drag", json!([[1, 2], [3, 4]])).unwrap().1["action"], "drag");
        assert_eq!(point("hover", json!([[1, 2]])).unwrap().1["action"], "move");
        assert!(point("hover", json!([[1, 2], [3, 4]])).is_err() && point("click", json!([])).is_err());
        assert_eq!(point("click", json!([[1, 2], [3, 4]])).unwrap().1["points"], "[[1.0,2.0],[3.0,4.0]]", "several clicks in one call");
        assert_eq!(point("drag", json!([[[1, 2], [3, 4]], [[5, 6], [7, 8]]])).unwrap().1["points"], "[[[1.0,2.0],[3.0,4.0]],[[5.0,6.0],[7.0,8.0]]]");
        assert!(point("click", json!([[[1, 2], [3, 4]]])).is_err());
        // A named field is set directly; a newline at the end is the Enter key.
        let (_, args) = translate("computer_type", &json!({"window":"w","name":"Ara","text":"kulaklık\n"})).unwrap();
        let steps: Value = serde_json::from_str(args["steps"].as_str().unwrap()).unwrap();
        assert_eq!(steps, json!([{"do":"set","name":"Ara","value":"kulaklık","enter":true}]));
        assert!(point("drag", json!([[1, 2]])).is_err() && point("click", json!([])).is_err() && point("click", json!([1, 2])).is_err());
        assert!(translate("computer_point", &json!({"points":[[1,2]]})).is_err());
        // What an action shows afterwards.
        assert_eq!(after("computer_click", &json!({"window":"w"})).unwrap().0, "find_controls");
        // Words first: they are exact and cost a tenth of a picture.
        assert_eq!(after("computer_point", &json!({"window":"w"})).unwrap().1["changes_only"], true);
        let said = |t: &str| vec![json!({"type":"text","text":t})];
        assert!(needs_picture(&said("UNKNOWN what changed.")) && needs_picture(&said("W — its 9 controls are as they were.")));
        assert!(!needs_picture(&said("W — changed since you last saw its controls")));
        // finish=true only gives the computer back when everything worked.
        assert!(worked("computer_steps", &said("3/3 steps in 0.4s\n  ok 1.")) && !worked("computer_steps", &said("2/3 steps in 0.4s")));
        assert!(worked("computer_click", &said("Clicked 'Save' via uia")) && !worked("computer_click", &said("Could not click 'Save'")));
        assert!(!worked("computer_click", &said("Clicked 'Save' via uia, but NOTHING visibly changed.")));
        assert!(worked("computer_point", &said("Dragged.")) && !worked("computer_point", &said("Failed: x")));
        let asks = [said("Clicked 'Delete' via uia"), said("A window opened in front of it: 'Sure?'.")].concat();
        assert!(!worked("computer_click", &asks), "a question is waiting: the job is not over");
        assert!(after("computer_key", &json!({"keys":"alt+tab"})).is_none() && after("computer_windows", &json!({})).is_none());
    }
}
