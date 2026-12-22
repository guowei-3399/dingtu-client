using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

[assembly: AssemblyTitle("Dingtu Windows Helper")]
[assembly: AssemblyDescription("Dingtu Desktop Native Windows Helper")]
[assembly: AssemblyCompany("Dingtu / Noya")]
[assembly: AssemblyProduct("定途 (Dingtu)")]
[assembly: AssemblyVersion("0.3.1.0")]
[assembly: AssemblyFileVersion("0.3.1.0")]

internal static class DingtuWinHelperProgram
{
    private const string AllowedWinCredTarget = "gemini:antigravity";
    private const int MaxCredentialBytes = 2560;
    private const uint ProcessQueryLimitedInfo = 0x1000u;
    private const uint TH32CS_SNAPPROCESS = 0x00000002u;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL
    {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredDeleteW(string target, uint type, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree")]
    private static extern void CredFree(IntPtr credential);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetProcessTimes(IntPtr hProcess, out long creationTime, out long exitTime, out long kernelTime, out long userTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);


    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool FreeConsole();

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AttachConsole(uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetConsoleCtrlHandler(IntPtr handlerRoutine, [MarshalAs(UnmanagedType.Bool)] bool add);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);

    private static JavaScriptSerializer CreateSerializer()
    {
        JavaScriptSerializer js = new JavaScriptSerializer();
        js.MaxJsonLength = 16 * 1024 * 1024;
        return js;
    }

    private static void WriteJson(object payload)
    {
        Console.Out.WriteLine(CreateSerializer().Serialize(payload));
    }

    private static Dictionary<string, object> ReadStdinJsonObject()
    {
        string raw = Console.In.ReadToEnd();
        if (string.IsNullOrWhiteSpace(raw))
        {
            return null;
        }
        object parsed = CreateSerializer().DeserializeObject(raw);
        return parsed as Dictionary<string, object>;
    }

    private static string GetString(Dictionary<string, object> dict, string key)
    {
        if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return null;
        return Convert.ToString(dict[key]);
    }

    private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
    {
        if (dict == null || !dict.ContainsKey(key) || dict[key] == null) return fallback;
        int parsed;
        if (int.TryParse(Convert.ToString(dict[key]), out parsed)) return parsed;
        return fallback;
    }

    private static string QuoteWin32Arg(string arg)
    {
        string s = arg ?? "";
        if (s.Length > 0 && !Regex.IsMatch(s, "[\\s\"\\\\]"))
        {
            return s;
        }
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static string JoinWin32Args(List<string> args)
    {
        if (args == null || args.Count == 0) return "";
        List<string> quoted = new List<string>(args.Count);
        for (int i = 0; i < args.Count; i++)
        {
            quoted.Add(QuoteWin32Arg(args[i]));
        }
        return string.Join(" ", quoted.ToArray());
    }

    private static long GetCreationTicksFromHandle(IntPtr hProc)
    {
        if (hProc == IntPtr.Zero) return 0L;
        long ct, et, kt, ut;
        return GetProcessTimes(hProc, out ct, out et, out kt, out ut) ? ct : 0L;
    }

    private static int RunWinCred()
    {
        string stage = "request";
        string reason = null;
        int? nativeCode = null;
        try
        {
            Dictionary<string, object> req = ReadStdinJsonObject();
            if (req == null)
            {
                reason = "EMPTY_REQUEST";
                throw new InvalidOperationException("EMPTY_REQUEST");
            }
            string op = GetString(req, "operation");
            string target = GetString(req, "target");
            string userName = GetString(req, "userName");
            string valueB64 = GetString(req, "valueB64");
            if (!string.Equals(target, AllowedWinCredTarget, StringComparison.Ordinal))
            {
                reason = "INVALID_TARGET";
                throw new InvalidOperationException("INVALID_TARGET");
            }

            if (string.Equals(op, "read", StringComparison.Ordinal))
            {
                stage = "read";
                IntPtr ptr = IntPtr.Zero;
                if (!CredReadW(target, 1u, 0u, out ptr))
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err == 1168)
                    {
                        Dictionary<string, object> notFound = new Dictionary<string, object>();
                        notFound["ok"] = true;
                        notFound["found"] = false;
                        notFound["valueB64"] = null;
                        WriteJson(notFound);
                        return 0;
                    }
                    nativeCode = err;
                    reason = "WIN32_ERROR";
                    throw new Win32Exception(err);
                }
                try
                {
                    CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
                    if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero)
                    {
                        Dictionary<string, object> emptyRes = new Dictionary<string, object>();
                        emptyRes["ok"] = true;
                        emptyRes["found"] = false;
                        emptyRes["valueB64"] = null;
                        WriteJson(emptyRes);
                        return 0;
                    }
                    byte[] buf = new byte[cred.CredentialBlobSize];
                    try
                    {
                        Marshal.Copy(cred.CredentialBlob, buf, 0, buf.Length);
                        string valB64 = Convert.ToBase64String(buf);
                        Dictionary<string, object> foundRes = new Dictionary<string, object>();
                        foundRes["ok"] = true;
                        foundRes["found"] = true;
                        foundRes["valueB64"] = valB64;
                        WriteJson(foundRes);
                        return 0;
                    }
                    finally
                    {
                        Array.Clear(buf, 0, buf.Length);
                    }
                }
                finally
                {
                    if (ptr != IntPtr.Zero) CredFree(ptr);
                }
            }

            if (string.Equals(op, "write", StringComparison.Ordinal))
            {
                stage = "write";
                byte[] bytes = Convert.FromBase64String(valueB64 ?? "");
                if (bytes.Length < 1 || bytes.Length > MaxCredentialBytes)
                {
                    Array.Clear(bytes, 0, bytes.Length);
                    reason = "TOO_LARGE";
                    throw new InvalidOperationException("TOO_LARGE");
                }
                IntPtr blob = IntPtr.Zero;
                try
                {
                    blob = Marshal.AllocHGlobal(bytes.Length);
                    Marshal.Copy(bytes, 0, blob, bytes.Length);
                    CREDENTIAL cred = new CREDENTIAL();
                    cred.Flags = 0u;
                    cred.Type = 1u;
                    cred.TargetName = target;
                    cred.Comment = "Antigravity OAuth credential";
                    cred.CredentialBlobSize = (uint)bytes.Length;
                    cred.CredentialBlob = blob;
                    cred.Persist = 2u;
                    cred.AttributeCount = 0u;
                    cred.Attributes = IntPtr.Zero;
                    cred.TargetAlias = null;
                    cred.UserName = string.IsNullOrEmpty(userName) ? "antigravity" : userName;
                    if (!CredWriteW(ref cred, 0u))
                    {
                        int err = Marshal.GetLastWin32Error();
                        nativeCode = err;
                        reason = err == 8 ? "CAPACITY" : "WIN32_ERROR";
                        throw new Win32Exception(err);
                    }
                    Dictionary<string, object> writeRes = new Dictionary<string, object>();
                    writeRes["ok"] = true;
                    WriteJson(writeRes);
                    return 0;
                }
                finally
                {
                    if (blob != IntPtr.Zero)
                    {
                        byte[] zero = new byte[bytes.Length];
                        Marshal.Copy(zero, 0, blob, bytes.Length);
                        Marshal.FreeHGlobal(blob);
                    }
                    Array.Clear(bytes, 0, bytes.Length);
                }
            }

            if (string.Equals(op, "delete", StringComparison.Ordinal))
            {
                stage = "delete";
                bool deleted = CredDeleteW(target, 1u, 0u);
                if (!deleted)
                {
                    int err = Marshal.GetLastWin32Error();
                    if (err != 1168)
                    {
                        nativeCode = err;
                        reason = "WIN32_ERROR";
                        throw new Win32Exception(err);
                    }
                }
                Dictionary<string, object> delRes = new Dictionary<string, object>();
                delRes["ok"] = true;
                delRes["deleted"] = deleted;
                WriteJson(delRes);
                return 0;
            }

            reason = "INVALID_OP";
            throw new InvalidOperationException("INVALID_OP");
        }
        catch (Exception ex)
        {
            Exception cause = ex;
            while (cause != null && !(cause is Win32Exception))
            {
                cause = cause.InnerException;
            }
            if (!nativeCode.HasValue && cause is Win32Exception)
            {
                nativeCode = ((Win32Exception)cause).NativeErrorCode;
            }
            if (reason == null)
            {
                if (nativeCode.HasValue && nativeCode.Value == 8) reason = "CAPACITY";
                else if (nativeCode.HasValue) reason = "WIN32_ERROR";
                else reason = "RUNTIME_ERROR";
            }
            Dictionary<string, object> failure = new Dictionary<string, object>();
            failure["ok"] = false;
            failure["stage"] = stage;
            failure["reason"] = reason;
            if (nativeCode.HasValue) failure["nativeCode"] = nativeCode.Value;
            WriteJson(failure);
            return 1;
        }
    }

