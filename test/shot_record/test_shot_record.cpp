#include "shot_record.h"
#include <fstream>

static float pulseBar = 0.0f;   // on top in every other pass, like a pump stroke
static float getPressure()
{
  pressureReads++;
  lastPressureBar = puckPressure + (testNowMs % 40 == 0 ? pulseBar : 0.0f);
  recordPressureSum += lastPressureBar;
  recordPressureReadings++;
  return lastPressureBar;
}
static float activeTargetWeight() { return activeRecipe.yield; }

// Two phases, the second after 5 s.
static void startPhases() { if (brewPhaseCount > 0) { phaseRun.bar = 0.0f; shotRecordPhase("Fill", "lever"); } }
static void runPhases()
{
  drivePumpByStrokes(3.0f);
  strokeBar = 6.2f;
  pumpFlow = 2.05f;
  pumpedMl += 0.1f;
  if (phaseRun.bar == 0.0f && testNowMs - activeBrewingStart >= 5000)
  {
    phaseRun.bar = 6.2f;
    shotRecordPhase("Extraction", "flow");
  }
}

static int failures = 0;
static void check(bool ok, const std::string &what)
{
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what.c_str());
  if (!ok) failures++;
}

static const char *RECIPE =
  "# marax recipe v1\nname,Ethiopia Guji\ngrind,2.4\ndose,18.0\nyield,36.0\n"
  "bean_roast,light\npoint,0.0,3.0,ramp\npoint,8.0,9.0,jump\npoint,30.0,6.0,ramp\n";

// ── The machine ───────────────────────────────────────────────────────────
static float flow = 0.0f;       // g/s into the cup with the pump on
static float dripLeft = 0.0f;   // grams still to come after the pump goes off
static int sampleReads = 0;     // sensor reads made by the recording
static bool bothOnePerPass = true;

// One pass of loop(), 20 ms long.
static void pass()
{
  testNowMs += 20;
  zeroCrossCount += 4;   // a dimmer that gives two edges per crossing
  mainsCrossings += 2;
  if (brewActive && !shotCutOff && testNowMs % 40 == 0) pumpStrokes++;   // every other cycle
  if (brewActive && !shotCutOff) currentWeight += flow * 0.02f;
  else if (dripLeft > 0.0f) { float g = std::min(dripLeft, 0.02f); currentWeight += g; dripLeft -= g; }
  if (scaleConnected && testNowMs % 100 == 0)
  {
    lastWeightTime = testNowMs;
    if (brewActive && !shotCutOff) noteShotWeight(testNowMs, currentWeight);
  }
  puckPressure = brewActive ? (shotCutOff ? puckPressure * 0.98f : 8.4f) : 0.0f;

  checkPendingObservation();
  if (pendingRecipeCommand.kind == RECIPE_CMD_RATE)
  {
    saveShotRating();
    pendingRecipeCommand.kind = RECIPE_CMD_NONE;
  }
  brewDetect();
  if (brewActive) getPressure();   // liveData()
  pressureProfile();
  int reads = pressureReads, sent = mqttClient.sent;
  shotRecordSample();
  serviceShotRecords();
  sampleReads += pressureReads - reads;
  if (mqttClient.sent - sent > 2) bothOnePerPass = false;
}
static void run(float seconds) { for (int i = 0; i < seconds * 50; i++) pass(); }

static void pull(float gps, bool scale = true)
{
  scaleConnected = scale;
  if (!scale) lastWeightTime = 0;
  else lastWeightTime = testNowMs;
  currentWeight = 0.0f;
  flow = gps;
  dripLeft = 0.0f;
  pass();              // tared, then the lever
  leverUp = true;
}
// Something on the scale moves, as part of its next reading.
static void bump(float grams)
{
  while ((testNowMs + 20) % 100 != 0) pass();
  currentWeight += grams;
  pass();
}
static void drop() { leverUp = false; }

static void rate(const char *id, const char *body)
{
  strcpy(pendingRecipeCommand.stem, id);
  strcpy(pendingRecipeCommand.body, body);
  pendingRecipeCommand.kind = RECIPE_CMD_RATE;
  pass();
}

