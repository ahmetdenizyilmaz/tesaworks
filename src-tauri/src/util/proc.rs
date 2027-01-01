/// Kill a process and its entire child tree.
///
/// On Windows a plain `Child::kill()` on a shim (e.g. `claude.cmd` → cmd.exe)
/// kills only the shim and orphans the real node.exe process.
pub fn kill_tree(pid: u32) {
    kill_trees(&[pid]);
}

/// Keep the owning child handles alive until this returns. One process
/// snapshot serves all panel roots, including their MCP descendants.
pub fn kill_trees(pids: &[u32]) {
    if pids.is_empty() {
        return;
    }
    #[cfg(windows)]
    {
        if windows_trees::stop(pids).is_ok() {
            return;
        }
        // Fallback only if the OS could not enumerate processes.
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut command = std::process::Command::new("taskkill");
        command.args(["/T", "/F"]).creation_flags(CREATE_NO_WINDOW);
        for pid in pids {
            command.arg("/PID").arg(pid.to_string());
        }
        let _ = command.output();
    }
    #[cfg(not(windows))]
    for pid in pids {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .output();
    }
}

#[cfg(windows)]
mod windows_trees {
    use std::collections::{HashMap, HashSet};
    use std::time::{Duration, Instant};
    use windows::core::{Owned, Result};
    use windows::Win32::Foundation::{FILETIME, HANDLE, WAIT_TIMEOUT};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, TerminateProcess, WaitForSingleObject,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    fn open(pid: u32) -> Result<(Owned<HANDLE>, u64)> {
        let access = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
        // SAFETY: we own each successful OpenProcess result, and all four
        // FILETIME outputs are valid for the duration of the call.
        unsafe {
            let handle = Owned::new(OpenProcess(access, false, pid)?);
            let mut created = FILETIME::default();
            GetProcessTimes(
                *handle,
                &mut created,
                &mut FILETIME::default(),
                &mut FILETIME::default(),
                &mut FILETIME::default(),
            )?;
            let time = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
            Ok((handle, time))
        }
    }

    pub(super) fn stop(roots: &[u32]) -> Result<()> {
        let mut children = HashMap::<u32, Vec<u32>>::new();
        // SAFETY: Owned closes the snapshot. Both calls receive a writable
        // entry with the size field initialized as required by ToolHelp.
        unsafe {
            let snapshot = Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)?);
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            Process32FirstW(*snapshot, &mut entry)?;
            loop {
                children
                    .entry(entry.th32ParentProcessID)
                    .or_default()
                    .push(entry.th32ProcessID);
                if Process32NextW(*snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let mut seen = HashSet::new();
        let mut pending: Vec<_> = roots.iter().map(|&pid| (pid, 0)).collect();
        let mut handles = Vec::new();
        while let Some((pid, parent_start)) = pending.pop() {
            if pid == 0 || pid == std::process::id() || seen.contains(&pid) {
                continue;
            }
            let Ok((handle, created)) = open(pid) else {
                continue;
            };
            // Windows can reuse a dead parent's PID. A process that predates
            // the purported parent cannot belong to this panel.
            if created < parent_start {
                continue;
            }
            seen.insert(pid);
            if let Some(ids) = children.remove(&pid) {
                pending.extend(ids.into_iter().map(|child| (child, created)));
            }
            handles.push(handle);
        }
        // SAFETY: use the exact handles validated above throughout teardown.
        // Signal all processes before waiting, with one shared time budget.
        unsafe {
            for handle in handles.iter().rev() {
                if WaitForSingleObject(**handle, 0) == WAIT_TIMEOUT {
                    let _ = TerminateProcess(**handle, 1);
                }
            }
            let deadline = Instant::now() + Duration::from_millis(250);
            for handle in handles {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let _ = WaitForSingleObject(*handle, remaining.as_millis() as u32);
            }
        }
        Ok(())
    }
}

/// End this server when TesaWorks ends in any way, a crash included. Only the
/// server itself: what it starts, such as a dev server, is not tied to us.
pub fn end_with_us(child: &std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::*;
        // Windows closes the job, and with it the servers, together with our
        // process. The handle is therefore never closed here.
        static JOB: std::sync::LazyLock<Option<isize>> = std::sync::LazyLock::new(|| {
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
            // SAFETY: the job is ours, and `limits` has the type and size that this information class asks for.
            unsafe {
                let job = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;
                SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size_of_val(&limits) as u32).ok()?;
                Some(job.0 as isize)
            }
        });
        if let Some(job) = *JOB {
            // SAFETY: both handles are open; `child` keeps its own for the whole call.
            if let Err(error) = unsafe { AssignProcessToJobObject(HANDLE(job as _), HANDLE(child.as_raw_handle())) } {
                eprintln!("[process] a server will not end with TesaWorks by itself: {error}");
            }
        }
    }
    #[cfg(not(windows))]
    let _ = child;
}

