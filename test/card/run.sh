#!/bin/sh
# Checks both cards against the firmware. The recipe card must read a recipe
# exactly as the machine does, and draw the curve the pump follows. The shot
# card must read the records the sketch writes, and get its numbers right.
# Needs node and a C++ compiler.
#
# Run from the repository root:  sh test/card/run.sh
set -e
cd "$(dirname "$0")/../.."
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
node --check homeassistant/marax-recipe-card.js
node --check homeassistant/marax-shot-card.js
python3 test/profile_core/extract.py "$OUT/profile_core.h"
c++ -std=c++17 -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -I"$OUT" \
    -o "$OUT/dump_recipe" test/profile_core/dump_recipe.cpp
node test/card/compare_recipe.js "$OUT/dump_recipe"
mkdir "$OUT/shots"
sh test/shot_record/run.sh "$OUT/shots" > "$OUT/shots.log" || { cat "$OUT/shots.log"; exit 1; }
node test/card/check_shots.js "$OUT/shots"
