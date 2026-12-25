#define REAL_HEAT_CONTROL
#include "shot_record.h"
#include <algorithm>
#include <cstdarg>
#include <fstream>

// ── What the heat control needs beyond the shot record's stubs ────────────
static bool pendingHeatModeTap = false;
static bool POWER_ON = true;
static int steamTargetTemp = 0, fastHeatingCountDown = 0;
static bool heatingElementOn = false, gicarPumpOn = false;
static unsigned long lastValidFrameMs = 0;
static bool homeSlotsUiDirty = false;
static float boilerFullPressureBar = 1.0f;
static const unsigned char numCharsSerialMarax = 32;
static bool brewSwitchStableOn = false, brewSwitchLastRawOn = false, brewSwitchDebounceInitialized = false;
static unsigned long brewSwitchLastChangeMs = 0;
static long map(long x, long a, long b, long c, long d) { return (x - a) * (d - c) / (b - a) + c; }
#define portENTER_CRITICAL(x)
#define portEXIT_CRITICAL(x)
static bool signalToGicar = false;
static void writeBrewRelay(bool on) { signalToGicar = on; }
#include "heat_control.h"
static float expandingBar();

static float getPressure() { pressureReads++; return lastPressureBar = puckPressure + expandingBar(); }
static float activeTargetWeight() { return activeRecipe.yield; }

static int failures = 0;
static void check(bool ok, const std::string &what)
{
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what.c_str());
  if (!ok) failures++;
}

// ── The GiCar and the machine around it ───────────────────────────────────
static double steam = 115, hx = 93, water = 93, element = 0;
static bool flushCools = true;
static int flushedMs = 0;
static double probeSeconds = 45;
static unsigned long boostUntil = 0, relayClosedUntil = 0, refillUntil = 0;
static bool warmingUp = false, framesArrive = true, gicarSawSignal = false, dimmerShorted = false;
static bool ignoresHoldsWhenCold = false;  // what the real one does in its warm-up is not known
static float expanding = 0;          // bar on top, from water that gets warm
static bool drainBoiler = false;     // the hot water tap took water: refill at the next chance
static float flow = 0;
static int lastTarget = 118;
// What the real one did on 2026-12-24: 150 s into a "shot" it dropped the pump
// request and began a boost, with the signal still on.
static unsigned long gicarLimitMs = 150000, signalSince = 0, signalGoneSince = 0;
static bool timedOut = false;
static unsigned long lastFallMs = 0;
static const unsigned long GICAR_DEBOUNCE_MS = 200;  // a guess, on the slow side
static bool limitRunsOn = false;            // a short break does not start the limit afresh
static unsigned long refillDelayMs = 2000;  // how long it looks at the level before it refills, a guess
static bool refillFirst = false;            // a refill goes on whatever the signal says

// Counted on every pass, for the whole run.
static long pumpAgainstClosedGroup = 0, leverLied = 0, leverUpWithoutSignal = 0;
static int timeouts = 0, longestSignalS = 0;
static long pumplessShot = 0;        // passes of a shot without the GiCar's relay
static int boosts = 0, fallingEdges = 0, risingEdges = 0, refills = 0;
static std::vector<std::string> events;

// On the real machine the line reads 0 at rest and something else as soon as a
// hold begins, back to 0 after it. On 2026-12-25 it once peaked at 8.6 bar.
static float lineInHold = 0, linePeak = 0;
static float expandingBar()
{
  if (!holdActive || !signalToGicar) return expanding;
  return expanding + (testNowMs - signalChangedMs < 800 ? std::max(linePeak, lineInHold) : lineInHold);
}

