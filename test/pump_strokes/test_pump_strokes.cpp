// Pump strokes: whether whole mains cycles reach the pump, evenly spread and
// counted right whatever the dimmer's signal looks like, and whether the
// pressure settles where the curve wants it.
#include "machine.h"

static void shotRecordPhase(const char *, const char *) {}

static void strokesWith(const char *what, Mains m, bool exact)
{
  printf("\n%s\n", what);
  mains = m;
  setPumpBrightness(0);
  runFor(1);
  for (int share : {255, 191, 128, 64, 26})
  {
    setPumpStrokes(share);
    runFor(0.5);
    Counted n = runFor(20);
    double wanted = 20 * 1e6 / (2 * m.halfUs) * share / 255.0;
    char text[128];
    snprintf(text, sizeof text, "%3d%%: %ld strokes, %ld counted, %.0f wanted, longest gap %ld cycles",
             share * 100 / 255, n.real, n.counted, wanted, n.longestGap);
    bool ok = labs(n.real - n.counted) <= (exact ? 1 : wanted * 0.06) && fabs(n.counted - wanted) <= (exact ? 1.5 : wanted * 0.06);
    if (exact) ok = ok && n.longestGap <= 255 / share + 1 && labs(n.halves - 2 * n.real) <= 2;
    check(ok, text);
  }
}

int main()
{
  strokesWith("one edge per crossing", {10000, 0, 0}, true);
  strokesWith("two edges per crossing", {10000, 600, 0}, true);
  strokesWith("mains running 0.4 % fast", {9960, 600, 0}, true);
  strokesWith("mains running 0.4 % slow", {10040, 0, 0}, true);
  strokesWith("a crossing missed now and then", {10000, 0, 41}, false);

  printf("\nwhat the record says about the signal\n");
  mains = {10000, 600, 0};
  Counted n = runFor(10);
  check(labs(n.edges - 2000) <= 2 && labs(n.crossings - 1000) <= 1, "two edges per crossing: 200 edges, 100 crossings a second");
  mains = {10000, 0, 0};
  runFor(0.1);

  printf("\ngetting out of it\n");
  setPumpStrokes(128); runFor(1);
  setPumpBrightness(0); runFor(0.02);
  n = runFor(5);
  check(n.halves == 0 && n.counted == 0, "off is off");
  setPumpStrokes(128); runFor(1);
  setPumpBrightness(255); runFor(0.02);
  n = runFor(5);
  check(labs(n.halves - 500) <= 1 && n.counted == 0, "full power is every half-wave again, and nothing is counted");
  setPumpStrokes(128); runFor(1);
  setPumpBrightness(128); runFor(0.02);
  n = runFor(5);
  check(labs(n.halves - 500) <= 1 && n.counted == 0, "dimming trims every half-wave again");
  setPumpStrokes(0); runFor(0.02);
  n = runFor(5);
  check(n.halves == 0, "a share of nothing is off too");

  printf("\nholding the curve\n");
  activeRecipe.pump = PUMP_STROKES;
  for (double puck : {0.05, 0.15, 0.3, 0.45})
    for (float target : {2.0f, 6.0f, 9.0f})
    {
      Machine m; m.puck = puck;
      if (puck * target > 0.85 * (m.flat - m.perBar * target)) continue;  // more than the pump gives
      startMachine(m);
      Held all = hold(m, target, 25, 0), end = hold(m, target, 5, 0);
      char text[128];
      snprintf(text, sizeof text, "%.0f bar, %.1f ml/s: settles at %.2f (%.2f-%.2f), highest on the way %.2f",
               target, puck * target, end.mean, end.low, end.high, all.high);
      check(fabs(end.mean - target) < 0.15 && end.high - end.low < 0.5 && all.high < target + 0.8, text);
    }

  printf("\nmachines that differ from the guess, at 8 bar and about 2 ml/s\n");
  struct { const char *what; Machine m; } others[] = {
    {"twice the pump",            {10.4, 0.5, 25, 1.3, 0.25, 4}},
    {"stiffer, half the give",    {5.2, 0.25, 25, 0.65, 0.25, 4}},
    {"softer, twice the give",    {5.2, 0.25, 25, 2.6, 0.25, 4}},
    {"a quick loop, 1 ms",        {5.2, 0.25, 25, 1.3, 0.25, 1}},
    {"a slow loop, 12 ms",        {5.2, 0.25, 25, 1.3, 0.25, 12}},
  };
  for (auto &o : others)
  {
    startMachine(o.m);
    Held all = hold(o.m, 8, 25, 0), end = hold(o.m, 8, 5, 0);
    char text[128];
    snprintf(text, sizeof text, "%s: settles at %.2f (%.2f-%.2f), highest %.2f", o.what, end.mean, end.low, end.high, all.high);
    check(fabs(end.mean - 8) < 0.15 && end.high - end.low < 0.6 && all.high < 9.0, text);
  }

  printf("\na pressure pulse with every stroke, whenever the lever goes up\n");
  for (int leverMs : {0, 4, 8, 12, 16})
  {
    Machine m; m.pulse = 1.6; m.passMs = 0.1;
    startMachine(m);
    mainsUntil(simUs + leverMs * 1000);
    hold(m, 7, 12, 0);
    Held end = hold(m, 7, 12, 0);
    char text[128];
    snprintf(text, sizeof text, "%2d ms into the mains cycle: settles at %.2f, pulses included", leverMs, end.seen);
    check(fabs(end.seen - 7) < 0.1, text);
  }

  printf("\na pause in the curve\n");
  {
    Machine m;
    startMachine(m);
    hold(m, 3, 8, 0);
    long before = realStrokes;
    hold(m, 0, 10, 0);
    check(realStrokes - before <= 1, "no strokes while the curve is at 0");
    Held all = hold(m, 8, 15, 0);
    check(all.high < 8.8, "and no overshoot from what was built up before it");
  }

  printf("\nmeasuring by percent\n");
  {
    activeRecipe.pump = PUMP_PERCENT;
    Machine m; m.headspace = 1e9;   // water running through an empty basket
    startMachine(m);
    for (float curve : {10.0f, 7.5f, 5.0f, 2.5f, 0.0f})
    {
      hold(m, curve, 1, 0);
      long before = realStrokes;
      hold(m, curve, 10, 0);
      char text[80];
      snprintf(text, sizeof text, "%4.1f on the curve: %ld strokes in 10 s", curve, realStrokes - before);
      check(labs(realStrokes - before - lround(curve * 50)) <= 2, text);
    }
    Machine blind; blind.puck = 0; blind.headspace = 5;
    startMachine(blind);
    Held h = hold(blind, 10, 20, 0);
    char text[80];
    snprintf(text, sizeof text, "against a closed basket it stops by itself, highest %.1f bar", h.high);
    check(h.high < 10.0 && h.high > 8.5, text);
  }

  printf("\n%s\n", failures ? "FAILURES" : "all checks passed");
  return failures != 0;
}
