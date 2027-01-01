use super::prompt_box::PromptBox;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PASTE_SETTLE: Duration = Duration::from_millis(500);
/// Between an Enter and the next input, so the CLI does not read both as one paste.
const ENTER_SETTLE: Duration = Duration::from_millis(150);
/// How long the person must have stopped typing before a message may go in.
const TYPING_PAUSE: Duration = Duration::from_millis(1500);
const HELD_RECHECK: Duration = Duration::from_millis(800);
const RESUME_DIALOG_SETTLE: Duration = Duration::from_millis(500);

struct Writer {
    stream: Option<Box<dyn Write + Send>>,
    typed: Typed,
    /// Keys pressed while a message is being pasted and submitted. They follow
    /// it, so neither the message nor the person's text is broken up.
    deferred: Option<Vec<String>>,
}

impl Writer {
    fn close(&mut self) {
        self.stream = None;
        self.deferred = None;
    }

    fn send(&mut self, data: &str) -> Result<(), String> {
        let stream = self.stream.as_mut()
            .ok_or("That panel's terminal is no longer accepting input")?;
        stream.write_all(data.as_bytes()).map_err(|e| format!("Write failed: {e}"))?;
        stream.flush().map_err(|e| format!("Flush failed: {e}"))
    }
}

/// Codex's question at startup. Has a lock of its own, because the thread that
/// reads a terminal's output uses it: a large paste only gets through while the
/// output is being read. Where both locks are needed, `writer` comes first.
#[derive(Default)]
struct Question {
    prompt: Option<super::resume_prompt::ResumePrompt>,
    dismiss_pending: bool,
}

/// What the keystrokes say about unsent text. Only an estimate: the screen
/// decides when it can be read (see `prompt_box`).
#[derive(Default)]
struct Typed {
    unsent: usize,
    last_key: Option<Instant>,
    after_backslash: bool,
}

impl Typed {
    fn note(&mut self, data: &str) {
        // Moving or clicking the mouse is not writing.
        if data.starts_with("\x1b[<") || data.starts_with("\x1b[M") { return; }
        self.last_key = Some(Instant::now());
        match data {
            // Backslash then Enter continues on a new line.
            "\r" if self.after_backslash => {}
            "\r" | "\x03" => self.unsent = 0,
            // Up may bring back an earlier message.
            "\x1b[A" | "\x1bOA" => self.unsent += 1,
            _ if data.bytes().all(|b| matches!(b, 0x7f | 0x08)) => self.unsent = self.unsent.saturating_sub(data.len()),
            _ if data.starts_with('\x1b') && !data.starts_with("\x1b[200~") => {}
            _ => self.unsent += data.chars().filter(|c| !c.is_control()).count(),
        }
        self.after_backslash = data.ends_with('\\');
    }
    fn paused(&self) -> bool { self.last_key.is_none_or(|at| at.elapsed() >= TYPING_PAUSE) }
}

/// One handle per PTY lifetime: a delayed Enter can never reach a replacement
/// process, and simultaneous panel messages cannot interleave their input.
pub(crate) struct TerminalInput {
    session: String,
    /// Apart from `writer`, which a large paste can hold for a while: closing
    /// or resizing a terminal must not wait for it.
    closed: AtomicBool,
    writer: Mutex<Writer>,
    question: Mutex<Question>,
    messages: tokio::sync::Mutex<()>,
    /// Messages that have not been pasted yet, and the person's "Deliver now".
    waiting: AtomicUsize,
    deliver_now: AtomicBool,
}

impl TerminalInput {
    pub fn new(stream: Box<dyn Write + Send>) -> Self {
        Self::with_prompt(stream, None)
    }

    pub fn with_quiet_goal_resume(stream: Box<dyn Write + Send>, cols: u16, rows: u16) -> Self {
        Self::with_prompt(stream, super::resume_prompt::ResumePrompt::new(cols, rows))
    }

    fn with_prompt(stream: Box<dyn Write + Send>, resume_prompt: Option<super::resume_prompt::ResumePrompt>) -> Self {
        Self {
            session: uuid::Uuid::new_v4().to_string(),
            closed: AtomicBool::new(false),
            writer: Mutex::new(Writer { stream: Some(stream), typed: Typed::default(), deferred: None }),
            question: Mutex::new(Question { prompt: resume_prompt, dismiss_pending: false }),
            messages: tokio::sync::Mutex::new(()),
            waiting: AtomicUsize::new(0),
            deliver_now: AtomicBool::new(false),
        }
    }

