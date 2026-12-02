#!/usr/bin/env bash
# Error ratchet for the homelab fork (baseline of upstream 4bfd814 is red; see .gitlab-ci.yml).
#   gate.sh tsc          npx tsc --noEmit --incremental false: at most 3 errors, only in the two allowed files
#   gate.sh lint         npm run lint: at most 8 errors (warnings are printed, not gated)
#   gate.sh selftest     checks the gate itself against fixtures (needs no node_modules)
#   gate.sh selftest-tsc checks the tsc command against a stale incremental cache (needs node_modules)
# GATE_FROM=<file> reads a saved output instead of running the tool; GATE_FROM_STATUS=<n> is the
# exit status the saved run had (default 0). tsc must exit 0 or 2 (2 = type errors, and then at
# least one `file(l,c): error TS` line must be counted); any other status (crash, OOM kill) fails.
set -u

TSC_MAX=3
LINT_MAX_ERRORS=8
TSC_ALLOWED=('src/app/(admin)/domains/DomainDnsDetails.tsx' 'src/lib/mcp/admin-tools.ts')
# tsconfig.json has `incremental: true`. With a tsconfig.tsbuildinfo left by an earlier run, tsc
# --noEmit exits 1 instead of 2 on the same type errors, which the status check below reports as a
# crash. --incremental false never reads or writes the cache, so the status is always a cold run's.
TSC_CMD='npx tsc --noEmit --incremental false'

output() { # $1 = command to run when GATE_FROM is unset
  if [ -n "${GATE_FROM:-}" ]; then cat "$GATE_FROM"; return "${GATE_FROM_STATUS:-0}"; else eval "$1" 2>&1; fi
}

gate_tsc() {
  local out count=0 bad=0 line file ok a status=0
  out=$(output "$TSC_CMD") || status=$?
  while IFS= read -r line; do
    case "$line" in
      *"): error TS"*) ;;
      *) continue ;;
    esac
    count=$((count + 1))
    file=$(printf '%s' "$line" | sed -E 's/\([0-9]+,[0-9]+\): error TS.*$//')
    ok=0
    for a in "${TSC_ALLOWED[@]}"; do [ "$file" = "$a" ] && ok=1; done
    if [ "$ok" = 0 ]; then bad=$((bad + 1)); echo "tsc gate: error outside the allowed files: $line"; fi
  done <<<"$out"
  echo "tsc gate: $count errors (max $TSC_MAX), $bad outside the allowed files"
  if [ "$status" -ne 0 ] && [ "$status" -ne 2 ]; then echo "tsc gate: tsc exited with status $status (expected 0 or 2)"; return 1; fi
  if [ "$status" -eq 2 ] && [ "$count" -eq 0 ]; then echo "tsc gate: tsc exited 2 but no 'file(l,c): error TS' line was counted"; return 1; fi
  [ "$count" -le "$TSC_MAX" ] && [ "$bad" -eq 0 ]
}

gate_lint() {
  local out summary w e
  out=$(output 'npm run lint') || true
  summary=$(printf '%s\n' "$out" | grep -E 'Found [0-9]+ warnings? and [0-9]+ errors?' | tail -1)
  if [ -z "$summary" ]; then echo "lint gate: no 'Found <W> warnings and <E> errors' line in the output"; return 1; fi
  w=$(printf '%s' "$summary" | sed -E 's/.*Found ([0-9]+) warnings? and ([0-9]+) errors?.*/\1/')
  e=$(printf '%s' "$summary" | sed -E 's/.*Found ([0-9]+) warnings? and ([0-9]+) errors?.*/\2/')
  echo "lint gate: $w warnings (not gated), $e errors (max $LINT_MAX_ERRORS)"
  [ "$e" -le "$LINT_MAX_ERRORS" ]
}