static void gicar()
{
  if (signalToGicar) signalGoneSince = 0;
  else if (signalGoneSince == 0) signalGoneSince = testNowMs;
  // A break shorter than its debounce time goes unnoticed.
  bool signalToGicar = ::signalToGicar || (gicarSawSignal && testNowMs - signalGoneSince < GICAR_DEBOUNCE_MS);

  if (signalToGicar && !gicarSawSignal)
  {
    risingEdges++;
    if (!limitRunsOn || testNowMs - lastFallMs > 5000) { signalSince = testNowMs; timedOut = false; }
  }
  if (signalToGicar && !timedOut && testNowMs - signalSince >= gicarLimitMs)
  {
    timedOut = true; timeouts++; boosts++;
    boostUntil = testNowMs + 240000;
  }
  if (signalToGicar) longestSignalS = std::max<int>(longestSignalS, (testNowMs - signalSince) / 1000);
  if (!signalToGicar && gicarSawSignal)
  {
    fallingEdges++; lastFallMs = testNowMs;
    if (!warmingUp) { boosts++; boostUntil = testNowMs + 240000; }
    relayClosedUntil = testNowMs + 60;  // relays take a moment to open
  }
  gicarSawSignal = signalToGicar;
  signalToGicar = signalToGicar && !timedOut;  // from here on: what it acts on
  if (ignoresHoldsWhenCold && warmingUp && !brewSwitchStableOn) signalToGicar = false;

  if (warmingUp && hx >= 90) { warmingUp = false; boostUntil = testNowMs + 240000; }
  if (drainBoiler && !signalToGicar && testNowMs - lastFallMs >= refillDelayMs) { drainBoiler = false; refills++; refillUntil = testNowMs + 30000; }

  int high = warmingUp ? 138 : testNowMs < boostUntil ? 128 : (hx <= 92 ? 118 : 113);
  int low = warmingUp ? 136 : testNowMs < boostUntil ? 126 : 112;
  if (steam <= low) heatingElementOn = true;
  // As on 2026-12-24: heater off, target still up, and no pump request.
  if (steam >= high || signalToGicar || testNowMs < refillUntil) heatingElementOn = false;
  lastTarget = warmingUp ? 138 : testNowMs < boostUntil ? (heatingElementOn ? 126 : 128) : (hx <= 92 ? 118 : 112);

  // Fitted to the afternoon of 2026-12-25, when 10 s of release put back nearly
  // all the heat of a two-minute hold. The element stays hot for a few seconds.
  element += 0.02 * ((heatingElementOn ? 13.5 : 0) - element) / 6;
  steam += 0.02 * (element - 1.3) / 60;
  hx += 0.02 * ((22 + 0.75 * (steam - 22)) - hx) / 300;
  // A flush: the water takes a degree off in two seconds, and the slow probe
  // shows it over the next minutes, as on 2026-12-24 and 25.
  bool flushing = brewSwitchStableOn && !brewActive && signalToGicar && pumpBrightness > 0 && flushCools;
  water += 0.02 * (flushing ? -0.5 : 0);
  if (flushing || flushedMs) { hx += 0.02 * (water - hx) / probeSeconds; flushedMs = flushing ? 180000 : max(0, flushedMs - 20); }
  else water = hx;

  bool refilling = testNowMs < refillUntil;
  if (refilling && pumpBrightness == 0) refillUntil += 20;  // no water through a closed dimmer
  bool relay = signalToGicar || refilling || testNowMs < relayClosedUntil;
  if (brewSwitchStableOn && !relay) pumplessShot++;
  bool pumpHasPower = relay && (pumpBrightness > 0 || dimmerShorted);
  // Without a hold the pump runs on for as long as the relay takes to open
  // after the lever came down. It does that in a stock machine too.
  bool held = ::signalToGicar || holdReleasedMs != 0;
  if (pumpHasPower && held && !brewSwitchStableOn && !refilling) pumpAgainstClosedGroup++;

  // The puck: up to 8.4 bar within a second of pumping, and down again without.
  if (brewActive) puckPressure = pumpHasPower ? std::min(8.4f, puckPressure + 0.2f) : puckPressure * 0.98f;
  else if (brewSwitchStableOn && pumpHasPower) puckPressure = std::min(3.0f, puckPressure + 0.15f);  // no puck
  else if (pumpHasPower && !refilling) puckPressure = std::min(12.0f, puckPressure + 0.15f);
  else puckPressure = std::max(0.0f, puckPressure - 0.1f);

  if (framesArrive && testNowMs % 400 == 0)
  {
    char frame[40];
    snprintf(frame, sizeof frame, "+1.10,%03d,%03d,%03d,0000,%d,%d", (int)steam, lastTarget, (int)hx,
             heatingElementOn ? 1 : 0, signalToGicar && !(refillFirst && refilling) ? 1 : 0);
    if (parseMaraxFrame(frame)) lastValidFrameMs = testNowMs;
  }
}

// One pass of loop(), 20 ms long, in the sketch's order.
static void pass()
{
  testNowMs += 20;
  gicar();
  if (brewActive && !shotCutOff) currentWeight += flow * 0.02f;
  if (scaleConnected && testNowMs % 100 == 0)
  {
    lastWeightTime = testNowMs;
    if (brewActive && !shotCutOff) noteShotWeight(testNowMs, currentWeight);
  }
  checkPendingObservation();
  handleHeatModeTap();
  brewDetect();
  updateIdlePumpControl();
  if (brewActive) getPressure();  // liveData()
  pressureProfile();
  shotRecordSample();
  serviceShotRecords();

  if (brewActive != (brewSwitchStableOn && !flushActive) && !cleaningModeActive) leverLied++;
  if (brewSwitchStableOn && !signalToGicar && !shotRenewing) leverUpWithoutSignal++;
  while (heatEventCount > 0)
  {
    events.push_back(heatEvents[0]);
    heatEventCount--;
    memmove(heatEvents[0], heatEvents[1], heatEventCount * sizeof(heatEvents[0]));
  }
}
static void run(double seconds) { for (long i = 0; i < seconds * 50; i++) pass(); }
static bool said(const char *text)
{
  for (auto &e : events) if (e.find(text) != std::string::npos) return true;
  return false;
}
static double hottest(double seconds)
{
  double top = 0;
  for (long i = 0; i < seconds * 50; i++) { pass(); top = std::max(top, steam); }
  return top;
}

// Until the signal has been on for that long, in a hold.
static void waitForHold(unsigned long seconds)
{
  for (long i = 0; i < 1200 * 50; i++)
  {
    if (holdActive && testNowMs - signalChangedMs > seconds * 1000) return;
    pass();
  }
  check(false, "no hold of " + std::to_string(seconds) + " s within 20 minutes");
}

static void tap() { pendingHeatModeTap = true; pass(); }

static void shot(double seconds, float gps = 1.3f)
{
  currentWeight = 0; flow = gps; leverUp = true;
  run(seconds);
  leverUp = false;
}

