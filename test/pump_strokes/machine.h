// The mains, the pump, the puck and the sensor, for the tests in this folder.
//
// The machine is a guess in round numbers, fitted to nothing but the first
// shots: about 5 ml/s flat out, some 25 ml of headspace, and 2-3 bar/s once that
// is full. So the control is tried on a wide range around it.
#pragma once
#include "pump_strokes.h"

static int failures = 0;
static void check(bool ok, const char *what)
{
  printf("  %s  %s\n", ok ? "PASS" : "FAIL", what);
  if (!ok) failures++;
}

// ── Mains and pump ────────────────────────────────────────────────────────
struct Mains
{
  double halfUs = 10000;     // 50 Hz
  int pulseUs = 0;           // edges this far either side of the crossing, 0 for a single one
  int missEvery = 0;         // drops every n-th crossing
} mains;

static long half = 0;                    // the half-wave we are in, odd ones move the piston
static bool conducting = false;
static long realStrokes = 0;
static long firedHalves = 0;
static uint64_t halfStartUs = 0;
static std::vector<long> strokeAt;

static void gate()
{
  // The end of a half-wave is too short to move anything.
  if (simUs - halfStartUs > 9000) return;
  if (!conducting) { conducting = true; firedHalves++; if (half & 1) { realStrokes++; strokeAt.push_back(half / 2); } }
}

static double nextCrossing = 10000;
static uint64_t lateEdgeUs = 0;
static bool earlyDone = false;
// Runs the mains up to `untilUs`, interrupts included.
static void mainsUntil(uint64_t untilUs)
{
  while (true)
  {
    bool missed = mains.missEvery && half % mains.missEvery == mains.missEvery - 1;
    uint64_t cross = (uint64_t)nextCrossing;
    uint64_t next = cross;
    enum { CROSS, EARLY, LATE, TIMER } what = CROSS;
    if (mains.pulseUs && !earlyDone) { next = cross - mains.pulseUs; what = EARLY; }
    if (lateEdgeUs && lateEdgeUs < next) { next = lateEdgeUs; what = LATE; }
    if (timerDueUs && timerDueUs < next) { next = timerDueUs; what = TIMER; }
    if (next > untilUs) break;
    simUs = next;
    switch (what)
    {
      case EARLY: earlyDone = true; if (!missed) zeroCrossISR(); break;
      case LATE: lateEdgeUs = 0; zeroCrossISR(); break;
      case TIMER: timerDueUs = 0; triacTriggerISR(); break;
      case CROSS:
        half++; halfStartUs = simUs; conducting = false; earlyDone = false;
        nextCrossing += mains.halfUs;
        if (!missed) { if (mains.pulseUs) lateEdgeUs = simUs + mains.pulseUs; else zeroCrossISR(); }
    }
  }
  simUs = untilUs;
}

struct Counted { long real, counted, halves, crossings, edges, longestGap; };
static Counted runFor(double seconds)
{
  long r = realStrokes, h = firedHalves; uint32_t c = pumpStrokes, x = mainsCrossings, e = zeroCrossCount;
  strokeAt.clear();
  mainsUntil(simUs + (uint64_t)(seconds * 1e6));
  long gap = 0;
  for (size_t i = 1; i < strokeAt.size(); i++) gap = std::max(gap, strokeAt[i] - strokeAt[i - 1]);
  return {realStrokes - r, (long)(pumpStrokes - c), firedHalves - h, (long)(mainsCrossings - x), (long)(zeroCrossCount - e), gap};
}

// ── Machine ───────────────────────────────────────────────────────────────
struct Machine
{
  double flat = 5.2, perBar = 0.25;  // ml/s flat out at 0 bar, and lost per bar
  double headspace = 25;             // ml before the pressure can rise
  double compliance = 1.3;           // ml per bar
  double puck = 0.25;                // ml/s per bar let through
  double passMs = 4;                 // one pass of loop()
  double pulse = 0;                  // bar on top while a stroke pushes, as the first coffee shot showed
};
static double bar, filled, throughPuck;

static void startMachine(const Machine &)
{
  bar = filled = throughPuck = 0;
  adc = (int)(0.4 / 3.3 * 4096);
  for (int i = 0; i < 400; i++) getPressure();
  resetStrokeControl();
}

struct Held { double low, high, mean, seen; };   // seen: what the sensor gets on average, pulses included
// Follows `target` for `seconds`; the range is taken from `from` on.
static Held hold(const Machine &m, float target, double seconds, double from)
{
  Held h = {99, 0, 0, 0}; int n = 0;
  uint64_t start = simUs, strokeUs = 0;
  while (simUs - start < seconds * 1e6)
  {
    long before = realStrokes;
    mainsUntil(simUs + (uint64_t)(m.passMs * 1000));
    if (realStrokes != before) strokeUs = simUs;
    double water = (realStrokes - before) * std::max(0.0, m.flat - m.perBar * bar) / 50.0;
    if (filled < m.headspace) { filled += water; bar = 0.4; }
    else
    {
      double out = m.puck * bar * m.passMs / 1000.0;
      throughPuck += out;
      bar = std::max(0.0, bar + (water - out) / m.compliance);
    }
    double age = (simUs - strokeUs) / 10000.0;     // in half-waves
    double seen = bar + (strokeUs && age < 1 ? m.pulse * sin(3.14159 * age) : 0);
    adc = (int)((0.4 + seen * 2.0 / 12.0) / 3.3 * 4096);
    getPressure();               // the weight cut-off reads it once a pass too
    drivePumpByStrokes(target);
    double t = (simUs - start) / 1e6;
    if (t >= from) { h.low = std::min(h.low, bar); h.high = std::max(h.high, bar); h.mean += bar; h.seen += seen; n++; }
  }
  h.mean /= std::max(n, 1);
  h.seen /= std::max(n, 1);
  return h;
}
