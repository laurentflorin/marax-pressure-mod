// Stand-ins for everything around the shot recording: the clock, the scale, the
// SD card, NVS, MQTT and the display.
#pragma once
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <vector>

using std::isnan;
using std::max;
template <typename T> T constrain(T v, T lo, T hi) { return v < lo ? lo : (v > hi ? hi : v); }

class String
{
public:
  String(const char *text = "") : s(text) {}
  String(int n) : s(std::to_string(n)) {}
  String &operator+=(const char *text) { s += text; return *this; }
  const char *c_str() const { return s.c_str(); }
  size_t length() const { return s.size(); }
  int lastIndexOf(char c) const { size_t i = s.rfind(c); return i == std::string::npos ? -1 : (int)i; }
  std::string s;
};
static String operator+(const char *a, const String &b) { return String((a + b.s).c_str()); }
static String operator+(const String &a, const char *b) { return String((a.s + b).c_str()); }

static unsigned long testNowMs = 0;
static unsigned long millis() { return testNowMs; }
static void delay(unsigned long) {}

struct SerialStub
{
  template <typename... T> void print(T...) {}
  template <typename... T> void println(T...) {}
};
static SerialStub Serial;

// ── Lever, pump and pressure ──────────────────────────────────────────────
static bool leverUp = false;
static bool brewActive = false;
static bool brewState() { return leverUp; }
static bool readRawBrewSwitchOn() { return leverUp; }

static int pressureReads = 0;
static float puckPressure = 0.0f;
static float getPressure();  // in the test, it sets the sketch's lastPressureBar
static int pumpShare = 255;
static void setPump(bool on) { pumpShare = on ? 255 : 0; }
// The phases themselves are tried out in test/pump_strokes.
static int brewPhaseCount = 0;
static struct { float bar; } phaseRun;
static float strokeBar = 0.0f, pumpFlow = 0.0f, pumpedMl = 0.0f;
static void resetStrokeControl() { strokeBar = pumpFlow = 0.0f; }
static void drivePumpByStrokes(float bar) { strokeBar = getPressure(); pumpShare = bar > 0 ? 128 : 0; }
static void startPhases();
static void runPhases();
static int headerWrites = 0;
static std::string header = "Ethiopia Guji";
static void updateBrewHeader() { headerWrites++; header = "Ethiopia Guji"; }

// ── SD card ───────────────────────────────────────────────────────────────
static std::map<std::string, std::string> card;
static long cardRoom = -1;           // bytes left before writes fail, -1 for plenty
static int touchedWhileLeverUp = 0;  // card or network use that could hold up a shot
static void touch() { if (leverUp && pumpShare > 0) touchedWhileLeverUp++; }

#define FILE_WRITE "w"
#define FILE_APPEND "a"
class File
{
public:
  File() {}
  File(const std::string &p) : path(p), open(true) {}
  operator bool() const { return open; }
  size_t size() { return card[path].size(); }
  size_t read(uint8_t *out, size_t n)
  {
    n = std::min(n, card[path].size() - at);
    memcpy(out, card[path].data() + at, n);
    at += n;
    return n;
  }
  size_t print(const char *text)
  {
    size_t n = strlen(text);
    if (cardRoom >= 0) { n = std::min(n, (size_t)cardRoom); cardRoom -= n; }
    card[path].append(text, n);
    return n;
  }
  size_t print(char c) { char text[2] = {c, 0}; return print(text); }
  size_t print(int n) { return print(std::to_string(n).c_str()); }
  size_t print(unsigned long n) { return print(std::to_string(n).c_str()); }
  size_t print(double n, int digits) { char t[32]; snprintf(t, sizeof t, "%.*f", digits, n); return print(t); }
  size_t println(double n, int digits) { return print(n, digits) + print("\r\n"); }
  String getNextFileName()
  {
    auto it = card.upper_bound(last.empty() ? path + "/" : last);
    if (it == card.end() || it->first.rfind(path + "/", 0) != 0) return "";
    last = it->first;
    return last.c_str();
  }
  void close() { open = false; }
private:
  std::string path, last;
  size_t at = 0;
  bool open = false;
};

