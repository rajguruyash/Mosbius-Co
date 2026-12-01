// mosbius-codex-helper: the one program a jailed Codex may start besides itself. Two jobs only.
//
//   mosbius-codex-helper bridge <socket> <token>
//       joins Codex to its command server, which the app started in the command sandbox (stdin and stdout relayed).
//   mosbius-codex-helper -lc "mosbius-hook <token> <event> <socket>"
//       Codex runs the app's hooks as $SHELL -lc "<command>"; with this helper as SHELL, only the app's hook command
//       is understood: the hook's input goes to the app, the app's answer comes back.
//
// A PreToolUse hook that cannot get an answer from the app ends with status 2, which refuses the tool call.
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int dial(const char *path) {
  struct sockaddr_un a;
  memset(&a, 0, sizeof a);
  a.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof a.sun_path) return -1;
  strcpy(a.sun_path, path);
  const int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (connect(fd, (struct sockaddr *)&a, sizeof a) != 0) { close(fd); return -1; }
  return fd;
}

static int put(int fd, const char *b, ssize_t n) {
  while (n > 0) {
    const ssize_t w = write(fd, b, (size_t)n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    b += w;
    n -= w;
  }
  return 0;
}

// Relays stdin to the socket and the socket to stdout until the socket closes. Returns the bytes received, or -1.
static long relay(int sock) {
  struct pollfd p[2] = { { 0, POLLIN, 0 }, { sock, POLLIN, 0 } };
  char b[65536];
  long got = 0;
  for (;;) {
    if (poll(p, 2, -1) < 0) { if (errno == EINTR) continue; return -1; }
    if (p[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      const ssize_t n = read(0, b, sizeof b);
      if (n <= 0) { shutdown(sock, SHUT_WR); p[0].fd = -1; }
      else if (put(sock, b, n)) return -1;
    }
    if (p[1].revents & (POLLIN | POLLHUP | POLLERR)) {
      const ssize_t n = read(sock, b, sizeof b);
      if (n <= 0) return got;
      got += n;
      if (put(1, b, n)) return -1;
    }
  }
}

static void refuse(const char *why) {
  fprintf(stderr, "Mosbius & Co could not check this tool call (%s), so it was not allowed to run.\n", why);
  fflush(stderr);
  _exit(2);
}
static void late(int s) { (void)s; refuse("no answer in time"); }

static int socket_ok(const char *p) {
  const size_t n = strlen(p);
  return p[0] == '/' && n > 5 && strcmp(p + n - 5, ".sock") == 0;
}

static int token_ok(const char *t) {
  const size_t n = strlen(t);
  if (n < 16 || n > 128) return 0;
  for (size_t i = 0; i < n; i++) if (!strchr("0123456789abcdef", t[i])) return 0;
  return 1;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  char head[256];
  if (argc == 4 && strcmp(argv[1], "bridge") == 0 && token_ok(argv[3])) {
    const int s = dial(argv[2]);
    if (s < 0) { fprintf(stderr, "mosbius-codex-helper: the app cannot be reached\n"); return 111; }
    const int n = snprintf(head, sizeof head, "bridge %s\n", argv[3]);
    if (put(s, head, n)) return 111;
    return relay(s) < 0 ? 1 : 0;
  }
  if (argc == 3 && strcmp(argv[1], "-lc") == 0) {
    // the socket comes last, since the app's folders have spaces in their names; it must be the whole rest
    char sock[200], token[129], event[40];
    int used = 0;
    if (sscanf(argv[2], "mosbius-hook %128s %39[A-Za-z] %199[^\n]%n", token, event, sock, &used) != 3 || (size_t)used != strlen(argv[2]) || !token_ok(token) || !socket_ok(sock)) {
      fprintf(stderr, "mosbius-codex-helper: only the app's hooks run through this shell\n");
      return 126;
    }
    const int gate = strcmp(event, "PreToolUse") == 0;
    if (gate) { signal(SIGALRM, late); alarm(20); }
    const int s = dial(sock);
    if (s >= 0) {
      const int n = snprintf(head, sizeof head, "hook %s %s\n", token, event);
      if (!put(s, head, n) && relay(s) > 0) return 0;
    }
    if (gate) refuse(s < 0 ? "no connection to the app" : "no answer");
    return 0;
  }
  fprintf(stderr, "mosbius-codex-helper: refused\n");
  return 126;
}
