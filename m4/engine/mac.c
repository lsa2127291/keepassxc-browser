// Read-only, unprivileged macOS process snapshot. Do not flatten argv to
// text: a filename, URL or literal " --" in a path cannot be split safely.
// Only process identities and allowlisted switches leave the native helper.
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

static int browser(const char *name) {
    const char *const names[] = {
        "Google Chrome", "Google Chrome for Testing", "Google Chrome Beta",
        "Google Chrome Canary", "Google Chrome Dev", "Chromium", "chrome",
        "chrome-headless-shell", "headless_shell", NULL
    };
    for (size_t i = 0; names[i]; ++i) {
        if (strcmp(name, names[i]) == 0) return 1;
    }
    return 0;
}

static int option(char *arg) {
    // Chromium trims ASCII whitespace on POSIX. Only "--" terminates
    // argv switches here; --single-argument is specific to Windows.
    const char *space = " \t\n\v\f\r";
    arg += strspn(arg, space);
    size_t size = strlen(arg);
    while (size && strchr(space, arg[size - 1])) arg[--size] = 0;
    if (strcmp(arg, "--") == 0) return 0;
    if (*arg != '-') return 1;
    arg += arg[1] == '-' ? 2 : 1;
    const char *eq = strchr(arg, '=');
    size_t length = eq ? (size_t)(eq - arg) : strlen(arg);
    const char *const names[] = {
        "type", "user-data-dir", "profile-directory", "load-extension",
        "disable-extensions-except", "disable-extensions", NULL
    };
    for (size_t i = 0; names[i]; ++i) {
        if (length != strlen(names[i]) || strncmp(arg, names[i], length)) continue;
        if (strpbrk(arg, "\t\n\r") || strstr(arg, "://")) {
            // An unrepresentable relevant argument vetoes publication.
            printf("\t!");
        } else if (i == 0 && eq && eq[1]) {
            printf("\t--type=child");
        } else {
            printf("\t--%s", arg);
        }
        break;
    }
    return 1;
}

static int flags(pid_t pid, char *buffer, size_t size) {
    int mib[] = { CTL_KERN, KERN_PROCARGS2, pid };
    if (sysctl(mib, 3, buffer, &size, NULL, 0) || size < sizeof(int)) return 0;
    int count;
    memcpy(&count, buffer, sizeof(count));
    if (count < 1 || (size_t)count > size) return 0;
    char *end = buffer + size;
    char *arg = memchr(buffer + sizeof(count), 0, size - sizeof(count));
    if (!arg) return 0;
    while (arg < end && !*arg) ++arg;
    // Stop after argc. Never inspect the environment following argv.
    for (int i = 0; i < count; ++i) {
        char *last = memchr(arg, 0, (size_t)(end - arg));
        if (!last) return 0;
        if (i && !option(arg)) break;
        arg = last + 1;
    }
    return 1;
}

int main(int argc, char **argv) {
    (void)argv;
    if (argc != 1) return 1;
    int list[] = { CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)getuid() };
    size_t size = 0;
    if (sysctl(list, 4, NULL, &size, NULL, 0) || !size || size > 64 * 1024 * 1024) return 2;
    size += 64 * sizeof(struct kinfo_proc);
    struct kinfo_proc *rows = malloc(size);
    if (!rows || sysctl(list, 4, rows, &size, NULL, 0) || size % sizeof(*rows)) return 3;
    int query[] = { CTL_KERN, KERN_ARGMAX };
    int max;
    size_t len = sizeof(max);
    if (sysctl(query, 2, &max, &len, NULL, 0) || max <= 0 || max > 16 * 1024 * 1024) return 4;
    char *buffer = malloc((size_t)max);
    if (!buffer) return 5;
    puts("M4-ARGV-2");
    for (size_t i = 0; i < size / sizeof(*rows); ++i) {
        const struct extern_proc *p = &rows[i].kp_proc;
        printf("%d %d %lld.%06d", p->p_pid, rows[i].kp_eproc.e_ppid,
               (long long)p->p_starttime.tv_sec, (int)p->p_starttime.tv_usec);
        // p_comm can be truncated. Use the actual executable basename for
        // Chrome variants and exclude helpers before requesting any argv.
        if (p->p_stat != SZOMB && (strncmp(p->p_comm, "Google Chrome", 13) == 0 ||
            strncmp(p->p_comm, "chrome", 6) == 0 || browser(p->p_comm))) {
            char path[PROC_PIDPATHINFO_MAXSIZE];
            if (proc_pidpath(p->p_pid, path, sizeof(path)) <= 0) {
                if (errno != ESRCH) return 6;
            } else {
                const char *name = strrchr(path, '/');
                if (name && browser(name + 1)) {
                    printf("\t%s", name + 1);
                    if (!flags(p->p_pid, buffer, (size_t)max)) return 7;
                }
            }
        }
        putchar('\n');
    }
    free(buffer);
    free(rows);
    return ferror(stdout) ? 8 : 0;
}