// A warm machine at rest, nothing left over from the test before.
static void machine(double s = 115, double h = 93)
{
  leverUp = false; framesArrive = true; dimmerShorted = false; drainBoiler = false; warmingUp = false; expanding = 0; lineInHold = linePeak = 0;
  cleaningModeActive = false; pumpFault = false; holdPressureAlarms = 0; brewModeOn = false; steamModeSinceMs = 0;
  flushCools = true; flushedMs = 0; probeSeconds = 45; flushEndMs = 0;
  run(400);  // whatever still runs, runs out
  steam = s; hx = h; boostUntil = 0; refillUntil = 0;
  holdReleasedMs = 0; heatActivityMs = testNowMs;
  run(2);
  events.clear(); boosts = fallingEdges = risingEdges = refills = 0;
}

static std::string recordOf(int id)
{
  char path[32];
  snprintf(path, sizeof path, "/shots/%06d.csv", id);
  // Which shot it was and how warm the machine was may differ.
  std::string kept, text = card[path];
  for (size_t at = 0; at < text.size();)
  {
    size_t end = text.find('\n', at);
    std::string line = text.substr(at, end - at + 1);
    if (line.rfind("id,", 0) && line.rfind("start,", 0) && line.rfind("brew_c,", 0) && line.rfind("steam_c,", 0)) kept += line;
    at = end + 1;
  }
  return kept;
}