pub fn stop_children(mut children: Vec<std::process::Child>) {
    let roots: Vec<_> = children
        .iter_mut()
        .filter_map(|child| matches!(child.try_wait(), Ok(None)).then(|| child.id()))
        .collect();
    kill_trees(&roots);
    for child in &mut children {
        if matches!(child.try_wait(), Ok(None)) {
            kill_tree(child.id());
            let _ = child.kill();
        }
        let _ = child.wait();
    }
}

/// The test starts itself once more as the app that gets killed.
#[cfg(all(test, windows))]
#[test]
fn a_server_ends_with_a_killed_app_but_its_own_programs_do_not() {
    use std::io::{BufRead, BufReader};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const ROLE: &str = "TESAWORKS_TEST_APP";
    if std::env::var_os(ROLE).is_some() {
        let mut server = Command::new("powershell.exe").creation_flags(0x0800_0000).stdin(Stdio::piped()).stdout(Stdio::piped())
            .args(["-NoProfile", "-Command", "$null = [Console]::In.ReadLine(); $p = Start-Process ping -ArgumentList '-n','60','127.0.0.1' -WindowStyle Hidden -PassThru; [Console]::WriteLine($p.Id); Start-Sleep 60"])
            .spawn().unwrap();
        end_with_us(&server);
        use std::io::Write;
        writeln!(server.stdin.as_mut().unwrap()).unwrap();
        let mut program = String::new();
        BufReader::new(server.stdout.take().unwrap()).read_line(&mut program).unwrap();
        println!("PIDS {} {}", server.id(), program.trim());
        std::thread::sleep(std::time::Duration::from_secs(60));
        return;
    }
    let mut app = Command::new(std::env::current_exe().unwrap()).creation_flags(0x0800_0000).env(ROLE, "1").stdout(Stdio::piped())
        .args(["--exact", "--nocapture", "util::proc::a_server_ends_with_a_killed_app_but_its_own_programs_do_not"]).spawn().unwrap();
    let line = BufReader::new(app.stdout.take().unwrap()).lines().map_while(Result::ok).find(|line| line.contains("PIDS ")).unwrap();
    let pids: Vec<u32> = line.split("PIDS ").nth(1).unwrap().split(' ').map(|pid| pid.trim().parse().unwrap()).collect();
    let alive = |pid: u32| {
        let (pid, mut system) = (sysinfo::Pid::from_u32(pid), sysinfo::System::new());
        system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
        system.process(pid).is_some()
    };
    assert!(alive(pids[0]) && alive(pids[1]));
    // Only the app itself, as a crash or the Task Manager would.
    app.kill().unwrap();
    app.wait().unwrap();
    let ended = (0..100).any(|_| { std::thread::sleep(std::time::Duration::from_millis(50)); !alive(pids[0]) });
    let program_lives = alive(pids[1]);
    for pid in pids { kill_tree(pid); }
    assert!(ended, "the server outlived the app");
    assert!(program_lives, "a program of the server must not be tied to the app");
}

#[cfg(all(test, windows))]
#[test]
fn batch_shutdown_only_reaps_owned_children() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let start = || {
        Command::new("ping.exe")
            .args(["-n", "20", "127.0.0.1"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .spawn()
            .unwrap()
    };
    let mut other = start();
    let mut children: Vec<_> = (0..8).map(|_| start()).collect();
    let mut exited = start();
    exited.kill().unwrap();
    exited.wait().unwrap();
    children.push(exited);
    let now = std::time::Instant::now();
    stop_children(children);
    let elapsed = now.elapsed();
    let survived = other.try_wait().unwrap().is_none();
    let _ = other.kill();
    other.wait().unwrap();
    eprintln!("Batched shutdown of 8 Windows roots took {elapsed:?}");
    assert!(survived);
    assert!(elapsed.as_secs() < 10);
}
