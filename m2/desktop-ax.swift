// Compiled in the isolated run directory by desktop.cjs. No global input,
// screenshots, clipboard, AX trust prompts, application launches or force quit.
import Darwin
import Foundation

// QLocalServer can bind to a temporary filename and rename the socket.
// Validate the kernel peer of the published inode once. Send no bytes,
// accept no input from the listener and never follow a substituted symlink.
func peerMatches(_ path: String, pid: pid_t, device: String, inode: String) -> Bool {
    func current() -> Bool {
        var info = stat()
        return lstat(path, &info) == 0 && info.st_uid == geteuid() &&
            (info.st_mode & S_IFMT) == S_IFSOCK && info.st_nlink == 1 &&
            String(info.st_dev) == device && String(info.st_ino) == inode
    }
    let bytes = path.utf8CString
    var address = sockaddr_un()
    let capacity = MemoryLayout.size(ofValue: address.sun_path)
    guard pid > 1, !path.utf8.contains(0), bytes.count <= capacity, current() else { return false }
    address.sun_family = sa_family_t(AF_UNIX)
    let length = MemoryLayout<sockaddr_un>.size - capacity + bytes.count
    address.sun_len = UInt8(length)
    withUnsafeMutableBytes(of: &address.sun_path) { buffer in
        buffer.copyBytes(from: bytes.map { UInt8(bitPattern: $0) })
    }
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { Darwin.close(fd) }
    let connected = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(fd, $0, socklen_t(length))
        }
    }
    var peer = pid_t(0)
    var size = socklen_t(MemoryLayout.size(ofValue: peer))
    var uid = uid_t.max, gid = gid_t.max
    return connected == 0 &&
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &size) == 0 &&
        size == MemoryLayout<pid_t>.size && peer == pid &&
        getpeereid(fd, &uid, &gid) == 0 && uid == geteuid() && current()
}

import AppKit
import ApplicationServices
import IOKit

func reject(_ code: Int32 = 2) -> Never { exit(code) }

