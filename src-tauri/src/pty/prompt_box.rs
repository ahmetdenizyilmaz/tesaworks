//! Is there unsent text in an agent's input box? Read from what the terminal
//! shows, because keystrokes alone cannot tell (menus, restored prompts, "1" to
//! answer a question).

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PromptBox {
    /// The box is there with nothing in it, or only the dim hint.
    Empty,
    /// Unsent text, or shell mode, where a message would run as a command.
    Text,
    /// A question, permission request or menu: Enter would answer it.
    Menu,
    /// Not a screen we know. Fall back to what was typed.
    Unknown,
}

/// Claude Code draws `❯` in the first column between two horizontal rules.
pub(crate) fn read(screen: &vt100::Screen) -> PromptBox {
    let (rows, cols) = screen.size();
    let text = |row: u16, col: u16| screen.cell(row, col).map_or("", |c| c.contents());
    let rule = |row: u16| cols > 1 && text(row, 0) == "─" && text(row, 1) == "─";
    let top = (1..rows).rev().find(|row| rule(row - 1) && matches!(text(*row, 0), "❯" | "!"));
    let bottom = top.and_then(|top| (top + 1..rows).find(|row| rule(*row)));
    if let (Some(top), Some(bottom)) = (top, bottom) {
        if text(top, 0) == "!" { return PromptBox::Text; }
        let written = |row: u16, col: u16| screen.cell(row, col)
            .is_some_and(|c| !c.dim() && !c.contents().trim().is_empty());
        for row in top..bottom {
            for col in 1..cols {
                if !written(row, col) { continue; }
                // The cursor block covers the first letter of the dim hint.
                let on_hint = (row, col) == (top, 2) && screen.cell(row, col).is_some_and(|c| c.inverse())
                    && screen.cell(row, col + 1).is_some_and(|c| c.dim() && !c.contents().trim().is_empty());
                if !on_hint { return PromptBox::Text; }
            }
        }
        return PromptBox::Empty;
    }
    let lines: Vec<String> = screen.rows(0, cols).map(|line| line.trim_end().to_owned()).collect();
    // Claude marks the chosen answer, and says below it how to leave. Other CLIs
    // show "esc to cancel" while they work, so the hint alone is not enough.
    let choice = lines.iter().any(|line| line.starts_with(' ') && line.trim_start().starts_with('❯'));
    let hint = lines.iter().rev().filter(|line| !line.is_empty()).take(3).any(|line| {
        let line = line.to_lowercase();
        ["esc to cancel", "esc to close", "enter to confirm", "enter to select"].iter().any(|hint| line.contains(hint))
    });
    if choice && hint { return PromptBox::Menu; }
    // Antigravity marks the answer with the same `>` as its input box.
    let moves = lines.iter().rev().filter(|line| !line.is_empty()).take(4).any(|line| line.trim_start().starts_with("↑/↓ navigate"));
    if moves && lines.iter().any(|line| line.trim_start().starts_with("> ")) { return PromptBox::Menu; }
    // Antigravity: a bare `>` is an empty box, and so is one with its grey hint.
    // Anything else is not certain.
    let last = lines.iter().rposition(|line| line.trim_start().starts_with('>'));
    if let Some(row) = last.filter(|row| lines[*row].starts_with('>') && lines.get(row + 1).is_some_and(|next| next.starts_with('─'))) {
        let hint = (1..cols).filter_map(|col| screen.cell(row as u16, col)).filter(|c| !c.contents().trim().is_empty())
            .all(|c| c.dim() || c.fgcolor() == vt100::Color::Idx(8));
        if hint { return PromptBox::Empty; }
    }
    if last.is_some_and(|row| lines[row].trim() == ">" && lines.get(row + 1).is_none_or(|next| next.is_empty() || next.trim_start().starts_with('─'))) {
        return PromptBox::Empty;
    }
    PromptBox::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(lines: &str) -> PromptBox {
        let mut parser = vt100::Parser::new(12, 60, 0);
        parser.process(lines.replace('\n', "\r\n").as_bytes());
        read(parser.screen())
    }
    fn boxed(content: &str) -> PromptBox {
        let rule = "─".repeat(60);
        // A full-width rule leaves the cursor waiting to wrap, as ConPTY does.
        screen(&format!("❯ an earlier message\n{rule}\r\n{content}\n{rule}\r\n  ⏵⏵ auto mode on · esc to interrupt"))
    }

    // Shapes captured from Claude Code 2.1.358.
    #[test]
    fn tells_an_empty_box_from_unsent_text() {
        assert_eq!(boxed("❯\u{a0}\x1b[7m \x1b[0m"), PromptBox::Empty);
        assert_eq!(boxed("\x1b[90m❯\u{a0}\x1b[0m\x1b[7mP\x1b[0;2mress up to edit queued messages\x1b[0m"), PromptBox::Empty);
        assert_eq!(boxed("❯\u{a0}hello\x1b[7m \x1b[0m"), PromptBox::Text);
        assert_eq!(boxed("❯\u{a0}\x1b[7ma\x1b[0m"), PromptBox::Text);
        assert_eq!(boxed("❯\u{a0}\x1b[7mh\x1b[0mello"), PromptBox::Text);
        assert_eq!(boxed("❯\u{a0}\n  second line"), PromptBox::Text);
        assert_eq!(boxed("❯\u{a0}[Pasted text #1 +5 lines]\x1b[7m \x1b[0m"), PromptBox::Text);
        assert_eq!(boxed("!\u{a0}\x1b[7m \x1b[0m"), PromptBox::Text);
    }

    #[test]
    fn a_question_is_not_an_input_box() {
        let rule = "─".repeat(60);
        assert_eq!(screen(&format!("{rule}\r\n Trust this folder?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel")), PromptBox::Menu);
        assert_eq!(screen("Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend"), PromptBox::Menu);
        // Antigravity 1.6.7: its hint is grey, what someone types is not.
        let typed = |text: &str| screen(&format!("> earlier\n\n────\n\x1b[94m>\x1b[0m {text}\n────\n? for shortcuts"));
        assert_eq!(typed("\x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m"), PromptBox::Empty);
        assert_eq!(typed(""), PromptBox::Empty);
        assert_eq!(typed("a draft"), PromptBox::Unknown);
        assert_eq!(typed("/he\x1b[90mlp\x1b[0m"), PromptBox::Unknown);
        // Antigravity, in a folder it does not know yet.
        assert_eq!(screen("Do you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n\n  ↑/↓ navigate · enter confirm\n            auto · Gemini"), PromptBox::Menu);
        assert_eq!(screen("> how do I navigate? press enter to go\n────"), PromptBox::Unknown);
        assert_eq!(screen("› Working (esc to cancel)\n\n> next words\n\n esc to cancel"), PromptBox::Unknown);
        assert_eq!(screen("⣾ Working\n────\n>\n────\nesc to cancel"), PromptBox::Empty);
        assert_eq!(screen(">\n  second line"), PromptBox::Unknown);
        assert_eq!(screen("› Ask Codex to do anything"), PromptBox::Unknown);
        assert_eq!(screen(""), PromptBox::Unknown);
    }

    /// The real CLI, so a changed input box is noticed.
    struct Claude {
        input: std::sync::Arc<super::super::input::TerminalInput>,
        screen: std::sync::Arc<std::sync::Mutex<vt100::Parser>>,
        child: Box<dyn portable_pty::Child + Send + Sync>,
        _master: Box<dyn portable_pty::MasterPty + Send>,
        root: std::path::PathBuf,
    }
    impl Drop for Claude {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            std::thread::sleep(std::time::Duration::from_millis(300));
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
    impl Claude {
        fn start() -> Self {
            use portable_pty::{native_pty_system, CommandBuilder, PtySize};
            use serde_json::json;
            use std::io::Read;
            let root = std::env::temp_dir().join(format!("tessera-prompt-{}", uuid::Uuid::new_v4()));
            let (cwd, config) = (root.join("project"), root.join("home"));
            std::fs::create_dir_all(&cwd).unwrap();
            std::fs::create_dir_all(&config).unwrap();
            let trusted = json!({"hasTrustDialogAccepted":true, "hasCompletedProjectOnboarding":true, "allowedTools":[]});
            std::fs::write(config.join(".claude.json"), json!({"hasCompletedOnboarding":true, "theme":"dark", "autoUpdates":false,
                "projects":{cwd.to_string_lossy().as_ref():trusted, cwd.to_string_lossy().replace('\\',"/"):trusted}}).to_string()).unwrap();
            std::fs::write(config.join("settings.json"), "{}").unwrap();
            let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 }).unwrap();
            let mut cmd = CommandBuilder::new(crate::util::claude_paths::find_claude_exe().expect("Claude CLI"));
            cmd.cwd(&cwd);
            for key in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] { cmd.env_remove(key); }
            for (key, value) in [("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("FORCE_COLOR", "3"), ("ANTHROPIC_BASE_URL", "http://127.0.0.1:9"),
                ("ANTHROPIC_AUTH_TOKEN", "tessera-isolated-fixture"), ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")] { cmd.env(key, value); }
            cmd.env("CLAUDE_CONFIG_DIR", &config);
            let child = pair.slave.spawn_command(cmd).unwrap();
            let input = std::sync::Arc::new(super::super::input::TerminalInput::new(pair.master.take_writer().unwrap()));
            let mut reader = pair.master.try_clone_reader().unwrap();
            let screen = std::sync::Arc::new(std::sync::Mutex::new(vt100::Parser::new(30, 100, 0)));
            let (output, replies) = (screen.clone(), input.clone());
            std::thread::spawn(move || {
                let mut bytes = [0; 16384];
                while let Ok(n) = reader.read(&mut bytes) {
                    if n == 0 { break; }
                    output.lock().unwrap().process(&bytes[..n]);
                    if bytes[..n].windows(4).any(|w| w == b"\x1b[6n") { let _ = replies.write("\x1b[1;1R"); }
                    if bytes[..n].windows(3).any(|w| w == b"\x1b[c") { let _ = replies.write("\x1b[?1;2c"); }
                }
            });
            Self { input, screen, child, _master: pair.master, root }
        }
        fn shown(&self) -> PromptBox { read(self.screen.lock().unwrap().screen()) }
        fn text(&self) -> String {
            // Row by row: `contents` joins a full-width rule with the next line.
            self.screen.lock().unwrap().screen().rows(0, 100).map(|row| row.trim_end().to_owned() + "\n").collect()
        }
        /// The text in the input box, which is the last line starting with the marker.
        fn unsent(&self) -> String {
            self.text().lines().rev().find_map(|l| l.strip_prefix('❯')).unwrap_or_default().trim().to_owned()
        }
        async fn until(&self, what: &str, ready: impl Fn(&Self) -> bool) {
            for _ in 0..150 {
                if ready(self) { return; }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            panic!("{what} did not happen:\n{}", self.text());
        }
        async fn keys(&self, keys: &str) {
            for key in keys.chars() {
                self.input.write(&key.to_string()).unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "native Claude CLI required; isolated config, no model calls"]
    async fn live_claude_messages_wait_for_unsent_text_and_open_questions() {
        const MESSAGE: &str = "[panel-message from \"B\"]\nplease look at this";
        let pause = |ms| tokio::time::sleep(std::time::Duration::from_millis(ms));
        let typing = async {
            let claude = Claude::start();
            claude.until("empty box", |c| c.shown() == PromptBox::Empty).await;
            claude.keys("half a thought").await;
            let (result, ()) = tokio::join!(claude.input.submit(MESSAGE, || claude.shown(), |_| {}), async {
                pause(3500).await;
                assert_eq!(claude.unsent(), "half a thought", "{}", claude.text());
                assert_eq!(claude.shown(), PromptBox::Text);
                assert!(!claude.text().contains("panel-message"), "{}", claude.text());
                claude.keys(", done\r").await;
                // As soon as the message goes in, start writing the next one.
                claude.until("delivery", |c| c.input.waiting() == 0).await;
                claude.keys("next thought").await;
            });
            result.unwrap();
            claude.until("message above the box", |c| c.text().contains("please look at this") && c.unsent() == "next thought").await;
            let text = claude.text();
            assert!(text.contains("❯ half a thought, done"), "{text}");
            assert!(!text.contains("this next") && !text.contains("donepanel") && !text.contains("done["), "{text}");
        };
        let question = async {
            let claude = Claude::start();
            claude.until("empty box", |c| c.shown() == PromptBox::Empty).await;
            claude.keys("/model").await;
            pause(600).await;
            claude.keys("\r").await;
            claude.until("menu", |c| c.shown() == PromptBox::Menu).await;
            let (result, ()) = tokio::join!(claude.input.submit(MESSAGE, || claude.shown(), |_| {}), async {
                pause(3500).await;
                assert_eq!(claude.shown(), PromptBox::Menu, "{}", claude.text());
                claude.keys("\x1b").await;
            });
            result.unwrap();
            claude.until("message", |c| c.text().contains("please look at this") && c.shown() == PromptBox::Empty).await;
            assert!(claude.text().contains("Kept model"), "{}", claude.text());
        };
        tokio::join!(typing, question);
    }
}
