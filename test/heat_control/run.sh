#!/bin/sh
# Runs the sketch's heat control against a simulated GiCar on the host.
#
# Brew mode tells the GiCar that a shot is running while the lever is down. The
# suite watches, on every pass of the loop, that the pump never gets power
# against the closed group, and it records the same shot with and without a
# hold to show that the shot records do not notice.
#
# How the real GiCar takes to a long "shot" is not something a simulation can
# tell; doc/build/build.md has the test for the machine.
#
# Run from the repository root:  sh test/heat_control/run.sh
set -e
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
python3 test/heat_control/extract.py "$OUT"
c++ -std=c++17 -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -Wno-unused-variable \
    -I"$OUT" -Itest/shot_record -fsanitize=address,undefined -fno-sanitize-recover \
    -o "$OUT/test_heat_control" test/heat_control/test_heat_control.cpp
"$OUT/test_heat_control"