// WindowServer omits its lock properties in an unlocked session. An absent
// dictionary, an incomplete login or a different/ambiguous console owner
// must never be interpreted as an unlocked desktop. Check the caller's
// Quartz session and the current console record independently.
func classifySession(_ current: [String: Any]?, users: [[String: Any]]?, uid: uid_t) -> Int32 {
    func flag(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
    func mine(_ record: [String: Any]) -> Bool {
        guard let user = record[kCGSessionUserIDKey] as? NSNumber,
              CFGetTypeID(user) == CFNumberGetTypeID() else { return false }
        return user.doubleValue == Double(uid)
    }
    func locked(_ record: [String: Any]) -> Bool {
        flag(record["CGSSessionScreenIsLocked"]) == true
    }
    guard uid != 0, let current = current, mine(current) else { return 39 }
    if locked(current) { return 38 }
    guard let users = users else { return 39 }
    let console = users.filter { flag($0[kCGSessionOnConsoleKey]) == true }
    guard console.count == 1, let active = console.first, mine(active) else { return 39 }
    if locked(active) { return 38 }
    let sessionKey = "CGSSessionUniqueSessionUUID"
    if let currentID = current[sessionKey], let activeID = active[sessionKey] {
        guard let a = currentID as? String, let b = activeID as? String,
              let id = UUID(uuidString: a), id == UUID(uuidString: b) else { return 39 }
    }
    for record in [current, active] {
        guard flag(record[kCGSessionOnConsoleKey]) == true, flag(record[kCGSessionLoginDoneKey]) == true,
              record["CGSSessionScreenLockedTime"] == nil,
              record["CGSSessionScreenIsLocked"] == nil || flag(record["CGSSessionScreenIsLocked"]) == false
        else { return 39 }
    }
    return 0
}

// Only call this for the direct ChildProcess whose exit event the parent
// has already observed. A live, zombie or reused PID blocks disposal.
func pidIsGone(_ pid: pid_t) -> Bool {
    guard pid > 1 else { return false }
    var process = kinfo_proc()
    var size = MemoryLayout.size(ofValue: process)
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    let result = sysctl(&mib, 4, &process, &size, nil, 0)
    return (result == 0 && size == 0) || (result == -1 && errno == ESRCH)
}

func sessionStatus() -> Int32 {
    let current = CGSessionCopyCurrentDictionary() as? [String: Any]
    let root = IORegistryGetRootEntry(mach_port_t(0))
    guard root != IO_OBJECT_NULL else { return 39 }
    defer { IOObjectRelease(root) }
    let users = IORegistryEntryCreateCFProperty(root, "IOConsoleUsers" as CFString, kCFAllocatorDefault, 0)?
        .takeRetainedValue() as? [[String: Any]]
    return classifySession(current, users: users, uid: geteuid())
}

func requireSession() {
    let status = sessionStatus()
    if status != 0 { reject(status) }
}

// Darwin exposes libproc in libSystem, but older Swift SDKs omit the
// declaration from the importer. Match <libproc.h> exactly.
@_silgen_name("proc_pidpath")
func processPath(_ pid: pid_t, _ bytes: UnsafeMutableRawPointer, _ count: UInt32) -> Int32

// Foundation can shorten /private/tmp to /tmp in resolvingSymlinksInPath.
// Compare raw kernel file identities. lstat rejects a substituted symlink.
func fileID(_ path: String, _ type: mode_t, userOwned: Bool = true) -> stat? {
    var info = stat()
    guard path.hasPrefix("/"), !path.utf8.contains(0), lstat(path, &info) == 0,
          (info.st_mode & S_IFMT) == type, !userOwned || info.st_uid == geteuid() else { return nil }
    return info
}
func identical(_ lhs: String, _ rhs: String, _ type: mode_t, userOwned: Bool = true) -> Bool {
    guard let a = fileID(lhs, type, userOwned: userOwned),
          let b = fileID(rhs, type, userOwned: userOwned) else { return false }
    return a.st_dev == b.st_dev && a.st_ino == b.st_ino
}
func temporaryRoot(_ path: String) -> Bool {
    guard path == "/private/tmp" || path == "/tmp", let resolved = realpath(path, nil) else { return false }
    defer { free(resolved) }
    return identical(String(cString: resolved), "/private/tmp", S_IFDIR, userOwned: false)
}
func smallFile(_ path: String) -> String? {
    guard let info = fileID(path, S_IFREG), info.st_nlink == 1,
          info.st_size > 0, info.st_size <= 4096 else { return nil }
    let fd = Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var actual = stat()
    guard fstat(fd, &actual) == 0, info.st_ino == actual.st_ino, info.st_dev == actual.st_dev else { return nil }
    var content = [UInt8](repeating: 0, count: Int(info.st_size))
    guard Darwin.read(fd, &content, content.count) == content.count else { return nil }
    return String(decoding: content, as: UTF8.self)
}

let args = CommandLine.arguments
guard args.count >= 2, geteuid() != 0, getuid() == geteuid() else { reject() }
let command = args[1]
if args.count == 2, command == "session" { exit(sessionStatus()) }
if args.count == 2, command == "preflight" {
    requireSession()
    exit(AXIsProcessTrusted() ? 0 : 3)
}
guard args.count == 4, let pid = pid_t(args[2]), pid > 1 else { reject() }

if command == "gone" { exit(pidIsGone(pid) ? 0 : 40) }

let executable = "/Applications/KeePassXC.app/Contents/MacOS/KeePassXC"
let directory = (args[3] as NSString).deletingLastPathComponent
let parentPID = getppid()

// Node verifies the complete argv, process handle, pinned lock, reserved
// directory and helper inodes before every invocation. Independently check
// kernel identity here, without invoking ps or relying on LaunchServices.
func verifyChild() {
    guard parentPID > 1, getppid() == parentPID else { reject(20) }
    var process = kinfo_proc()
    var size = MemoryLayout.size(ofValue: process)
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, 4, &process, &size, nil, 0) == 0, size == MemoryLayout<kinfo_proc>.size else { reject(21) }
    guard process.kp_proc.p_pid == pid, process.kp_eproc.e_ppid == parentPID,
          process.kp_eproc.e_ucred.cr_uid == geteuid() else { reject(22) }
    var path = [CChar](repeating: 0, count: 4096)
    guard processPath(pid, &path, UInt32(path.count)) > 0 else { reject(23) }
    guard identical(String(cString: path), executable, S_IFREG, userOwned: false) else { reject(24) }
    let name = (args[3] as NSString).lastPathComponent
    guard name.hasPrefix("keepassxc-"), name.hasSuffix(".lock"),
          (directory as NSString).lastPathComponent.hasPrefix("kpxc-m2-"),
          temporaryRoot((directory as NSString).deletingLastPathComponent),
          let folder = fileID(directory, S_IFDIR), folder.st_mode & 0o077 == 0 else { reject(25) }
    guard identical(args[0], directory + "/desktop-ax", S_IFREG) else { reject(26) }
    guard let lock = smallFile(args[3]), let recorded = lock.split(whereSeparator: { $0.isNewline }).first,
          String(recorded) == String(pid) else { reject(27) }
}

