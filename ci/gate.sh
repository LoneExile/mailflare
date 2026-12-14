#!/usr/bin/env bash
# Error ratchet for the homelab fork (baseline of upstream 4bfd814 is red; see .gitlab-ci.yml).
#   gate.sh tsc          npx tsc --noEmit --incremental false: at most 3 errors, only in the two allowed files
#   gate.sh lint         npm run lint: at most 8 errors (warnings are printed, not gated)
#   gate.sh tests        runs every tests/**/*.test.mjs; fails on any failing test that is not in
#                        ci/known-upstream-failures.txt, and on any listed test that now passes or
#                        no longer exists (so the list can only shrink)
#   gate.sh selftest     checks the gate itself against fixtures (needs no node_modules)
#   gate.sh selftest-tsc checks the tsc command against a stale incremental cache (needs node_modules)
#   gate.sh selftest-tests checks the tests command on fixture projects (needs only node)
# GATE_FROM=<file> reads a saved output instead of running the tool; GATE_FROM_STATUS=<n> is the
# exit status the saved run had (default 0). tsc must exit 0 or 2 (2 = type errors, and then at
# least one `file(l,c): error TS` line must be counted); any other status (crash, OOM kill) fails.
set -u

here=$(cd "$(dirname "$0")" && pwd)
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

