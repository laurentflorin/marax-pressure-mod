# -*- coding: utf-8 -*-
# Lifts the heat control out of the sketch, on top of everything the shot
# record suite lifts: what matters is how the two get along.
import io, os, re, subprocess, sys

out_dir = sys.argv[1]
subprocess.check_call([sys.executable, "test/shot_record/extract.py", os.path.join(out_dir, "shot_record.h")])
src = io.open("src/marax_esp32s3/marax_esp32s3.ino", encoding="utf-8").read()

def grab(name):
    m = re.search(r"^(?:static )?(?:const )?(?:unsigned )?\w+ \*?" + name + r"\([^)]*\)\s*\{", src, re.M)
    if not m:
        sys.exit("not found: " + name)
    return src[m.start():src.index("\n}", m.end()) + 2] + "\n\n"

def span(start_marker, end_marker):
    a = src.find(start_marker)
    b = src.find(end_marker, a)
    if a < 0 or b < 0:
        sys.exit("not found: %s ... %s" % (start_marker, end_marker))
    return src[a:src.index(";", b) + 1] + "\n"

def define(name):
    m = re.search(r"^#define " + name + r"\b.*$", src, re.M)
    if not m:
        sys.exit("not found: #define " + name)
    return m.group(0) + "\n"

out = define("BREW_SWITCH_DEBOUNCE_MS")
out += span("const float BOILER_FULL_BAR_COLD", "PRESSURE_SETTLE_MS")
out += span("bool boilerFullLatch", "pressureFilterPrimedAtMs")
out += span("#define BREW_MODE_AT_POWER_ON", "bool heatStateDirty")

functions = """setPumpBrightness resumeIdleBoilerFill updateIdlePumpControl heatEvent heatStateText
    buildHeatTileText setBrewMode beginHold renewHold endHold pumpRunsInHold setBrewSignal pumpRequestCurrent gicarLetGo holdPossible
    steamCap gicarWarmingUp boilerNeedsHeat warmupHoldRefused
    holdEndReason holdUseful gicarRefilling updateFlushOffer beginFlush stopFlush flushDoseMs serviceFlush
    endFlush handleHeatModeTap heatControl brewState readDebouncedBrewSwitchOn frameNumber
    parseMaraxFrame""".split()
bodies = [grab(n) for n in functions]
for body in bodies:
    out += re.split(r"\s*\{", body, maxsplit=1)[0] + ";\n"
out += "\n" + "".join(bodies)
io.open(os.path.join(out_dir, "heat_control.h"), "w", encoding="utf-8").write(out)
print("extracted %d heat control functions" % len(functions))
