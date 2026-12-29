/*
 * Temporary native registrations for an exclusive Windows test account. No parameters can choose a hive, host name,
 * command, extension ID, or manifest location. This process retains ownership
 * while the controller holds stdin. EOF (including a lost controller) releases.
 * Chrome on Windows, including CfT, probes Google\Chrome, 32 then 64.
 */
using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

internal static class Guard {
    const string Parent = @"SOFTWARE\Google\Chrome\NativeMessagingHosts";
    static readonly string[] Names = { "org.keepassxc.registration_m1", "org.keepassxc.browser_maintenance" };
    const string OfficialName = "org.keepassxc.keepassxc_browser";
    const int count = 2;
    static readonly IntPtr CU = new IntPtr(unchecked((int)0x80000001));
    static readonly IntPtr LM = new IntPtr(unchecked((int)0x80000002));
    const int View32 = 0x200, View64 = 0x100, Read = 0x20019, Create = 4, Set = 2, OpenLink = 8;
    static readonly int[] Views = { View32, View64 };
    static readonly string[] Paths = new string[count];
    static readonly long[] Stamps = new long[count];
    static readonly IntPtr[] Held = new IntPtr[count];
    static bool created;
    static string step = "GUARD_UNKNOWN";

    [DllImport("KtmW32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern SafeFileHandle CreateTransaction(IntPtr attrs, IntPtr id, int options, int level, int flags, int timeout, string description);
    [DllImport("KtmW32.dll")]
    static extern bool CommitTransaction(SafeFileHandle tx);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegOpenKeyEx(IntPtr root, string name, int opts, int access, out IntPtr key);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegOpenKeyTransacted(IntPtr root, string name, int opts, int access, out IntPtr key, SafeFileHandle tx, IntPtr parameter);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegCreateKeyTransacted(IntPtr root, string name, int reserved, string cls, int opts, int access, IntPtr attrs, out IntPtr key, out int disposition, SafeFileHandle tx, IntPtr parameter);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegDeleteKeyTransacted(IntPtr root, string name, int view, int reserved, SafeFileHandle tx, IntPtr parameter);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegSetValueEx(IntPtr key, string name, int reserved, int type, byte[] data, int size);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegQueryValueEx(IntPtr key, string name, IntPtr reserved, out int type, [Out] byte[] data, ref int size);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegQueryInfoKey(IntPtr key, IntPtr cls, IntPtr clsSize, IntPtr reserved, out int children, IntPtr maxChild, IntPtr maxClass, out int values, IntPtr maxName, IntPtr maxValue, IntPtr security, out long written);
    [DllImport("advapi32.dll")]
    static extern int RegCloseKey(IntPtr key);

    static void Need(bool ok) { if (!ok) throw new InvalidOperationException(); }
    static void Result(int rc) { Need(rc == 0); }
    static void Say(string token) { try { Console.WriteLine(token); Console.Out.Flush(); } catch { } }
    static SafeFileHandle Transaction() {
        var tx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 15000, null);
        Need(!tx.IsInvalid);
        return tx; // disposing an uncommitted transaction rolls it back
    }
    static long Shape(IntPtr key, int count) {
        int children, values;
        long written;
        Result(RegQueryInfoKey(key, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out children, IntPtr.Zero,
            IntPtr.Zero, out values, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out written));
        Need(children == 0 && values == count);
        return written;
    }
    static byte[] Expected(int i) { return Encoding.Unicode.GetBytes(Paths[i] + "\0"); }
    static long Own(IntPtr key, int i) {
        long written = Shape(key, 1);
        byte[] expected = Expected(i);
        int n = expected.Length, type;
        byte[] actual = new byte[n];
        Result(RegQueryValueEx(key, null, IntPtr.Zero, out type, actual, ref n));
        Need(type == 1 && n == expected.Length);
        for (int j = 0; j < n; j++) Need(actual[j] == expected[j]);
        Need(written == Shape(key, 1) && (Stamps[i] == 0 || written == Stamps[i]));
        return written;
    }
    static void NoLink(IntPtr key) {
        int type, n = 0;
        int rc = RegQueryValueEx(key, "SymbolicLinkValue", IntPtr.Zero, out type, null, ref n);
        Need(rc == 2); // fail closed on an alias or an indeterminate value
    }
    static void Parents() {
        foreach (int view in Views) {
            string path = "";
            foreach (string component in Parent.Split('\\')) {
                path = path == "" ? component : path + "\\" + component;
                IntPtr k;
                int rc = RegOpenKeyEx(CU, path, OpenLink, Read | view, out k);
                if (rc == 2) break;
                Result(rc);
                try { NoLink(k); } finally { RegCloseKey(k); }
            }
        }
    }
    static void Survey(bool installed) {
        // HKCU\Software is shared on Windows 11. Require identical results for
        // both views. HKLM is inspected for conflicts and never opened writable.
        bool conflict = false;
        foreach (IntPtr hive in new IntPtr[] { CU, LM }) foreach (int view in Views) {
            for (int i = 0; i < count; i++) {
                IntPtr k;
                int rc = RegOpenKeyEx(hive, Parent + "\\" + Names[i], OpenLink, Read | view, out k);
                if (rc == 2) { Need(!installed || hive != CU); continue; }
                Result(rc);
                try {
                    if (!installed || hive != CU) { conflict = true; continue; }
                    Own(k, i);
                } finally { RegCloseKey(k); }
            }
        }
        if (conflict) { step = "REG_CONFLICT"; Need(false); }
    }
    static void Policy() {
        string[] targets = {
            "UserDataDir", "DeveloperToolsAvailability", "DeveloperToolsDisabled",
            "ExtensionDeveloperModeSettings", "ExtensionManifestV2Availability",
            "ExtensionInstallBlocklist", "ExtensionInstallBlacklist", "ExtensionInstallForcelist",
            "ExtensionSettings", "NativeMessagingUserLevelHosts", "NativeMessagingBlocklist",
            "NativeMessagingBlacklist", "RemoteDebuggingAllowed", "ExtensionInstallTypeBlocklist",
            "ExtensionInstallTypeAllowlist", "ExtensionAllowedTypes", "BrowserSignin", "ExtensionInstallAllowlist",
            "ExtensionInstallSources", "ExtensionInstallWhitelist", "NativeMessagingAllowlist",
            "IncognitoModeAvailability", "CloudManagementEnrollmentToken", "ExtensionManifestV3Availability",
            "ExtensionUnpublishedAvailability", "DefaultNotificationsSetting", "URLBlocklist", "3rdparty"
        };
        foreach (RegistryHive h in new RegistryHive[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (RegistryView v in new RegistryView[] { RegistryView.Registry32, RegistryView.Registry64 })
        using (var root = RegistryKey.OpenBaseKey(h, v)) {
            foreach (string product in new string[] { @"Google\Chrome", @"Google\ChromeForTesting", @"Google\Chrome for Testing", "Chromium" })
            foreach (string suffix in new string[] { "", @"\Recommended" })
            using (var key = root.OpenSubKey(@"SOFTWARE\Policies\" + product + suffix, false)) {
                if (key == null) continue;
                foreach (string target in targets) {
                    Need(!Array.Exists(key.GetValueNames(), n => String.Equals(n, target, StringComparison.OrdinalIgnoreCase)));
                    Need(!Array.Exists(key.GetSubKeyNames(), n => String.Equals(n, target, StringComparison.OrdinalIgnoreCase)));
                }
            }
        }
    }
    // There is deliberately no write path for the store edition. A browser-
    // only run must never launch an existing native host. In an exclusive
    // session, require the pre-existing manifest to name the independently
    // selected official proxy. Return only an in-memory change detector.
    static string Official() {
        step = "OFFICIAL_REGISTRY";
        string mode = Environment.GetEnvironmentVariable("M5_LAB");
        bool live = mode == "exclusive" || mode == "inspect";
        string expected = Environment.GetEnvironmentVariable("M5_PROXY");
        var rows = new StringBuilder();
        bool found = false;
        foreach (RegistryHive h in new RegistryHive[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (RegistryView v in new RegistryView[] { RegistryView.Registry32, RegistryView.Registry64 })
        using (var root = RegistryKey.OpenBaseKey(h, v))
        using (var key = root.OpenSubKey(Parent + "\\" + OfficialName, false)) {
            if (key == null) continue;
            step = "OFFICIAL_VALUE";
            Need(live && key.GetValueKind("") == RegistryValueKind.String);
            string file = key.GetValue("") as string;
            step = "OFFICIAL_PATH";
            Need(file != null && Regex.IsMatch(file, @"^[a-zA-Z]:[\\/]") &&
                String.Equals(Path.GetFullPath(file), file.Replace('/', '\\'), StringComparison.OrdinalIgnoreCase) &&
                Regex.IsMatch(Path.GetFileName(file), "^" + Regex.Escape(OfficialName) +
                    @"(?:_chrome|_brave)?\.json$", RegexOptions.IgnoreCase));
            step = "OFFICIAL_FILE";
            var meta = new FileInfo(file);
            Need(meta.Exists && meta.Length > 0 && meta.Length <= 65536 &&
                (meta.Attributes & FileAttributes.ReparsePoint) == 0);
            byte[] raw = File.ReadAllBytes(file);
            Need(raw.Length == meta.Length);
            step = "OFFICIAL_JSON";
            var data = new JavaScriptSerializer().DeserializeObject(
                new UTF8Encoding(false, true).GetString(raw).TrimStart('\uFEFF')) as System.Collections.Generic.Dictionary<string, object>;
            Need(data != null && (string)data["name"] == OfficialName && (string)data["type"] == "stdio");
            step = "OFFICIAL_PROXY";
            string exe = data["path"] as string;
            Need(!String.IsNullOrEmpty(exe));
            if (!Path.IsPathRooted(exe)) exe = Path.Combine(meta.DirectoryName, exe);
            Need(Regex.IsMatch(exe, @"^[a-zA-Z]:[\\/]") &&
                String.Equals(Path.GetFullPath(exe), exe.Replace('/', '\\'), StringComparison.OrdinalIgnoreCase));
            Need(String.Equals(Path.GetFullPath(exe), expected, StringComparison.OrdinalIgnoreCase));
            step = "OFFICIAL_ORIGINS";
            object[] origins = data["allowed_origins"] as object[];
            Need(origins != null && Array.IndexOf(origins, "chrome-extension://oboonakemofpalcgghocfoadofidjkkk/") >= 0 &&
                Array.IndexOf(origins, "chrome-extension://ppdnjgmjfblhhifehdghapikbiegcnoc/") < 0);
            rows.Append(h).Append(v).Append(file).Append(Convert.ToBase64String(raw));
            found = true;
        }
        step = "OFFICIAL_PRESENCE";
        Need(found == live);
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(rows.ToString()))).Replace("-", "");
        }
    }
    static void Preflight() {
        step = "REG_PARENT";
        Parents();
        step = "REG_UNKNOWN";
        Survey(false);
        step = "POLICY_REVIEW";
        Policy();
        if (Environment.GetEnvironmentVariable("M5_OFFICIAL") == "1") Official();
    }
    static string VersionOf(FileVersionInfo i) {
        return String.Format("{0}.{1}.{2}.{3}", i.FileMajorPart, i.FileMinorPart, i.FileBuildPart, i.FilePrivatePart);
    }
    static void Inventory() {
        step = "CHROME_BINARY";
        var chrome = FileVersionInfo.GetVersionInfo(Environment.GetEnvironmentVariable("M5_CHROME"));
        Need(chrome.ProductName != null && chrome.ProductName.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0);
        Need(chrome.FileMajorPart >= 124);
        bool cft = chrome.ProductName.IndexOf("for Testing", StringComparison.OrdinalIgnoreCase) >= 0;
        step = "DESKTOP_INVENTORY";
        string bin = Environment.GetEnvironmentVariable("M5_BIN");
        string kpx = "missing";
        if (!String.IsNullOrEmpty(bin) && File.Exists(Path.Combine(bin, "KeePassXC.exe"))) {
            kpx = VersionOf(FileVersionInfo.GetVersionInfo(Path.Combine(bin, "KeePassXC.exe")));
        }
        int busy = 0;
        foreach (string name in new string[] { "KeePassXC", "keepassxc-proxy", "keepassxc-cli" }) {
            foreach (var p in Process.GetProcessesByName(name)) { ++busy; p.Dispose(); }
        }
        Say(String.Format("READY {0} {1} {2} {3}", VersionOf(chrome), cft ? "testing" : "chrome", kpx, busy));
    }
    static void Install() {
        step = "REG_LOCATION";
        var folder = new DirectoryInfo(Path.GetDirectoryName(typeof(Guard).Assembly.Location));
        Need(Regex.IsMatch(folder.Name, @"^kpxc-m5-[a-f0-9]{24}-[A-Za-z0-9]{6}$"));
        Need(String.Equals(folder.Parent.FullName, new DirectoryInfo(Path.GetTempPath()).FullName.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase));
        Paths[0] = Path.Combine(folder.FullName, Names[0] + ".json");
        Paths[1] = Path.Combine(folder.FullName, "device", Names[1] + ".json");
        for (int i = 0; i < count; ++i) {
            Need(File.Exists(Paths[i]) && (File.GetAttributes(Paths[i]) & FileAttributes.ReparsePoint) == 0);
        }
        Preflight();
        step = "REG_BEGIN";
        using (var tx = Transaction()) {
            IntPtr parent;
            // Only the two fixed leaf keys can be created. Do not create or
            // delete any part of an existing browser configuration.
            step = "REG_PARENT";
            Result(RegOpenKeyTransacted(CU, Parent, 0, Read | Create | View32, out parent, tx, IntPtr.Zero));
            try {
                NoLink(parent);
                for (int i = 0; i < count; i++) {
                    step = "REG_CREATE";
                    IntPtr k;
                    int disposition;
                    Result(RegCreateKeyTransacted(parent, Names[i], 0, null, 0, Read | Set | View32,
                        IntPtr.Zero, out k, out disposition, tx, IntPtr.Zero));
                    try {
                        Need(disposition == 1);
                        Shape(k, 0);
                        byte[] value = Expected(i);
                        step = "REG_SET";
                        Result(RegSetValueEx(k, null, 0, 1, value, value.Length));
                        Own(k, i);
                    } finally { RegCloseKey(k); }
                }
            } finally { RegCloseKey(parent); }
            step = "REG_COMMIT";
            Need(CommitTransaction(tx));
            created = true;
        }
        step = "REG_READBACK";
        for (int i = 0; i < count; i++) {
            Result(RegOpenKeyEx(CU, Parent + "\\" + Names[i], OpenLink, Read | View32, out Held[i]));
            Stamps[i] = Own(Held[i], i);
        }
        Survey(true);
    }
    static void RemoveOwn(int i) {
        Need(Held[i] != IntPtr.Zero && Stamps[i] != 0);
        Own(Held[i], i);
        using (var tx = Transaction()) {
            IntPtr key;
            int rc = RegOpenKeyTransacted(CU, Parent + "\\" + Names[i], 0, Read | View32, out key, tx, IntPtr.Zero);
            if (rc == 2) return;
            Result(rc);
            try { Own(key, i); } finally { RegCloseKey(key); }
            Result(RegDeleteKeyTransacted(CU, Parent + "\\" + Names[i], View32, 0, tx, IntPtr.Zero));
            Need(CommitTransaction(tx));
        }
    }
    static bool Release() {
        bool ok = true;
        if (created) {
            for (int i = count - 1; i >= 0; i--) {
                try {
                    Parents();
                    RemoveOwn(i);
                } catch { ok = false; }
                finally { if (Held[i] != IntPtr.Zero) RegCloseKey(Held[i]); }
            }
        }
        try { Survey(false); } catch { ok = false; }
        Say(ok ? "CLEAN" : "REVIEW");
        return ok;
    }
    static int Main(string[] args) {
        bool hold = args.Length == 1 && args[0] == "hold";
        bool passed = false;
        try {
            Need(Environment.Is64BitOperatingSystem && Environment.Is64BitProcess && args.Length == 1);
            if (args[0] == "official") {
                Say(Official());
            } else if (args[0] == "audit") {
                step = "REG_UNKNOWN";
                Survey(false);
                Say("CLEAN");
            } else if (args[0] == "preflight") {
                Preflight();
                Inventory();
            } else if (hold) {
                Need(Environment.GetEnvironmentVariable("M5_LAB") == "exclusive" && Console.ReadLine() == "acquire");
                Install();
                Say("HELD");
                step = "GUARD_INPUT";
                using (var done = new ManualResetEvent(false)) {
                    string command = null;
                    var reader = new Thread(delegate() {
                        try { command = Console.ReadLine(); } catch { }
                        try { done.Set(); } catch { }
                    });
                    reader.IsBackground = true;
                    reader.Start();
                    Need(done.WaitOne(TimeSpan.FromMinutes(30)) && command == "release");
                }
            } else Need(false);
            passed = true;
        } catch { Say(step); }
        finally { if (hold && !Release()) passed = false; }
        return passed ? 0 : 1;
    }
}
