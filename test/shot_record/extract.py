# -*- coding: utf-8 -*-
import io, re, sys

src = io.open("src/marax_esp32s3/marax_esp32s3.ino", encoding="utf-8").read()

def grab(name):
    m = re.search(r"^(?:static )?(?:const )?\w+ \*?" + name + r"\([^)]*\)\s*\n\{", src, re.M)
    if not m:
        sys.exit("not found: " + name)
    # No function in the sketch has a closing brace in column 0 before its end.
    return src[m.start():src.index("\n}", m.end()) + 2] + "\n\n"

def span(start_marker, end_marker):
    """From start_marker to the end of the statement end_marker names."""
    a = src.find(start_marker)
    if a < 0:
        sys.exit("not found: " + start_marker)
    b = src.find(end_marker, a)
    if b < 0:
        sys.exit("not found after start: " + end_marker)
    return src[a:src.index(";", b) + 1] + "\n"

def define(name):
    m = re.search(r"^#define " + name + r"\b.*$", src, re.M)
    if not m:
        sys.exit("not found: #define " + name)
    return m.group(0) + "\n"

out = "".join(define(n) for n in """MAX_PATH_LEN RECIPE_NAME_MAX_LEN RECIPE_LINE_MAX_LEN
    RECIPE_BODY_MAX_LEN RECIPE_GRIND_MAX_LEN MAX_PROFILE_POINTS WEIGHT_STABLE_WINDOW_MS
    WEIGHT_STABLE_THRESHOLD OBSERVATION_MAX_WAIT_MS OBSERVATION_LEVER_UP_MAX_MS BREW_WAVEFORM_ID shot_list_topic
    shot_result_topic shot_body_prefix shot_rating_prefix shot_rate_prefix
    recipe_result_topic PUMP_STROKES MAX_PHASES
    PHASE_NAME_MAX_LEN""".split())

out += '#include "stubs.h"\n'
out += span("struct RecipeInfo", "uint8_t pump") + "};\nRecipeInfo activeRecipe;\n"
out += span("enum RecipeCommandKind", "PendingRecipeCommand pendingRecipeCommand")
out += span("bool pendingObservation", "#define BREW_LOG_HEADER").rsplit("\n#define BREW_LOG_PATH", 1)[0] + "\n"
out += define("BREW_LOG_PATH") + define("BREW_LOG_HEADER")
out += span("#define SHOT_TIME_MIN_SECONDS", "float shotTimeToRemember")
out += span('#define SHOT_DIR', "uint32_t shotClearFrom")

functions = """readSdTextFile writeSdTextFile weightStopOffset weightRunOn noteCupFlow cueLeverDown profileTotalSeconds
    profileTargetPressureAt startShotEvidence noteShotWeight shotTimeRejection considerShotTime
    startPendingObservation finalizePendingObservation ensureBrewLogHeader saveBrewLog
    scaleHasWeight shotRecordReady shotRecordStart shotRecordSample shotRecordPhase shotRecordStop
    shotRecordFinish shotRecordLeverDown shotFilePath writeShotRecord addPublishedShot
    saveShotRecord serviceShotRecords loadShotIndex checkPendingObservation publishAllShots
    publishShotFile publishNextShot saveShotRating pressureProfile brewDetect brewTimer""".split()
bodies = [grab(n) for n in functions]
for body in bodies:
    out += body[:body.index("\n{")] + ";\n"
out += "\n" + "".join(bodies)

io.open(sys.argv[1], "w", encoding="utf-8").write(out)
print("extracted %d functions out of the sketch" % len(functions))
