'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { id } = require('../../m1/identity.json');
const { encode } = require('../../m3/release/contract.cjs');
const { write } = require('./store.cjs');

const name = 'org.keepassxc.browser_maintenance';
const origin = 'chrome-extension://' + id + '/';
const host = path.resolve(__dirname, '../host.cjs');

// A real .exe on Windows, with explicit binary pipes. Do not send the
// browser's command line to cmd.exe or interpolate paths in a batch file.
function windows(root, target) {
    const compiler = ['Framework64', 'Framework'].map(arch => path.join(process.env.SystemRoot,
        'Microsoft.NET', arch, 'v4.0.30319', 'csc.exe')).find(file => fs.existsSync(file));
    if (!compiler) throw Error('compiler');
    require('./windows.cjs').build(root, compiler);
    const source = path.join(root, 'launcher.cs');
    const args = JSON.stringify('"' + host + '" "' + root + '" ' + origin);
    const lines = [
        'using System;',
        'using System.IO;',
        'using System.Diagnostics;',
        'class Host {',
        '  static byte[] Read(Stream source, int n) {',
        '    byte[] bytes = new byte[n];',
        '    for (int offset = 0; offset < n;) {',
        '      int size = source.Read(bytes, offset, n - offset);',
        '      if (size <= 0) throw new EndOfStreamException();',
        '      offset += size;',
        '    }',
        '    return bytes;',
        '  }',
        '  static void Frame(Stream source, Stream destination, int max) {',
        '    byte[] header = Read(source, 4);',
        '    int length = BitConverter.ToInt32(header, 0);',
        '    if (length < 1 || length > max) throw new InvalidDataException();',
        '    byte[] data = Read(source, length);',
        '    destination.Write(header, 0, 4);',
        '    destination.Write(data, 0, data.Length);',
        '    destination.Flush();',
        '  }',
        '  static int Main(string[] a) {',
        '    if (a.Length < 1 || a.Length > 2 || a[0] != "' + origin + '") return 1;',
        '    string args = ' + args + ';',
        '    if (a.Length == 2) {',
        '      if (!System.Text.RegularExpressions.Regex.IsMatch(a[1], @"^--parent-window=[0-9]+$")) return 1;',
        '      args += " " + a[1];',
        '    }',
        '    var info = new ProcessStartInfo(' + JSON.stringify(process.execPath) + ', args);',
        '    info.UseShellExecute = false;',
        '    info.CreateNoWindow = true;',
        '    info.RedirectStandardInput = true;',
        '    info.RedirectStandardOutput = true;',
        '    info.RedirectStandardError = true;',
        '    int stage = 10;',
        '    try {',
        '      using (var p = Process.Start(info)) {',
        '        p.BeginErrorReadLine();',
        '        stage = 11;',
        '        Stream destination = p.StandardInput.BaseStream;',
        '        Frame(Console.OpenStandardInput(), destination, 1024);',
        '        destination.Close();',
        '        stage = 12;',
        '        Frame(p.StandardOutput.BaseStream, Console.OpenStandardOutput(), 65536);',
        '        stage = 13;',
        '        return p.WaitForExit(10000) ? p.ExitCode : stage;',
        '      }',
        '    } catch { return stage; }',
        '  }',
        '}'
    ];
    write(source, '\uFEFF' + lines.join('\r\n'));
    try {
        execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + target, source],
            { cwd: root, windowsHide: true, timeout: 30000, stdio: 'ignore' });
    } finally {
        fs.unlinkSync(source);
    }
}

function generate(root) {
    const win = process.platform === 'win32';
    const file = path.join(root, win ? 'maintenance.exe' : 'maintenance');
    const manifest = path.join(root, name + '.json');
    if (process.platform === 'darwin') require('./activity.cjs').prepareMac(root);
    if (win) windows(root, file);
    else {
        const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
        write(file, '#!/bin/sh\nexec ' + [process.execPath, host, root].map(quote).join(' ') + ' "$@"\n', 0o700);
    }
    write(manifest, encode({ name, description: 'KeePassXC-Browser M4 maintenance', path: file,
        type: 'stdio', allowed_origins: [origin] }));
    return manifest;
}

module.exports = { generate };
