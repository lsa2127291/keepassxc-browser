// Supervise the dedicated test child, its browser proxy and its own dialog.
// No global input, clipboard, profile lookup, process termination or log output.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;
using System.Xml;
using Microsoft.Win32.SafeHandles;

internal static class Desktop {
    static string Env(string name) { return Environment.GetEnvironmentVariable("M5_" + name); }
    static readonly string Root = Path.GetDirectoryName(typeof(Desktop).Assembly.Location);
    static readonly string Pipe = "org.keepassxc.KeePassXC.BrowserServer_" + Environment.UserName;
    static readonly int Controller = Int32.Parse(Env("CONTROL"));
    static string step = "BINDING";
    static void Need(bool ok) { if (!ok) throw new InvalidOperationException(); }
    static bool Same(string x, string y) { return String.Equals(x, y, StringComparison.OrdinalIgnoreCase); }

    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr obj, int type, StringBuilder data, int len, out int actual);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int processId);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int max);
    delegate bool WindowCallback(IntPtr w, IntPtr context);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback cb, IntPtr ctx);
    [DllImport("kernel32.dll")] static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool WaitNamedPipe(string name, uint timeout);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern IntPtr CommandLineToArgvW(string line, out int count);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);

    static void Interactive() {
        step = "INTERACTIVE";
        Need(Process.GetCurrentProcess().SessionId > 0);
        var input = OpenInputDesktop(0, false, 1);
        Need(input != IntPtr.Zero);
        try {
            int n;
            var name = new StringBuilder(256);
            Need(GetUserObjectInformation(input, 2, name, name.Capacity * 2, out n) && Same(name.ToString(), "Default"));
        } finally { CloseDesktop(input); }
    }
    static bool Absent() {
        bool found = WaitNamedPipe(@"\\.\pipe\" + Pipe, 1);
        return !found && Marshal.GetLastWin32Error() == 2;
    }
    static void Idle() {
        step = "IN_USE";
        Need(Process.GetProcessesByName("KeePassXC").Length == 0 &&
            Process.GetProcessesByName("keepassxc-proxy").Length == 0 &&
            Process.GetProcessesByName("keepassxc-cli").Length == 0 && Absent());
    }
    static ManagementObject Row(int id) {
        var row = new ManagementObject("Win32_Process.Handle=\"" + id + "\"");
        row.Get();
        return row;
    }
    static string[] Args(ManagementObject row) {
        int count;
        IntPtr data = CommandLineToArgvW((string)row["CommandLine"], out count);
        Need(data != IntPtr.Zero);
        try {
            return Enumerable.Range(0, count).Select(i =>
                Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, i * IntPtr.Size))).ToArray();
        } finally { LocalFree(data); }
    }
    // Keep the original Process.Start handle open until the GUI exits. A
    // protected KeePassXC can legitimately suppress its WMI image/command.
    // Never reopen that process by PID, change privileges or weaken its ACL.
    static Process app;
    static NamedPipeClientStream witness;
    static int Pid;
    static int browserPid;
    static bool fullWmi;
    static string[] expected;
    [DllImport("kernel32.dll")] static extern uint GetProcessId(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr handle, int flags, StringBuilder name, ref int length);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w, uint message, IntPtr wParam, IntPtr lParam);
    static bool ActiveChild() {
        return app != null && Pid > 0 && app.Id == Pid && GetProcessId(app.Handle) == Pid &&
            WaitForSingleObject(app.Handle, 0) == 0x102;
    }
    static void Owner() {
        step = "CHILD_HANDLE";
        Need(ActiveChild());
        var image = new StringBuilder(32768);
        int size = image.Capacity;
        Need(QueryFullProcessImageName(app.Handle, 0, image, ref size) && Same(image.ToString(), expected[0]));
        step = "OWNER_ENUMERATE";
        var procs = Process.GetProcessesByName("KeePassXC");
        step = procs.Length == 0 ? "OWNER_MISSING" : "OWNER_MULTIPLE";
        if (procs.Length != 1) Report("COUNT " + procs.Length);
        Need(procs.Length == 1);
        step = "OWNER_PID";
        Need(procs[0].Id == Pid);
        step = "OWNER_SESSION";
        Need(procs[0].SessionId == Process.GetCurrentProcess().SessionId);
        step = "OWNER_WMI";
        using (var row = Row(Pid)) {
            step = "OWNER_PARENT";
            Need(Convert.ToInt32(row["ParentProcessId"]) == Process.GetCurrentProcess().Id);
            step = "OWNER_IMAGE";
            string exe = row["ExecutablePath"] as string;
            string line = row["CommandLine"] as string;
            if (!String.IsNullOrEmpty(exe)) Need(Same(exe, expected[0]));
            step = "OWNER_ARGUMENTS";
            if (!String.IsNullOrEmpty(line)) Need(Args(row).SequenceEqual(expected, StringComparer.OrdinalIgnoreCase));
            fullWmi = !String.IsNullOrEmpty(exe) && !String.IsNullOrEmpty(line);
        }
        step = "OWNER_TERMINATED";
        Need(ActiveChild());
        if (witness != null) {
            step = "PIPE_OWNER";
            int owner;
            Need(witness.IsConnected && GetNamedPipeServerProcessId(witness.SafePipeHandle, out owner) && owner == Pid);
        }
    }
    static void PipeOwner() {
        Owner();
        step = "PIPE_OWNER";
        Need(Process.GetProcessesByName("keepassxc-proxy").Length == 0);
        // Called only after Idle() observed an absent endpoint, with one
        // directly spawned KeePassXC and before launching any browser.
        // Do not disconnect an empty client during Qt's asynchronous startup.
        // Keep this single handle until GUI shutdown and revalidate its server
        // at each critical operation. No KeePassXC message is sent or read.
        witness = new NamedPipeClientStream(".", Pipe, PipeDirection.InOut, PipeOptions.None,
            TokenImpersonationLevel.Identification);
        witness.Connect(2500);
        Owner();
    }
    static void Proxy() {
        Owner();
        step = "PROXY_COUNT";
        var proxies = Process.GetProcessesByName("keepassxc-proxy");
        Need(proxies.Length == 1 && proxies[0].SessionId == Process.GetCurrentProcess().SessionId);
        int parent;
        step = "PROXY_IMAGE";
        using (var row = Row(proxies[0].Id)) {
            Need(Same((string)row["ExecutablePath"], Env("PROXY")));
            parent = Convert.ToInt32(row["ParentProcessId"]);
        }
        step = "PROXY_PARENT";
        using (var row = Row(parent)) {
            if (Same((string)row["ExecutablePath"], Path.Combine(Environment.SystemDirectory, "cmd.exe")))
                parent = Convert.ToInt32(row["ParentProcessId"]);
        }
        Need(parent > 0 && parent == browserPid);
        step = "PROXY_BROWSER";
        using (var row = Row(parent)) {
            string[] args = Args(row);
            Need(Same((string)row["ExecutablePath"], Env("CHROME")) &&
                Convert.ToInt32(row["ParentProcessId"]) == Controller && args.Contains("--remote-debugging-pipe") &&
                args.Count(a => a.StartsWith("--user-data-dir=")) == 1 &&
                args.Contains("--user-data-dir=" + Path.Combine(Root, "test profile")));
        }
    }
    static bool OwnWindow(IntPtr window) {
        int id;
        return IsWindowVisible(window) && GetWindowThreadProcessId(window, out id) != 0 && id == Pid;
    }
    static IntPtr Association() {
        var matches = new System.Collections.Generic.List<IntPtr>();
        Need(EnumWindows(delegate(IntPtr w, IntPtr _) {
            if (OwnWindow(w)) {
                var title = new StringBuilder(512);
                GetWindowText(w, title, title.Capacity);
                if (title.ToString().IndexOf("association", StringComparison.OrdinalIgnoreCase) >= 0) matches.Add(w);
            }
            return true;
        }, IntPtr.Zero));
        Need(matches.Count <= 1);
        return matches.SingleOrDefault();
    }
    static void Pair(string label) {
        Need(Regex.IsMatch(label, "^M5-[a-f0-9]{16}$"));
        Proxy();
        step = "ASSOCIATION_WINDOW";
        var until = Stopwatch.StartNew();
        IntPtr window;
        while ((window = Association()) == IntPtr.Zero && until.ElapsedMilliseconds < 12000) Thread.Sleep(125);
        Need(window != IntPtr.Zero && OwnWindow(window));
        step = "ASSOCIATION_CONTROLS";
        var dialog = AutomationElement.FromHandle(window);
        var controls = dialog.FindAll(TreeScope.Descendants, Condition.TrueCondition).Cast<AutomationElement>()
            .Where(e => e.Current.ProcessId == Pid && !e.Current.IsOffscreen).ToList();
        var field = controls.Single(e => e.Current.ControlType == ControlType.Edit && !e.Current.IsPassword);
        var button = controls.Single(e => e.Current.ControlType == ControlType.Button &&
            e.Current.Name.Replace("&", "").StartsWith("Save and Allow", StringComparison.OrdinalIgnoreCase));
        var edit = (ValuePattern)field.GetCurrentPattern(ValuePattern.Pattern);
        var invoke = (InvokePattern)button.GetCurrentPattern(InvokePattern.Pattern);
        Need(!edit.Current.IsReadOnly && field.Current.IsEnabled && OwnWindow(window));
        edit.SetValue(label);
        until.Restart();
        while (!button.Current.IsEnabled && until.ElapsedMilliseconds < 3000) Thread.Sleep(80);
        Interactive();
        Proxy();
        step = "ASSOCIATION_PERMISSION";
        Need(Association() == window && OwnWindow(window) && edit.Current.Value == label && button.Current.IsEnabled);
        invoke.Invoke();
    }

    // Read a local CLI export from stdin, never an XML path. The header
    // carries only the in-memory expected values, never command arguments.
    static string Disk() {
        step = "XML";
        string[] expected = Console.ReadLine().Split('\t');
        Need(expected.Length == 1 || expected.Length == 3);
        var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null, MaxCharactersInDocument = 8388608 };
        var xml = new XmlDocument { XmlResolver = null };
        using (var reader = XmlReader.Create(Console.In, settings)) xml.Load(reader);
        Need(xml.SelectSingleNode("/KeePassFile/Root/Group") != null);
        var rows = xml.SelectNodes("/KeePassFile/Root/Group//Entry");
        if (rows.Count == 0) return "EMPTY";
        if (rows.Count != 1 || expected.Length != 3) return "DIFFERENT";
        var row = rows[0];
        string[] keys = { "UserName", "Password", "URL" };
        for (int i = 0; i < keys.Length; i++) {
            var found = row.SelectNodes("String[Key='" + keys[i] + "']/Value");
            if (found.Count != 1 || found[0].InnerText != expected[i]) return "DIFFERENT";
        }
        var recycle = xml.SelectSingleNode("/KeePassFile/Meta/RecycleBinUUID");
        for (var parent = row.ParentNode; parent != null && parent.Name == "Group"; parent = parent.ParentNode)
            if (recycle != null && parent.SelectSingleNode("UUID").InnerText == recycle.InnerText) return "DIFFERENT";
        var bytes = Convert.FromBase64String(row.SelectSingleNode("UUID").InnerText);
        Need(bytes.Length == 16 && bytes.Any(b => b != 0));
        // The UUID stays on the private parent pipe for exact UI selection.
        return "MATCH " + BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    static void Report(string value) {
        try { Console.WriteLine(value); Console.Out.Flush(); } catch { }
    }
    static bool Finish() {
        if (app == null) return true;
        try {
            // Also unblock --pw-stdin when startup validation failed before
            // the test key was delivered. No key is sent on a failed check.
            try { app.StandardInput.Close(); } catch { }
            bool running = !app.WaitForExit(0);
            if (!running) Report("ALREADY_EXITED");
            if (running) {
                // A normal close remains possible even if protected-process
                // metadata or the proxy check was unavailable. Only the exact
                // child handle, its own visible HWND and WM_CLOSE are used.
                Need(ActiveChild());
                var dialog = Association();
                if (dialog != IntPtr.Zero) {
                    Need(OwnWindow(dialog) && ActiveChild() &&
                        PostMessage(dialog, 0x10, IntPtr.Zero, IntPtr.Zero));
                    for (int i = 0; i < 40 && OwnWindow(dialog); i++) Thread.Sleep(100);
                    Need(!OwnWindow(dialog));
                }
                var timer = Stopwatch.StartNew();
                IntPtr window = IntPtr.Zero;
                while (timer.ElapsedMilliseconds < 8000 && !app.WaitForExit(150)) {
                    app.Refresh();
                    window = app.MainWindowHandle;
                    if (window != IntPtr.Zero && OwnWindow(window)) break;
                }
                if (!app.WaitForExit(0)) {
                    Need(window != IntPtr.Zero && OwnWindow(window) && ActiveChild());
                    Need(PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero));
                }
            }
            if (!app.WaitForExit(15000)) return false;
            if (app.ExitCode != 0) {
                Report("EXIT " + unchecked((uint)app.ExitCode).ToString("X8"));
                return false;
            }
            return true;
        } catch { return false; }
        finally { app.Dispose(); }
    }
    static int Supervise() {
        bool passed = false;
        FileStream binary = null;
        try {
            step = "SUPERVISOR";
            using (var me = Row(Process.GetCurrentProcess().Id))
                Need(Convert.ToInt32(me["ParentProcessId"]) == Controller);
            string key = Console.ReadLine();
            Need(key != null && Regex.IsMatch(key, "^[a-f0-9]{64}$"));
            expected = new string[] { Path.Combine(Env("BIN"), "KeePassXC.exe"), "--config",
                Path.Combine(Root, "test.ini"), "--localconfig", Path.Combine(Root, "local.ini"),
                "--pw-stdin", Path.Combine(Root, "M5-test.kdbx") };
            foreach (int i in new int[] { 0, 2, 4, 6 }) {
                string file = expected[i];
                Need(File.Exists(file) && !file.Contains("\"") && Path.GetFullPath(file) == file &&
                    (File.GetAttributes(file) & FileAttributes.ReparsePoint) == 0);
            }
            binary = File.Open(expected[0], FileMode.Open, FileAccess.Read, FileShare.Read);
            string arguments = String.Join(" ", expected.Skip(1).Select(x => "\"" + x + "\""));
            var info = new ProcessStartInfo(expected[0], arguments) {
                WorkingDirectory = Root, UseShellExecute = false, RedirectStandardInput = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            foreach (string k in new string[] { "M5_BIN", "M5_CONTROL", "M5_CHROME", "M5_PROXY" })
                info.EnvironmentVariables.Remove(k);
            Interactive();
            Idle();
            step = "START";
            app = Process.Start(info);
            Pid = app.Id;
            app.BeginOutputReadLine();
            app.BeginErrorReadLine();
            Owner();
            app.StandardInput.WriteLine(key);
            app.StandardInput.Close();
            key = null;
            step = "PIPE_OWNER";
            var timer = Stopwatch.StartNew();
            while (Absent() && timer.ElapsedMilliseconds < 22000) {
                Need(ActiveChild());
                Thread.Sleep(100);
            }
            // The older GUI can terminate after publishing its pipe. Apply
            // the same pre-connect dwell on every launch, including restarts.
            Need(!Absent());
            Thread.Sleep(4500);
            Owner();
            step = "PIPE_OWNER";
            Need(!Absent());
            Report("PRE_PIPE_OK");
            PipeOwner();
            Report(fullWmi ? "READY_FULL" : "READY_HANDLE");
            string command;
            while ((command = Console.ReadLine()) != null && command != "close") {
                step = "SUPERVISOR";
                string[] parts = command.Split(' ');
                Need(parts.Length == 2 || (parts.Length == 3 && parts[0] == "pair"));
                browserPid = Int32.Parse(parts[1]);
                Interactive();
                switch (parts[0]) {
                    case "owner": Owner(); break;
                    case "proxy": Proxy(); break;
                    case "pair": Pair(parts[2]); break;
                    case "quiet":
                        Owner();
                        if (Process.GetProcessesByName("keepassxc-proxy").Length > 0) { Report("BUSY"); continue; }
                        break;
                    default: Need(false); break;
                }
                Report("OK");
            }
            passed = command == "close";
        } catch { Report(step); }
        finally {
            bool clean = Finish();
            if (witness != null) witness.Dispose();
            if (binary != null) binary.Dispose();
            Report(clean ? "CLOSED" : "CLOSE_UNCONFIRMED");
            if (!clean) passed = false;
        }
        return passed ? 0 : 1;
    }

    [STAThread]
    static int Main(string[] args) {
        try {
            Console.InputEncoding = new UTF8Encoding(false, true);
            Need(args.Length == 1 && Regex.IsMatch(Path.GetFileName(Root), @"^kpxc-m5-[a-f0-9]{24}-[a-zA-Z0-9]{6}$"));
            if (args[0] == "disk") { Console.WriteLine(Disk()); return 0; }
            Interactive();
            if (args[0] == "supervise") return Supervise();
            Need(args[0] == "idle");
            Idle();
            Console.WriteLine("OK");
            return 0;
        } catch {
            Report(step);
            return 1;
        }
    }
}