    private static int RunProcTicks(string[] args)
    {
        if (args.Length < 2) return 1;
        int pid;
        if (!int.TryParse(args[1], out pid) || pid <= 0)
        {
            Dictionary<string, object> invalid = new Dictionary<string, object>();
            invalid["ok"] = false;
            invalid["pid"] = 0;
            invalid["startTicks"] = null;
            WriteJson(invalid);
            return 1;
        }
        long ticks = 0L;
        IntPtr hProc = OpenProcess(ProcessQueryLimitedInfo, false, pid);
        if (hProc != IntPtr.Zero)
        {
            try
            {
                ticks = GetCreationTicksFromHandle(hProc);
            }
            finally
            {
                CloseHandle(hProc);
            }
        }
        Dictionary<string, object> res = new Dictionary<string, object>();
        res["ok"] = ticks > 0L;
        res["pid"] = pid;
        res["startTicks"] = ticks > 0L ? Convert.ToString(ticks) : null;
        WriteJson(res);
        return 0;
    }

    private static int RunCtrlBreak(string[] args)
    {
        if (args.Length < 2)
        {
            Console.WriteLine("INVALID_PID");
            return 0;
        }
        uint pid;
        if (!uint.TryParse(args[1], out pid) || pid == 0u)
        {
            Console.WriteLine("INVALID_PID");
            return 0;
        }
        FreeConsole();
        if (!AttachConsole(pid))
        {
            Console.WriteLine("AttachFail:" + Marshal.GetLastWin32Error());
            return 0;
        }
        SetConsoleCtrlHandler(IntPtr.Zero, true);
        if (GenerateConsoleCtrlEvent(1u, 0u))
        {
            Console.WriteLine("OK:BREAK");
            return 0;
        }
        if (GenerateConsoleCtrlEvent(0u, 0u))
        {
            Console.WriteLine("OK:CTRLC");
            return 0;
        }
        Console.WriteLine("SignalFail:" + Marshal.GetLastWin32Error());
        return 0;
    }