selftest() {
  local dir fails=0 base
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' RETURN
  base="$dir/base"
  cat >"$base" <<'EOF'
src/app/(admin)/domains/DomainDnsDetails.tsx(156,123): error TS2345: Argument of type 'x' is not assignable to parameter of type 'y'.
src/lib/mcp/admin-tools.ts(52,50): error TS2345: Argument of type 'x' is not assignable to parameter of type 'y'.
src/lib/mcp/admin-tools.ts(53,49): error TS2345: Argument of type 'x' is not assignable to parameter of type 'y'.
EOF
  { cat "$base"; echo "src/lib/email/send.ts(1,1): error TS2345: extra."; } >"$dir/extra-file"
  { cat "$base"; echo "src/lib/mcp/admin-tools.ts(54,1): error TS2345: extra."; } >"$dir/four-allowed"
  printf 'Found 3126 warnings and 8 errors.\n' >"$dir/lint8"
  printf 'Found 3126 warnings and 9 errors.\n' >"$dir/lint9"
  printf 'nothing to see here\n' >"$dir/lint-none"

  printf 'Killed\n' >"$dir/crash"
  : >"$dir/empty"

  expect() { # name, expected exit (0|1), subcommand, fixture, [tool exit status]
    local rc=0
    GATE_FROM="$4" GATE_FROM_STATUS="${5:-0}" bash "$0" "$3" >/dev/null 2>&1 || rc=$?
    if { [ "$2" = 0 ] && [ "$rc" -eq 0 ]; } || { [ "$2" = 1 ] && [ "$rc" -eq 1 ]; }; then
      echo "ok   $1"
    else
      echo "FAIL $1 (exit $rc, wanted $2)"; fails=$((fails + 1))
    fi
  }
  expect "tsc: the three baseline errors pass (status 2)" 0 tsc "$base" 2
  expect "tsc: three errors with status 0 pass" 0 tsc "$base" 0
  expect "tsc: status 0 with zero errors passes" 0 tsc "$dir/empty" 0
  expect "tsc: status 1 (crash) with no error lines fails" 1 tsc "$dir/crash" 1
  expect "tsc: status 137 (killed) fails" 1 tsc "$dir/crash" 137
  expect "tsc: status 137 fails even with the baseline errors" 1 tsc "$base" 137
  expect "tsc: status 2 with zero error lines fails" 1 tsc "$dir/crash" 2
  expect "tsc: one more error in src/lib/email/send.ts fails" 1 tsc "$dir/extra-file" 2
  expect "tsc: four errors, all in allowed files, fail" 1 tsc "$dir/four-allowed" 2
  expect "lint: 8 errors pass" 0 lint "$dir/lint8"
  expect "lint: 9 errors fail" 1 lint "$dir/lint9"
  expect "lint: missing summary line fails" 1 lint "$dir/lint-none"
  [ "$fails" -eq 0 ]
}

selftest-tsc() { # dir is global: the EXIT trap runs after the function's locals are gone
  local fails=0 rc out before after
  if [ ! -x node_modules/.bin/tsc ]; then echo "selftest-tsc: node_modules/.bin/tsc is missing (run npm ci first)" >&2; return 1; fi
  rm -rf "$PWD"/.gate-selftest.* # left behind by a run that was killed before its trap ran
  dir=$(mktemp -d -p "$PWD" .gate-selftest.XXXXXX) || { echo "selftest-tsc: cannot create the fixture directory in $PWD" >&2; return 1; }
  trap 'rm -rf "$dir"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf '{"compilerOptions":{"noEmit":true,"incremental":true,"strict":true}}\n' >"$dir/tsconfig.json"
  printf 'export const n: number = "x";\n' >"$dir/a.ts"
  check() { # name, 0|1 (1 = failed)
    if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
  }

  (cd "$dir" && npx tsc --noEmit >/dev/null 2>&1) || true
  if [ -f "$dir/tsconfig.tsbuildinfo" ]; then echo "ok   precondition: a plain tsc run leaves tsconfig.tsbuildinfo"
  else echo "FAIL precondition: the fixture left no cache"; fails=$((fails + 1)); fi

  before=$(sha256sum "$dir/tsconfig.tsbuildinfo" 2>/dev/null)
  rc=0; out=$(cd "$dir" && eval "$TSC_CMD" 2>&1) || rc=$?
  after=$(sha256sum "$dir/tsconfig.tsbuildinfo" 2>/dev/null)
  [ "$rc" -eq 2 ] && printf '%s' "$out" | grep -q 'a.ts(1,14): error TS' && [ -n "$before" ] && [ "$before" = "$after" ]
  check "gate command with a stale cache: exit 2, error printed, cache untouched (exit $rc)" $?

  rm -f "$dir/tsconfig.tsbuildinfo"
  rc=0; (cd "$dir" && eval "$TSC_CMD" >/dev/null 2>&1) || rc=$?
  [ "$rc" -eq 2 ] && [ ! -e "$dir/tsconfig.tsbuildinfo" ]
  check "gate command without a cache: exit 2, no cache created (exit $rc)" $?

  (cd "$dir" && npx tsc --noEmit >/dev/null 2>&1) || true
  rc=0; (cd "$dir" && npx tsc --noEmit >/dev/null 2>&1) || rc=$?
  echo "info plain 'npx tsc --noEmit' with a cache exits $rc ($([ "$rc" -eq 1 ] && echo 'the quirk' || echo 'no quirk here'))"
  [ "$fails" -eq 0 ]
}

case "${1:-}" in
  tsc) gate_tsc ;;
  lint) gate_lint ;;
  selftest) selftest ;;
  selftest-tsc) selftest-tsc ;;
  *) echo "usage: $0 tsc|lint|selftest|selftest-tsc" >&2; exit 2 ;;
esac
