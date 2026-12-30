#!/bin/bash
set -euo pipefail
C=$(cd "$(dirname "$0")" && pwd)
R=$(dirname "$C")
os="$C/rootfs"
guest=/sandbox
vendor="$C/cli/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl"
repo=${1:?repo}; shift
case "$repo" in
  setup|proof|herdr|rustical|rustfs|mirage|documenso|keras|InvenTree|mcp-context-forge|octo-web) ;;
  *) exit 65;;
esac
root="/bench/repos/$repo"
tree="$C/repos/$repo"
if [ -n "${BENCH_SLOT:-}" ]; then
  [[ "$BENCH_SLOT" =~ ^[0-5]$ ]] || exit 66
  tree="$C/copies/$BENCH_SLOT/$repo"
fi
opt=(--die-with-parent --new-session --unshare-all --share-net --clearenv --cap-drop ALL
  --ro-bind "$os" / --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs /dev/shm
  --ro-bind /etc/resolv.conf /etc/resolv.conf --ro-bind "$R/box-etc/hosts" /etc/hosts
  --ro-bind "$vendor" /opt/codex --ro-bind "$C/node" /opt/node
  --bind "$C/home" "$guest"
  --setenv PATH /opt/codex/bin:/opt/codex/codex-path:/usr/local/bin:/usr/bin:/bin
  --setenv HOME "$guest" --setenv USER bench --setenv LOGNAME bench
  --setenv SHELL /bin/bash --setenv LANG C.UTF-8 --setenv LC_ALL C.UTF-8
  --setenv CODEX_HOME "$guest/.codex" --setenv GIT_OPTIONAL_LOCKS 0
  --setenv GIT_TERMINAL_PROMPT 0
  --ro-bind "$tree" "$root" --chdir "$root")
if [ "${1:-}" = grade ]; then
  shift
  test -f "$C/grade-schema.json"
  # No server, index, profile contents, answer logs or study files in this mount.
  opt+=(--ro-bind "$C/grade-schema.json" /opt/grade-schema.json
    --ro-bind "$C/home/.codex/config.toml" "$guest/.codex/b.config.toml")
else
  opt+=(--setenv AKASHA_STATE_ROOT /bench/state)
  if [ -d "$C/state/$repo" ]; then
    # An inspection rewrites its manifest. Isolate metadata writes in a fresh
    # overlay per session. Keep every completed index and its pointer read-only.
    opt+=(--overlay-src "$C/state/$repo" --tmp-overlay /bench/state)
    for index in "$C/state/$repo"/repos/*/index; do
      test -f "$index/current.json"
      opt+=(--ro-bind "$index" "/bench/state/repos/$(basename "$(dirname "$index")")/index")
    done
  fi
  if [ -d "$C/installed" ]; then opt+=(--ro-bind "$C/installed" /opt/akasha); fi
fi

# One dedicated sign-in, bound only for the signed-in CLI. Other processes
# including preflights and all project scans use no authentication mount.
if [[ "$1" = codex ]]; then
  case " $* " in
    *" exec "*|*" app-server "*|*" login status "*)
      : "${STUDY_CODEX_HOME:?use the approved dedicated login directory}"
      test -f "$STUDY_CODEX_HOME/auth.json"
      test ! -L "$STUDY_CODEX_HOME/auth.json"
      test ! -s "$C/home/.codex/config.toml"
      opt+=(--ro-bind "$STUDY_CODEX_HOME/auth.json" "$guest/.codex/auth.json")
      ;;
  esac
fi
exec bwrap "${opt[@]}" -- "$@"