    pub fn resize_prompt(&self, cols: u16, rows: u16) {
        let Ok(mut question) = self.question.lock() else { return };
        if question.prompt.as_mut().is_some_and(|prompt| !prompt.resize(cols, rows)) {
            question.prompt = None;
        }
    }

    /// The person or a message took over: no automatic answer any more.
    fn leave_question(&self) {
        if let Ok(mut question) = self.question.lock() { question.prompt = None; }
    }

    pub fn observe_output(self: &Arc<Self>, output: &str) {
        // Never `writer` here: it is held while a paste waits for this reading.
        let Ok(mut question) = self.question.lock() else { return };
        if question.prompt.as_ref().is_some_and(|prompt| prompt.expired()) {
            question.prompt = None;
        }
        let visible = question.prompt.as_mut().is_some_and(|prompt| prompt.observe(output));
        if visible && !question.dismiss_pending {
            question.dismiss_pending = true;
            drop(question);
            // Codex can paint the popup before its startup input queries have
            // finished. Let them settle without blocking the PTY reader, then
            // recheck the screen and user-input guard under the same lock.
            let input = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(RESUME_DIALOG_SETTLE);
                let Ok(mut writer) = input.writer() else { return };
                let Ok(mut question) = input.question.lock() else { return };
                question.dismiss_pending = false;
                if question.prompt.as_ref().is_some_and(|prompt| !prompt.expired() && prompt.visible()) {
                    question.prompt = None;
                    drop(question);
                    if let Some(stream) = writer.stream.as_mut() {
                        let _ = stream.write_all(b"\x1b").and_then(|_| stream.flush());
                    }
                }
            });
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.leave_question();
        // A paste that is still being written ends with its terminal.
        if let Ok(mut writer) = self.writer.try_lock() { writer.close(); }
    }

    fn writer(&self) -> Result<std::sync::MutexGuard<'_, Writer>, String> {
        let mut writer = self.writer.lock().map_err(|e| e.to_string())?;
        if self.closed.load(Ordering::Acquire) { writer.close(); }
        Ok(writer)
    }

    pub fn session(&self) -> Option<String> {
        (!self.closed.load(Ordering::Acquire)).then(|| self.session.clone())
    }

    pub fn write_for_session(&self, session: &str, data: &str) -> Result<(), String> {
        if session != self.session {
            return Err("The host terminal restarted. Refresh its screen before typing again.".into());
        }
        self.write(data)
    }

    pub fn write(&self, data: &str) -> Result<(), String> {
        let mut writer = self.writer()?;
        // xterm sends focus, cursor and device reports through the same path as
        // keys. Those are not typing and must reach the CLI at once.
        if !super::resume_prompt::terminal_report(data) {
            self.leave_question();
            writer.typed.note(data);
            if writer.stream.is_some() {
                if let Some(deferred) = writer.deferred.as_mut() {
                    deferred.push(data.into());
                    return Ok(());
                }
            }
        }
        writer.send(data)
    }

    pub fn waiting(&self) -> usize { self.waiting.load(Ordering::Acquire) }

    /// The keystrokes suggest text that was not sent. Ask the screen first.
    pub fn typed(&self) -> bool { self.writer.lock().is_ok_and(|writer| writer.typed.unsent > 0) }

    /// The person does not want to wait: deliver although the box looks used.
    pub fn deliver_now(&self) {
        if self.waiting() > 0 { self.deliver_now.store(true, Ordering::Release); }
    }

    /// Paste a message and press Enter once the person is not writing. Messages
    /// keep their order. `prompt` reads the input box from the screen; `changed`
    /// is told how many messages are being held.
    pub async fn submit(&self, text: &str, prompt: impl Fn() -> PromptBox, changed: impl Fn(usize)) -> Result<(), String> {
        // Messages are text, not terminal keystrokes. In particular, an ESC in
        // the payload must not end bracketed paste or trigger a TUI shortcut.
        if text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
            return Err("Panel messages cannot contain terminal control characters".into());
        }
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let waiting = Waiting::new(self, &changed);
        let _message = self.messages.lock().await;
        while !self.paste(&text, &prompt)? {
            waiting.announce();
            let typing = !self.writer()?.typed.paused();
            let pause = if typing { TYPING_PAUSE / 6 } else { HELD_RECHECK };
            let until = Instant::now() + pause;
            while Instant::now() < until && !self.deliver_now.load(Ordering::Acquire) {
                tokio::time::sleep(PASTE_SETTLE / 5).await;
            }
        }
        // Even if this delivery is dropped half-way, held keys must come out.
        let mut settling = Settling { input: self, done: false };
        drop(waiting);
        // A CR in the same input burst is treated as pasted text by Claude.
        // Flush the complete paste, let the TUI process it, then press Enter.
        tokio::time::sleep(PASTE_SETTLE).await;
        self.writer()?.send("\r")?;
        loop {
            tokio::time::sleep(ENTER_SETTLE).await;
            let mut writer = self.writer()?;
            let keys = writer.deferred.take().unwrap_or_default();
            if keys.is_empty() { settling.done = true; return Ok(()); }
            // Keep an Enter of the person's own apart from the text before it.
            let end = if keys[0] == "\r" { 1 } else { keys.iter().position(|k| k == "\r").unwrap_or(keys.len()) };
            writer.deferred = Some(keys[end..].to_vec());
            writer.send(&keys[..end].concat())?;
        }
    }

    /// Start a delivery, unless the person is writing or a question is open.
    fn paste(&self, text: &str, prompt: &impl Fn() -> PromptBox) -> Result<bool, String> {
        let now = self.deliver_now.swap(false, Ordering::AcqRel);
        if !now && !self.writer()?.typed.paused() {
            return self.open().map(|_| false);
        }
        let shown = if now { PromptBox::Empty } else { prompt() };
        let mut writer = self.writer()?;
        if writer.stream.is_none() { return Err("That panel's terminal closed before its message was delivered".into()); }
        // A key may have been pressed while the screen was being read.
        let free = now || (writer.typed.paused() && match shown {
            PromptBox::Empty => true,
            PromptBox::Unknown => writer.typed.unsent == 0,
            PromptBox::Text | PromptBox::Menu => false,
        });
        if !free { return Ok(false); }
        writer.typed.unsent = 0;
        self.leave_question();
        writer.send(&format!("\x1b[200~{text}\x1b[201~"))?;
        writer.deferred = Some(Vec::new());
        Ok(true)
    }

    fn open(&self) -> Result<(), String> {
        self.session().map(|_| ()).ok_or_else(|| "That panel's terminal closed before its message was delivered".into())
    }
}

