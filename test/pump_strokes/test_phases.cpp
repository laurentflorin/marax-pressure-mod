// Phases: whether a recipe that reacts to the puck goes through its phases as
// it should, on pucks from choked to none at all, and whether the pump stays
// inside the limits of the phase it is in.
#include "machine.h"
#include <string>

struct Entry { std::string name, endedBy; double t; float bar, flow, ml; };
static std::vector<Entry> entries;
static uint64_t shotStartUs = 0;
static void shotRecordPhase(const char *name, const char *endedBy)
{
  entries.push_back({name, endedBy, (simUs - shotStartUs) / 1e6, strokeBar, pumpFlow, pumpedMl});
}

static bool parse(std::vector<std::string> lines)
{
  brewPhaseCount = 0;
  for (std::string &line : lines)
    if (!parsePhaseLine(&line[0])) return false;
  return true;
}

struct Sample { double t, bar, seen, flow, target, limit; int phase; };
struct Puck
{
  double perBar = 0.28;     // ml/s per bar
  double headspace = 28;
  double compliance = 1.0;
  double pumpScale = 1.0;   // how far the real pump is off the sketch's ml per stroke
  double pulse = 1.0;       // bar on top while a stroke pushes
  double bump = 0;          // bar read at lever up although the basket is empty, gone after 4.5 s
};

// One shot of up to `seconds`. The puck lets water through as soon as the
// headspace is full; what comes through is in the cup.
static std::vector<Sample> pull(const Puck &p, double seconds)   // 1 ms a pass
{
  std::vector<Sample> out;
  entries.clear();
  activeRecipe.pump = PUMP_STROKES;
  bar = filled = throughPuck = 0;
  currentWeight = 0;
  adc = (int)(0.4 / 3.3 * 4096);
  for (int i = 0; i < 400; i++) getPressure();
  setPumpStrokes(0);
  mainsUntil(simUs + 100000);
  shotStartUs = simUs;
  resetStrokeControl();
  startPhases();
  uint64_t strokeUs = 0, nextSample = simUs;
  const double pass = 0.001;
  double water = 0;
  while (simUs - shotStartUs < seconds * 1e6)
  {
    long before = realStrokes;
    mainsUntil(simUs + (uint64_t)(pass * 1e6));
    if (realStrokes != before) strokeUs = simUs;
    double in = (realStrokes - before) * p.pumpScale * std::max(0.0, 0.131 - 0.0082 * bar);
    water += in;
    if (filled < p.headspace) { filled += in; bar = 0.4; }
    else
    {
      double through = p.perBar * bar * pass;
      throughPuck += through;
      bar = std::max(0.0, bar + (in - through) / p.compliance);
    }
    double age = (simUs - strokeUs) / 10000.0;
    double seen = bar + (strokeUs && age < 1 ? p.pulse * sin(3.14159 * age) : 0);
    if (filled < p.headspace) seen += p.bump * std::max(0.0, 1 - (simUs - shotStartUs) / 4.5e6);
    adc = (int)((0.4 + seen * 2.0 / 12.0) / 3.3 * 4096);
    currentWeight = throughPuck;
    runPhases();
    if (simUs >= nextSample)
    {
      nextSample += 100000;
      out.push_back({(simUs - shotStartUs) / 1e6, bar, strokeBar, pumpFlow, phaseRun.bar, phaseRun.flow, phaseRun.index});
    }
  }
  entries.push_back({"end", "", (simUs - shotStartUs) / 1e6, strokeBar, pumpFlow, pumpedMl});
  filled = water;   // for the comparison with what was worked out
  return out;
}

static std::string course()
{
  std::string s;
  for (size_t i = 0; i + 1 < entries.size(); i++) s += (i ? " " + entries[i].endedBy + "> " : "") + entries[i].name;
  return s;
}
static void show()
{
  for (const Entry &e : entries)
    printf("      %5.1f s  %-10s %-5s %4.1f bar  %4.1f ml/s  %5.1f ml\n", e.t, e.name.c_str(), e.endedBy.c_str(), e.bar, e.flow, e.ml);
}
static double highest(const std::vector<Sample> &s, int phase)
{
  double h = 0;
  for (const Sample &x : s) if (phase < 0 || x.phase == phase) h = std::max(h, x.bar);
  return h;
}

