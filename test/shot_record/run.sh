#!/bin/sh
# Pulls simulated shots through the sketch's own brew detection, cut-offs and
# shot recording, against a fake clock, scale, SD card and MQTT client.
#
# What matters here is hard to see at the machine: that a record says what
# really ended the shot, that nothing touches the card or the network while the
# lever is up, and that recording never reads the pressure sensor.
#
# Run from the repository root:  sh test/shot_record/run.sh
# Pass a directory to keep the records the shots produced.
set -e
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
python3 test/shot_record/extract.py "$OUT/shot_record.h"
c++ -std=c++17 -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -I"$OUT" -Itest/shot_record \
    -fsanitize=address,undefined -fno-sanitize-recover \
    -o "$OUT/test_shot_record" test/shot_record/test_shot_record.cpp
"$OUT/test_shot_record" "$@"
