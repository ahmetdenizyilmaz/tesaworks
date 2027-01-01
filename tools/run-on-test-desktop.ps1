# Runs a test program on a Windows desktop of its own, so that windows that
# come to the front or fill the screen are never seen by the person working here.
#   powershell -ExecutionPolicy Bypass -File tools/run-on-test-desktop.ps1 <program> <arguments...>
# The program inherits the environment and ends with this script.
param([Parameter(Mandatory)][string]$Program, [Parameter(ValueFromRemainingArguments)][string[]]$Arguments)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class TestDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup { public int cb; public string a, desktop, title; public int x, y, w, h, cw, ch, fill, flags; public short show, b; public IntPtr c, i, o, e; }
    [StructLayout(LayoutKind.Sequential)] struct Process { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Limits { public long a, b; public uint flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; public ulong i, j, k, l, m, n; public UIntPtr o, p, q, r; }
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateDesktopW(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app, string line, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string dir, ref Startup s, out Process p);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr a, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    public static int Run(string line) {
        string name = "TesaWorksTest" + System.Diagnostics.Process.GetCurrentProcess().Id;
        IntPtr desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        // Everything it starts ends when this script ends.
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        var limits = new Limits { flags = 0x2000 };
        if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))) throw new Win32Exception();
        var start = new Startup { desktop = "winsta0\\" + name }; start.cb = Marshal.SizeOf(start);
        Process started;
        if (!CreateProcessW(null, line, IntPtr.Zero, IntPtr.Zero, false, 4, IntPtr.Zero, null, ref start, out started)) throw new Win32Exception();
        if (!AssignProcessToJobObject(job, started.process)) throw new Win32Exception();
        ResumeThread(started.thread);
        WaitForSingleObject(started.process, 0xFFFFFFFF);
        int code; GetExitCodeProcess(started.process, out code);
        CloseDesktop(desktop);
        return code;
    }
}
'@
$line = (@($Program) + $Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
exit [TestDesktop]::Run($line)