// ── Reading a record back ─────────────────────────────────────────────────
static std::string file(int id) { char p[32]; snprintf(p, sizeof p, "/shots/%06d.csv", id); return card.count(p) ? card[p] : ""; }
static std::vector<std::string> lines(const std::string &text, const std::string &prefix)
{
  std::vector<std::string> found;
  for (size_t at = 0; at < text.size();)
  {
    size_t end = text.find('\n', at);
    std::string line = text.substr(at, end - at);
    if (line.rfind(prefix, 0) == 0) found.push_back(line.substr(prefix.size()));
    at = end + 1;
  }
  return found;
}
static std::string value(int id, const char *key)
{
  auto found = lines(file(id), std::string(key) + ",");
  return found.empty() ? "-" : found[0];
}
static bool about(const std::string &text, float expected, float tolerance)
{
  return text != "-" && fabsf(atof(text.c_str()) - expected) <= tolerance;
}
static int logRows()
{
  int n = 0;
  for (char c : card[BREW_LOG_PATH]) n += c == '\n';
  return n - 1;
}

int main(int argc, char **argv)
{
  strcpy(activeRecipe.stem, "ethiopia_guji");
  strcpy(activeRecipe.name, "Ethiopia Guji");
  activeRecipe.yield = 36.0f;
  activeRecipe.pump = PUMP_STROKES;
  strcpy(activeRecipeText, RECIPE);
  profilePoints[0] = {0, 3, false}; profilePoints[1] = {8, 9, true}; profilePoints[2] = {30, 6, false};
  profilePointCount = 3;
  testNowMs = 100000;

  printf("\nthe brew log\n");
  card[BREW_LOG_PATH] = "123,House blend,36.10,36.00,28,1.2,8.1,1.9\r\n";
  ensureBrewLogHeader();
  check(card[BREW_LOG_PATH] == std::string(BREW_LOG_HEADER) + "\n123,House blend,36.10,36.00,28,1.2,8.1,1.9\r\n",
        "a log that lost its header gets it back and keeps its row");
  std::string before = card[BREW_LOG_PATH];
  ensureBrewLogHeader();
  check(card[BREW_LOG_PATH] == before, "a good log is left alone");
  card.erase(BREW_LOG_PATH);
  ensureBrewLogHeader();
  check(logRows() == 0, "a missing log is started with the header");

  loadShotIndex();
  check(lastShotId == 0 && publishedShotCount == 0, "an empty card starts at nothing");

  printf("\na shot the weight stops\n");
  pull(1.3f); dripLeft = 3.0f;
  run(27);
  check(shotCutOff, "the pump was cut");
  run(8);
  check(file(1).empty(), "nothing is written while the lever is up");
  drop(); run(8);
  check(!file(1).empty(), "written once the lever is down");
  check(file(1).rfind("# marax shot v1\nid,000001\nrecipe,ethiopia_guji\nstop,weight\nstop_s,25.", 0) == 0,
        "starts the way the format says, without a date while the clock is not set");
  check(about(value(1, "stop_flow"), 1.3f, 0.03f), "the flow it went by: " + value(1, "stop_flow"));
  check(about(value(1, "stop_g"), 33.0f, 0.1f), "2.3 s of that flow before the yield, whatever the pressure: " + value(1, "stop_g"));
  check(about(value(1, "final_g"), 36.0f, 0.15f), "and the cup ends at the yield: " + value(1, "final_g"));
  check(value(1, "settled") == "-", "settled, so nothing is said about it");
  check(about(value(1, "lever_s"), 35.0f, 0.1f), "lever down: " + value(1, "lever_s"));
  check(value(1, "scale") == "ok", "the scale is trusted");
  check(value(1, "brew_c") == "93" && value(1, "steam_c") == "124", "temperatures");
  std::string recipe;
  for (auto &line : lines(file(1), "r,")) recipe += line + "\n";
  check(recipe == RECIPE, "the recipe is in there unchanged, unknown keys included");
  auto s = lines(file(1), "s,");
  float t, target, bar, grams, previous = -1, tail = 0, lastBar = 0;
  bool steady = true, targets = true;
  for (auto &line : s)
  {
    if (sscanf(line.c_str(), "%f,%f,%f,%f", &t, &target, &bar, &grams) != 4) { steady = false; break; }
    if (previous >= 0 && fabsf(t - previous - 0.2f) > 0.021f) steady = false;
    if (t < 7.9f && target != 3.0f) targets = false;
    if (t > 25.6f) { tail = t; if (t < 27.5f) lastBar = bar; if (target != 0.0f) targets = false; }
    previous = t;
  }
  check(steady, "five samples a second, each complete");
  check(targets, "target pressure follows the curve, and is 0 after the cut-off");
  check(tail > 36.5f, "the curve runs on after the pump stopped, until the lever is down and the weight settled: " + std::to_string(tail));
  check(lastBar < 4.0f && lastBar > 0.0f, "...and shows the pressure falling, not frozen at the cut-off");
  check(logRows() == 1, "one shot, one row in the brew log");
  check(value(1, "mains") == "200.0,100.0", "the mains signal is in every record: " + value(1, "mains"));

  printf("\na shot the lever stops\n");
  testClock = 1798000000;
  mqttClient.up = true; publishAllShots();
  pull(1.0f); run(20); drop(); dripLeft = 0.8f; run(8);
  check(value(2, "stop") == "lever" && value(2, "stop_s") == value(2, "lever_s"), "ended by the lever");
  check(about(value(2, "final_g"), 20.8f, 0.6f), "weighed after the lever came down");
  check(value(2, "stop_flow") == "-", "no flow is given when the weight did not stop it");
  check(labs(atol(value(2, "start").c_str()) - (1798000000L + (long)testNowMs / 1000 - 28)) <= 1, "dated to the lever going up");
  check(logRows() == 2, "the brew log has both shots");

  printf("\nwithout the scale\n");
  activeShotSeconds = 28.0f;
  pull(1.3f, false); run(32); drop(); run(1);
  check(value(3, "stop") == "time" && about(value(3, "stop_s"), 28.0f, 0.1f), "ended by the remembered time");
  check(value(3, "stop_g") == "-" && value(3, "final_g") == "-", "no weights are made up");
  check(value(3, "scale") == "no scale when the lever went up", "and it says why");
  check(lines(file(3), "s,")[50].find(",,") != std::string::npos, "samples leave the weight empty");

  pull(1.3f); run(12); scaleConnected = false; run(20); drop(); run(1);
  check(value(4, "stop") == "time" && value(4, "scale") == "the scale dropped out during the shot", "the scale lost half way");
  s = lines(file(4), "s,");
  check(s[20].find(",,") == std::string::npos && s[100].find(",,") != std::string::npos, "weights up to where it went");
  activeShotSeconds = 0.0f;

  printf("\nodd shots\n");
  pull(0.0f); run(45); drop(); run(8);
  check(value(5, "stop") == "lever" && about(value(5, "final_g"), 0.0f, 0.01f), "a choked shot is recorded, empty cup and all");

  pull(0.2f); run(150); drop(); run(8);
  check(value(6, "truncated") == "1" && lines(file(6), "s,").size() == 600, "over two minutes: the first 600 samples, marked");
  check(about(value(6, "stop_s"), 150.0f, 0.1f), "...with the real end");

  pull(1.0f); run(20); drop(); run(0.5f); currentWeight = -180.0f; run(8);
  check(about(value(7, "final_g"), 20.0f, 0.2f) && value(7, "settled") == "0", "the cup taken away before it settled: what it held just before, marked: " + value(7, "final_g"));

  pull(1.3f); dripLeft = 15.0f; run(27); drop(); run(8);
  check(file(8).empty(), "a cup that goes on filling after the lever is waited for");
  run(4);
  check(value(8, "settled") == "0" && value(8, "final_g") != "-", "...ten seconds, then marked as not settled");

  printf("\nnot shots\n");
  pull(1.0f); run(5); drop(); run(8);
  check(file(9).empty(), "a five second flush");
  recipeModeEnabled = false;
  pull(1.0f); run(25); drop(); run(8);
  check(file(9).empty(), "a shot without a recipe in charge");
  recipeModeEnabled = true;
  cleaningModeActive = true;
  pull(1.0f); run(25); drop(); run(8);
  check(file(9).empty(), "a cleaning run");
  cleaningModeActive = false;

  printf("\nthe lever up again too soon\n");
  pull(1.0f); run(20); drop(); run(1); leverUp = true; run(4);
  check(file(9).empty(), "the unsettled shot waits in memory");
  run(26); drop(); run(8);
  check(value(9, "stop") == "lever" && value(9, "final_g") == "-", "then is saved without a final weight");
  check(value(10, "stop") == "weight" && value(10, "final_g") != "-", "and the one after it whole");
  check(atol(value(9, "start").c_str()) < atol(value(10, "start").c_str()), "in the order they were pulled");
  pull(1.0f); run(20); drop(); run(1); pull(1.0f); run(3); drop(); run(8);
  check(value(11, "stop_s") == "20.0", "a flush right after a shot does not cost it its record");
  check(about(value(11, "final_g"), 20.0f, 0.15f) && value(11, "settled") == "0", "nor, with the scale tared in between, its weight: " + value(11, "final_g"));

  printf("\nthe broker\n");
  check(mqttClient.retained[shot_body_prefix "000001"] == file(1), "a shot pulled offline arrives later, byte for byte");
  check(mqttClient.retained[shot_list_topic] == "000011,000010,000009,000008,000007,000006,000005,000004,000003,000002,000001",
        "the list, newest first");
  mqttClient.up = false;
  for (int i = 0; i < 15; i++) { pull(1.0f); run(12); drop(); run(8); }
  mqttClient.up = true; publishAllShots(); run(3);
  check(lastShotId == 26 && mqttClient.retained[shot_list_topic].size() == 20 * 7 - 1, "twenty stay listed");
  check(!mqttClient.retained.count(shot_body_prefix "000006") && mqttClient.retained.count(shot_body_prefix "000007"),
        "older ones are cleared, even when they fell off while offline");
  check(!file(1).empty(), "but the card keeps them");
  check(bothOnePerPass, "one file per pass");
  int sent = mqttClient.sent; run(5);
  check(mqttClient.sent == sent, "then it goes quiet");
  mqttClient.breakOff = 1; publishAllShots(); run(1);
  check(!mqttClient.up, "a message that breaks off ends the connection rather than corrupting the next");
  mqttClient.up = true; publishAllShots(); run(3);

  printf("\nratings\n");
  const char *rating = "# marax rating v1\nversus,000025\nverdict,better\nbalance,-1\n";
  rate("000026", rating); run(1);
  check(card["/ratings/000026.csv"] == rating && mqttClient.lastResult == "ok: rated 000026", "stored as sent, and answered");
  check(mqttClient.retained[shot_rating_prefix "000026"] == rating, "and published");
  rate("26", "verdict,same\n"); run(1);
  check(card["/ratings/000026.csv"] == "verdict,same\n", "sent again, it replaces the old one");
  rate("3", "verdict,same\n"); run(1);
  check(card.count("/ratings/000003.csv") && !mqttClient.retained.count(shot_rating_prefix "000003"), "an old shot can be rated, but is not published again");
  size_t files = card.size();
  for (const char *bad : {"999", "0", "", "-1", "../recipes/x", "26x", "99999999999"})
  {
    rate(bad, "verdict,same\n");
    check(mqttClient.lastResult == "error: no such shot" && card.size() == files, std::string("refused: '") + bad + "'");
  }
  rate("26", "");
  check(mqttClient.lastResult == "error: empty rating", "refused: nothing in it");

  printf("\nnumbering and a card that fails\n");
  cardRoom = 500;
  pull(1.0f); run(12); drop(); run(8);
  cardRoom = -1;
  check(file(27).empty() && lastShotId == 26, "a card that fills up leaves no half record");
  sdReady = false; pull(1.0f); run(12); drop(); run(8); sdReady = true;
  check(file(27).empty(), "no card, no record");
  loadShotIndex();
  check(lastShotId == 26 && publishedShots[0].id == 26 && publishedShotCount == 20, "a restart carries on where it was");
  preferences.values.clear(); loadShotIndex();
  check(lastShotId == 26, "a new controller skips past the shots on the card");
  auto kept = card; card.clear(); preferences.values["shot_seq"] = 26; loadShotIndex();
  check(lastShotId == 26 && publishedShotCount == 0, "a new card does not reuse old numbers");
  card = kept;

  printf("\nthe pump strokes\n");
  pulseBar = 1.0f;
  pull(1.0f); run(20); drop(); run(8);
  pulseBar = 0.0f;
  check(value(27, "mains") == "200.0,100.0", "edges and crossings per second: " + value(27, "mains"));
  s = lines(file(27), "s,");
  unsigned strokes = 0;
  check(sscanf(s[50].c_str(), "%f,%f,%f,%f,%u", &t, &target, &bar, &grams, &strokes) == 5 && fabsf(strokes - t * 25) < 2,
        "strokes since the lever went up, in the fifth column: " + s[50]);
  check(fabsf(bar - 8.9f) < 0.02f, "8.4 bar with a 1 bar pulse in every other pass reads as the average: " + s[50]);

  printf("\na shot in phases\n");
  brewPhaseCount = 2;
  pumpedMl = 0.0f;
  headerWrites = 0;
  pulseBar = 1.0f;       // on top of 8.4: a single reading would cut 2 g early
  pull(2.0f); run(14); bump(5.5f); run(6);   // just before the stop, so the flow is not known
  check(headerWrites == 0, "the header is left to the phases while the lever is up");
  drop(); run(8);
  pulseBar = 0.0f;
  brewPhaseCount = 0;
  check(headerWrites == 1, "and shows the recipe again after it");
  check(value(28, "stop_flow") == "-" && about(value(28, "stop_g"), 35.0f, 0.1f), "after a bump the cut-off goes by the average pressure, 6.2 bar here: " + value(28, "stop_g"));
  auto phases = lines(file(28), "p,");
  check(phases.size() == 2 && phases[0] == "0.0,Fill,lever,0.00,0.00,0.0", "the first phase, as the lever went up: " + phases[0]);
  check(phases.size() == 2 && phases[1].rfind("5.0,Extraction,flow,6.20,2.05,2", 0) == 0, "the second, and what ended the first: " + phases[1]);
  check(about(value(28, "pumped"), 73.8f, 0.7f), "water pumped until the cut-off: " + value(28, "pumped"));
  s = lines(file(28), "s,");
  sscanf(s[10].c_str(), "%f,%f", &t, &target);
  check(target == 0.0f, "no target in a phase without a pressure: " + s[10]);
  sscanf(s[40].c_str(), "%f,%f", &t, &target);
  check(target == 6.2f, "otherwise what the phase asks for: " + s[40]);
  check(value(27, "pumped") == "-" && lines(file(27), "p,").empty(), "no phases in the record of the shot before");

  printf("\nthe weight stop and the lever\n");
  int id = 29;
  auto next = [&] { while (!file(id + 1).empty()) id++; return id; };
  headerWrites = 0;
  pull(2.0f); dripLeft = 5.0f;
  run(15.8f);
  check(shotCutOff && about(std::to_string(currentWeight), 31.5f, 0.4f) && header == "Ethiopia Guji", "pump off at " + std::to_string(currentWeight) + ", the header still has the recipe");
  while (header == "Ethiopia Guji" && leverUp && testNowMs - activeBrewingStart < 40000) pass();
  check(header == "Lever down" && about(std::to_string(currentWeight), 35.5f, 0.05f), "it asks for the lever half a gram before the yield: " + std::to_string(currentWeight));
  check(headerWrites == 0, "and keeps asking");
  dripLeft = 0.5f; drop(); run(6);
  check(header == "Ethiopia Guji" && headerWrites == 1, "the lever down, the recipe is back");
  id = 28; next();
  check(about(value(id, "final_g"), 36.0f, 0.1f) && value(id, "settled") == "-", "the cup: " + value(id, "final_g"));

  pull(2.0f); dripLeft = 1.0f;
  run(15.6f + 7.0f);
  check(shotCutOff && header == "Ethiopia Guji", "a cup that stays short: not asked yet after 7 s");
  run(2);
  check(header == "Lever down", "asked after 8 s all the same");
  run(25);
  check(pendingObservation, "the lever stays up: the cup is not weighed yet");
  dripLeft = 0.6f; drop(); run(1); check(pendingObservation, "nor right after it went down"); run(6);
  next();
  check(about(value(id, "final_g"), 33.0f, 0.15f) && value(id, "settled") == "-", "what drips after the lever counts: " + value(id, "final_g"));

  pull(2.0f); run(15.6f + 61.0f);
  check(!pendingObservation, "a lever forgotten up for a minute: weighed anyway");
  drop(); run(3); next();
  check(value(id, "settled") == "0" && value(id, "final_g") != "-", "...and marked");

  pull(2.0f); run(8); bump(5.0f); run(12); drop(); run(6); next();
  check(about(value(id, "stop_flow"), 2.0f, 0.05f) && about(value(id, "stop_g"), 31.4f, 0.1f), "a bump long before the stop is forgotten: " + value(id, "stop_g"));

  activeShotSeconds = 20.0f;
  pull(1.0f, false); run(35);
  check(shotCutOff && header == "Ethiopia Guji", "stopped by the time: no weight, so nobody is asked");
  drop(); run(3);
  activeShotSeconds = 0.0f;

  printf("\nleaving the shot alone\n");
  check(sampleReads == 0, "recording never read the pressure sensor");
  check(touchedWhileLeverUp == 0, "the pump never ran while the card or the network was in use");

  if (argc > 1)
    for (auto &entry : card)
      if (entry.first.rfind("/shots/", 0) == 0)
        std::ofstream(argv[1] + entry.first.substr(6)) << entry.second;

  printf("\n%s\n", failures ? "FAILURES" : "all checks passed");
  return failures != 0;
}
