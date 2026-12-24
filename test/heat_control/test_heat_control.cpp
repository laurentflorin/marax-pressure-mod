#define REAL_HEAT_CONTROL
#include "shot_record.h"
#include <algorithm>
#include <cstdarg>
#include <fstream>

// ── What the heat control needs beyond the shot record's stubs ────────────
using std::max;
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

static float getPressure() { pressureReads++; return lastPressureBar = puckPressure; }
static float activeTargetWeight() { return activeRecipe.yield; }

static int failures = 0;
static void check(bool ok, const std::string &what)
{
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what.c_str());
  if (!ok) failures++;
}

// ── The GiCar and the machine around it ───────────────────────────────────
static double steam = 115, hx = 93;
static unsigned long boostUntil = 0, relayClosedUntil = 0, refillUntil = 0;
static bool warmingUp = false, framesArrive = true, gicarSawSignal = false, dimmerShorted = false;
static bool drainBoiler = false;     // the hot water tap took water: refill at the next chance
static float flow = 0;
static int lastTarget = 118;
// What the real one did on 2026-12-24: 150 s into a "shot" it dropped the pump
// request and began a boost, with the signal still on.
static unsigned long gicarLimitMs = 150000, signalSince = 0, signalGoneSince = 0;
static bool timedOut = false;
static const unsigned long GICAR_DEBOUNCE_MS = 200;  // a guess, on the slow side

// Counted on every pass, for the whole run.
static long pumpAgainstClosedGroup = 0, leverLied = 0, leverUpWithoutSignal = 0;
static int timeouts = 0, longestSignalS = 0;
static long pumplessShot = 0;        // passes of a shot without the GiCar's relay
static int boosts = 0, fallingEdges = 0, risingEdges = 0, refills = 0;
static std::vector<std::string> events;

