/*
 * sqlcipher-probe — the SQLCipher the app ships (expo-sqlite's vendored
 * amalgamation), as a line-driven child process.
 *
 * node:sqlite is plain SQLite: `PRAGMA key` is a silent no-op there, so a wrong
 * key, a missing key or a plaintext file cannot be told apart from a working
 * one. The keyed-open specs run the REAL LocalDb against this instead, which
 * opens, keys and reads files exactly as the app's SQLCipher does.
 *
 * Built by tests/helpers/sqlcipherProbe.ts with the same defines expo-sqlite
 * builds with (SQLITE_HAS_CODEC, the crypto provider of the host). The same
 * source built against the PLAIN amalgamation (-DPROBE_PLAIN) is what the open
 * time and read measurements compare against.
 *
 * Protocol, one command per line, fields tab-separated, text arguments hex:
 *   open  <id> <path-hex>            -> ok | err <code> <msg-hex>
 *   exec  <id> <sql-hex>             -> [cols <name-hex>...] (row <cell>...)* ok <changes> | err <code> <msg-hex>
 *   close <id>                       -> ok | err ...
 * A cell is `n` (NULL), `i<int>`, `f<double>`, `t<hex>` (text) or `b<hex>` (blob).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sqlite3.h"

/* expo-sqlite vendors its amalgamation with every public symbol prefixed `ex`
 * (so it cannot collide with the platform's own SQLite): name them as it does. */
#define sqlite3_open_v2 exsqlite3_open_v2
#define sqlite3_errmsg exsqlite3_errmsg
#define sqlite3_prepare_v2 exsqlite3_prepare_v2
#define sqlite3_column_count exsqlite3_column_count
#define sqlite3_column_name exsqlite3_column_name
#define sqlite3_step exsqlite3_step
#define sqlite3_column_type exsqlite3_column_type
#define sqlite3_column_int64 exsqlite3_column_int64
#define sqlite3_column_double exsqlite3_column_double
#define sqlite3_column_blob exsqlite3_column_blob
#define sqlite3_column_bytes exsqlite3_column_bytes
#define sqlite3_column_text exsqlite3_column_text
#define sqlite3_changes exsqlite3_changes
#define sqlite3_finalize exsqlite3_finalize
#define sqlite3_close exsqlite3_close
#define sqlite3_stmt exsqlite3_stmt

#define MAX_DB 16
static sqlite3 *dbs[MAX_DB];

static void hex_out(const unsigned char *p, int n) {
  static const char *d = "0123456789abcdef";
  for (int i = 0; i < n; i++) { putchar(d[p[i] >> 4]); putchar(d[p[i] & 15]); }
}
static int unhex(const char *s, char **out) {
  size_t n = strlen(s) / 2;
  char *b = malloc(n + 1);
  for (size_t i = 0; i < n; i++) {
    unsigned int v; sscanf(s + 2 * i, "%2x", &v); b[i] = (char)v;
  }
  b[n] = 0; *out = b; return (int)n;
}
static void err(sqlite3 *db, int code) {
  const char *m = db ? sqlite3_errmsg(db) : "error";
  printf("err\t%d\t", code); hex_out((const unsigned char *)m, (int)strlen(m)); putchar('\n');
}

int main(void) {
  char line[1 << 20];
  setvbuf(stdout, NULL, _IOFBF, 1 << 16);
  while (fgets(line, sizeof line, stdin)) {
    line[strcspn(line, "\r\n")] = 0;
    char *cmd = strtok(line, "\t"), *idS = strtok(NULL, "\t"), *arg = strtok(NULL, "\t");
    int id = idS ? atoi(idS) : -1;
    if (!cmd || id < 0 || id >= MAX_DB) { printf("err\t-1\t\n"); fflush(stdout); continue; }
    if (!strcmp(cmd, "open")) {
      char *path; unhex(arg ? arg : "", &path);
      int rc = sqlite3_open_v2(path, &dbs[id], SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
      free(path);
      if (rc != SQLITE_OK) err(dbs[id], rc); else { printf("ok\t0\n"); }
    } else if (!strcmp(cmd, "exec")) {
      char *sql; unhex(arg ? arg : "", &sql);
      const char *tail = sql; int rc = SQLITE_OK; int total = 0;
      sqlite3 *db = dbs[id];
      while (rc == SQLITE_OK && tail && *tail) {
        sqlite3_stmt *st = NULL;
        rc = sqlite3_prepare_v2(db, tail, -1, &st, &tail);
        if (rc != SQLITE_OK) break;
        if (!st) continue;
        int nc = sqlite3_column_count(st);
        if (nc > 0) {
          printf("cols");
          for (int c = 0; c < nc; c++) { putchar('\t'); const char *nm = sqlite3_column_name(st, c); hex_out((const unsigned char *)nm, (int)strlen(nm)); }
          putchar('\n');
        }
        while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
          printf("row");
          for (int c = 0; c < nc; c++) {
            putchar('\t');
            switch (sqlite3_column_type(st, c)) {
              case SQLITE_INTEGER: printf("i%lld", (long long)sqlite3_column_int64(st, c)); break;
              case SQLITE_FLOAT: printf("f%.17g", sqlite3_column_double(st, c)); break;
              case SQLITE_BLOB: putchar('b'); hex_out(sqlite3_column_blob(st, c), sqlite3_column_bytes(st, c)); break;
              case SQLITE_NULL: putchar('n'); break;
              default: putchar('t'); hex_out(sqlite3_column_text(st, c), sqlite3_column_bytes(st, c));
            }
          }
          putchar('\n');
        }
        if (rc == SQLITE_DONE) rc = SQLITE_OK;
        total += sqlite3_changes(db);
        sqlite3_finalize(st);
      }
      if (rc != SQLITE_OK) err(db, rc); else printf("ok\t%d\n", total);
      free(sql);
    } else if (!strcmp(cmd, "close")) {
      int rc = sqlite3_close(dbs[id]); dbs[id] = NULL;
      if (rc != SQLITE_OK) err(NULL, rc); else printf("ok\t0\n");
    } else {
      printf("err\t-1\t\n");
    }
    fflush(stdout);
  }
  return 0;
}