// The course of "Adaptive v3", a profile that comes with GaggiMate.
static const std::vector<std::string> ADAPTIVE = {
  "phase,Prefill,5,flow=8",
  "phase,Fill,12,flow=8,bar>3",
  "phase,Compress,12,bar=3,flow=6.8,flow<3",
  "phase,Drip,6,off",
  "phase,Pressurize,6,bar=11,flow=3.5,ramp=6,bar>7.7",
  "phase,Extraction,60,flow=3.5,bar=8.6,ramp=60,from=measured",
};

// The course of "Clever Lever [Automatic Pro] v3.6" by modsmthng, a profile for
// GaggiMate, fitted to this machine: the Prefill is added, two phases that
// drive the pump alike are one, and the fall from 9 to 4 bar over the water
// pumped is in three parts.
static const std::vector<std::string> CLEVER = {
  "phase,Prefill,8,flow=6,bar=2,ml>22",
  "phase,Fill,15,flow=6,bar=2,bar>1.2",
  "phase,Saturate,10,flow=6,bar=2,flow<1.1,ml>20,g>4",
  "phase,Stabilize,3,flow=6,bar=1.8,flow>1.4,g>4",
  "phase,Bloom,20,flow=6,bar=1.9,ml>1,g>4",
  "phase,Extract,25,bar=9,bar>8.8,ml>30,g>20",
  "phase,Decline 1,25,bar=7.3,ramp=6,ml>12",
  "phase,Decline 2,25,bar=5.7,ramp=6,ml>12",
  "phase,Decline 3,60,bar=4,ramp=6",
};

