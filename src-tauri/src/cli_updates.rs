//! One bounded update per installed agent per app process. Never accept a
//! command, path, workspace environment or package name from the webview.
use crate::codex::executable::Executable;
use serde::{Deserialize, Serialize};
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, sync::OnceCell, time::timeout};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Codex,
    Claude,
    Antigravity,
}

#[derive(Clone, Serialize)]
pub struct Report {
    status: &'static str,
    before: Option<String>,
    after: Option<String>,
}

impl Provider {
    fn installed(self) -> Option<Executable> {
        let exe = match self {
            Self::Codex => crate::codex::executable::resolve(None).ok()?,
            Self::Claude => Executable {
                program: crate::util::claude_paths::find_claude_exe()?,
                args: vec![],
            },
            Self::Antigravity => crate::antigravity::executable::resolve("").ok()?,
        };
        // Ignore relative PATH entries (including the working directory).
        (exe.program.is_absolute() && exe.program.is_file()).then_some(exe)
    }

    fn supports(self, help: &str) -> bool {
        let marker = match self {
            Self::Codex => "usage: codex update",
            Self::Claude => "usage: claude update",
            Self::Antigravity => "usage of update:",
        };
        help.to_ascii_lowercase().contains(marker)
    }
}

type Check<T> = Result<T, &'static str>;

async fn run(exe: &Executable, args: &[&str], seconds: u64) -> Check<(bool, String)> {
    let mut cmd = Command::from(exe.command());
    cmd.args(args)
        .current_dir(dirs::home_dir().ok_or("failed")?)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NO_COLOR", "1")
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|_| "failed")?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let mut out = Vec::new();
    let mut err = Vec::new();
    let result = timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(
            child.wait(),
            stdout.read_to_end(&mut out),
            stderr.read_to_end(&mut err)
        )
    })
    .await;
    let status = match result {
        Ok(output) => output.map_err(|_| "failed")?.0,
        Err(_) => {
            if let Some(pid) = child.id() {
                let _ =
                    tokio::task::spawn_blocking(move || crate::util::proc::kill_tree(pid)).await;
                let _ = child.kill().await;
            }
            return Err("timeout");
        }
    };
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out),
        String::from_utf8_lossy(&err)
    );
    Ok((status.success(), text))
}

fn semver(s: &str) -> Option<[u32; 3]> {
    let mut parts = s.strip_prefix('v').unwrap_or(s).split('.');
    let mut version = [0; 3];
    for n in &mut version {
        let part = parts.next()?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        *n = part.parse().ok()?;
    }
    parts.next().is_none().then_some(version)
}

async fn version(exe: &Executable) -> Check<String> {
    let (ok, text) = run(exe, &["--version"], 6).await?;
    if !ok {
        return Err("failed");
    }
    text.split_whitespace()
        .find(|part| semver(part).is_some())
        .map(String::from)
        .ok_or("unsupported")
}

// On Windows the resolver prefers the native binary inside the global npm
// package. Running it directly loses the npm shim's installation metadata.
#[cfg(windows)]
async fn update_npm_codex(prefix: std::path::PathBuf, before: &str) -> Check<()> {
    let dir = std::env::var_os("PATH")
        .and_then(|paths| {
            std::env::split_paths(&paths).find(|dir| {
                dir.is_absolute()
                    && dir.join("node.exe").is_file()
                    && dir.join("node_modules/npm/bin/npm-cli.js").is_file()
            })
        })
        .ok_or("unsupported")?;
    let npm = Executable {
        program: dir.join("node.exe"),
        args: vec![
            dir.join("node_modules/npm/bin/npm-cli.js")
                .to_string_lossy()
                .into_owned(),
            "--global".into(),
            "--prefix".into(),
            prefix.to_string_lossy().into_owned(),
            "--no-audit".into(),
            "--no-fund".into(),
            "--fetch-retries=0".into(),
            "--silent".into(),
        ],
    };
    let (ok, latest) = run(
        &npm,
        &[
            "view",
            "@openai/codex@latest",
            "version",
            "--fetch-timeout=5000",
        ],
        8,
    )
    .await?;
    if !ok {
        return Err("failed");
    }
    let latest = latest.trim();
    if semver(latest).ok_or("failed")? > semver(before).ok_or("unsupported")? {
        let package = format!("@openai/codex@{latest}");
        if !run(&npm, &["install", &package], 90).await?.0 {
            return Err("failed");
        }
    }
    Ok(())
}