    private sealed class AppMatchRule
    {
        public string BaseName;
        public Regex PathRegex;
    }

    private static List<AppMatchRule> ParseAppRules(Dictionary<string, object> req, out HashSet<string> baseNames)
    {
        baseNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        List<AppMatchRule> rules = new List<AppMatchRule>();
        object rawRulesObj = req != null && req.ContainsKey("rules") ? req["rules"] : null;
        IEnumerable rawRules = rawRulesObj as IEnumerable;
        if (rawRules == null) return rules;
        foreach (object item in rawRules)
        {
            Dictionary<string, object> r = item as Dictionary<string, object>;
            if (r == null) continue;
            string img = GetString(r, "image");
            if (string.IsNullOrWhiteSpace(img)) continue;
            string baseName = Regex.Replace(img.Trim(), "\\.exe$", "", RegexOptions.IgnoreCase);
            if (string.IsNullOrEmpty(baseName)) continue;
            string pat = GetString(r, "pathPattern");
            Regex rx = null;
            if (!string.IsNullOrEmpty(pat))
            {
                try { rx = new Regex(pat, RegexOptions.IgnoreCase); } catch { }
            }
            baseNames.Add(baseName);
            AppMatchRule mr = new AppMatchRule();
            mr.BaseName = baseName;
            mr.PathRegex = rx;
            rules.Add(mr);
        }
        return rules;
    }

