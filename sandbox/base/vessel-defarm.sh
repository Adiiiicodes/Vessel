#!/bin/sh
# Turn a symlink-farm node_modules into a real, writable tree.
#
# WHY THIS EXISTS
# ---------------
# A workspace boots fast because its node_modules is a FARM: one symlink per
# top-level package pointing into the starter template's baked node_modules,
# under /opt/resources — root-owned, in a read-only image layer. Building that
# costs about six processes; copying the real 500 MB tree costs minutes.
#
# The farm is also unwritable. `npm install lodash` rewrites the whole tree, and
# its first rename inside a linked package fails:
#
#     npm error code EACCES
#     npm error syscall rename
#     npm error path /app/node_modules/@jridgewell/sourcemap-codec
#
# For a platform whose users add dependencies by asking an agent to add them,
# "you cannot install a package" is not a corner case. So the farm is
# materialized on demand: the first install in a workspace pays ~4.3 s and
# ~497 MB, and a workspace that never installs anything pays neither.
#
# This is invoked by the package-manager shims (see pkg-shim.sh), not by the
# agent. Nothing has to know it exists.
#
# WHAT IT PRESERVES
# -----------------
# A farm is not uniformly symlinks. Delta packages the platform installed are
# REAL copies, `.bin` is a REAL directory mixing template links with copied
# delta shims, and a scope directory (`@babel`) may be either. So the rule is
# not "replace every symlink" — it is:
#
#   template-derived  (resolves under /opt/resources)  → replace with a real copy
#   everything else                                    → carry over as it is
#
# The carry-over uses `cp -aL` as well, because a scope directory can itself
# contain links into the template.
#
# The swap is last, so an interrupted run leaves the working farm untouched
# rather than a half-built tree.

set -u

TEMPLATE_ROOT_PREFIX=/opt/resources
SENTINEL=.vessel-defarmed

log() { echo "[vessel-defarm] $*" >&2; }

# The nearest ancestor holding a node_modules — /app normally, /app/website in a
# dual layout, so a shim invoked from either resolves the right tree.
find_workspace() {
  d=$(pwd -P 2>/dev/null) || return 1
  while [ -n "$d" ] && [ "$d" != "/" ]; do
    [ -e "$d/node_modules" ] && { echo "$d"; return 0; }
    d=$(dirname "$d")
  done
  [ -e /app/node_modules ] && { echo /app; return 0; }
  return 1
}

WS=$(find_workspace) || exit 0
cd "$WS" || exit 0

# Already done. Checked first so the common case — every install after the
# first — costs one stat rather than a walk over ~120 entries.
[ -f "$SENTINEL" ] && exit 0

# `node_modules` is still the bare template symlink (no farm built yet).
if [ -L node_modules ]; then
  T=$(readlink -f node_modules 2>/dev/null) || exit 0
  case "$T" in "$TEMPLATE_ROOT_PREFIX"/*) ;; *) exit 0 ;; esac
else
  [ -d node_modules ] || exit 0
  # Find the template from any farm link. Stops at the first one.
  T=""
  for e in node_modules/*; do
    [ -L "$e" ] || continue
    r=$(readlink -f "$e" 2>/dev/null) || continue
    case "$r" in "$TEMPLATE_ROOT_PREFIX"/*) T=$(dirname "$r"); break ;; esac
  done
  # No link into the template: this is already a real tree.
  [ -n "$T" ] || { : > "$SENTINEL" 2>/dev/null || true; exit 0; }
fi

[ -d "$T" ] || exit 0

START=$(date +%s 2>/dev/null || echo 0)
log "materializing $WS/node_modules from $T"

rm -rf node_modules.real 2>/dev/null || true
mkdir -p node_modules.real || exit 1

# Dereference the whole template into a real tree.
cp -aL "$T"/. node_modules.real/ 2>/dev/null || true

# ...EXCEPT `.bin`, WHICH MUST KEEP ITS RELATIVE SYMLINKS.
#
# Every shim in the template's `.bin` is a RELATIVE link — `next` is
# `../next/dist/bin/next`. Dereferencing one produces a real copy of that script
# at `node_modules/.bin/next`, and the script's own `require('../dist/...')` then
# resolves from `.bin/` instead of `next/dist/bin/`:
#
#     Error: Cannot find module ...
#     requireStack: [ '/app/node_modules/.bin/next' ]
#
# which is a dev server that will not start. Re-copy the directory WITHOUT -L so
# the links survive; they point at packages this tree now really has.
rm -rf node_modules.real/.bin 2>/dev/null || true
mkdir -p node_modules.real/.bin
cp -a "$T"/.bin/. node_modules.real/.bin/ 2>/dev/null || true

# Carry over everything that did NOT come from the template — the delta packages
# the platform installed, and any scope directory holding both sides.
if [ -d node_modules ]; then
  for e in node_modules/* node_modules/.[!.]*; do
    [ -e "$e" ] || continue
    b=${e##*/}
    [ "$b" = ".bin" ] && continue
    if [ -L "$e" ]; then
      r=$(readlink -f "$e" 2>/dev/null) || continue
      case "$r" in "$TEMPLATE_ROOT_PREFIX"/*) continue ;; esac
    fi
    rm -rf "node_modules.real/$b" 2>/dev/null || true
    cp -aL "$e" "node_modules.real/$b" 2>/dev/null || true
  done

  # `.bin` is merged rather than replaced: the template's shims are already real
  # files from the copy above, and only the delta's shims need carrying over.
  if [ -d node_modules/.bin ]; then
    mkdir -p node_modules.real/.bin
    for e in node_modules/.bin/*; do
      [ -e "$e" ] || continue
      b=${e##*/}
      if [ -L "$e" ]; then
        r=$(readlink -f "$e" 2>/dev/null) || continue
        case "$r" in "$TEMPLATE_ROOT_PREFIX"/*) continue ;; esac
      fi
      rm -rf "node_modules.real/.bin/$b" 2>/dev/null || true
      # `cp -a`, not `-L` — see the note above; a delta shim is a relative link too.
      cp -a "$e" "node_modules.real/.bin/$b" 2>/dev/null || true
    done
  fi
fi

# The same gate the farm builder uses: a tree with no dev-server binary is a
# failed copy, and swapping it in would break a preview that currently works.
if [ -e node_modules.real/.bin/next ] || [ -e node_modules.real/.bin/vite ] \
   || [ -e node_modules.real/.bin/expo ] || [ -d node_modules.real/next ] \
   || [ -d node_modules.real/expo ]; then
  rm -rf node_modules.old 2>/dev/null || true
  if [ -L node_modules ]; then rm -f node_modules; else mv node_modules node_modules.old 2>/dev/null || true; fi
  mv node_modules.real node_modules || { log "swap failed"; exit 1; }
  rm -rf node_modules.old 2>/dev/null || true
  : > "$SENTINEL" 2>/dev/null || true
  END=$(date +%s 2>/dev/null || echo 0)
  log "done in $((END - START))s — node_modules is now writable"
else
  rm -rf node_modules.real 2>/dev/null || true
  log "ABORTED: the copy has no dev-server binary; leaving the farm in place"
  exit 1
fi
