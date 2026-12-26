param(
  [Parameter(Mandatory = $true)][string]$NodeExe,
  [Parameter(Mandatory = $true)][string]$FixturePath,
  [Parameter(Mandatory = $true)][string]$OutFile
)

$ErrorActionPreference = "Stop"

$cs = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPtyResizeRunner
{
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;
    private const uint WAIT_OBJECT_0 = 0;

    [StructLayout(LayoutKind.Sequential)]
    private struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    public static string Run(string nodeExe, string fixturePath)
    {
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(), bInheritHandle = 0 };
        SafeFileHandle ptyInRead, ptyInWrite, ptyOutRead, ptyOutWrite;
        if (!CreatePipe(out ptyInRead, out ptyInWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!CreatePipe(out ptyOutRead, out ptyOutWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());

        IntPtr hPC;
        int hr = CreatePseudoConsole(new COORD { X = 60, Y = 8 }, ptyInRead, ptyOutWrite, 0, out hPC);
        if (hr != 0) throw new Win32Exception(hr);
        ptyInRead.Dispose();
        ptyOutWrite.Dispose();

        IntPtr attrSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
        IntPtr attrList = Marshal.AllocHGlobal(attrSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
            throw new Win32Exception(Marshal.GetLastWin32Error());

        var si = new STARTUPINFOEX { lpAttributeList = attrList };
        si.StartupInfo.cb = Marshal.SizeOf<STARTUPINFOEX>();
        si.StartupInfo.dwFlags = 0x00000100; // STARTF_USESTDHANDLES with zero handles isolates parent stdout.

        var cmd = new StringBuilder("\"" + nodeExe + "\" --import tsx \"" + fixturePath + "\" 30 native");
        PROCESS_INFORMATION pi;
        if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, null, ref si, out pi))
            throw new Win32Exception(Marshal.GetLastWin32Error());

        DeleteProcThreadAttributeList(attrList);
        Marshal.FreeHGlobal(attrList);

        var gate = new object();
        var buffer = new StringBuilder();
        var done = new ManualResetEventSlim(false);
        var readerThread = new Thread(() =>
        {
            using (var fs = new FileStream(ptyOutRead, FileAccess.Read, 4096, false))
            {
                var chunk = new byte[8192];
                try
                {
                    int n;
                    while ((n = fs.Read(chunk, 0, chunk.Length)) > 0)
                    {
                        var text = Encoding.UTF8.GetString(chunk, 0, n);
                        lock (gate) { buffer.Append(text); Monitor.PulseAll(gate); }
                    }
                }
                catch { }
            }
            done.Set();
        }) { IsBackground = true };
        readerThread.Start();

        Func<int, string, int, string> waitFor = (startOffset, marker, timeoutMs) =>
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            lock (gate)
            {
                while (true)
                {
                    var current = buffer.ToString();
                    if (current.Length > startOffset && current.IndexOf(marker, startOffset, StringComparison.Ordinal) >= 0)
                        return current.Substring(startOffset);
                    var remaining = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (remaining <= 0) return current.Substring(Math.Min(startOffset, current.Length));
                    Monitor.Wait(gate, Math.Min(remaining, 200));
                }
            }
        };

        string initial = waitFor(0, "msg-29 alpha beta gamma delta epsilon zeta", 15000);
        Thread.Sleep(200);
        int mark1; lock (gate) { mark1 = buffer.Length; }

        hr = ResizePseudoConsole(hPC, new COORD { X = 40, Y = 8 });
        if (hr != 0) throw new Win32Exception(hr);
        string narrow = waitFor(mark1, "msg-26 alpha beta gamma delta epsilon", 10000);
        Thread.Sleep(250);
        int mark2; lock (gate) { mark2 = buffer.Length; }
        narrow = buffer.ToString().Substring(mark1, mark2 - mark1);

        hr = ResizePseudoConsole(hPC, new COORD { X = 60, Y = 8 });
        if (hr != 0) throw new Win32Exception(hr);
        waitFor(mark2, "msg-22", 10000);
        Thread.Sleep(250);
        int mark3; lock (gate) { mark3 = buffer.Length; }
        string widen = buffer.ToString().Substring(mark2, mark3 - mark2);

        var inStream = new FileStream(ptyInWrite, FileAccess.Write, 64, false);
        try
        {
            var quit = new byte[] { (byte)'q' };
            inStream.Write(quit, 0, quit.Length);
            inStream.Flush();
        }
        catch { }

        if (WaitForSingleObject(pi.hProcess, 5000) != WAIT_OBJECT_0)
            TerminateProcess(pi.hProcess, 0);
        uint exitCode = 0;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        inStream.Dispose();
        ClosePseudoConsole(hPC);
        done.Wait(2000);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);

        return "{\"rc\":" + exitCode +
            ",\"initial\":" + ToJson(initial) +
            ",\"frames\":[" + ToJson(narrow) + "," + ToJson(widen) + "]}";
    }

    private static string ToJson(string s)
    {
        var sb = new StringBuilder(s.Length + 16);
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp
$env:PI_TUI_KEYBOARD_PROTOCOL = "0"
$env:WT_SESSION = "conpty-resize-test"
Remove-Item Env:TMUX, Env:TMUX_PANE, Env:STY, Env:ZELLIJ, Env:HERDR_PANE_ID, Env:HC_TERMINAL_ID, Env:HERDR_ENV -ErrorAction SilentlyContinue
$json = [ConPtyResizeRunner]::Run($NodeExe, $FixturePath)
[System.IO.File]::WriteAllText($OutFile, $json, [System.Text.Encoding]::UTF8)