int main()
{
  mains = {10000, 600, 0};
  scaleConnected = true;
  char text[200];

  printf("\nAdaptive v3, from a fine puck to a coarse one\n");
  check(parse(ADAPTIVE) && brewPhaseCount == 6, "all six phases are read");
  for (double perBar : {0.1, 0.2, 0.28, 0.4})
  {
    Puck p; p.perBar = perBar;
    auto s = pull(p, 60);
    printf("    %.2f ml/s per bar: %s\n", perBar, course().c_str());
    show();
    snprintf(text, sizeof text, "%.2f ml/s per bar: every phase is reached, in order", perBar);
    check(entries.size() == 7 && entries[6].name == "end", text);
    snprintf(text, sizeof text, "the pump switches to 3 bar as the pressure gets there, and stays below %.1f", highest(s, 2));
    check(entries[2].endedBy == "bar" && entries[2].bar >= 3 && highest(s, 2) < 4.2, text);
    check(entries[3].endedBy == "flow" && entries[3].flow <= 3, "3 bar is held until the flow has dropped to 3 ml/s");
    snprintf(text, sizeof text, "the extraction is held at 8.6 bar or below, highest %.2f", highest(s, 5));
    check(highest(s, 5) < 8.9, text);
    double off = 0;
    for (const Sample &x : s) if (x.phase == 4 || (x.phase == 5 && x.t > entries[5].t + 1)) off = std::max(off, x.flow - x.limit);
    double first = 0;
    for (const Sample &x : s) if (x.phase == 5) { first = x.limit; break; }
    snprintf(text, sizeof text, "the extraction starts at the flow there was: asks for %.1f, was %.1f", first, entries[5].flow);
    check(fabs(first - entries[5].flow) < 0.1, text);
    snprintf(text, sizeof text, "nor above the flow asked for, by more than %.2f ml/s", off);
    check(off < 0.35, text);
    // The pulses are in the sketch's pressure, but not in what this pump gives.
    p.pulse = 0;
    pull(p, 60);
    snprintf(text, sizeof text, "%.1f ml worked out, %.1f pumped", entries.back().ml, filled);
    check(fabs(entries.back().ml / filled - 1) < 0.015, text);
  }

  printf("\nClever Lever, which decides at 1-2 bar\n");
  check(parse(CLEVER) && brewPhaseCount == 9, "all nine phases are read");
  // At lever up the sensor has read up to 1.8 bar with the basket still empty.
  // Taken for a full basket, that would skip the whole pre-infusion.
  for (double bump : {0.0, 1.3, 1.8})
    for (double perBar : {0.12, 0.24, 0.35})
    {
      Puck p; p.bump = bump; p.perBar = perBar; p.headspace = 31;
      auto s = pull(p, 90);
      printf("    %.1f bar at lever up, %.2f ml/s per bar: %s\n", bump, perBar, course().c_str());
      snprintf(text, sizeof text, "the basket is full when the pressure counts: Fill ends with %.0f ml pumped", entries[2].ml);
      check(entries.size() == 10 && entries[1].endedBy == "ml" && entries[2].endedBy == "bar" && entries[2].ml > 28, text);
      double soak = entries[5].t - entries[2].t, high = 0;
      for (int phase = 0; phase < 5; phase++) high = std::max(high, highest(s, phase));
      snprintf(text, sizeof text, "then the puck soaks for %.1f s at no more than %.1f bar", soak, high);
      // This puck fills up several times as fast as real ones, which rise by
      // 0.5-0.8 bar/s here, so it goes further past 2 bar than they do.
      check(soak > 4 && high < 3.0, text);
      snprintf(text, sizeof text, "9 bar is reached and not overshot: %.2f", highest(s, -1));
      check(highest(s, -1) > 8.4 && highest(s, -1) < 9.3, text);
      snprintf(text, sizeof text, "and falls to 4 over the water: %.1f and %.1f ml", entries[7].ml - entries[6].ml, entries[8].ml - entries[7].ml);
      check(s.back().target == 4 && fabs(entries[7].ml - entries[6].ml - 12) < 0.5, text);
    }
  parse(ADAPTIVE);

  printf("\npucks that are off the scale\n");
  {
    Puck choked; choked.perBar = 0.005;
    auto s = pull(choked, 60);
    printf("    choked: %s\n", course().c_str());
    snprintf(text, sizeof text, "choked: goes through every phase, highest %.1f bar", highest(s, -1));
    check(entries.size() == 7 && highest(s, -1) < 9.3, text);

    Puck gusher; gusher.perBar = 1.6;
    s = pull(gusher, 60);
    printf("    gusher: %s\n", course().c_str());
    check(entries.size() == 7, "a gusher does too, on time instead of pressure");
    check(entries[3].endedBy == "time" || entries[2].endedBy == "time", "and 3 bar at more than 3 ml/s is not taken for a settled puck");

    // Just more than 3 ml/s at 3 bar: the pump throttles as the pressure gets
    // there, and for a moment the flow is lower than what the puck takes.
    for (double perBar : {1.15, 1.25})
      for (double compliance : {0.7, 1.0, 1.5, 2.5})
      {
        Puck coarse; coarse.perBar = perBar; coarse.compliance = compliance;
        pull(coarse, 40);
        snprintf(text, sizeof text, "%.2f ml/s per bar, %.1f ml per bar of give: 3 bar is held for its 12 s, not cut by the dip (%s)",
                 perBar, compliance, entries[3].endedBy.c_str());
        check(entries[3].endedBy == "time", text);
      }

    // The lever goes up again on a basket that is still full.
    Puck full; full.headspace = 0; full.perBar = 0.02;
    s = pull(full, 30);
    snprintf(text, sizeof text, "a full basket under a phase without a pressure: %.1f bar at the most", highest(s, 0));
    check(highest(s, 0) < 9.4, text);
  }

  printf("\na pump that gives other than the sketch thinks\n");
  for (double scale : {0.8, 1.2})
  {
    Puck p; p.pumpScale = scale;
    pull(p, 60);
    snprintf(text, sizeof text, "%+.0f %%: the same course", (scale - 1) * 100);
    check(course() == "Prefill time> Fill bar> Compress flow> Drip time> Pressurize bar> Extraction" ||
          course() == "Prefill time> Fill bar> Compress flow> Drip time> Pressurize time> Extraction", text);
  }

  printf("\nends\n");
  {
    Puck p;
    parse({"phase,A,20,flow=4,ml>10", "phase,B,20,bar=4,g>5", "phase,C,3,bar=5", "phase,D,1,bar=6"});
    pull(p, 40);
    show();
    check(entries[1].endedBy == "ml" && fabs(entries[1].ml - 10) < 0.3, "water pumped");
    check(entries[2].endedBy == "g" && entries[2].ml > 25, "grams in the cup");
    check(entries[3].endedBy == "time" && fabs(entries[3].t - entries[2].t - 3) < 0.1, "time");
    check(entries.size() == 5 && fabs(strokeBar - 6) < 0.3, "the last phase goes on after its time");

    scaleConnected = false;
    pull(p, 40);
    check(entries[2].endedBy == "time" && fabs(entries[2].t - entries[1].t - 20) < 0.1, "without the scale a phase that waits for grams ends on time");
    scaleConnected = true;

    parse({"phase,A,20,flow=4,ml>10", "phase,B,20,flow=4,ml>10", "phase,C,5,off"});
    pull(p, 20);
    check(entries[2].endedBy == "ml" && fabs(entries[2].ml - 20) < 0.6, "water is counted from the start of each phase");

    Puck open; open.perBar = 0.5; open.pulse = 0;
    for (const char *flow : {"1.1", "2", "3.5"})
    {
      parse({std::string("phase,A,60,flow=") + flow});
      pull(open, 40); double early = filled;
      pull(open, 50);
      snprintf(text, sizeof text, "%s ml/s asked for, %.2f pumped", flow, (filled - early) / 10);
      check(fabs((filled - early) / 10 / atof(flow) - 1) < 0.04, text);
    }

    open.perBar = 0.6; open.compliance = 0.7; open.pulse = 1.0;
    parse({"phase,A,20,bar=4", "phase,B,6,flow=1", "phase,C,20,bar=2"});
    double over = highest(pull(open, 45), 2);
    snprintf(text, sizeof text, "after a phase held back by its flow the pressure is not overshot: %.2f for 2 bar", over);
    check(over < 2.15, text);

    parse({"phase,A,8,flow=5,bar>2", "phase,B,8,bar=6,ramp=4", "phase,C,8,bar=2,ramp=4,from=measured", "phase,D,60,bar=2"});
    p.perBar = 0.4;
    auto s = pull(p, 40);
    auto at = [&](double t) { for (auto &x : s) if (x.t >= t) return x; return s.back(); };
    double b = entries[1].t, c = entries[2].t;
    snprintf(text, sizeof text, "a ramp starts at the target before, here none: %.1f bar half way, %.1f at the end", at(b + 2).target, at(b + 5).target);
    check(fabs(at(b + 2).target - 3) < 0.2 && at(b + 5).target == 6, text);
    snprintf(text, sizeof text, "or at the reading: %.1f bar half way down from %.1f", at(c + 2).target, entries[2].bar);
    check(fabs(at(c + 2).target - (entries[2].bar + 2) / 2) < 0.2, text);
  }

  printf("\nlines that are refused\n");
  for (const char *line : {"phase,X,5", "phase,X,0,bar=3", "phase,X,five,bar=3", "phase,X,5,bar=3,off", "phase,X,5,ramp=3",
                           "phase,X,5,bar=3,flow", "phase,X,5,bar=3,temp=93", "phase,X,5,bar=3,bar>", "phase,X,5,bar=3,bar>7x",
                           "phase,X,5,bar=3,ml<4", "phase,X,5,bar=-3", "phase,X,5,bar=3,volume>4",
                           "phase,X,5,bar=3,bar>1,bar>2,bar>3,bar>4,bar>5"})
    check(!parse({line}), line);
  check(!parse(std::vector<std::string>(MAX_PHASES + 1, "phase,X,5,bar=3")), "more phases than there is room for");

  printf("\n%s\n", failures ? "FAILURES" : "all checks passed");
  return failures != 0;
}