static void gicar()
{
  if (signalToGicar) signalGoneSince = 0;
  else if (signalGoneSince == 0) signalGoneSince = testNowMs;
  // A break shorter than its debounce time goes unnoticed.
  bool signalToGicar = ::signalToGicar || (gicarSawSignal && testNowMs - signalGoneSince < GICAR_DEBOUNCE_MS);

  if (signalToGicar && !gicarSawSignal) { risingEdges++; signalSince = testNowMs; timedOut = false; }
  if (signalToGicar && !timedOut && testNowMs - signalSince >= gicarLimitMs)
  {
    timedOut = true; timeouts++; boosts++;
    boostUntil = testNowMs + 240000;
  }
  if (signalToGicar) longestSignalS = std::max<int>(longestSignalS, (testNowMs - signalSince) / 1000);
  if (!signalToGicar && gicarSawSignal)
  {
    fallingEdges++;
    if (!warmingUp) { boosts++; boostUntil = testNowMs + 240000; }
    relayClosedUntil = testNowMs + 60;  // relays take a moment to open
  }
  gicarSawSignal = signalToGicar;
  signalToGicar = signalToGicar && !timedOut;  // from here on: what it acts on

  if (warmingUp && hx >= 90) { warmingUp = false; boostUntil = testNowMs + 240000; }
  if (drainBoiler && !signalToGicar) { drainBoiler = false; refills++; refillUntil = testNowMs + 30000; }

  int high = warmingUp ? 138 : testNowMs < boostUntil ? 128 : (hx <= 92 ? 118 : 113);
  int low = warmingUp ? 136 : testNowMs < boostUntil ? 126 : 112;
  if (steam <= low) heatingElementOn = true;
  if (steam >= high || signalToGicar) heatingElementOn = false;
  lastTarget = warmingUp ? 138 : testNowMs < boostUntil ? (heatingElementOn ? 126 : 128) : (hx <= 92 ? 118 : 112);

  steam += 0.02 * (heatingElementOn ? 8.0 / 60 : -1.0 / 60);
  hx += 0.02 * ((22 + 0.75 * (steam - 22)) - hx) / 300;

  bool refilling = testNowMs < refillUntil;
  bool relay = signalToGicar || refilling || testNowMs < relayClosedUntil;
  if (brewSwitchStableOn && !relay) pumplessShot++;
  bool pumpHasPower = relay && (pumpBrightness > 0 || dimmerShorted);
  // Without a hold the pump runs on for as long as the relay takes to open
  // after the lever came down. It does that in a stock machine too.
  bool held = ::signalToGicar || holdReleasedMs != 0;
  if (pumpHasPower && held && !brewSwitchStableOn && !refilling) pumpAgainstClosedGroup++;

  // The puck: up to 8.4 bar within a second of pumping, and down again without.
  if (brewActive) puckPressure = pumpHasPower ? std::min(8.4f, puckPressure + 0.2f) : puckPressure * 0.98f;
  else if (pumpHasPower && !refilling) puckPressure = std::min(12.0f, puckPressure + 0.15f);
  else puckPressure = std::max(0.0f, puckPressure - 0.1f);

  if (framesArrive && testNowMs % 400 == 0)
  {
    char frame[40];
    snprintf(frame, sizeof frame, "+1.10,%03d,%03d,%03d,0000,%d,%d", (int)steam, lastTarget, (int)hx,
             heatingElementOn ? 1 : 0, signalToGicar || refilling ? 1 : 0);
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
  brewDetect();
  updateIdlePumpControl();
  if (brewActive) getPressure();  // liveData()
  pressureProfile();
  shotRecordSample();
  serviceShotRecords();

  if (brewActive != brewSwitchStableOn && !cleaningModeActive) leverLied++;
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

static void shot(double seconds, float gps = 1.3f)
{
  currentWeight = 0; flow = gps; leverUp = true;
  run(seconds);
  leverUp = false;
}

// A warm machine at rest, nothing left over from the test before.
static void machine(double s = 115, double h = 93)
{
  leverUp = false; framesArrive = true; dimmerShorted = false; drainBoiler = false; warmingUp = false;
  cleaningModeActive = false; pumpFault = false; brewModeOn = false; steamModeSinceMs = 0;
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
  check(top < 120, "the boiler stays at the cap, give or take a release: " + std::to_string(top) + " C");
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
  check(holdActive && !said("time limit"), "a very hot boiler is held for a while");
  run(10);
  check(!holdActive && said("time limit"), "...two minutes at most, and the shot before it counts");
  run(8);
  check(holdActive, "...then again after ten seconds, as it is above the cap");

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
  while (!(holdActive && testNowMs - signalChangedMs > 110000)) pass();
  pumplessShot = 0; timeouts = 0; events.clear();
  uint32_t lateBefore = lastShotId; int lateCount = shotCount;
  shot(70, 0.5f);
  run(8);
  check(timeouts == 0, "a shot of 70 s that starts 110 s into a hold stays clear of the limit");
  check(pumplessShot * 20 <= 600, "...the pump waits for its fresh signal for " + std::to_string(pumplessShot * 20) + " ms");
  check(said("signal renewed") && said("pump request on throughout"), "...the history says so");
  check(lastShotId == lateBefore + 1 && shotCount == lateCount + 1, "...and it is one shot, recorded once");

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  while (!(holdActive && testNowMs - signalChangedMs > 80000 && testNowMs % 200 == 0)) pass();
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
  while (!(holdActive && testNowMs - signalChangedMs > 110000)) pass();
  recipeModeEnabled = false; leverUp = true; run(2);
  check(pumpBrightness == 255 && signalToGicar, "without a recipe that shot gets full power too");
  leverUp = false; run(2); recipeModeEnabled = true;

  machine(126, 97); setBrewMode(true); shot(30); run(200);
  while (!(holdActive && testNowMs - signalChangedMs > 110000)) pass();
  long closedBefore = pumpAgainstClosedGroup;
  leverUp = true; run(0.3); leverUp = false; run(5);
  check(pumpAgainstClosedGroup == closedBefore && !dimmerBlocked && pumpBrightness == 255,
        "a lever only flicked up and down leaves a stock machine");

  machine(120, 99); setBrewMode(true); shot(30); run(5);
  dimmerShorted = true; long before = pumpAgainstClosedGroup;
  run(6);
  check(pumpFault && !signalToGicar && !brewModeOn, "a pump that runs during a hold ends it");
  check(said("PUMP FAULT") && !strcmp(heatStateText(), "pump fault"), "...and says so");
  dimmerShorted = false; pumpAgainstClosedGroup = before;
  setBrewMode(true);
  check(!brewModeOn, "no brew mode until a restart");
  setBrewMode(false); events.clear(); run(12 * 60);
  check(events.size() < 3 && !brewModeOn, "...not by itself either");

  printf("\nwarming up\n");
  machine(30, 25);
  warmingUp = true; setBrewMode(true);
  double hot = hottest(20 * 60);
  check(hot > 137, "the cold start is left alone");
  run(20 * 60);
  double late = hottest(3 * 60);
  // From 138 °C at 1 °C a minute it is not at the cap yet. A boost would have
  // taken it back to 126-128.
  check(said("hold: boost") && late < 124, "the boost after it is not: down to " + std::to_string(late) + " C");
  machine(80, 70);
  setBrewMode(true);
  shot(3); run(90);
  check(!holdActive && heatingElementOn, "a machine woken from standby may heat");
  run(12 * 60);
  check(hottest(5 * 60) < 124, "...until the HX is warm, then the cap applies");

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
