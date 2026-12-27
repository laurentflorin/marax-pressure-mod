// Reads a recipe on stdin the way loadRecipe() does and prints what the
// firmware made of it: the recipe fields and phases, then its target pressure at
// regular intervals. Used by test/card/run.sh to check that the recipe card reads a
// recipe exactly as the machine does.
#include "profile_core.h"
#include <iostream>
#include <sstream>

int main() {
  std::stringstream buffer;
  buffer << std::cin.rdbuf();
  std::string text = buffer.str();

  profilePointCount = 0;
  brewPhaseCount = 0;
  resetRecipeScratch("recipe");
  if (!parseBodyLines(text.c_str()) || profilePointCount < PROFILE_MIN_POINTS) {
    std::printf("rejected\n");
    return 1;
  }

  std::printf("name=%s\n", recipeScratch.name);
  std::printf("grind=%s\n", recipeScratch.grind);
  std::printf("dose=%.1f\n", recipeScratch.dose);
  std::printf("yield=%.1f\n", recipeScratch.yield);
  std::printf("temp=%s\n", recipeScratch.temp == RECIPE_TEMP_UNSET ? "" : recipeTempLabel(recipeScratch.temp));
  std::printf("pump=%d\n", recipeScratch.pump);
  for (int i = 0; i < brewPhaseCount; i++) {
    const BrewPhase &phase = brewPhases[i];
    const char *lead = phase.off ? "off" : phase.flowLeads ? "flow" : "bar";
    // Where a ramp starts means nothing without one.
    std::printf("phase%d=%s|%.2f|%s|%.2f|%.2f|%.2f|%d", i + 1, phase.name, phase.seconds, lead, phase.bar, phase.flow,
                phase.rampSeconds, phase.fromMeasured && phase.rampSeconds > 0.0f && !phase.off);
    for (int e = 0; e < phase.endCount; e++) {
      const char what = phase.ends[e].what;
      std::printf("|%s%c%.2f", what == 'b' ? "bar" : what == 'f' ? "flow" : what == 'm' ? "ml" : "g",
                  phase.ends[e].above ? '>' : '<', phase.ends[e].value);
    }
    std::printf("\n");
  }
  std::printf("---\n");

  for (float t = 0.0f; t <= profileTotalSeconds() + 10.0f; t += 0.25f) {
    std::printf("%.2f %.4f\n", t, profileTargetPressureAt(t));
  }
  return 0;
}
