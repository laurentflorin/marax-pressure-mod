# -*- coding: utf-8 -*-
import io, re, sys

src = io.open("src/marax_esp32s3/marax_esp32s3.ino", encoding="utf-8").read()

def grab(name):
    m = re.search(r"^(?:static )?(?:const )?\w+ (?:IRAM_ATTR )?\*?" + name + r"\([^)]*\)\s*\{", src, re.M)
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

prelude = '''#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#define IRAM_ATTR
#define HIGH 1
#define LOW 0
using std::min;
using std::max;
template <typename T> T constrain(T v, T lo, T hi) { return v < lo ? lo : (v > hi ? hi : v); }
static long map(long x, long a, long b, long c, long d) { return (x - a) * (d - c) / (b - a) + c; }

static uint64_t simUs = 0;
static unsigned long millis() { return (unsigned long)(simUs / 1000); }
static uint32_t micros() { return (uint32_t)simUs; }
static void delayMicroseconds(unsigned) {}
static void gate();                       // in the test: the TRIAC gets a pulse
static void digitalWrite(int, int level) { if (level) gate(); }
static int adc = 0;
static int analogRead(int) { return adc; }

struct hw_timer_t {};
struct portMUX_TYPE {};
#define portMUX_INITIALIZER_UNLOCKED {}
#define portENTER_CRITICAL(m)
#define portEXIT_CRITICAL(m)
#define portENTER_CRITICAL_ISR(m)
#define portEXIT_CRITICAL_ISR(m)
static uint64_t timerDueUs = 0;           // when the one-shot timer fires, 0 for never
static void timerRestart(hw_timer_t *) {}
static void timerAlarm(hw_timer_t *, uint64_t us, bool, int) { timerDueUs = simUs + us; }
struct SerialStub { template <typename... T> void print(T...) {} template <typename... T> void println(T...) {} };
static SerialStub Serial;
struct { uint8_t pump; } activeRecipe;

// ── What the phases touch besides the pump ──
static bool recipeInCharge() { return true; }
static bool scaleConnected = false;
static bool scaleHasWeight() { return scaleConnected; }
static float currentWeight = 0;
static std::string nextionEscapedText(const char *text) { return text; }
static void sendNextionCommand(const std::string &) {}
static void shotRecordPhase(const char *name, const char *endedBy);   // in the test: kept in a list
'''

out = prelude
for name in "PUMP_PIN PRESSURE_SENSOR_PIN PUMP_DIMMED PUMP_STROKES PUMP_PERCENT PROFILE_MAX_BAR PROFILE_MAX_SECONDS".split():
    out += define(name)
out += span("const float alpha", "float sensorVal") + "float voltage, lastPressureBar, recordPressureSum;\nuint32_t recordPressureReadings;\n"
out += span("volatile uint8_t  pumpBrightness", "portMUX_TYPE acTimerMux")
for name in "trackMainsCycle zeroCrossISR triacTriggerISR setPumpBrightness setPumpStrokes getPressure setPressure".split():
    out += grab(name)
out += span("#define STROKE_CONTROL_INTERVAL_MS", "unsigned long lastStrokeControlMs")
out += span("#define STROKE_ML_AT_0_BAR", "uint32_t strokesCounted")
out += span("#define MAX_PHASES", "int brewPhaseCount") + span("#define PHASE_FLOW_SETTLE_MS", "PhaseRun phaseRun")
for name in """strokeMl resetStrokeControl strokeControlDue holdPressure drivePumpByStrokes enterPhase startPhases
               phaseEndedBy runPhases copyTrimmedValue parsePhaseNumber parsePhaseOption parsePhaseLine""".split():
    out += grab(name)

io.open(sys.argv[1], "w", encoding="utf-8").write(out)
print("extracted the stroke control out of the sketch")
