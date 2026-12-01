// mosbius-procguard: which processes did one agent's sandbox start, however they detached themselves?
//
//   mosbius-procguard <allow-marker> <deny-marker> <since-epoch-seconds>
//
// Prints one process id per line. A process matches only when all of these hold:
//   - it belongs to this user and started no earlier than <since>;
//   - it is confined by a sandbox that MAY write <allow-marker> and MAY NOT write <deny-marker>. Only that agent's
//     sandbox is given both rules (a sandbox broad enough to write the first may also write the second);
//   - it is not one of Apple's own services.
// It only reports. The app decides what to signal.
//
// A process can leave its terminal, its parent and its session, and clear its environment; it cannot leave its sandbox.
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

// libsystem_sandbox: the check the system's own tools use. 0 = allowed, 1 = denied; with no operation, 1 = sandboxed.
extern int sandbox_check(pid_t pid, const char *operation, int type, ...);
extern const int SANDBOX_CHECK_NO_REPORT;
#define FILTER_NONE 0
#define FILTER_PATH 1

static int is_apple_service(pid_t pid) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(pid, path, sizeof path) <= 0) return 0;
  static const char *prefixes[] = { "/System/", "/usr/libexec/", "/usr/sbin/", "/Library/Apple/" };
  for (size_t i = 0; i < sizeof prefixes / sizeof prefixes[0]; i++) {
    if (strncmp(path, prefixes[i], strlen(prefixes[i])) == 0) return 1;
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 4) { fprintf(stderr, "usage: mosbius-procguard <allow-marker> <deny-marker> <since-epoch-seconds>\n"); return 2; }
  const char *allow = argv[1], *deny = argv[2];
  const long long since = atoll(argv[3]);
  if (since <= 0 || allow[0] != '/' || deny[0] != '/') { fprintf(stderr, "mosbius-procguard: bad arguments\n"); return 2; }
  static pid_t pids[65536];
  const int n = proc_listallpids(pids, sizeof pids);
  if (n <= 0) { perror("proc_listallpids"); return 1; }
  const uid_t me = getuid();
  for (int i = 0; i < n; i++) {
    const pid_t p = pids[i];
    if (p <= 1 || p == getpid()) continue;
    struct proc_bsdinfo info;
    if (proc_pidinfo(p, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) continue;
    if (info.pbi_uid != me || (long long)info.pbi_start_tvsec < since) continue;
    if (sandbox_check(p, NULL, FILTER_NONE) != 1) continue;
    if (sandbox_check(p, "file-write-data", FILTER_PATH | SANDBOX_CHECK_NO_REPORT, allow) != 0) continue;
    if (sandbox_check(p, "file-write-data", FILTER_PATH | SANDBOX_CHECK_NO_REPORT, deny) != 1) continue;
    if (is_apple_service(p)) continue;
    printf("%d\n", p);
  }
  return 0;
}