struct Waiting<'a, F: Fn(usize)> { input: &'a TerminalInput, changed: &'a F }
impl<'a, F: Fn(usize)> Waiting<'a, F> {
    fn new(input: &'a TerminalInput, changed: &'a F) -> Self {
        let waiting = Self { input, changed };
        if input.waiting.fetch_add(1, Ordering::AcqRel) > 0 { waiting.announce(); }
        waiting
    }
    fn announce(&self) { (self.changed)(self.input.waiting()); }
}
impl<F: Fn(usize)> Drop for Waiting<'_, F> {
    fn drop(&mut self) {
        if self.input.waiting.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.input.deliver_now.store(false, Ordering::Release);
        }
        self.announce();
    }
}

struct Settling<'a> { input: &'a TerminalInput, done: bool }
impl Drop for Settling<'_> {
    fn drop(&mut self) {
        if self.done { return; }
        if let Ok(mut writer) = self.input.writer.lock() {
            let keys = writer.deferred.take().unwrap_or_default().concat();
            if !keys.is_empty() { let _ = writer.send(&keys); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    impl TerminalInput {
        /// Deliver to a screen we cannot read, as other CLIs' are.
        async fn deliver(&self, text: &str) -> Result<(), String> {
            self.submit(text, || PromptBox::Unknown, |_| {}).await
        }
    }
    fn sent(capture: &Capture) -> Vec<String> {
        capture.0.lock().unwrap().iter().map(|(_, bytes)| String::from_utf8(bytes.clone()).unwrap()).collect()
    }

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<(Instant, Vec<u8>)>>>);
    impl Write for Capture {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().push((Instant::now(), bytes.to_vec()));
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    #[test]
    fn paused_goal_dismissal_is_once_only_and_never_overrides_user_input() {
        let dialog = "Resume paused goal? 1. Resume goal 2. Leave paused enter select · esc back";
        let capture = Capture::default();
        let input = Arc::new(TerminalInput::with_quiet_goal_resume(Box::new(capture.clone()), 120, 32));
        input.write("\x1b[?1;2c").unwrap();
        input.observe_output(dialog);
        input.observe_output(dialog);
        std::thread::sleep(RESUME_DIALOG_SETTLE + Duration::from_millis(100));
        assert_eq!(capture.0.lock().unwrap().iter().map(|(_, bytes)| bytes.clone()).collect::<Vec<_>>(),
            vec![b"\x1b[?1;2c".to_vec(), b"\x1b".to_vec()]);
        for key in ["hello", "\x1b[B", "\r", "\x1b"] {
            let capture = Capture::default();
            let input = Arc::new(TerminalInput::with_quiet_goal_resume(Box::new(capture.clone()), 120, 32));
            input.write(key).unwrap();
            input.observe_output(dialog);
            assert_eq!(capture.0.lock().unwrap().len(), 1);
        }
        let capture = Capture::default();
        let input = Arc::new(TerminalInput::new(Box::new(capture.clone())));
        input.observe_output(dialog);
        assert!(capture.0.lock().unwrap().is_empty());
    }

    /// A program that reads its input only once somebody has read its output.
    struct Busy { full: Arc<AtomicBool>, read: std::sync::mpsc::Receiver<()> }
    impl Write for Busy {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.full.store(true, Ordering::Release);
            self.read.recv_timeout(Duration::from_secs(5)).map_err(|_| io::Error::from(io::ErrorKind::TimedOut))?;
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    #[test]
    fn output_is_read_while_a_large_paste_waits_for_the_program() {
        let (full, (done, read)) = (Arc::new(AtomicBool::new(false)), std::sync::mpsc::channel());
        let input = Arc::new(TerminalInput::with_quiet_goal_resume(Box::new(Busy { full: full.clone(), read }), 120, 32));
        let paste = { let input = input.clone(); std::thread::spawn(move || input.write(&"x".repeat(100_000))) };
        while !full.load(Ordering::Acquire) { std::thread::sleep(Duration::from_millis(5)); }
        input.observe_output("echo of the paste");
        input.resize_prompt(100, 30);
        assert!(input.session().is_some());
        done.send(()).unwrap();
        paste.join().unwrap().expect("the program got the paste");
    }

    #[test]
    fn closing_does_not_wait_for_a_blocked_paste() {
        let (full, (done, read)) = (Arc::new(AtomicBool::new(false)), std::sync::mpsc::channel());
        let input = Arc::new(TerminalInput::new(Box::new(Busy { full: full.clone(), read })));
        let paste = { let input = input.clone(); std::thread::spawn(move || input.write("a long text")) };
        while !full.load(Ordering::Acquire) { std::thread::sleep(Duration::from_millis(5)); }
        input.close();
        assert!(input.session().is_none());
        done.send(()).unwrap();
        paste.join().unwrap().unwrap();
        assert!(input.write("next").is_err(), "nothing more goes into a closed terminal");
    }

    #[test]
    fn typing_closing_or_dismissing_during_settle_cancels_automatic_escape() {
        let captures: Vec<_> = (0..3).map(|_| Capture::default()).collect();
        for (i, capture) in captures.iter().enumerate() {
            let input = Arc::new(TerminalInput::with_quiet_goal_resume(Box::new(capture.clone()), 120, 32));
            input.observe_output("Resume paused goal? 1. Resume goal 2. Leave paused enter select · esc back");
            match i {
                0 => input.write("typing").unwrap(),
                1 => input.close(),
                _ => input.observe_output("\x1b[2J\x1b[HAsk Codex to do anything"),
            }
        }
        std::thread::sleep(RESUME_DIALOG_SETTLE + Duration::from_millis(100));
        assert_eq!(captures[0].0.lock().unwrap().iter().map(|(_, bytes)| bytes.clone()).collect::<Vec<_>>(), vec![b"typing".to_vec()]);
        assert!(captures[1].0.lock().unwrap().is_empty());
        assert!(captures[2].0.lock().unwrap().is_empty());
    }

    #[test]
    fn remote_keys_are_exact_and_bound_to_a_single_live_session() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        let session = input.session().unwrap();
        let data = "Ünye\x1b[A\t\x03\r";
        input.write_for_session(&session, data).unwrap();
        let replacement = TerminalInput::new(Box::new(capture.clone()));
        assert!(replacement.write_for_session(&session, "stale\r").is_err());
        input.close();
        assert!(input.session().is_none());
        assert!(input.write_for_session(&session, "closed\r").is_err());
        assert_eq!(capture.0.lock().unwrap()[0].1, data.as_bytes());
        assert_eq!(capture.0.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn paste_preserves_multiline_unicode_and_enter_is_separate() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        input.deliver("Ünye\r\n  code\tline\nDone").await.unwrap();
        let writes = capture.0.lock().unwrap();
        assert_eq!(writes.len(), 2);
        assert_eq!(writes[0].1, "\x1b[200~Ünye\n  code\tline\nDone\x1b[201~".as_bytes());
        assert_eq!(writes[1].1, b"\r");
        assert!(writes[1].0.duration_since(writes[0].0) >= PASTE_SETTLE);
    }

    #[tokio::test]
    async fn terminal_reports_during_paste_do_not_cancel_enter() {
        for report in [
            "\x1b[I", // Focus gained.
            "\x1b[O", // Focus lost.
            "\x1b[10;25R", // Cursor position after a redraw.
            "\x1b[?1;2c", // Device attributes.
            "\x1b]11;rgb:1111/1111/1b1b\x1b\\", // Background color.
            "\x1b[4;800;1200t", // Window size.
            "\x1b[?2026;2$y", // Synchronized-output mode status.
            "\x1b[4;2$y", // ANSI insert-mode status.
            "\x1b[O\x1b[I\x1b[10;25R", // Several automatic reports in one write.
        ] {
            let capture = Capture::default();
            let input = TerminalInput::new(Box::new(capture.clone()));
            let session = input.session().unwrap();
            let (result, ()) = tokio::join!(biased; input.deliver("panel message"), async {
                // Poll submit first so the report lands after the paste but
                // before its delayed Enter, without a scheduling-dependent sleep.
                assert_eq!(capture.0.lock().unwrap().len(), 1);
                input.write_for_session(&session, report).unwrap();
            });
            assert!(result.is_ok(), "automatic report {report:?} canceled submit: {result:?}");
            let writes = capture.0.lock().unwrap();
            assert_eq!(writes.iter().map(|(_, bytes)| bytes.as_slice()).collect::<Vec<_>>(),
                vec![b"\x1b[200~panel message\x1b[201~".as_slice(), report.as_bytes(), b"\r"]);
            assert!(writes[2].0.duration_since(writes[0].0) >= PASTE_SETTLE);
        }
    }

    #[tokio::test]
    async fn keys_pressed_during_a_delivery_follow_it() {
        for key in ["editing", "\x7f", "\x1b", "\x1b[B", "\x1b[<0;25;10M", "\x1b[200~user paste\x1b[201~", "\x1b[Iediting"] {
            let capture = Capture::default();
            let input = TerminalInput::new(Box::new(capture.clone()));
            let session = input.session().unwrap();
            let (result, ()) = tokio::join!(biased; input.deliver("panel message"), async {
                assert_eq!(capture.0.lock().unwrap().len(), 1);
                input.write("\x1b[I").unwrap();
                input.write_for_session(&session, key).unwrap();
                input.write("\x1b[10;25R").unwrap();
            });
            result.unwrap();
            assert_eq!(sent(&capture), ["\x1b[200~panel message\x1b[201~", "\x1b[I", "\x1b[10;25R", "\r", key]);
            let writes = capture.0.lock().unwrap();
            assert!(writes[4].0.duration_since(writes[3].0) >= ENTER_SETTLE);
        }
    }

    #[tokio::test]
    async fn a_message_typed_and_sent_during_a_delivery_stays_separate() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        let (result, ()) = tokio::join!(biased; input.deliver("panel message"), async {
            for key in ["o", "k", "\r", "n"] { input.write(key).unwrap(); }
        });
        result.unwrap();
        assert_eq!(sent(&capture), ["\x1b[200~panel message\x1b[201~", "\r", "ok", "\r", "n"]);
        input.write("ext").unwrap();
        assert_eq!(sent(&capture).last().unwrap(), "ext");
    }

    #[tokio::test]
    async fn messages_wait_until_the_person_has_sent_their_text() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        input.write("half a sentence").unwrap();
        let held = Mutex::new(Vec::new());
        let changed = |count| held.lock().unwrap().push(count);
        let started = Instant::now();
        let (a, b, ()) = tokio::join!(biased;
            input.submit("first", || PromptBox::Unknown, changed),
            input.submit("second", || PromptBox::Unknown, changed),
            async {
                tokio::time::sleep(TYPING_PAUSE + HELD_RECHECK).await;
                assert_eq!(sent(&capture), ["half a sentence"]);
                assert_eq!(input.waiting(), 2);
                input.write("\r").unwrap();
            });
        a.unwrap(); b.unwrap();
        assert!(started.elapsed() >= TYPING_PAUSE * 2);
        assert_eq!(sent(&capture), ["half a sentence", "\r", "\x1b[200~first\x1b[201~", "\r", "\x1b[200~second\x1b[201~", "\r"]);
        let held = held.lock().unwrap();
        assert!(held.contains(&2));
        assert_eq!(held.last(), Some(&0));
    }

    #[tokio::test]
    async fn the_screen_decides_and_deliver_now_overrides_it() {
        // "1" answered a menu: nothing is unsent although a key was typed.
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        input.write("1").unwrap();
        input.submit("message", || PromptBox::Empty, |_| {}).await.unwrap();
        assert_eq!(sent(&capture), ["1", "\x1b[200~message\x1b[201~", "\r"]);
        for shown in [PromptBox::Text, PromptBox::Menu] {
            let capture = Capture::default();
            let input = TerminalInput::new(Box::new(capture.clone()));
            input.deliver_now(); // Nothing waits yet, so this must not be remembered.
            let (result, ()) = tokio::join!(biased; input.submit("message", || shown, |_| {}), async {
                tokio::time::sleep(HELD_RECHECK * 2).await;
                assert!(sent(&capture).is_empty());
                input.deliver_now();
            });
            result.unwrap();
            assert_eq!(sent(&capture), ["\x1b[200~message\x1b[201~", "\r"]);
        }
    }

    #[test]
    fn typed_text_is_counted_until_it_is_sent_or_erased() {
        for (keys, unsent) in [
            (vec!["a", "b", "\x7f"], 1), (vec!["a", "b", "\x7f", "\x7f", "\x7f"], 0), (vec!["ab", "\r"], 0), (vec!["ab", "\x03"], 0),
            (vec!["ab\\", "\r"], 3), (vec!["ab", "\x1b\r"], 2), (vec!["\x1b[A"], 1), (vec!["\x1b[B", "\x1b[C", "\t"], 0),
            (vec!["one\rtwo"], 6), (vec!["ş", "ğ"], 2),
        ] {
            let mut typed = Typed::default();
            for key in &keys { typed.note(key); }
            assert_eq!(typed.unsent, unsent, "{keys:?}");
            assert!(!typed.paused());
        }
        let mut typed = Typed::default();
        typed.note("\x1b[<64;10;5M");
        assert!(typed.paused());
        typed.note("\x1b[200~pasted\x1b[201~");
        assert!(typed.unsent > 0);
    }

    #[tokio::test]
    async fn an_interrupted_delivery_releases_held_keys() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        let _ = tokio::time::timeout(Duration::from_millis(100), async {
            let (result, ()) = tokio::join!(biased; input.deliver("message"), async { input.write("typed").unwrap(); });
            result
        }).await.unwrap_err();
        assert_eq!(sent(&capture), ["\x1b[200~message\x1b[201~", "typed"]);
        input.write("more").unwrap();
        assert_eq!(sent(&capture).last().unwrap(), "more");
    }

    #[tokio::test]
    async fn closing_a_terminal_ends_its_held_messages() {
        let input = TerminalInput::new(Box::new(Capture::default()));
        input.write("draft").unwrap();
        let (result, ()) = tokio::join!(biased; input.deliver("message"), async { input.close(); });
        assert!(result.unwrap_err().contains("closed before"));
        assert_eq!(input.waiting(), 0);
    }

    #[tokio::test]
    async fn simultaneous_messages_do_not_merge() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        let (a, b) = tokio::join!(input.deliver("first"), input.deliver("second"));
        a.unwrap(); b.unwrap();
        let writes = capture.0.lock().unwrap();
        assert_eq!(writes.iter().map(|(_, bytes)| bytes.as_slice()).collect::<Vec<_>>(),
            vec![b"\x1b[200~first\x1b[201~".as_slice(), b"\r", b"\x1b[200~second\x1b[201~", b"\r"]);
    }

    #[tokio::test]
    async fn closing_a_terminal_cancels_its_delayed_enter() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        let (result, ()) = tokio::join!(input.deliver("message"), async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            input.close();
        });
        assert!(result.is_err());
        assert_eq!(capture.0.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn control_sequences_and_failed_pastes_never_send_enter() {
        let capture = Capture::default();
        let input = TerminalInput::new(Box::new(capture.clone()));
        assert!(input.deliver("text\x1b[201~\r").await.is_err());
        assert!(capture.0.lock().unwrap().is_empty());
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> { Err(io::ErrorKind::BrokenPipe.into()) }
            fn flush(&mut self) -> io::Result<()> { panic!("failed paste must not flush or submit") }
        }
        assert!(TerminalInput::new(Box::new(Broken)).deliver("message").await.is_err());
    }
}
