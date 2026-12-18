#!/usr/bin/env bash
# Builds the Chaptify watch app. See README.md.
#   ./build.sh <device>          sideloadable bin/chaptify-<device>.prg
#   ./build.sh all               compile every product in manifest.xml
#   ./build.sh test [device]     unit tests in the running simulator (default vivoactive5)
# LOCAL=1 targets the local development server instead of production.
set -euo pipefail
cd "$(dirname "$0")"

sdk="${CIQ_SDK:-$(ls -d "$HOME/Library/Application Support/Garmin/ConnectIQ/Sdks/"*/ | tail -1)}"
key="${CIQ_KEY:-$HOME/.config/garmin/developer_key.der}"
jungles="monkey.jungle"
[ "${LOCAL:-}" = 1 ] && jungles="monkey.jungle;local.jungle"
mkdir -p bin

compile() { # device output [extra monkeyc flags]
    "$sdk/bin/monkeyc" -f "$jungles" -y "$key" -d "$1" -o "$2" -l 3 -w "${@:3}"
}

case "${1:-}" in
    "")
        sed -n '2,6p' "$0"
        exit 1
        ;;
    all)
        failed=()
        for device in $(sed -n 's/.*<iq:product id="\([^"]*\)".*/\1/p' manifest.xml); do
            compile "$device" "bin/chaptify-$device.prg" > "bin/$device.log" 2>&1 || failed+=("$device")
        done
        if [ ${#failed[@]} -gt 0 ]; then
            echo "Failed: ${failed[*]} (logs in bin/)"
            exit 1
        fi
        echo "All products compiled."
        ;;
    test)
        device="${2:-vivoactive5}"
        compile "$device" bin/test.prg --unit-test
        # monkeydo exits 1 even when every test passes, so the result line decides.
        "$sdk/bin/monkeydo" bin/test.prg "$device" -t | tee bin/test.log || true
        grep -q '^PASSED' bin/test.log
        ;;
    *)
        compile "$1" "bin/chaptify-$1.prg"
        ;;
esac
