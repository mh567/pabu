#!/bin/bash
set -eu
umask 077
cd "$(dirname "$0")/.."
root=$(mktemp -d "${TMPDIR:-/tmp}/pabu-node.XXXXXXXX")
echo "Node temporary root: $root" >&2
trap 'rm -rf -- "$root"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
mkdir "$root/home" "$root/runtime"
status=0
env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/runtime" LANG=en_US.UTF-8 \
    nice -n 10 node --test --test-concurrency=1 --test-reporter=tap tests/*.test.js || status=$?
if [ -n "$(ls -A "$root/runtime")" ]; then
    echo "Node 临时目录存在残留，正在清理本轮目录" >&2
    if [ "$status" = 0 ]; then status=1; fi
else
    echo "Node runtime entries: 0"
fi
exit "$status"