verifyChild()
if command == "peer" {
    // The operating system determines the only possible endpoint. No
    // caller-supplied socket address and no queries to any GUI application.
    var tmp = [CChar](repeating: 0, count: 1024)
    let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &tmp, tmp.count)
    guard length > 1, length <= tmp.count else { reject(16) }
    let system = (String(cString: tmp) as NSString).appendingPathComponent("kpxc-m2-desktop.active")
    guard fileID(system, S_IFDIR) != nil,
          smallFile(system + "/run") == (directory as NSString).lastPathComponent else { reject(28) }
    let published = (String(cString: tmp) as NSString).appendingPathComponent("org.keepassxc.KeePassXC.BrowserServer")
    guard let device = readLine(), let inode = readLine() else { reject(29) }
    verifyChild()
    guard peerMatches(published, pid: pid, device: device, inode: inode) else { reject(17) }
    exit(0)
}

// A normal, PID-scoped request is also available if the session locks
// during a run. It never confirms a dialog or forces termination.
if command == "quit" {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { reject(30) }
    if let bundle = app.bundleIdentifier, bundle.lowercased() != "org.keepassxc.keepassxc" { reject(31) }
    if let url = app.executableURL, !identical(url.path, executable, S_IFREG, userOwned: false) { reject(32) }
    verifyChild()
    exit(app.terminate() ? 0 : 5)
}
requireSession()
guard AXIsProcessTrusted() else { reject(3) }
let ax = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(ax, 2)

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success else { return nil }
    return result
}
func text(_ element: AXUIElement, _ name: String) -> String {
    (attribute(element, name) as? String ?? "").replacingOccurrences(of: "&", with: "")
}
func children(_ element: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    if depth > 10 { return [] }
    let childNodes = attribute(element, "AXChildren") as? [AXUIElement] ?? []
    return [element] + childNodes.flatMap { children($0, depth: depth + 1) }
}
func title(_ element: AXUIElement) -> String {
    text(element, "AXTitle").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
}

let windows = attribute(ax, "AXWindows") as? [AXUIElement] ?? []
if command == "activate" {
    // One bounded request to bring this specific test child forward,
    // only while waiting for the first window. No system-wide input.
    verifyChild()
    requireSession()
    exit(AXUIElementSetAttributeValue(ax, "AXFrontmost" as CFString, kCFBooleanTrue) == .success ? 0 : 41)
}
if windows.isEmpty { reject(6) }

// Prefer Qt's own Quit action. Never choose an action from an unexpected
// modal, click a save/discard button or issue a global shortcut.
if command == "quit-menu" {
    guard !windows.contains(where: {
        (attribute($0, "AXModal") as? Bool) == true || text($0, "AXSubrole") == "AXDialog" ||
        text($0, "AXRole") == "AXSheet" || !((attribute($0, "AXSheets") as? [AXUIElement]) ?? []).isEmpty
    }) else { reject(42) }
    guard let bar = attribute(ax, "AXMenuBar"), CFGetTypeID(bar) == AXUIElementGetTypeID() else { reject(33) }
    let items = children(bar as! AXUIElement).filter { item in
        text(item, "AXRole") == "AXMenuItem" &&
        ["quit keepassxc", "退出 keepassxc", "退出keepassxc"].contains(title(item)) &&
        text(item, "AXMenuItemCmdChar").lowercased() == "q"
    }
    guard items.count == 1, let quit = items.first else { reject(34) }
    var target: pid_t = 0
    guard AXUIElementGetPid(quit, &target) == .success, target == pid,
          (attribute(quit, "AXEnabled") as? Bool) == true else { reject(35) }
    verifyChild()
    requireSession()
    exit(AXUIElementPerformAction(quit, "AXPress" as CFString) == .success ? 0 : 36)
}

if command == "ready" { exit(0) }
if command == "save-error" {
    // This is a transient MessageWidget, not a permission check. Only
    // report whether the test application actually surfaced a save error.
    let seen = windows.contains { window in
        children(window).contains { node in
            guard text(node, "AXRole") == "AXStaticText" else { return false }
            let message = text(node, "AXTitle") + " " + text(node, "AXValue") + " " + text(node, "AXDescription")
            return message.contains("Writing the database failed") || message.contains("写入数据库失败")
        }
    }
    exit(seen ? 0 : 15)
}

