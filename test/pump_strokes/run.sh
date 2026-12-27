#!/bin/sh
# Runs the sketch's own zero-cross interrupt and stroke control against a
# simulated mains signal, pump, puck and pressure sensor, and the phases on top.
#
# Run from the repository root:  sh test/pump_strokes/run.sh
set -e
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
python3 test/pump_strokes/extract.py "$OUT/pump_strokes.h"
for test in test_pump_strokes test_phases; do
  c++ -std=c++17 -Wall -Wextra -Wno-unused-function -Wno-unused-variable -I"$OUT" -Itest/pump_strokes \
      -O1 -fsanitize=address,undefined -fno-sanitize-recover \
      -o "$OUT/$test" "test/pump_strokes/$test.cpp" &
done
wait
"$OUT/test_pump_strokes"
"$OUT/test_phases"
