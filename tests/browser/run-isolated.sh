#!/bin/bash
# 仅供获得本机无头 Chrome 授权的隔离验收使用。
set -eu
umask 077
: "${1:?指定全新证据目录}"
mkdir "$1"
out=$(cd "$1" && pwd -P)
cd "$(dirname "$0")/../.."
mkdir "$out/home" "$out/runtime"
run() {
    local name=$1 expected=$2
    shift 2
    env -i PATH="$PATH" HOME="$out/home" TMPDIR="$out/runtime" LANG=en_US.UTF-8 \
        PABU_BROWSER_ISOLATED=1 PABU_EVIDENCE="$out" \
        node "$@" >"$out/$name.log" 2>&1 || {
            echo "$name 失败，检查 $out/$name.log" >&2
            return 1
        }
    grep -Fx "# pass $expected" "$out/$name.log"
    for key in fail cancelled skipped todo; do grep -Fx "# $key 0" "$out/$name.log"; done
    test -z "$(ls -A "$out/runtime")"
}

run governance 9 --require ./tests/helpers/governance-host.cjs --test --test-reporter=tap --test-concurrency=1 \
    tests/browser/{site-editor,sync-governance}.cjs
for count in 3 11; do
    grep -Fx "# 治理上下文 { issued: $count, returned: $count }" "$out/governance.log"
done
run position-focus 6 --test --test-reporter=tap tests/browser/position-focus.cjs
grep -Fx '# tests 6' "$out/position-focus.log"
run business 20 --test --test-reporter=tap --test-concurrency=1 \
    tests/browser/{engine-dropdown,local-navigation,site-admin,sync-space,themes}.cjs
for group in imported initial; do test -s "$out/$group/pabu-navigation.json"; done
run layout 8 --test --test-reporter=tap tests/browser/group-layout.cjs
test "$(grep -c 'layout {' "$out/layout.log")" = 4