// Match only known dialogs in this PID. No title, label, AX value, PID or
// window tree ever leaves the helper. Never choose an arbitrary first window.
let sheets = windows.flatMap { (attribute($0, "AXSheets") as? [AXUIElement]) ?? [] }
let candidates = (windows + sheets).reduce(into: [AXUIElement]()) { unique, candidate in
    if !unique.contains(where: { CFEqual($0, candidate) }) { unique.append(candidate) }
}
func dialogType(_ item: AXUIElement) -> String? {
    let name = title(item)
    if name.contains("association") || name.contains("关联") { return "pair" }
    if name.hasSuffix("update entry") || name.hasSuffix("更新条目") { return "update" }
    if name.hasSuffix("select database") || name.hasSuffix("选择数据库") { return "picker" }
    if name.hasSuffix("browser access request") || name.hasSuffix("浏览器访问请求") { return "access" }
    // Some Qt versions expose the sheet without its window title.
    // Never fall back to matching a bare Save or Cancel button.
    if text(item, "AXRole") == "AXSheet" || text(item, "AXSubrole") == "AXDialog" {
        let labels = children(item).filter { text($0, "AXRole") == "AXStaticText" }
        for label in labels {
            let phrase = text(label, "AXTitle") + " " + text(label, "AXValue")
            if phrase.contains("Do you want to update the information in 127.0.0.1 - ") { return "update" }
            if phrase.contains("Please select the correct database for saving credentials") { return "picker" }
            if phrase.contains("127.0.0.1") && phrase.contains("is requesting access to the following entries") {
                return "access"
            }
        }
    }
    return nil
}

let actions: [String: (String, [String])] = [
    "pair": ("pair", ["save and allow access", "save and allow", "保存并允许访问", "保存并允许"]),
    "dismiss-pair": ("pair", ["cancel", "取消"]),
    "save-update": ("update", ["save", "保存"]),
    "cancel-update": ("update", ["cancel", "取消"]),
    "cancel-picker": ("picker", ["cancel", "取消"]),
    "deny": ("access", ["deny all", "全部拒绝", "拒绝全部"])
]

let known = candidates.compactMap { dialogType($0) }
if command == "inspect" {
    let flags = ["pair", "update", "picker", "access"].map { type in known.filter { $0 == type }.count }
    print(flags.map { String($0) }.joined(separator: " "))
    exit(0)
}
guard let (type, names) = actions[command], known == [type],
      let dialog = candidates.first(where: { dialogType($0) == type }) else { reject(7) }
let nodes = children(dialog)
let matching = nodes.filter { node in
    guard text(node, "AXRole") == "AXButton" else { return false }
    let label = title(node)
    if command == "pair" { return names.contains { label.hasPrefix($0) } }
    return names.contains(label)
}
guard matching.count == 1, let button = matching.first else { reject(8) }
if command == "pair" {
    let fields = nodes.filter { text($0, "AXRole") == "AXTextField" }
    guard fields.count == 1, let field = fields.first,
          let label = readLine(), label.hasPrefix("M2-"), label.count == 19,
          label.dropFirst(3).allSatisfy({ $0.isHexDigit }) else { reject(9) }
    AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue)
    guard AXUIElementSetAttributeValue(field, "AXValue" as CFString, label as CFString) == .success,
          text(field, "AXValue") == label else { reject(10) }
}
if command == "save-update" {
    // Require the synthetic account and loopback host in the *same* update
    // prompt before affirming an update. No global Return key or click.
    guard let account = readLine(), UUID(uuidString: account) != nil else { reject(11) }
    let labels = nodes.filter { text($0, "AXRole") == "AXStaticText" }
    guard labels.contains(where: { node in
        let line = text(node, "AXValue") + " " + text(node, "AXTitle") + " " + text(node, "AXDescription")
        return line.contains(account) && line.contains("127.0.0.1")
    }) else { reject(12) }
}
verifyChild()
requireSession()
guard dialogType(dialog) == type,
      (attribute(button, "AXEnabled") as? Bool) == true else { reject(13) }
exit(AXUIElementPerformAction(button, "AXPress" as CFString) == .success ? 0 : 14)