    private static void ExpandExcludePidTrees(HashSet<int> roots)
    {
        if (roots == null || roots.Count == 0) return;
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return;
        try
        {
            Dictionary<int, List<int>> childrenByParent = new Dictionary<int, List<int>>();
            PROCESSENTRY32W pe = new PROCESSENTRY32W();
            pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
            if (Process32FirstW(snap, ref pe))
            {
                do
                {
                    int pid = unchecked((int)pe.th32ProcessID);
                    int ppid = unchecked((int)pe.th32ParentProcessID);
                    if (pid > 0 && ppid > 0 && pid != ppid)
                    {
                        List<int> list;
                        if (!childrenByParent.TryGetValue(ppid, out list))
                        {
                            list = new List<int>();
                            childrenByParent[ppid] = list;
                        }
                        list.Add(pid);
                    }
                }
                while (Process32NextW(snap, ref pe));
            }
            Queue<int> queue = new Queue<int>(roots);
            while (queue.Count > 0)
            {
                int parent = queue.Dequeue();
                List<int> kids;
                if (!childrenByParent.TryGetValue(parent, out kids)) continue;
                for (int i = 0; i < kids.Count; i++)
                {
                    if (roots.Add(kids[i]))
                    {
                        queue.Enqueue(kids[i]);
                    }
                }
            }
        }
        catch { }
        finally
        {
            try { CloseHandle(snap); } catch { }
        }
    }

    private static HashSet<int> ParseExcludePids(Dictionary<string, object> req)
    {
        HashSet<int> seedRoots = new HashSet<int>();
        object rawObj = req != null && req.ContainsKey("excludePids") ? req["excludePids"] : null;
        IEnumerable items = rawObj as IEnumerable;
        if (items != null)
        {
            foreach (object item in items)
            {
                int pid;
                if (item != null && int.TryParse(Convert.ToString(item), out pid) && pid > 0)
                {
                    seedRoots.Add(pid);
                }
            }
        }
        ExpandExcludePidTrees(seedRoots);
        seedRoots.Add(Process.GetCurrentProcess().Id);
        return seedRoots;
    }

    private static List<Process> FindMatchingAppProcesses(List<AppMatchRule> rules, HashSet<string> baseNames, HashSet<int> excludePids)
    {
        List<Process> matched = new List<Process>();
        if (baseNames.Count == 0) return matched;
        HashSet<int> seenIds = new HashSet<int>();
        List<Process> pool = new List<Process>();
        if (baseNames.Count <= 3)
        {
            foreach (string bn in baseNames)
            {
                try { pool.AddRange(Process.GetProcessesByName(bn)); } catch { }
            }
        }
        else
        {
            try { pool.AddRange(Process.GetProcesses()); } catch { }
        }

        Regex selfGuard = new Regex("dingtu|定途", RegexOptions.IgnoreCase);
        for (int i = 0; i < pool.Count; i++)
        {
            Process p = pool[i];
            if (p == null) continue;
            bool keep = false;
            try
            {
                int pid = p.Id;
                if (pid <= 0 || excludePids.Contains(pid) || !seenIds.Add(pid)) continue;
                string pname = p.ProcessName ?? "";
                if (!baseNames.Contains(pname) || selfGuard.IsMatch(pname)) continue;

                bool needsPath = false;
                for (int j = 0; j < rules.Count; j++)
                {
                    if (string.Equals(pname, rules[j].BaseName, StringComparison.OrdinalIgnoreCase) && rules[j].PathRegex != null)
                    {
                        needsPath = true;
                        break;
                    }
                }
                string exePath = "";
                if (needsPath)
                {
                    try { exePath = p.MainModule.FileName ?? ""; } catch { exePath = ""; }
                    if (!string.IsNullOrEmpty(exePath) && selfGuard.IsMatch(exePath)) continue;
                }
                for (int j = 0; j < rules.Count; j++)
                {
                    if (string.Equals(pname, rules[j].BaseName, StringComparison.OrdinalIgnoreCase))
                    {
                        if (rules[j].PathRegex == null || (!string.IsNullOrEmpty(exePath) && rules[j].PathRegex.IsMatch(exePath)))
                        {
                            keep = true;
                            matched.Add(p);
                            break;
                        }
                    }
                }
            }
            catch { }
            finally
            {
                if (!keep)
                {
                    try { p.Dispose(); } catch { }
                }
            }
        }
        return matched;
    }

    private static void DisposeProcessList(List<Process> procs)
    {
        for (int i = 0; i < procs.Count; i++)
        {
            try { procs[i].Dispose(); } catch { }
        }
    }

