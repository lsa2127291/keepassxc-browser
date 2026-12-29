'use strict';

// Compile once at device initialization with the same .NET Framework tool
// used for the Native Messaging launcher. Only this process sees WMI command
// lines. Node receives neither positional arguments nor unrelated switches.
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { write } = require('./store.cjs');

const source = String.raw`
using System;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;

class Observer {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern IntPtr CommandLineToArgvW(string command, out int count);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    static extern IntPtr LocalFree(IntPtr memory);

    // CommandLineToArgvW also parses unterminated quotes. Refuse the
    // resulting ambiguous ownership instead of guessing a path boundary.
    static bool Balanced(string command) {
        int slashes = 0;
        bool quoted = false;
        foreach (char c in command) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"' && slashes % 2 == 0) quoted = !quoted;
            slashes = 0;
        }
        return !quoted;
    }

    static void Flags(string command) {
        if (String.IsNullOrWhiteSpace(command) || !Balanced(command)) {
            Console.Write("\t!");
            return;
        }
        int count;
        IntPtr vector = CommandLineToArgvW(command.TrimStart(), out count);
        if (vector == IntPtr.Zero) throw new InvalidOperationException();
        try {
            for (int i = 1; i < count; i++) {
                string argument = Marshal.PtrToStringUni(Marshal.ReadIntPtr(vector, i * IntPtr.Size)).Trim();
                if (argument == "--") break;
                if (argument.Length < 2 || (argument[0] != '-' && argument[0] != '/')) continue;
                string body = argument.Substring(argument.StartsWith("--", StringComparison.Ordinal) ? 2 : 1);
                int eq = body.IndexOf('=');
                string key = (eq < 0 ? body : body.Substring(0, eq)).ToLowerInvariant();
                if (key == "single-argument") break;
                if (key != "type" && key != "user-data-dir" && key != "profile-directory" &&
                    key != "load-extension" && key != "disable-extensions-except" && key != "disable-extensions") continue;
                string value = eq < 0 ? "" : body.Substring(eq + 1);
                if (value.IndexOfAny(new char[] { '\t', '\r', '\n', '"' }) >= 0 || value.Contains("://")) {
                    Console.Write("\t!");
                    continue;
                }
                if (key == "type" && value.Length != 0) value = "child";
                Console.Write("\t--" + key + (eq < 0 ? "" : "=" + value));
            }
        } finally {
            LocalFree(vector);
        }
    }

    static int Main(string[] args) {
        if (args.Length != 0) return 1;
        try {
            Console.OutputEncoding = new UTF8Encoding(false, true);
            Console.WriteLine("M4-ARGV-2");
            // Keep the parent chain intact, including cmd.exe and the host
            // wrapper. Request command lines only for Chrome executables.
            using (var query = new ManagementObjectSearcher(
                "SELECT ProcessId,ParentProcessId FROM Win32_Process"))
            using (var rows = query.Get()) {
                foreach (ManagementObject row in rows) using (row) {
                    Console.WriteLine("{0} {1} 0.0", row["ProcessId"], row["ParentProcessId"]);
                }
            }
            using (var query = new ManagementObjectSearcher(
                "SELECT ProcessId,ParentProcessId,CreationDate,Name,CommandLine FROM Win32_Process " +
                "WHERE Name='chrome.exe' OR Name='chromium.exe' OR Name='chrome-headless-shell.exe'"))
            using (var rows = query.Get()) {
                foreach (ManagementObject row in rows) using (row) {
                    string birth = (string)row["CreationDate"];
                    if (String.IsNullOrEmpty(birth)) return 2;
                    Console.Write("{0} {1} {2}.0\t{3}", row["ProcessId"], row["ParentProcessId"],
                        ManagementDateTimeConverter.ToDateTime(birth).ToUniversalTime().Ticks, row["Name"]);
                    Flags((string)row["CommandLine"]);
                    Console.WriteLine();
                }
            }
            return 0;
        } catch {
            return 3;
        }
    }
}
`;

function build(root, compiler) {
    const file = path.join(root, 'win-observe.cs');
    const binary = path.join(root, 'win-observe.exe');
    write(file, '\uFEFF' + source);
    try {
        execFileSync(compiler, ['/nologo', '/target:exe', '/reference:System.Management.dll', '/out:' + binary, file],
            { cwd: root, windowsHide: true, timeout: 30000, stdio: 'ignore' });
    } finally {
        fs.unlinkSync(file);
    }
}

module.exports = { build };