struct SDStub
{
  bool exists(const char *path) { return card.count(path) > 0; }
  bool remove(const char *path) { return card.erase(path) > 0; }
  File open(const char *path, const char *mode = "r")
  {
    touch();
    std::string p = path;
    if (*mode == 'r' && p != "/shots" && !card.count(p)) return File();
    if (*mode == 'w') card[p] = "";
    return File(p);
  }
};
static SDStub SD;
static bool sdReady = true;

struct PreferencesStub
{
  std::map<std::string, uint32_t> values;
  uint32_t getUInt(const char *key, uint32_t fallback) { return values.count(key) ? values[key] : fallback; }
  void putUInt(const char *key, uint32_t value) { touch(); values[key] = value; }
};
static PreferencesStub preferences;

// ── MQTT ──────────────────────────────────────────────────────────────────
struct MqttStub
{
  bool up = false;
  int sent = 0, breakOff = 0;
  std::map<std::string, std::string> retained;
  std::string lastResult, topic, body;
  size_t expected = 0;
  bool connected() { return up; }
  void disconnect() { up = false; }
  bool publish(const char *t, const char *text, bool retain)
  {
    touch();
    sent++;
    if (!retain) lastResult = text;
    else if (*text) retained[t] = text;
    else retained.erase(t);
    return true;
  }
  bool beginPublish(const char *t, size_t length, bool) { touch(); sent++; topic = t; expected = length; body = ""; return true; }
  size_t write(const uint8_t *data, size_t n)
  {
    if (breakOff > 0) { breakOff--; n /= 2; }
    body.append((const char *)data, n);
    return n;
  }
  int endPublish() { if (body.size() == expected) retained[topic] = body; return 1; }
};
static MqttStub mqttClient;
static void publishCommandResult(const char *topic, const char *text) { mqttClient.publish(topic, text, false); }

// ── Sketch state and display calls that do not matter here ────────────────
static bool scaleConnected = false;
static float currentWeight = 0.0f, flowRate = 0.0f;
static unsigned long lastWeightTime = 0;
static unsigned long activeBrewingStart = 0;
static bool brewTimerActive = false, shotCutOff = false;
static bool cleaningModeActive = false, cleaningRunActive = false, brewPreviewNeedsDraw = false;
static int cleaningShots = 0, cleaningShotsWater = 0, shotCount = 0, brewTemp = 93, steamTemp = 124;
static uint32_t zeroCrossCount = 0, lastZeroCrossCountDebug = 0;
static uint32_t pumpStrokes = 0, mainsCrossings = 0;
static unsigned long lastPumpDebugMs = 0;
static uint32_t testClock = 0;
static uint32_t clockSeconds() { return testClock ? testClock + millis() / 1000 : 0; }

struct ProfilePoint { float seconds, bar; bool jump; };
static ProfilePoint profilePoints[MAX_PROFILE_POINTS];
static int profilePointCount = 0;
static char sdTextBuffer[RECIPE_BODY_MAX_LEN], activeRecipeText[RECIPE_BODY_MAX_LEN];

static bool recipeModeEnabled = true;
static float activeTargetWeight();
static bool recipeInCharge() { return recipeModeEnabled; }
static void saveRememberedShotTime() {}
static void resumeIdleBoilerFill() { pumpShare = 255; }
static void sendNextionCommand(const String &command)
{
  if (command.s.rfind("profileMode.txt=\"", 0) == 0) header = command.s.substr(17, command.s.size() - 18);
}
static void writeRecipePanel() {}
static void writeBrewButtonPicture(int) {}
static void writeBrewTimerColour(uint32_t) {}
static void writeSetBarValue(int) {}
static int pressureToWave(float) { return 0; }
struct NextionStub { void writeNum(const char *, long) {} void writeStr(const char *, const char * = "") {} };
static NextionStub myNex;
