#!/usr/bin/env bash
set -euo pipefail
umask 077
test "$#" -eq 1
mkdir "$1"
out=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
mkdir "$out/home" "$out/runtime"
status=0
run_group(){
    local name=$1 file=$2 code mode=${3:-}
    mkdir "$out/$name"
    set +e
    env -i PATH="$PATH" HOME="$out/home" TMPDIR="$out/runtime" LANG=en_US.UTF-8 \
        PABU_RTC_V2="$mode" PABU_RTC_ICE_SERVERS='["stun:127.0.0.1:9"]' PABU_BROWSER_ISOLATED=1 GEO_ENABLED=false OUT="$out/$name" \
        node --test --test-reporter=tap --test-concurrency=1 "tests/browser/$file.cjs" 2>&1 |
        awk '/^(ok |not ok |TAP|  (duration_ms:|failureType:|name:|code:|location:)|# (tests|pass|fail|cancelled|skipped|todo|duration_ms|\[rtc-bench\]))/ {print;fflush()}' >"$out/$name.log"
    code=$?
    set -e
    echo "$code" >"$out/$name.exit"
    cat "$out/$name.log"
    if [ "$code" != 0 ]; then status=1; fi
}
run_group flows transfer-flows
run_group direct rtc-throughput
run_group fallback rtc-fallback
node tests/helpers/transfer-audit.cjs "$out" 2>&1 | tee "$out/audit.log" || status=1
run_group resume rtc-resume fixed
echo "$status" >"$out/overall.exit"
exit "$status"
