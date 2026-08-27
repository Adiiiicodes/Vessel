#!/bin/sh
# Package-manager shim: make `npm install` work in a workspace whose
# node_modules is a symlink farm over the read-only starter template.
#
# ENFORCED BY THE ENVIRONMENT, NOT BY INSTRUCTIONS — the same reasoning as
# NEXT_DIST_DIR above it in the Dockerfile. The alternative was to document that
# the agent must call a platform API to add a dependency, and an agent that
# decides on its own to run `npm install` would still get EACCES. Putting the
# fix on PATH means every route to an install works, including the ones nobody
# anticipated.
#
# Installed as npm/pnpm/yarn/bun in /opt/vessel-bin, which is FIRST on PATH. The
# real binary is found by searching the rest of PATH, so this never recurses and
# nothing breaks if a tool is absent.
#
# ONLY INSTALL-LIKE COMMANDS PAY. `npm run dev` is the hot path — it runs on
# every boot and every dev-server restart — and materializing on it would put
# 4.3 s and 497 MB on every workspace, which is precisely what the farm exists
# to avoid. So the subcommand is inspected and the de-farm runs only for the
# verbs that write node_modules.

set -u

TOOL=${0##*/}
SHIM_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd -P) || SHIM_DIR=/opt/vessel-bin

find_real() {
  _n=$1
  _old_ifs=$IFS
  IFS=:
  for _d in $PATH; do
    [ -n "$_d" ] || continue
    [ "$_d" = "$SHIM_DIR" ] && continue
    if [ -x "$_d/$_n" ] && [ ! -d "$_d/$_n" ]; then
      IFS=$_old_ifs
      printf '%s\n' "$_d/$_n"
      return 0
    fi
  done
  IFS=$_old_ifs
  return 1
}

# First non-flag argument — the subcommand.
subcmd=""
for a in "$@"; do
  case "$a" in
    -*) continue ;;
    *) subcmd=$a; break ;;
  esac
done

writes_node_modules=0
case "$subcmd" in
  install|i|isntall|add|ci|uninstall|un|unlink|remove|rm|r|update|up|upgrade|dedupe|ddp|prune|rebuild|link|ln|pm)
    writes_node_modules=1 ;;
  "")
    # Bare `yarn` means install. Bare npm/pnpm/bun just print help.
    [ "$TOOL" = "yarn" ] && writes_node_modules=1 ;;
esac

if [ "$writes_node_modules" = "1" ] && [ -x /usr/local/bin/vessel-defarm ]; then
  /usr/local/bin/vessel-defarm || true
fi

REAL=$(find_real "$TOOL") || {
  echo "$TOOL: not found" >&2
  exit 127
}
exec "$REAL" "$@"