# Every tests/**/*.test.mjs runs. test-reporter.mjs writes one `<pass|fail|skip>TAB<file>TAB<test name>`
# line per test; the list of tests that fail upstream at the pin (known-upstream-failures.txt, lines of
# `<file>TAB<test name>TAB<pin>`) is then compared with the failing ones: any other failure fails the
# gate, and so does a listed test that now passes (or is skipped) or no longer exists, so the list can
# only shrink. node --test must exit 0 or 1 (any other status is a crash or a kill); 1 needs at least
# one reported failure, and 0 needs none. GATE_TESTS_FROM=<results file> reads saved results instead of
# running the tests (GATE_TESTS_FROM_STATUS=<n> is node's exit status then); GATE_TESTS_KNOWN=<file>
# names another list.
gate_tests() { # tmp_results and sorted_results are global: the EXIT trap runs after the function's locals are gone
  local known=${GATE_TESTS_KNOWN:-$here/known-upstream-failures.txt} results status=0 files
  tmp_results=''
  sorted_results=''
  trap 'rm -f "$tmp_results" "$sorted_results"' EXIT
  [ -r "$known" ] || { echo "tests gate: cannot read the known-failures list: $known"; return 1; }
  if [ -n "${GATE_TESTS_FROM:-}" ]; then
    results=$GATE_TESTS_FROM
    status=${GATE_TESTS_FROM_STATUS:-0}
  else
    files=$(find tests -name '*.test.mjs' | LC_ALL=C sort)
    [ -n "$files" ] || { echo "tests gate: no tests/**/*.test.mjs under $PWD"; return 1; }
    tmp_results=$(mktemp) || return 1
    results=$tmp_results
    # shellcheck disable=SC2086 # the file names have no spaces
    node --test --test-reporter=spec --test-reporter-destination=stdout \
      --test-reporter="$here/test-reporter.mjs" --test-reporter-destination="$results" $files || status=$?
  fi
  sorted_results=$(mktemp) || return 1
  LC_ALL=C sort -u "$results" >"$sorted_results"
  awk -F'\t' -v kf="$known" -v status="$status" '
    FILENAME == kf {
      if ($0 ~ /^[[:space:]]*(#|$)/) next
      if (NF != 3 || $1 == "" || $2 == "" || $3 == "") {
        printf "tests gate: ci/known-upstream-failures.txt line %d is not <file>TAB<test name>TAB<pin>: %s\n", FNR, $0; problems = 1; next
      }
      key = $1 SUBSEP $2
      if (key in known) { printf "tests gate: ci/known-upstream-failures.txt line %d repeats %s :: %s\n", FNR, $1, $2; problems = 1; next }
      known[key] = $3; order[++nknown] = key
      if (!($3 in pin)) { pin[$3] = 1; pins = pins (pins == "" ? "" : ", ") $3 }
      next
    }
    NF != 3 { printf "tests gate: unreadable result line: %s\n", $0; problems = 1; next }
    {
      total++; key = $2 SUBSEP $3; seen[key] = 1
      if ($1 == "fail" && !(key in failed)) { failed[key] = 1; fails[++nfail] = key }
    }
    function show(key,   p) { split(key, p, SUBSEP); return "  " p[1] " :: " p[2] }
    END {
      if (total == 0) { print "tests gate: no test results were reported"; exit 1 }
      if (status != 0 && status != 1) { printf "tests gate: node --test exited with status %d (expected 0 or 1)\n", status; problems = 1 }
      else if (status == 1 && nfail == 0) { print "tests gate: node --test exited with status 1 but no failing test was reported (a failure outside any test?)"; problems = 1 }
      else if (status == 0 && nfail > 0) { printf "tests gate: node --test exited with status 0 but %d failing tests were reported\n", nfail; problems = 1 }
      for (i = 1; i <= nfail; i++) if (!(fails[i] in known)) unexpected[++nu] = fails[i]
      for (i = 1; i <= nknown; i++) {
        if (!(order[i] in seen)) gone[++ng] = order[i]
        else if (!(order[i] in failed)) fixed[++nx] = order[i]
      }
      if (nu) { printf "tests gate: %d test(s) failed that are not in ci/known-upstream-failures.txt (a new failure, or a known one under a new name):\n", nu; for (i = 1; i <= nu; i++) print show(unexpected[i]); problems = 1 }
      if (nx) { printf "tests gate: %d listed test(s) now pass (or are skipped), so the list must shrink: remove these lines from ci/known-upstream-failures.txt:\n", nx; for (i = 1; i <= nx; i++) print show(fixed[i]) "  (recorded at " known[fixed[i]] ")"; problems = 1 }
      if (ng) { printf "tests gate: %d listed test(s) no longer exist (renamed, moved or deleted): remove or rename these lines in ci/known-upstream-failures.txt:\n", ng; for (i = 1; i <= ng; i++) print show(gone[i]) "  (recorded at " known[gone[i]] ")"; problems = 1 }
      if (!problems) printf "tests gate: %d tests, %d failing, all %d listed in ci/known-upstream-failures.txt (recorded at %s), 0 new\n", total, nfail, nknown, (pins == "" ? "-" : pins)
      exit problems ? 1 : 0
    }
  ' "$known" "$sorted_results"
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

  # The tests gate, on saved results (one `<pass|fail|skip>TAB<file>TAB<test name>` line per test) and a known list.
  printf '# recorded at 4bfd81436d2c\ntests/a.test.mjs\tknown one\t4bfd81436d2c\ntests/b.test.mjs\tsuite > known two\t4bfd81436d2c\n' >"$dir/known"
  : >"$dir/known-none"
  printf 'tests/a.test.mjs\tknown one\n' >"$dir/known-bad"
  local ok='pass\ttests/a.test.mjs\tfine\n' k1='fail\ttests/a.test.mjs\tknown one\n' k2='fail\ttests/b.test.mjs\tsuite > known two\n'
  printf "$ok$k1$k2"'skip\ttests/b.test.mjs\tskipped one\n' >"$dir/res-base"
  printf "$ok$k1$k2"'fail\ttests/c.test.mjs\tbrand new failure\n' >"$dir/res-extra"
  printf "$ok"'pass\ttests/a.test.mjs\tknown one\n'"$k2" >"$dir/res-fixed"
  printf "$ok"'skip\ttests/a.test.mjs\tknown one\n'"$k2" >"$dir/res-skipped"
  printf "$ok$k2"'fail\ttests/a.test.mjs\tknown one, renamed\n' >"$dir/res-renamed"
  printf "$ok$k2" >"$dir/res-gone"
  printf "$ok"'pass\ttests/a.test.mjs\tknown one\npass\ttests/b.test.mjs\tsuite > known two\n' >"$dir/res-allpass"
  expect_tests() { # name, expected exit (0|1), tool exit status, known list, results, [regex the output must match]
    local rc=0 out
    out=$(GATE_TESTS_FROM="$5" GATE_TESTS_FROM_STATUS="$3" GATE_TESTS_KNOWN="$4" bash "$0" tests 2>&1) || rc=$?
    if [ "$rc" -eq "$2" ] && { [ -z "${6:-}" ] || printf '%s' "$out" | tr '\n' ' ' | grep -Eq "$6"; }; then
      echo "ok   $1"
    else
      echo "FAIL $1 (exit $rc, wanted $2${6:+, output matching $6})"; fails=$((fails + 1))
    fi
  }
  expect_tests "tests: exactly the recorded failures (status 1) pass" 0 1 "$dir/known" "$dir/res-base"
  expect_tests "tests: a new failure fails and is named" 1 1 "$dir/known" "$dir/res-extra" 'failed that are not in .*tests/c.test.mjs :: brand new failure'
  expect_tests "tests: a listed test that now passes fails and says to remove its line" 1 1 "$dir/known" "$dir/res-fixed" 'now pass.*remove'
  expect_tests "tests: a listed test that is skipped now fails like one that passes" 1 1 "$dir/known" "$dir/res-skipped" 'now pass.*remove'
  expect_tests "tests: a renamed listed test fails (it no longer exists, and its new name fails)" 1 1 "$dir/known" "$dir/res-renamed" 'no longer exist'
  expect_tests "tests: a listed test that is gone fails" 1 1 "$dir/known" "$dir/res-gone" 'no longer exist'
  expect_tests "tests: all passing with an empty list passes (status 0)" 0 0 "$dir/known-none" "$dir/res-allpass"
  expect_tests "tests: status 1 with no failing test reported fails" 1 1 "$dir/known-none" "$dir/res-allpass" 'no failing test was reported'
  expect_tests "tests: status 137 (killed) fails even with the recorded failures" 1 137 "$dir/known" "$dir/res-base" 'exited with status 137'
  expect_tests "tests: no results at all fails" 1 1 "$dir/known" "$dir/empty" 'no test results'
  expect_tests "tests: a list line without a pin fails" 1 1 "$dir/known-bad" "$dir/res-base" 'is not <file>'
  expect_tests "tests: a missing list fails" 1 1 "$dir/nonexistent" "$dir/res-base" 'cannot read'
  [ "$fails" -eq 0 ]
}

selftest-tests() { # tdir is global: the EXIT trap runs after the function's locals are gone
  local fails=0
  command -v node >/dev/null || { echo "selftest-tests: node is missing" >&2; return 1; }
  tdir=$(mktemp -d) || { echo "selftest-tests: cannot create the fixture directory" >&2; return 1; }
  trap 'rm -rf "$tdir"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  mkdir -p "$tdir/tests/sub"
  printf 'import test, { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ntest("fine", () => {});\ntest("known failure", () => assert.equal(1, 2));\ndescribe("suite", () => { it("nested failure", () => assert.ok(false)); });\n' >"$tdir/tests/a.test.mjs"
  printf 'tests/a.test.mjs\tknown failure\t4bfd81436d2c\ntests/a.test.mjs\tsuite > nested failure\t4bfd81436d2c\n' >"$tdir/known"
  : >"$tdir/known-none"
  run() { # name, expected exit (0|1), known list, [regex the output must match]
    local rc=0 out
    out=$(cd "$tdir" && GATE_TESTS_KNOWN="$3" bash "$here/gate.sh" tests 2>&1) || rc=$?
    if [ "$rc" -eq "$2" ] && { [ -z "${4:-}" ] || printf '%s' "$out" | tr '\n' ' ' | grep -Eq "$4"; }; then
      echo "ok   $1"
    else
      echo "FAIL $1 (exit $rc, wanted $2${4:+, output matching $4})"; fails=$((fails + 1))
    fi
  }
  run "fixture: a failing test and a failing nested test, both listed, pass" 0 "$tdir/known" '2 failing, all 2 listed'
  run "fixture: the same failures with an empty list fail" 1 "$tdir/known-none" 'failed that are not in'
  sed -i 's/known failure/renamed failure/' "$tdir/tests/a.test.mjs"
  run "fixture: renaming a listed test fails" 1 "$tdir/known" 'no longer exist'
  sed -i 's/renamed failure", () => assert.equal(1, 2)/known failure", () => assert.equal(1, 1)/' "$tdir/tests/a.test.mjs"
  run "fixture: fixing a listed test fails and says to remove its line" 1 "$tdir/known" 'now pass.*remove'
  sed -i 's/assert.equal(1, 1)/assert.equal(1, 2)/' "$tdir/tests/a.test.mjs"
  printf 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("deep", () => assert.ok(false));\n' >"$tdir/tests/sub/b.test.mjs"
  run "fixture: a failing test in a subdirectory is run and fails" 1 "$tdir/known" 'tests/sub/b.test.mjs :: deep'
  rm -f "$tdir/tests/sub/b.test.mjs"
  printf 'import "./missing-module.mjs";\n' >"$tdir/tests/c.test.mjs"
  run "fixture: a test file that crashes on import fails" 1 "$tdir/known" 'tests/c.test.mjs :: tests/c.test.mjs'
  rm -f "$tdir/tests/c.test.mjs"
  run "fixture: back to the start, the gate passes again" 0 "$tdir/known"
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
  tests) gate_tests ;;
  selftest) selftest ;;
  selftest-tsc) selftest-tsc ;;
  selftest-tests) selftest-tests ;;
  *) echo "usage: $0 tsc|lint|tests|selftest|selftest-tsc|selftest-tests" >&2; exit 2 ;;
esac