    private static int RunProbeApp()
    {
        Dictionary<string, object> req = ReadStdinJsonObject();
        HashSet<string> baseNames;
        List<AppMatchRule> rules = ParseAppRules(req, out baseNames);
        HashSet<int> excludePids = ParseExcludePids(req);
        List<Process> matched = FindMatchingAppProcesses(rules, baseNames, excludePids);
        int count = matched.Count;
        DisposeProcessList(matched);
        Dictionary<string, object> res = new Dictionary<string, object>();
        res["count"] = count;
        WriteJson(res);
        return 0;
    }

    private static int RunCloseApp()
    {
        Dictionary<string, object> req = ReadStdinJsonObject();
        HashSet<string> baseNames;
        List<AppMatchRule> rules = ParseAppRules(req, out baseNames);
        HashSet<int> excludePids = ParseExcludePids(req);
        int graceMs = Math.Max(200, Math.Min(5000, GetInt(req, "gracefulTimeoutMs", 1800)));
        int settleMs = Math.Max(0, Math.Min(2000, GetInt(req, "settleMs", 400)));

        if (baseNames.Count == 0)
        {
            Dictionary<string, object> empty = new Dictionary<string, object>();
            empty["closedCount"] = 0;
            empty["forcedCount"] = 0;
            empty["remainingCount"] = 0;
            empty["timedOut"] = false;
            WriteJson(empty);
            return 0;
        }

        List<Process> initial = FindMatchingAppProcesses(rules, baseNames, excludePids);
        if (initial.Count == 0)
        {
            DisposeProcessList(initial);
            Dictionary<string, object> none = new Dictionary<string, object>();
            none["closedCount"] = 0;
            none["forcedCount"] = 0;
            none["remainingCount"] = 0;
            none["timedOut"] = false;
            WriteJson(none);
            return 0;
        }

        for (int i = 0; i < initial.Count; i++)
        {
            try { initial[i].CloseMainWindow(); } catch { }
        }
        int initialCount = initial.Count;
        DisposeProcessList(initial);

        Stopwatch sw = Stopwatch.StartNew();
        List<Process> lingering = FindMatchingAppProcesses(rules, baseNames, excludePids);
        while (lingering.Count > 0 && sw.ElapsedMilliseconds < graceMs)
        {
            DisposeProcessList(lingering);
            Thread.Sleep(120);
            lingering = FindMatchingAppProcesses(rules, baseNames, excludePids);
        }

        int closedCount = Math.Max(0, initialCount - lingering.Count);
        int forcedCount = 0;
        if (lingering.Count > 0)
        {
            List<string> tkArgs = new List<string>();
            tkArgs.Add("/F");
            tkArgs.Add("/T");
            for (int i = 0; i < lingering.Count; i++)
            {
                try
                {
                    tkArgs.Add("/PID");
                    tkArgs.Add(Convert.ToString(lingering[i].Id));
                }
                catch { }
            }
            DisposeProcessList(lingering);
            try
            {
                ProcessStartInfo tkPsi = new ProcessStartInfo("taskkill.exe", JoinWin32Args(tkArgs));
                tkPsi.UseShellExecute = false;
                tkPsi.CreateNoWindow = true;
                using (Process tk = Process.Start(tkPsi))
                {
                    if (tk != null) tk.WaitForExit(3000);
                }
            }
            catch { }
            forcedCount = initialCount - closedCount;
            if (settleMs > 0) Thread.Sleep(settleMs);
        }
        else
        {
            DisposeProcessList(lingering);
            if (closedCount > 0 && settleMs > 0) Thread.Sleep(settleMs);
        }

        List<Process> finalProcs = FindMatchingAppProcesses(rules, baseNames, excludePids);
        int remainingCount = finalProcs.Count;
        DisposeProcessList(finalProcs);

        Dictionary<string, object> result = new Dictionary<string, object>();
        result["closedCount"] = closedCount;
        result["forcedCount"] = forcedCount;
        result["remainingCount"] = remainingCount;
        result["timedOut"] = false;
        WriteJson(result);
        return 0;
    }

    private static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string subcommand = args.Length > 0 ? args[0] : "";
        switch (subcommand)
        {
            case "wincred":
                return RunWinCred();
            case "proc-ticks":
                return RunProcTicks(args);
            case "ctrl-break":
                return RunCtrlBreak(args);
            case "close-app":
                return RunCloseApp();
            case "probe-app":
                return RunProbeApp();
            default:
                return 1;
        }
    }
}