int main()
{
  strcpy(activeRecipe.stem, "ethiopia_guji");
  strcpy(activeRecipe.name, "Ethiopia Guji");
  activeRecipe.yield = 36.0f;
  strcpy(activeRecipeText, "# marax recipe v1\nname,Ethiopia Guji\nyield,36.0\npoint,0.0,3.0,ramp\npoint,8.0,9.0,jump\n");
  profilePoints[0] = {0, 3, false}; profilePoints[1] = {8, 9, true};
  profilePointCount = 2;
  testNowMs = 100000;
  scaleConnected = true;
  ensureBrewLogHeader();
  loadShotIndex();

  printf("\nstock, as after power-on\n");
  check(!brewModeOn, "brew mode is off until someone switches it on");
  machine();
  shot(35);
  check(hottest(200) > 126.5, "the GiCar boosts after a shot");
  check(boosts == 1 && risingEdges == 1 && fallingEdges == 1, "it is told exactly what the lever does");
  int stockShot = lastShotId;

  printf("\nbrew mode, the shot after a hold\n");
  machine(121, 96);
  setBrewMode(true);
  shot(35);
  run(8);
  check(holdActive && signalToGicar && pumpBrightness == 0, "after the shot the signal stays on with the dimmer shut");
  check(fallingEdges == 0 && boosts == 0, "the GiCar never sees the lever come down");
  int firstShot = lastShotId;
  run(10);
  while (testNowMs % 200) pass();
  int rows = lastShotId, counted = shotCount;
  check(holdActive, "the next shot starts in the middle of a hold");
  shot(35);
  run(8);
  int heldShot = lastShotId;
  check(heldShot == rows + 1 && shotCount == counted + 1, "one shot, one record, counted once");
  check(risingEdges == 1 && fallingEdges == 0, "the signal did not flicker as the lever went up");
  check(said("hold before 1") && !said("signal renewed") && said("pump request on throughout"), "the history says how the GiCar took it");

  machine();
  while (testNowMs % 200) pass();
  shot(35);
  run(8);
  check(recordOf(lastShotId).size() > 2000 && recordOf(lastShotId) == recordOf(heldShot),
        "the record is the same, sample for sample, as the same shot without a hold");
  check(recordOf(heldShot).find("stop,weight\n") != std::string::npos, "...and the weight ended it");
  int plainShot = lastShotId;

  printf("\na day in brew mode\n");
  machine();
  setBrewMode(true);
  shot(30); run(8);
  timeouts = longestSignalS = 0;
  uint32_t recordsBefore = lastShotId; int countBefore = shotCount;
  size_t logBefore = card[BREW_LOG_PATH].size();
  risingEdges = 0;
  double top = hottest(28 * 60);
  check(top < 117.5, "the boiler stays at the cap, give or take a release: " + std::to_string(top) + " C");
  check(steam > 111 && hx > 88, "...and does not go cold");
  check(risingEdges >= 8 && risingEdges <= 14, "a relay cycle every two to three minutes, in 28 minutes: " + std::to_string(risingEdges));
  check(timeouts == 0 && longestSignalS <= 121, "the GiCar never reaches its limit, longest signal " + std::to_string(longestSignalS) + " s");
  check(lastShotId == recordsBefore && shotCount == countBefore && card[BREW_LOG_PATH].size() == logBefore,
        "none of it looks like a shot");
  run(10 * 60);
  check(!holdActive && testNowMs - heatActivityMs > HOLD_IDLE_LIMIT_MS, "after 30 minutes without the lever it stops");
  risingEdges = 0;
  run(30 * 60);
  check(risingEdges == 0, "...and leaves the GiCar to go to standby");

  printf("\nrefilling the boiler\n");
  machine(119);
  setBrewMode(true);
  shot(30);
  drainBoiler = true;
  run(60);
  check(holdActive && refills == 0, "no refill during a hold");
  steam = 112.5;
  run(25);
  check(refills == 1, "letting go to heat gives the GiCar its chance");
  check(!holdActive && pumpBrightness == 255, "the dimmer is open for it");
  unsigned long until = refillUntil;
  steam = 121;
  while (testNowMs + 100 < until) { pass(); if (holdActive) break; }
  check(testNowMs + 100 >= until, "no new hold while the GiCar pumps");
  run(5);
  check(holdActive, "then it holds again");

  printf("\nletting go when in doubt\n");
  machine(120); setBrewMode(true); shot(30); run(5);
  framesArrive = false; run(9);
  check(holdActive, "a short gap in the readings is no reason");
  run(3);
  check(!holdActive && !signalToGicar && said("no temperature reading"), "ten seconds without one are");
  run(60);
  check(!holdActive, "...and there is no new hold without readings");

  machine(120); setBrewMode(true); shot(30); run(5);
  cleaningModeActive = true; run(1);
  check(!holdActive && !signalToGicar && pumpBrightness == 255, "the cleaning page gets a stock machine");
  leverUp = true; run(5); leverUp = false; run(5);
  check(!holdActive, "...after a backflush as well");

  machine(150); setBrewMode(true); shot(30);
  run(85);
  check(holdActive && !said("signal renewed"), "a very hot boiler is held for a while");
  int gapPasses = 0, openPasses = 0, edgesBefore = risingEdges;
  for (int i = 0; i < 10 * 50; i++) { pass(); gapPasses += !signalToGicar; openPasses += pumpBrightness > 0 || !holdActive; }
  check(said("signal renewed") && risingEdges == edgesBefore + 1, "...two minutes at most, and the shot before it counts");
  check(gapPasses * 20 >= 500 && gapPasses * 20 <= 560 && openPasses == 0,
        "...then again after a break of " + std::to_string(gapPasses * 20) + " ms, with the dimmer shut");

  printf("\ncooling down from a boost\n");
  auto coolDown = [&](double most) {
    double minutes = 0;
    while (steam > 115.5 && minutes < most) { heatActivityMs = testNowMs; pass(); minutes += 0.02 / 60; }
    return minutes;
  };
  machine(128, 102); steam = 128; boostUntil = testNowMs + 240000; lineInHold = 4.8f; linePeak = 8.6f;
  timeouts = longestSignalS = 0; setBrewMode(true);
  double cooled = coolDown(60);
  check(cooled < 16, "from 128 to 115.5 C in " + std::to_string(cooled) + " min; on 2026-12-25 it was on the way to 39");
  check(timeouts == 0 && longestSignalS <= 121, "the GiCar never reaches its limit");
  check(!pumpFault && !said("of 3"), "the line pressure that jumps after every break is no pump");
  check(said("released: time limit"), "it gets a real release meanwhile");

  machine(128, 102); steam = 128; boostUntil = testNowMs + 240000; setBrewMode(true);
  for (int i = 0; i < 600 * 50 && !said("signal renewed"); i++) pass();
  drainBoiler = true; double waited = 0;
  while (refills == 0 && waited < 20) { heatActivityMs = testNowMs; pass(); waited += 0.02 / 60; }
  check(refills == 1 && waited > 2 && waited < 4.5, "a refill that is due after the first break comes " + std::to_string(waited) + " min later");
  waited = 0; while (testNowMs + 100 < refillUntil) { pass(); waited += holdActive; }
  check(waited == 0, "...and no hold cuts it short");

  machine(128, 102); steam = 128; boostUntil = testNowMs + 240000; setBrewMode(true); shot(30); run(8);
  for (int i = 0; i < 600 * 50 && !holdRenewing; i++) pass();
  run(0.2); while (testNowMs % 200) pass();
  check(holdRenewing && !signalToGicar, "in the middle of a break");
  uint32_t inBreak = lastShotId; int countInBreak = shotCount; events.clear();
  shot(35); run(8);
  check(lastShotId == inBreak + 1 && shotCount == countInBreak + 1 && said("pump request on throughout") && !pumpFault,
        "a shot that starts there is recorded once and has the pump throughout");

  machine(128, 102); steam = 128; boostUntil = testNowMs + 240000; limitRunsOn = true; setBrewMode(true); run(8 * 60);
  check(said("GiCar let go") && brewModeOn && !pumpFault, "a GiCar whose limit runs on lets go after the break, and gets a release as before");
  limitRunsOn = false;

  machine(128, 102); steam = 128; boostUntil = testNowMs + 240000; setBrewMode(true); run(60);
  refillDelayMs = 0; refillFirst = true; drainBoiler = true; waited = 0;
  while (refills == 0 && waited < 20) { heatActivityMs = testNowMs; pass(); waited += 0.02 / 60; }
  check(holdRenewing, "a GiCar that begins a refill in the short break");
  run(10);
  check(!holdActive && pumpBrightness == 255 && said("GiCar did not go on"), "...gets the dimmer opened within seconds");
  openPasses = 0; while (testNowMs + 100 < refillUntil) { pass(); openPasses += holdActive; }
  check(openPasses == 0, "...until it is done");
  run(15); check(holdActive, "...and is held again after that");
  refillDelayMs = 2000; refillFirst = false; timeouts = 0;

  printf("\nthe GiCar's own time limit\n");
  machine(122, 97); gicarLimitMs = 70000;  // shorter than expected
  setBrewMode(true); shot(30); run(39);
  check(holdActive && timeouts == 0, "holding, as on 2026-12-24");
  events.clear(); run(2.5);
  check(timeouts == 1 && !holdActive && !signalToGicar && pumpBrightness == 255,
        "the GiCar lets go, and within seconds so do we, with the dimmer open");
  check(said("GiCar let go") && !strcmp(heatStateText(), "brew"), "...and it no longer says holding");
  drainBoiler = true; run(10);
  check(refills == 1, "...so it can refill the boiler");
  gicarLimitMs = 150000;

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  waitForHold(110);
  pumplessShot = 0; timeouts = 0; events.clear();
  uint32_t lateBefore = lastShotId; int lateCount = shotCount;
  shot(70, 0.5f);
  run(8);
  check(timeouts == 0, "a shot of 70 s that starts 110 s into a hold stays clear of the limit");
  check(pumplessShot * 20 <= 600, "...the pump waits for its fresh signal for " + std::to_string(pumplessShot * 20) + " ms");
  check(said("signal renewed") && said("pump request on throughout"), "...the history says so");
  check(lastShotId == lateBefore + 1 && shotCount == lateCount + 1, "...and it is one shot, recorded once");

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  waitForHold(80);
  while (testNowMs % 200) pass();
  events.clear(); shot(35); run(8);
  std::string plain = recordOf(plainShot), renewed = recordOf(lastShotId);
  int rowsOff = 0, lastRowOff = 0, row = 0;
  for (size_t a = 0, b = 0; a < plain.size() && b < renewed.size(); row++)
  {
    size_t ea = plain.find('\n', a), eb = renewed.find('\n', b);
    if (plain.substr(a, ea - a) != renewed.substr(b, eb - b)) { rowsOff++; lastRowOff = row; }
    a = ea + 1; b = eb + 1;
  }
  check(said("signal renewed") && std::count(plain.begin(), plain.end(), '\n') == std::count(renewed.begin(), renewed.end(), '\n'),
        "a normal shot late in a hold: its record is as long as any other");
  int firstSample = std::count(plain.begin(), plain.begin() + plain.find("\ns,") + 1, '\n');
  check(rowsOff > 0 && lastRowOff - firstSample <= 10,
        "...and differs only in the pressure of the first two seconds: " + std::to_string(rowsOff) + " samples");

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  waitForHold(110);
  recipeModeEnabled = false; leverUp = true; run(2);
  check(pumpBrightness == 255 && signalToGicar, "without a recipe that shot gets full power too");
  leverUp = false; run(2); recipeModeEnabled = true;

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  waitForHold(110);
  long closedBefore = pumpAgainstClosedGroup;
  leverUp = true; run(0.3); leverUp = false; run(5);
  check(pumpAgainstClosedGroup == closedBefore && !dimmerBlocked && pumpBrightness == 255,
        "a lever only flicked up and down leaves a stock machine");

  machine(120, 99); setBrewMode(true); shot(30); run(5);
  dimmerShorted = true; long before = pumpAgainstClosedGroup;
  auto pumped = [&]() { return (pumpAgainstClosedGroup - before) * 0.02; };
  run(1);
  check(!holdActive && !signalToGicar && !pumpFault && said("released: pressure jumped, 1 of 3") && pumped() < 1,
        "a pump that starts during a hold ends it, after " + std::to_string(pumped()) + " s");
  run(60);
  check(pumpFault && !signalToGicar && !brewModeOn && said("stays high, 2 of 3") && pumped() < 13,
        "...and brew mode with the third hold, after " + std::to_string(pumped()) + " s of pump in all");
  check(said("PUMP FAULT") && !strcmp(heatStateText(), "pump fault"), "...and says so");
  dimmerShorted = false; pumpAgainstClosedGroup = before;
  machine(120, 99); setBrewMode(true); shot(30); run(5);
  for (int i = 0; i < 200 * 50 && holdActive; i++) pass();
  before = pumpAgainstClosedGroup; dimmerShorted = true; run(60);
  check(pumpFault && !signalToGicar && pumped() < 13,
        "one that runs from the first moment of a hold too, after " + std::to_string(pumped()) + " s");
  dimmerShorted = false; pumpAgainstClosedGroup = before;
  setBrewMode(true);
  check(!brewModeOn, "no brew mode until a restart");
  setBrewMode(false); events.clear(); run(12 * 60);
  check(events.size() < 3 && !brewModeOn, "...not by itself either");

  machine(127, 99); boostUntil = testNowMs + 240000; lineInHold = 4.8f; linePeak = 8.6f; setBrewMode(true); run(5);
  check(holdActive, "a line pressure that jumps as the hold begins is no pump: as on 2026-12-25 at 14:19");
  run(10 * 60);
  check(!pumpFault && brewModeOn && !said("of 3"), "...however often");
  for (int i = 0; i < 200 * 50 && !(holdActive && testNowMs - holdStartMs > 6000); i++) pass();
  expanding = 4; run(1); expanding = 0;
  check(!holdActive && !pumpFault && brewModeOn && said("pressure jumped, 1 of 3"), "a single jump during a hold is no fault on a warm machine either");
  run(5 * 60);
  check(holdPressureAlarms == 0 && !pumpFault, "...and forgotten after a hold without one");

  printf("\nwarming up\n");
  int caps[] = {0, 125, 75, 125, 76, 124, 81, 120, 87, 115, 88, 115, 93, 115, 104, 115};
  bool capsRight = true;
  int hxBefore = brewTemp;
  for (int i = 0; i < 16; i += 2) { brewTemp = caps[i]; capsRight = capsRight && steamCap() == caps[i + 1]; }
  brewTemp = hxBefore;
  check(capsRight, "the cap falls from 125 C with a cold HX to 115 C from 88 C on");

  machine(30, 25);
  warmingUp = true;
  double hot = hottest(20 * 60);
  check(hot > 137 && risingEdges == 0, "without brew mode the cold start is left alone");

  machine(30, 25);
  warmingUp = true; setBrewMode(true);
  size_t logCold = card[BREW_LOG_PATH].size(); uint32_t recordsCold = lastShotId; int countCold = shotCount;
  run(7 * 60);
  check(risingEdges == 0 && heatingElementOn, "in brew mode it heats without a break at first, there is time for a refill");
  timeouts = longestSignalS = 0;
  hot = hottest(28 * 60);  // the holds stop 30 minutes after the warm-up
  check(hot > 124 && hot < 128.5, "...but not up to 138 C: " + std::to_string(hot) + " C");
  check(said("hold: warm-up") && !said("keeps heating") && !pumpFault, "...with holds, which the history calls by their name");
  check(!warmingUp && hx > 89.5 && hx < 95, "the HX gets warm and not too hot: " + std::to_string(hx) + " C");
  check(steam > 111 && steam < 117.5, "...and the boiler is at the cap by then: " + std::to_string(steam) + " C");
  check(timeouts == 0 && longestSignalS <= 121, "the GiCar never reaches its limit");
  check(lastShotId == recordsCold && shotCount == countCold && card[BREW_LOG_PATH].size() == logCold, "none of it looks like a shot");

  machine(30, 25);
  warmingUp = true; setBrewMode(true); run(8 * 60);
  for (int i = 0; i < 20 * 60 * 50 && !holdActive; i++) pass();
  drainBoiler = true; run(135);
  check(refills == 1, "a refill during the warm-up gets its chance within the usual two minutes");

  machine(30, 25);
  warmingUp = true; setBrewMode(true); run(8 * 60);
  for (int i = 0; i < 20 * 60 * 50 && !holdActive; i++) pass();
  run(30); while (testNowMs % 200) pass();
  uint32_t coldBefore = lastShotId; int coldCount = shotCount;
  shot(35); run(8);
  check(lastShotId == coldBefore + 1 && shotCount == coldCount + 1 && recordOf(lastShotId) == recordOf(plainShot),
        "a shot during the warm-up has the same record as any other, once");

  machine(30, 25);
  warmingUp = true; ignoresHoldsWhenCold = true; setBrewMode(true);
  hot = hottest(20 * 60);
  check(hot > 137 && said("GiCar keeps heating in its warm-up"), "a GiCar that takes no hold in its warm-up is left alone");
  check(risingEdges == 1 || !warmingUp, "...after one attempt");
  int attempts = 0;
  for (auto &e : events) if (e.rfind("hold: warm-up", 0) == 0) attempts++;
  check(attempts == 1, "...and only one");
  for (int i = 0; i < 30 * 60 * 50 && !said("hold: boost"); i++) pass();
  check(said("hold: boost") && !pumpFault, "...and held back again once it is warm");
  ignoresHoldsWhenCold = false; warmupHoldsOff = false;

  machine(91, 76);
  setBrewMode(true);
  shot(3); run(60);
  check(!holdActive && heatingElementOn, "a machine woken from standby may heat");
  double hottestHx = 0; hot = 0;
  for (int i = 0; i < 25 * 60 * 50; i++) { pass(); hot = std::max(hot, steam); hottestHx = std::max(hottestHx, hx); }
  check(hot < 126, "...but not up to 128 C: " + std::to_string(hot) + " C");
  check(hottestHx < 94 && hx > 89.5, "...so the HX stops where it should: " + std::to_string(hx) + " C, at most " + std::to_string(hottestHx) + " C");

  machine(30, 25);
  warmingUp = true; setBrewMode(true); run(8 * 60);
  auto jump = [&]() {
    for (int i = 0; i < 20 * 60 * 50 && !holdActive; i++) pass();
    run(5); expanding = 4.1f; run(3); expanding = 0;
  };
  events.clear(); jump();
  check(!holdActive && !pumpFault && brewModeOn && said("pressure jumped, 1 of 3"), "water expanding in the warm-up ends a hold, but is no pump fault");
  jump(); check(!pumpFault, "...nor is it the second time");
  for (int i = 0; i < 20 * 60 * 50 && !holdActive; i++) pass();
  run(130); jump();
  check(!pumpFault, "...and a hold without a jump starts the count afresh");
  jump(); jump();
  check(pumpFault && !signalToGicar && said("PUMP FAULT"), "three in a row are one");

  machine(126, 67); hx = 67; steam = 126; warmingUp = true; lineInHold = 3.4f; setBrewMode(true); run(60);
  check(holdActive && !pumpFault && said("hold: warm-up") && !said("of 3"), "no false alarm in the cold start of 2026-12-25");

  machine(30, 25);
  warmingUp = true; setBrewMode(true); run(8 * 60);
  before = pumpAgainstClosedGroup; dimmerShorted = true;
  for (int i = 0; i < 20 * 60 * 50 && !pumpFault; i++) pass();
  check(pumpFault && !signalToGicar && !brewModeOn && pumped() < 13,
        "a dimmer that is really broken is found in the warm-up too, after " + std::to_string(pumped()) + " s of pump in all");
  dimmerShorted = false; pumpAgainstClosedGroup = before;

  printf("\nsteam mode\n");
  machine(119, 96); setBrewMode(true); shot(30); run(60);
  check(holdActive, "holding after the shot");
  setBrewMode(false);
  run(100);
  check(boosts == 1 && steam > 125, "a tap for steam and the boost is there in 100 seconds");
  char tile[64];
  buildHeatTileText(tile, sizeof tile);
  check(!strcmp(tile, "STEAM\\rReady\\r\\rTap: brew"), std::string("the tile says so: ") + tile);
  run(5 * 60);
  check(steam > 120, "still steam after six minutes");
  run(4 * 60);
  check(brewModeOn && said("boost pulse"), "back in brew mode after ten");
  check(hottest(120) < 129 && holdActive, "...and holding");

  machine(114, 93);
  setBrewMode(false);
  run(1);
  check(holdActive && holdIsPulse && pumpBrightness == 0, "from rest it takes an imagined lever cycle, pump off");
  run(120);
  check(boosts == 1 && steam > 125, "...which sets off the boost");
  int shotsNow = shotCount; uint32_t recordsNow = lastShotId;
  machine(114, 93);
  boosts = 0; setBrewMode(false);
  run(9 * 60);
  check(shotCount == shotsNow && lastShotId == recordsNow, "imagined lever cycles are not recorded");

  printf("\nflush\n");
  machine(120, 104);
  run(1);
  check(!flushOffered, "no offer in stock heating");
  steam = 124; run(1); setBrewMode(true); run(5);
  buildHeatTileText(tile, sizeof tile);
  check(!flushOffered && !strncmp(tile, "BREW", 4), "no offer while the steam boiler is too hot for it to last");
  steam = 120; run(1);
  check(flushOffered, "offered once the steam is down to 120 C");
  steam = 123.5; run(1);
  check(flushOffered, "...and it stays when a release heats the boiler for a moment");
  steam = 126.5; run(1);
  check(!flushOffered, "...but not through a boost");
  steam = 119; run(1);
  buildHeatTileText(tile, sizeof tile);
  check(flushOffered && !strncmp(tile, "TOO HOT\\rHX 10", 14) && strstr(tile, "Tap: flush"), std::string("too hot in brew mode, the tile says so: ") + tile);
  uint32_t flushRecords = lastShotId; int flushShots = shotCount;
  size_t flushLog = card[BREW_LOG_PATH].size(), flushFiles = card.size();
  float remembered = shotTimeToRemember;
  events.clear();
  tap(); buildHeatTileText(tile, sizeof tile);
  check(flushArmedMs != 0 && brewModeOn && !strcmp(tile, "FLUSH\\rPull lever\\r\\rTap: steam"), std::string("a tap gets it ready: ") + tile);
  currentWeight = 0; flow = 0; leverUp = true; run(1.5);
  buildHeatTileText(tile, sizeof tile);
  check(flushActive && pumpBrightness == 255 && signalToGicar && !brewActive, "the lever starts it, at full power");
  check(!strncmp(tile, "FLUSHING", 8) && !strcmp(heatStateText(), "flushing"), std::string("...the tile: ") + tile);
  double ran = 1.5;
  while (flushPumpOn && ran < 60) { pass(); ran += 0.02; }
  check(ran > 18 && ran < 23 && brewTemp > 96, "the pump stops after " + std::to_string(ran) + " s, the probe still shows " + std::to_string(brewTemp) + " C");
  bool pumpBack = false;
  for (int i = 0; i < 20 * 50; i++) { pass(); pumpBack = pumpBack || pumpBrightness > 0; }
  buildHeatTileText(tile, sizeof tile);
  check(!pumpBack && flushActive && strstr(tile, "Lever down"), "it stays off until the lever is down, whatever the probe does");
  leverUp = false; run(3);
  check(!flushActive && !brewActive && flushArmedMs == 0, "the lever ends it");
  buildHeatTileText(tile, sizeof tile);
  check(!strncmp(tile, "COOLING", 7) && !flushOffered, std::string("no second offer while the probe comes down: ") + tile);
  check(said("flush: HX 10") && said("enough water"), "the history has it: " + *std::find_if(events.begin(), events.end(), [](const std::string &e) { return e.rfind("flush: ", 0) == 0; }));
  run(125);
  check(said("flush result: HX 10") && brewTemp >= 91 && brewTemp <= 97 && !flushOffered, "two minutes later the HX is where it should be: " + *std::find_if(events.begin(), events.end(), [](const std::string &e) { return e.rfind("flush result", 0) == 0; }));
  check(lastShotId == flushRecords && shotCount == flushShots && card[BREW_LOG_PATH].size() == flushLog && card.size() == flushFiles &&
        !pendingObservation && shotTimeToRemember == remembered, "no record, no count, no line in the brew log, no remembered time");
  while (testNowMs % 200) pass();
  for (int i = 0; i < 130 * 50 && brewSignalOn; i++) pass();
  run(1);  // the signal has been off for a while, so the pump starts at once
  while (testNowMs % 200) pass();
  shot(35); run(8);
  check(lastShotId == flushRecords + 1 && shotCount == flushShots + 1 && recordOf(lastShotId) == recordOf(plainShot),
        "the next lever pull is a shot again, with the same record as any other");
  check(!flushOffered, "no offer right after a shot");
  hx = 105; run(60);
  tap();
  check(!brewModeOn && flushArmedMs == 0, "...so one tap is enough for steam");

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  tap(); tap();
  check(!brewModeOn && steamModeSinceMs != 0 && flushArmedMs == 0, "too hot: the second tap goes on to steam");
  shot(30); run(8);
  check(lastShotId == flushRecords + 2, "...and the next lever pull is a shot");

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  check(flushOffered, "offered, but nobody taps:");
  shot(30); run(8);
  check(lastShotId == flushRecords + 3 && !said("flush: "), "...the lever pull is a shot, cut by its weight and recorded");

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  tap(); run(61);
  check(flushArmedMs == 0 && said("flush cancelled"), "a tap counts for a minute");
  shot(30); run(8);
  check(lastShotId == flushRecords + 4, "...after that the lever pull is a shot");

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5); flushCools = false;
  tap(); leverUp = true; run(24);
  check(!flushPumpOn && pumpBrightness == 0 && said("enough water"), "a flush that does not cool ends all the same");
  leverUp = false; run(130);
  check(flushOffered, "...and is offered again after two minutes");

  machine(119, 140); lastShotEndMs = 0; setBrewMode(true); run(5); hx = 140; run(1);
  tap(); leverUp = true; run(24);
  check(flushPumpOn, "however hot it is,"); run(2);
  check(!flushPumpOn, "...no flush is longer than 25 seconds");
  leverUp = false; run(3);

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5); probeSeconds = 1;
  tap(); leverUp = true; run(18);
  check(!flushPumpOn && said("cooled down"), "a probe that is down earlier ends it too");
  leverUp = false; run(3);

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  tap(); framesArrive = false; leverUp = true; run(24);
  check(!flushPumpOn && said("0 readings, enough water"), "it ends without temperature readings as well");
  leverUp = false; run(3);

  for (int start : {98, 101})
  {
    machine(118, start + 0.9); lastShotEndMs = 0; setBrewMode(true); run(1); hx = water = start + 0.5; run(1);
    tap(); leverUp = true;
    double seconds = 0;
    while (seconds < 60 && (!flushActive || flushPumpOn)) { pass(); seconds += 0.02; }
    check(flushStartHx == start && fabs(flushSeconds - 2 * (start - 93)) < 0.1,
          "two seconds for every degree above 93 C: " + std::to_string(flushSeconds) + " s from " + std::to_string(start) + " C");
    leverUp = false; run(3);
  }

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  tap(); leverUp = true; run(3); leverUp = false; run(3);
  check(!flushActive && said("readings, lever down"), "the lever can end it early");
  check(dimmerBlocked == holdActive && (holdActive || pumpBrightness == 255), "...and the pump is handed back or held");

  machine(126, 104); setBrewMode(true); shot(30); run(200);  // the shot starts the boost
  waitForHold(110); hx = water = 104; steam = std::min(steam, 120.0); run(1);
  timeouts = 0; tap(); leverUp = true; run(1);
  check(flushActive && pumpBrightness == 255 && signalToGicar, "a flush late in a hold gets its fresh signal and the pump");
  run(40); leverUp = false; run(3);
  check(timeouts == 0, "...and stays clear of the GiCar's limit");

  machine(120, 104); lastShotEndMs = 0; setBrewMode(true); run(5);
  tap(); cleaningModeActive = true; leverUp = true; run(5);
  check(!flushActive && cleaningRunActive && pumpBrightness == 255, "on the cleaning page it is a cleaning run");
  leverUp = false; run(2); cleaningModeActive = false;

  printf("\nframes\n");
  int s0 = steamTemp, h0 = brewTemp;
  for (const char *broken : {"", "0,0", "1,118,098,0000,0,0", "118,098,0000,0,0", "+1.10,121,118,098",
                             "+1.10,121,118,098,0000,0,0,1", "+1.10,12,118,098,0000,0,0", "+1.10,1x1,118,098,0000,0,0",
                             "+1.10,121,118,098,000,0,0", "+1.10,999,118,098,0000,0,0"})
    check(!parseMaraxFrame(broken) && steamTemp == s0 && brewTemp == h0, std::string("ignored: '") + broken + "'");
  check(parseMaraxFrame("+1.10,121,118,098,0000,1,1") && steamTemp == 121 && steamTargetTemp == 118 && brewTemp == 98 &&
          heatingElementOn && gicarPumpOn, "a whole one is read");
  check(parseMaraxFrame("+1.10,122,,098,0000,0,0") && steamTemp == 122 && steamTargetTemp == 118, "an empty target keeps the last");
  check(parseMaraxFrame("C123b,095,112,063,1095,1") && steamTemp == 95 && !gicarPumpOn, "older boards leave the pump out");
  const char *whole = "+1.10,121,118,098,0000,1,0";
  bool misread = false;
  for (size_t cut = 1; cut < strlen(whole); cut++)
  {
    steamTemp = 121; brewTemp = 98;
    if (parseMaraxFrame(whole + cut) && (steamTemp != 121 || brewTemp != 98)) misread = true;
  }
  check(!misread, "a frame cut short at the front never lands in the wrong fields");

  printf("\non every pass of every test above\n");
  check(pumpAgainstClosedGroup == 0, "the pump never had power against the closed group");
  check(leverLied == 0, "a shot was running exactly while the lever was up");
  check(leverUpWithoutSignal == 0, "the GiCar was told whenever the lever was up");

  printf(failures ? "\n%d FAILED\n" : "\nall checks passed\n", failures);
  return failures ? 1 : 0;
}
