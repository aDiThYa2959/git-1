// The engine starts its notification helper every time the browser opens, and macOS then asks, under
// the helper's name, whether it may send notifications. This stands in front of that helper (see
// scripts/alerts.sh): it does nothing until you've allowed a site to notify you.
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  (void)argc;
  if (!getenv("DRIFT_NOTIFY")) return 0;
  char path[PATH_MAX];
  uint32_t size = sizeof path;
  if (_NSGetExecutablePath(path, &size) != 0 || strlcat(path, " engine", sizeof path) >= sizeof path) return 1;
  execv(path, argv);
  return 1;
}