async fn update(provider: Provider, exe: &Executable, _before: &str) -> Check<()> {
    #[cfg(windows)]
    if let Provider::Codex = provider {
        let prefix = dirs::home_dir()
            .ok_or("failed")?
            .join("AppData/Roaming/npm");
        if exe
            .program
            .starts_with(prefix.join("node_modules/@openai/codex"))
        {
            return update_npm_codex(prefix, _before).await;
        }
    }
    // Avoid accidentally submitting "update" as a prompt on older clients.
    // agy writes help to stderr and exits with code 2.
    let args = match provider {
        Provider::Antigravity => ["help", "update"],
        _ => ["update", "--help"],
    };
    let (_, help) = run(exe, &args, 6).await?;
    if !provider.supports(&help) {
        return Err("unsupported");
    }
    if run(exe, &["update"], 60).await?.0 {
        Ok(())
    } else {
        Err("failed")
    }
}

async fn check(provider: Provider) -> Report {
    let mut report = Report {
        status: "missing",
        before: None,
        after: None,
    };
    let Some(exe) = provider.installed() else {
        return report;
    };
    let result = async {
        let before = version(&exe).await?;
        report.before = Some(before.clone());
        update(provider, &exe, &before).await?;
        let current = provider.installed().ok_or("failed")?;
        let after = version(&current).await?;
        let changed = before != after;
        report.after = Some(after);
        Ok::<_, &'static str>(if changed { "updated" } else { "checked" })
    }
    .await;
    report.status = result.unwrap_or_else(|status| status);
    report
}

#[tauri::command]
pub async fn update_agent_cli(provider: Provider) -> Report {
    static CODEX: OnceCell<Report> = OnceCell::const_new();
    static CLAUDE: OnceCell<Report> = OnceCell::const_new();
    static AGY: OnceCell<Report> = OnceCell::const_new();
    let cell = match provider {
        Provider::Codex => &CODEX,
        Provider::Claude => &CLAUDE,
        Provider::Antigravity => &AGY,
    };
    cell.get_or_init(|| check(provider)).await.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "reads installed agent versions and help only"]
    async fn installed_updater_help() {
        for provider in [Provider::Claude, Provider::Antigravity, Provider::Codex] {
            let exe = provider.installed().unwrap();
            let args = match provider {
                Provider::Antigravity => ["help", "update"],
                _ => ["update", "--help"],
            };
            let (_, help) = run(&exe, &args, 6).await.unwrap();
            eprintln!(
                "{} {}",
                exe.program.file_name().unwrap().to_string_lossy(),
                version(&exe).await.unwrap()
            );
            assert!(provider.supports(&help));
        }
    }

    #[test]
    fn only_stable_versions_and_advertised_updaters() {
        assert!(semver("0.177.10") > semver("0.177.3"));
        assert_eq!(semver("v2.1.346"), Some([2, 1, 346]));
        for unsafe_value in ["2.3.0-rc.2", "1.5", "1.2.3\n--option", "1.2.3+4", "1.2.3.4"] {
            assert!(semver(unsafe_value).is_none());
        }
        assert!(Provider::Antigravity.supports("Usage of update:"));
        assert!(Provider::Claude.supports("Usage: claude update|upgrade [options]"));
        assert!(Provider::Codex.supports("Usage: codex update [OPTIONS]"));
        assert!(!Provider::Codex.supports("Usage: codex [options] [PROMPT]"));
    }
}
