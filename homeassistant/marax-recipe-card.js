/*
 * Mara X recipe card
 * https://github.com/laurentflorin/marax-pressure-mod
 *
 * Three cards in one file:
 *   marax-bean-card      the beans, each with its dose and the profile it uses
 *   marax-profile-card   the profiles: pressure curves, or phases that react to
 *                        the puck
 *   marax-recipe-card    the older page that has both in one recipe
 *
 * They keep the recipes on the controller's SD card: one per coffee, each with the
 * grinder setting, dose, yield, temperature switch position and its own
 * pressure curve, or phases that react to the puck. Up to three of them can be put on the machine's home screen,
 * where a tap sets the machine up for that recipe and opens the brew page.
 * Details of the beans can be noted in the same file; the machine ignores them.
 *
 * It talks to the firmware over MQTT directly, and the body it sends is the
 * CSV the firmware writes to the card, so what is edited here is byte for byte
 * what is stored.
 *
 * Topics (the `prefix` option changes the `marax` part):
 *   marax/recipe/list            subscribed — comma-separated recipe file names
 *   marax/recipe/body/<name>     subscribed — each recipe's CSV
 *   marax/recipe/active          subscribed — the recipe in charge, or "(none)"
 *   marax/recipe/home            subscribed — the three home tiles, comma separated
 *   marax/recipe/mode            subscribed — brew by recipe, ON or OFF
 *   marax/recipe/result          subscribed — the answer to the last command
 *   marax/recipe/select          published  — set the machine up for a recipe
 *   marax/recipe/save/<name>     published  — write a recipe to the card
 *   marax/recipe/delete/<name>   published  — remove one
 *   marax/recipe/home/set        published  — assign the home tiles
 *   marax/recipe/mode/set        published  — switch brew by recipe on or off
 *   marax/profiles/<name>        both, retained — the profiles; the machine does
 *                                not read them
 *
 * Install: copy to <config>/www/marax-recipe-card.js, then add it under
 * Settings → Dashboards → Resources as /local/marax-recipe-card.js
 * (JavaScript module).
 */

const MAX_BAR = 12;
const MIN_VISIBLE_SECONDS = 30;
const MAX_SECONDS = 600;
const MAX_POINTS = 16;          // must match MAX_PROFILE_POINTS in the firmware
const TIME_SNAP = 0.5;
const PRESSURE_SNAP = 0.1;
const HOME_SLOTS = 3;           // must match RECIPE_HOME_SLOTS
const NAME_MAX_BYTES = 31;      // RECIPE_NAME_MAX_LEN - 1
const GRIND_MAX_BYTES = 15;     // RECIPE_GRIND_MAX_LEN - 1
const STEM_MAX_LENGTH = 26;     // what sanitizeRecipeStem() leaves room for
const DOSE_MAX = 40;            // RECIPE_DOSE_MAX_G
const YIELD_MAX = 150;          // RECIPE_YIELD_MAX_G
const NONE_OPTION = "(none)";   // RECIPE_NONE_OPTION
const COMMAND_TIMEOUT_MS = 8000;
const TEMPERATURES = ["0", "I", "II"];
const BODY_MAX_BYTES = 1023;    // RECIPE_BODY_MAX_LEN - 1
const LINE_MAX_BYTES = 127;     // RECIPE_LINE_MAX_LEN - 1, the key included
const MAX_PHASES = 10;          // these five as in the firmware
const PHASE_NAME_MAX_BYTES = 19; // PHASE_NAME_MAX_LEN - 1
const PHASE_MAX_ENDS = 4;
const PHASE_MAX_FLOW = 10;
const PHASE_DEFAULT_MAX_BAR = 9;

// What can end a phase, as the file writes it.
const PHASE_ENDS = [
  { sign: "bar>", label: "pressure reaches", unit: "bar", value: 3, max: MAX_BAR },
  { sign: "bar<", label: "pressure falls to", unit: "bar", value: 1, max: MAX_BAR },
  { sign: "flow>", label: "flow rises to", unit: "ml/s", value: 1.5, max: PHASE_MAX_FLOW },
  { sign: "flow<", label: "flow falls to", unit: "ml/s", value: 1, max: PHASE_MAX_FLOW },
  { sign: "ml>", label: "water pumped", unit: "ml", value: 10, max: 1000 },
  { sign: "g>", label: "in the cup", unit: "g", value: 4, max: 1000 },
];

// What is known about the coffee itself. The firmware ignores these keys, so
// they never change how a shot runs; they are kept for comparing shots later.
// In the order they are written to the file. Yes/no keys are only written
// when they are ticked. The roaster_ keys hold what the roaster recommends and
// set nothing in the recipe.
const BEAN_FIELDS = [
  { key: "bean_roaster", label: "Roaster", type: "text" },
  { key: "bean_origin", label: "Origin", type: "text" },
  { key: "bean_variety", label: "Variety", type: "text", placeholder: "e.g. Geisha" },
  { key: "bean_process", label: "Process", type: "text", options: ["washed", "natural", "honey", "anaerobic"] },
  { key: "bean_roast", label: "Roast", type: "select",
    options: ["light", "medium-light", "medium", "medium-dark", "dark"] },
  { key: "bean_robusta", label: "Robusta", type: "number", suffix: "%", min: 0, max: 100 },
  { key: "bean_decaf", label: "Decaf", type: "check" },
  { key: "bean_roasted", label: "Roasted", type: "date" },
  { key: "bean_opened", label: "Opened", type: "date" },
  { key: "bean_frozen", label: "Beans frozen", type: "check" },
  { key: "prep_spray", label: "Sprayed before grinding", type: "check" },
  { key: "bean_bag" },            // counted by the New bag button
  { key: "bean_was" },            // recipes this bean had before, whose shots are its own
  { key: "roaster_dose", label: "Dose", type: "number", suffix: "g", min: 1, max: DOSE_MAX },
  { key: "roaster_yield", label: "Yield", type: "number", suffix: "g", min: 1, max: YIELD_MAX },
  { key: "roaster_time", label: "Time", type: "text", suffix: "s", placeholder: "25-30", short: true },
  { key: "roaster_temp", label: "Water", type: "number", suffix: "°C", min: 60, max: 100 },
];
const BEAN_KEYS = new Set(BEAN_FIELDS.map((field) => field.key));

// Curves a new recipe can start from, besides the other recipes. Each is only
// a starting point: the copy in the recipe is edited freely afterwards.
const STARTER_CURVES = [
  { name: "Classic 9 bar", points: [
    { t: 0, p: 9, jump: false }, { t: 30, p: 9, jump: false }] },
  { name: "Pre-infusion ramp", points: [
    { t: 0, p: 2, jump: false }, { t: 8, p: 2, jump: false }, { t: 13, p: 9, jump: false },
    { t: 33, p: 9, jump: false }] },
  { name: "Blooming", points: [
    { t: 0, p: 3, jump: false }, { t: 5, p: 0, jump: true }, { t: 15, p: 9, jump: true },
    { t: 40, p: 9, jump: false }] },
  { name: "Declining", points: [
    { t: 0, p: 9, jump: false }, { t: 16, p: 9, jump: false }, { t: 36, p: 5, jump: false },
    { t: 46, p: 5, jump: false }] },
  { name: "Hold, jump, ramp down", points: [
    { t: 0, p: 3, jump: false }, { t: 8, p: 9, jump: true }, { t: 16, p: 9, jump: false },
    { t: 26, p: 6, jump: false }, { t: 34, p: 6, jump: false }] },
  { name: "Staircase", points: [
    { t: 0, p: 4, jump: false }, { t: 8, p: 6, jump: true }, { t: 20, p: 9, jump: true },
    { t: 35, p: 7, jump: true }, { t: 40, p: 7, jump: true }] },
  { name: "Slayer style", points: [
    { t: 0, p: 1, jump: false }, { t: 25, p: 9, jump: true }, { t: 40, p: 6, jump: true },
    { t: 50, p: 3, jump: true }, { t: 55, p: 3, jump: true }] },
];

// Phases a recipe can start from, besides those of the other recipes.
const STARTER_PHASES = [
  { name: "Fill, soak, pour", lines: [
    "phase,Fill,15,flow=6,bar>2",
    "phase,Soak,10,bar=2,flow<1",
    "phase,Ramp,8,bar=9,ramp=4,bar>8.5",
    "phase,Pour,60,bar=9,flow=2.5"] },
  { name: "Bloom, then falling pressure", lines: [
    "phase,Fill,15,flow=6,bar>3",
    "phase,Bloom,10,off",
    "phase,Ramp,8,bar=9,ramp=4,bar>8.5",
    "phase,Decline,40,bar=5,ramp=30"] },
];

const PLOT = { left: 38, right: 12, top: 12, bottom: 26 };
const VIEW = { width: 520, height: 260 };

function snap(value, step) {
  return Math.round(value / step) * step;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function stripBom(text) {
  return String(text).replace(/^﻿/, "");
}

// The part of a line after its key, as the firmware reads text values: to the
// end of the line, commas included, without surrounding blanks.
function valueAfterKey(line) {
  const comma = line.indexOf(",");
  return comma < 0 ? "" : line.slice(comma + 1).trim();
}

function parsePointLine(line) {
  const fields = line.split(",");
  const t = parseFloat(fields[1]);
  const p = parseFloat(fields[2]);
  if (!Number.isFinite(t) || !Number.isFinite(p)) return null;
  return {
    t: clamp(t, 0, MAX_SECONDS),
    p: clamp(p, 0, MAX_BAR),
    jump: (fields[3] || "ramp").trim() === "jump",
  };
}

// Mirrors parseRecipeTemp() in the firmware, but keeps the label.
function normaliseTemp(value) {
  const v = String(value || "").trim();
  if (v === "0") return "0";
  if (v === "I" || v === "1") return "I";
  if (v === "II" || v === "2") return "II";
  return "";
}

/*
 * A recipe as the firmware reads it (parseRecipeLine). Lines the card does not
 * know are kept verbatim and written back, so a note added to the file by hand
 * survives an edit here.
 */
function parseRecipeCsv(text) {
  const recipe = { name: "", grind: "", dose: 0, yield: 0, temp: "", bean: {}, profile: null, ratio: 0,
                   points: [], phases: [], extra: [] };
  const phaseLines = [];
  let fixedLine = "";
  for (const rawLine of stripBom(text).split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const key = line.split(",")[0].trim();
    if (key === "point") {
      const point = parsePointLine(line);
      if (point) recipe.points.push(point);
    } else if (key === "phase") {
      phaseLines.push(line);
    } else if (key === "name") {
      recipe.name = valueAfterKey(line);
    } else if (key === "grind") {
      recipe.grind = valueAfterKey(line);
    } else if (key === "dose") {
      recipe.dose = clamp(parseFloat(valueAfterKey(line)) || 0, 0, DOSE_MAX);
    } else if (key === "yield") {
      recipe.yield = clamp(parseFloat(valueAfterKey(line)) || 0, 0, YIELD_MAX);
    } else if (key === "temp") {
      recipe.temp = normaliseTemp(valueAfterKey(line));
    } else if (key === "profile" && /^[^,]+,[^,]+,./.test(valueAfterKey(line))) {
      const [stem, rev, ...name] = valueAfterKey(line).split(",");
      recipe.profile = { stem, rev, name: name.join(",") };
    } else if (key === "ratio" && phaseNumber(valueAfterKey(line)) > 0) {
      recipe.ratio = phaseNumber(valueAfterKey(line));
    } else if (key === "fixed") {
      fixedLine = line;
    } else if (BEAN_KEYS.has(key)) {
      if (valueAfterKey(line) !== "") recipe.bean[key] = valueAfterKey(line);
    } else {
      recipe.extra.push(line);
    }
  }
  // All or none. Phases with one missing would brew something else, so they are
  // carried along as they are when there is a line the card cannot show.
  const phases = phaseLines.map(parsePhaseLine);
  if (phases.includes(null)) {
    recipe.extra.push(...phaseLines);
    if (fixedLine) recipe.extra.push(fixedLine);
    recipe.phasesUnread = true;
  } else {
    recipe.phases = phases;
    for (const place of valueAfterKey(fixedLine).split(" ")) {
      const [phase, end] = place.split(".").map(Number);
      if (phases[phase - 1] && phases[phase - 1].ends[end - 1]) phases[phase - 1].ends[end - 1].fixed = true;
    }
  }
  return recipe;
}

// A number the way both sides write it, or NaN.
function phaseNumber(text) {
  return /^(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
}

/*
 * One phase as parsePhaseLine() in the firmware reads it, or null when the card
 * cannot show it exactly. `lead` is what the phase aims for, the other of bar
 * and flow is its limit, and 0 stands for not given.
 */
function parsePhaseLine(line) {
  const [, name, seconds, ...options] = line.split(",").filter((field) => field !== "");
  const phase = { name: (name || "").trim(), seconds: phaseNumber(seconds || ""), lead: "", bar: 0, flow: 0,
                  ramp: 0, fromMeasured: false, ends: [] };
  if (!phase.name || !(phase.seconds > 0)) return null;
  for (const option of options) {
    const match = /^([a-z]+)([=<>])(.+)$/.exec(option);
    const value = match ? phaseNumber(match[3]) : NaN;
    if (option === "off") {
      phase.lead = "off";
    } else if (option === "from=measured") {
      phase.fromMeasured = true;
    } else if (!(value >= 0)) {
      return null;
    } else if (option.startsWith("ramp=")) {
      phase.ramp = Math.min(value, MAX_SECONDS);
    } else if (option.startsWith("bar=") || option.startsWith("flow=")) {
      if (value === 0) return null;
      const what = match[1];
      phase[what] = Math.min(value, what === "bar" ? MAX_BAR : PHASE_MAX_FLOW);
      if (phase.lead === "") phase.lead = what;
    } else {
      const sign = match[1] + match[2];
      if (!PHASE_ENDS.some((end) => end.sign === sign) || phase.ends.length === PHASE_MAX_ENDS) return null;
      phase.ends.push({ sign, value: Math.min(value, 1000) });
    }
  }
  phase.seconds = Math.min(phase.seconds, MAX_SECONDS);
  if (phase.lead === "" || (phase.lead === "off" && (phase.bar || phase.flow))) return null;
  return phase;
}

function formatPhaseLine(phase) {
  const number = (value) => String(Math.round((value || 0) * 100) / 100);
  const fields = ["phase", phase.name.trim(), number(phase.seconds)];
  if (phase.lead === "off") {
    fields.push("off");
  } else {
    const limit = phase.lead === "bar" ? "flow" : "bar";
    fields.push(phase.lead + "=" + number(phase[phase.lead]));
    if (phase[limit] > 0) fields.push(limit + "=" + number(phase[limit]));
    if (phase.ramp > 0) fields.push("ramp=" + number(phase.ramp));
    if (phase.ramp > 0 && phase.fromMeasured) fields.push("from=measured");
  }
  for (const end of phase.ends) fields.push(end.sign + number(end.value));
  return fields.join(",");
}

// What is wrong with the phases, or "" when they can be saved.
function checkPhases(recipe) {
  const phases = recipe.phases || [];
  if (!phases.length) return "";
  if (phases.length > MAX_PHASES) return "error: the machine holds at most " + MAX_PHASES + " phases";
  if (recipe.extra.some((line) => /^pump,\s*percent\s*$/.test(line))) {
    return "error: the file has a line pump,percent, which does not go with phases";
  }
  for (const [index, phase] of phases.entries()) {
    const which = "phase " + (index + 1) + (phase.name.trim() ? " (" + phase.name.trim() + ")" : "");
    const between = (value, max) => value > 0 && value <= max;
    if (!phase.name.trim()) return "error: " + which + " needs a name";
    if (byteLength(phase.name.trim()) > PHASE_NAME_MAX_BYTES) return "error: the name of " + which + " is too long";
    if (!between(phase.seconds, MAX_SECONDS)) return "error: " + which + " needs a time of up to " + MAX_SECONDS + " s";
    if (phase.lead !== "off") {
      const limits = { bar: [MAX_BAR, "pressure", " bar"], flow: [PHASE_MAX_FLOW, "flow", " ml/s"] };
      for (const what of ["bar", "flow"]) {
        const [max, label, unit] = limits[what];
        if (what !== phase.lead && !phase[what]) continue;   // no limit given
        if (!between(phase[what], max)) return "error: the " + label + " of " + which + " must be above 0, up to " + max + unit;
      }
      if (!(phase.ramp >= 0 && phase.ramp <= MAX_SECONDS)) return "error: the ramp of " + which + " must be 0 to " + MAX_SECONDS + " s";
    }
    for (const end of phase.ends) {
      const { label, unit, max } = PHASE_ENDS.find((known) => known.sign === end.sign);
      if (!between(end.value, max)) return "error: " + which + ", \"" + label + "\" must be above 0, up to " + max + " " + unit;
    }
  }
  return "";
}

function formatRecipeCsv(recipe) {
  let out = "# marax recipe v1\n";
  out += "name," + recipe.name + "\n";
  if (recipe.grind !== "") out += "grind," + recipe.grind + "\n";
  if (recipe.dose > 0) out += "dose," + recipe.dose.toFixed(1) + "\n";
  if (recipe.yield > 0) out += "yield," + recipe.yield.toFixed(1) + "\n";
  if (recipe.temp !== "") out += "temp," + recipe.temp + "\n";
  if (recipe.profile) out += "profile," + recipe.profile.stem + "," + recipe.profile.rev + "," + recipe.profile.name + "\n";
  if (recipe.ratio > 0) out += "ratio," + recipe.ratio + "\n";
  for (const { key } of BEAN_FIELDS) {
    if (recipe.bean && recipe.bean[key]) out += key + "," + recipe.bean[key] + "\n";
  }
  for (const line of recipe.extra) out += line + "\n";
  const fixed = fixedPlaces(recipe.phases || []);
  if (fixed) out += "fixed," + fixed + "\n";
  for (const phase of recipe.phases || []) out += formatPhaseLine(phase) + "\n";
  for (const point of recipe.points) {
    out += "point," + point.t.toFixed(1) + "," + point.p.toFixed(1) +
           "," + (point.jump ? "jump" : "ramp") + "\n";
  }
  return out;
}

// The amounts that do not change with the dose, as "phase.condition phase.condition".
function fixedPlaces(phases) {
  return phases.flatMap((phase, i) => phase.ends.flatMap((end, j) => (end.fixed ? [(i + 1) + "." + (j + 1)] : []))).join(" ");
}

/*
 * Profiles. One is written like a recipe, without grind and beans: `dose` and
 * `yield` say what its amounts are meant for. It lives on the MQTT broker only.
 * A bean is a complete recipe on the machine that carries the profile's phases
 * and curve, adapted to its own dose, and in `profile` where they came from.
 */
function parseProfile(text) {
  const profile = parseRecipeCsv(text);
  profile.note = "";
  profile.extra = profile.extra.filter((line) => {
    if (!line.startsWith("note,")) return true;
    profile.note = valueAfterKey(line);
    return false;
  });
  return profile;
}

function formatProfile(profile) {
  const extra = (profile.note ? ["note," + profile.note] : []).concat(profile.extra);
  return formatRecipeCsv({ ...profile, extra }).replace("# marax recipe v1", "# marax profile v1");
}

// Changes whenever a bean would brew differently with it, so not with the name.
function profileRev(profile) {
  const pump = profile.extra.filter((line) => /^pump,/.test(line));
  const text = formatRecipeCsv({ ...profile, name: "", temp: "", extra: pump });
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

// The phases and the curve for another amount in the cup. What waits for grams
// or for water pumped grows with it, unless it is fixed. Pressure, flow and
// time stay as they are.
function adaptPhases(profile, grams) {
  const factor = profile.yield > 0 ? grams / profile.yield : 1;
  const { phases, points } = JSON.parse(JSON.stringify({ phases: profile.phases, points: profile.points }));
  for (const phase of phases) {
    for (const end of phase.ends) {
      if (/^(ml|g)>$/.test(end.sign) && !end.fixed && Math.abs(factor - 1) > 1e-6) {
        end.value = Math.max(0.1, Math.round(end.value * factor * 10) / 10);
      }
    }
  }
  return { phases, points };
}

// One phase in words: what the pump does, and what ends it.
function describePhase(phase, isLast) {
  let pump = "pump off";
  if (phase.lead !== "off") {
    const bar = (value) => value + " bar";
    const flow = (value) => value + " ml/s";
    pump = phase.lead === "bar"
      ? bar(phase.bar) + (phase.flow > 0 ? ", at most " + flow(phase.flow) : "")
      : flow(phase.flow) + ", at most " + bar(phase.bar || PHASE_DEFAULT_MAX_BAR);
    if (phase.ramp > 0) pump += ", over " + phase.ramp + " s";
  }
  if (isLast) return { pump, until: "until the shot ends" };
  const ends = phase.ends.map((end) => {
    if (end.sign === "ml>") return end.value + " ml pumped";
    if (end.sign === "g>") return end.value + " g in the cup";
    const known = PHASE_ENDS.find((one) => one.sign === end.sign);
    return known.label + " " + end.value + " " + known.unit;
  });
  return { pump, until: ends.length ? "until " + ends.join(", or ") + ", " + phase.seconds + " s at most" : "for " + phase.seconds + " s" };
}

/*
 * The vertices the curve actually passes through, mirroring
 * profileTargetPressureAt() in the firmware: a jump holds the previous
 * pressure until its own time and then steps, a ramp interpolates straight
 * from the point before it.
 */
function curveVertices(points) {
  const vertices = [];
  points.forEach((point, index) => {
    if (index === 0) {
      vertices.push([point.t, point.p]);
      return;
    }
    if (point.jump) {
      vertices.push([point.t, points[index - 1].p]);
    }
    vertices.push([point.t, point.p]);
  });
  return vertices;
}

// A file name for a new recipe: what sanitizeRecipeStem() accepts, derived
// from the name and made unique against the files already on the card.
function stemForName(name, taken) {
  const base = String(name)
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, STEM_MAX_LENGTH) || "recipe";
  let stem = base;
  for (let n = 2; taken.includes(stem); n++) {
    const suffix = "_" + n;
    stem = base.slice(0, STEM_MAX_LENGTH - suffix.length) + suffix;
  }
  return stem;
}

// Grams as the machine shows them: "18" for a whole number, "18.5" otherwise.
function formatGrams(grams) {
  return Math.abs(grams - Math.round(grams)) < 0.05 ? String(Math.round(grams)) : grams.toFixed(1);
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

// Text that reaches the display: double quotes and backslashes are replaced
// by the firmware anyway, so the card never sends them in the first place.
function cleanText(text) {
  return String(text).replace(/[\r\n]/g, " ").replace(/"/g, "'").replace(/\\/g, "/");
}

function recipeSummary(recipe) {
  const parts = [];
  if (recipe.dose > 0 && recipe.yield > 0) {
    parts.push(formatGrams(recipe.dose) + " g → " + formatGrams(recipe.yield) + " g");
    // 1:1.25 in full, but 1:2.2 for 19 g in and 42 g out.
    const ratio = recipe.yield / recipe.dose;
    parts.push("1:" + ratio.toFixed(Math.abs(ratio * 100 - Math.round(ratio * 100)) < 1e-6 && Math.round(ratio * 100) % 10 ? 2 : 1));
  } else if (recipe.yield > 0) {
    parts.push(formatGrams(recipe.yield) + " g out");
  }
  if (recipe.grind) parts.push("grind " + recipe.grind);
  if (recipe.temp) parts.push("temp " + recipe.temp);
  return parts.join(" · ");
}

// Whole days from a date as the file stores it (2026-12-24) to today, or null
// when it is not one. Counted by calendar, so the clock change does not matter.
function daysSince(date, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  if (!match) return null;
  const then = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - then) / 86400000);
}

function beanSummary(bean, now) {
  const parts = [];
  const days = daysSince(bean.bean_roasted, now);
  if (days === 0) parts.push("roasted today");
  else if (days > 0) parts.push("roasted " + days + (days === 1 ? " day ago" : " days ago"));
  if (bean.bean_frozen === "yes") parts.push("frozen");
  if (bean.bean_decaf === "yes") parts.push("decaf");
  return parts.join(" · ");
}

function bagNumber(bean) {
  return Math.max(1, parseInt(bean.bean_bag, 10) || 1);
}

// A new bag of the same coffee: the dates start again, everything else holds.
function startNewBag(bean) {
  bean.bean_bag = String(bagNumber(bean) + 1);
  delete bean.bean_roasted;
  delete bean.bean_opened;
}

// What is wrong with the bean details, or "" when they can be saved.
function checkBeans(bean, now) {
  for (const { key, label, type, min, max } of BEAN_FIELDS) {
    if (type !== "number" || !bean[key]) continue;
    const value = Number(bean[key]);
    if (!(value >= min && value <= max)) {
      return "error: " + (key.startsWith("roaster_") ? "the roaster's " : "") + label +
             " must be between " + min + " and " + max;
    }
  }
  if (bean.roaster_time && !/^\d+(\.\d+)?(-\d+(\.\d+)?)?$/.test(bean.roaster_time)) {
    return "error: the roaster's Time must be seconds, such as 28 or 25-30";
  }
  const roasted = daysSince(bean.bean_roasted, now);
  const opened = daysSince(bean.bean_opened, now);
  if (roasted !== null && roasted < 0) return "error: the roast date is in the future";
  if (opened !== null && opened < 0) return "error: the opening date is in the future";
  if (roasted !== null && opened !== null && opened > roasted) {
    return "error: the bag was opened before it was roasted";
  }
  return "";
}

// The firmware refuses a whole recipe over one long line, so the card says
// which one it is before anything is sent.
function checkSize(csv) {
  for (const line of csv.split("\n")) {
    if (byteLength(line) <= LINE_MAX_BYTES) continue;
    const key = line.split(",")[0];
    const field = BEAN_FIELDS.find((f) => f.key === key);
    return "error: " + (field ? field.label : "the line '" + key + "'") + " is too long";
  }
  const size = byteLength(csv);
  return size <= BODY_MAX_BYTES ? "" : "error: the recipe is " + (size - BODY_MAX_BYTES) +
    " characters too long for the machine — shorten the bean details" + (/^phase,/m.test(csv) ? " or the phases" : "");
}

function svg(tag, attributes) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes || {})) {
    element.setAttribute(key, value);
  }
  return element;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/*
 * The drag-the-curve editor: drag a point, tap empty space to add one, and use
 * the row below for exact values.
 * It edits the `points` array it is handed in place and calls `onChange` after
 * every edit.
 */
class CurveEditor {
  constructor(onChange, readOnly) {
    this.onChange = onChange;
    this.readOnly = !!readOnly;
    this.points = [];
    this.selected = -1;
    this.dragging = -1;
    this.element = element("div", "curve-editor");
    this._build();
  }

  setPoints(points) {
    this.points = points;
    this.selected = -1;
    this.render();
  }

  _timeSpan() {
    const last = this.points.length ? this.points[this.points.length - 1].t : 0;
    // Round up to the next 10 s so the curve never touches the right edge.
    return Math.max(MIN_VISIBLE_SECONDS, Math.ceil((last + 5) / 10) * 10);
  }

  _toX(seconds) {
    return PLOT.left + (seconds / this._timeSpan()) * (VIEW.width - PLOT.left - PLOT.right);
  }

  _toY(bar) {
    return PLOT.top + (1 - bar / MAX_BAR) * (VIEW.height - PLOT.top - PLOT.bottom);
  }

  _eventToData(event) {
    const rect = this._svg.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * VIEW.width;
    const y = ((event.clientY - rect.top) / rect.height) * VIEW.height;
    return {
      t: ((x - PLOT.left) / (VIEW.width - PLOT.left - PLOT.right)) * this._timeSpan(),
      p: (1 - (y - PLOT.top) / (VIEW.height - PLOT.top - PLOT.bottom)) * MAX_BAR,
    };
  }

  // Points may share a time — that is how a vertical edge is drawn — but they
  // may never swap order, because the firmware walks them in sequence.
  _movePoint(index, t, p) {
    const points = this.points;
    const low = index === 0 ? 0 : points[index - 1].t;
    const high = index === points.length - 1 ? MAX_SECONDS : points[index + 1].t;
    // The first point anchors the start of the shot and stays at zero.
    points[index].t = index === 0 ? 0 : clamp(snap(t, TIME_SNAP), low, high);
    points[index].p = clamp(snap(p, PRESSURE_SNAP), 0, MAX_BAR);
  }

  _addPointAt(t, p) {
    const points = this.points;
    if (points.length >= MAX_POINTS) return;
    const time = clamp(snap(t, TIME_SNAP), 0, MAX_SECONDS);
    let index = points.findIndex((point) => point.t > time);
    if (index < 0) index = points.length;
    if (index === 0) index = 1;   // never before the anchor at t=0
    points.splice(index, 0, { t: time, p: clamp(snap(p, PRESSURE_SNAP), 0, MAX_BAR), jump: false });
    this.selected = index;
  }

  _changed() {
    this.render();
    this.onChange();
  }

  render() {
    const points = this.points;
    const span = this._timeSpan();

    this._grid.innerHTML = "";
    for (let bar = 0; bar <= MAX_BAR; bar += 2) {
      const y = this._toY(bar);
      this._grid.appendChild(svg("line", { x1: PLOT.left, x2: VIEW.width - PLOT.right, y1: y, y2: y, class: "grid" }));
      const label = svg("text", { x: PLOT.left - 6, y: y + 4, class: "axis", "text-anchor": "end" });
      label.textContent = String(bar);
      this._grid.appendChild(label);
    }
    const tick = span <= 40 ? 5 : span <= 80 ? 10 : 30;
    for (let second = 0; second <= span; second += tick) {
      const x = this._toX(second);
      this._grid.appendChild(svg("line", { x1: x, x2: x, y1: PLOT.top, y2: VIEW.height - PLOT.bottom, class: "grid" }));
      const label = svg("text", { x: x, y: VIEW.height - PLOT.bottom + 16, class: "axis", "text-anchor": "middle" });
      label.textContent = second + "s";
      this._grid.appendChild(label);
    }

    this._handles.innerHTML = "";
    if (!points.length) {
      this._curve.setAttribute("d", "");
      this._fill.setAttribute("d", "");
    } else {
      const vertices = curveVertices(points);
      const path = vertices.map(([t, p], i) =>
        (i === 0 ? "M" : "L") + this._toX(t).toFixed(2) + " " + this._toY(p).toFixed(2)).join(" ");
      this._curve.setAttribute("d", path);
      const bottom = this._toY(0).toFixed(2);
      this._fill.setAttribute("d", path +
        " L" + this._toX(vertices[vertices.length - 1][0]).toFixed(2) + " " + bottom +
        " L" + this._toX(vertices[0][0]).toFixed(2) + " " + bottom + " Z");
      if (!this.readOnly) points.forEach((point, index) => {
        this._handles.appendChild(svg("circle", {
          cx: this._toX(point.t), cy: this._toY(point.p),
          r: index === this.selected ? 9 : 7,
          class: "handle" + (index === this.selected ? " selected" : "") + (point.jump ? " jump" : ""),
          "data-index": index,
        }));
      });
    }

    if (this.readOnly) return;
    const point = this.selected >= 0 ? points[this.selected] : null;
    this._detail.style.visibility = point ? "visible" : "hidden";
    if (!point) return;
    this._timeField.value = point.t.toFixed(1);
    this._timeField.disabled = this.selected === 0;
    this._barField.value = point.p.toFixed(1);
    this._modeButton.textContent = point.jump ? "Jump" : "Ramp";
    this._modeButton.title = point.jump
      ? "Holds the previous pressure, then steps here"
      : "Ramps linearly from the previous point";
    this._modeButton.disabled = this.selected === 0;
    this._deleteButton.disabled = points.length <= 2;
  }

  _build() {
    this._svg = svg("svg", { viewBox: "0 0 " + VIEW.width + " " + VIEW.height });
    this._grid = svg("g", {});
    this._fill = svg("path", { class: "area" });
    this._curve = svg("path", { class: "curve" });
    this._handles = svg("g", {});
    for (const part of [this._grid, this._fill, this._curve, this._handles]) this._svg.appendChild(part);
    this.element.appendChild(this._svg);
    if (this.readOnly) return;

    this._svg.addEventListener("pointerdown", (event) => {
      const index = event.target.dataset ? parseInt(event.target.dataset.index, 10) : NaN;
      if (Number.isInteger(index)) {
        this.selected = index;
        this.dragging = index;
        this._svg.setPointerCapture(event.pointerId);
        event.preventDefault();
        this.render();
      } else {
        const { t, p } = this._eventToData(event);
        if (t < 0 || p < 0 || p > MAX_BAR) return;   // a tap in the axis margins
        this._addPointAt(t, p);
        this._changed();
      }
    });
    this._svg.addEventListener("pointermove", (event) => {
      if (this.dragging < 0) return;
      const { t, p } = this._eventToData(event);
      this._movePoint(this.dragging, t, p);
      event.preventDefault();
      this._changed();
    });
    const release = (event) => {
      if (this.dragging < 0) return;
      this.dragging = -1;
      if (this._svg.hasPointerCapture(event.pointerId)) this._svg.releasePointerCapture(event.pointerId);
      this.render();
    };
    this._svg.addEventListener("pointerup", release);
    this._svg.addEventListener("pointercancel", release);

    this._detail = element("div", "row detail");
    this.element.appendChild(this._detail);
    this._detail.appendChild(element("label", "", "at"));
    this._timeField = element("input", "short");
    this._timeField.type = "number";
    this._timeField.step = String(TIME_SNAP);
    this._timeField.addEventListener("change", () => {
      this._movePoint(this.selected, parseFloat(this._timeField.value), this.points[this.selected].p);
      this._changed();
    });
    this._detail.appendChild(this._timeField);
    this._detail.appendChild(element("label", "", "s at"));
    this._barField = element("input", "short");
    this._barField.type = "number";
    this._barField.step = String(PRESSURE_SNAP);
    this._barField.addEventListener("change", () => {
      this._movePoint(this.selected, this.points[this.selected].t, parseFloat(this._barField.value));
      this._changed();
    });
    this._detail.appendChild(this._barField);
    this._detail.appendChild(element("label", "", "bar,"));
    this._modeButton = element("button");
    this._modeButton.addEventListener("click", () => {
      const point = this.points[this.selected];
      point.jump = !point.jump;
      this._changed();
    });
    this._detail.appendChild(this._modeButton);
    this._deleteButton = element("button", "", "Remove point");
    this._deleteButton.addEventListener("click", () => {
      if (this.selected < 0 || this.points.length <= 2) return;
      this.points.splice(this.selected, 1);
      this.selected = -1;
      this._changed();
    });
    this._detail.appendChild(this._deleteButton);

    this.element.appendChild(element("div", "hint",
      "Drag a point to move it, tap the graph to add one. A filled point jumps — it holds the " +
      "previous pressure and steps at its own time; an outlined point ramps in from the one before."));
  }
}

/*
 * The form for the phases, one block each. Like the curve editor it edits the
 * array it is handed in place and calls `onChange` after every edit. It only
 * draws itself again when a phase or a field comes or goes, so typing is never
 * interrupted.
 */
class PhaseEditor {
  // With `fixable`, amounts can be kept from changing with the dose.
  constructor(onChange, fixable) {
    this.onChange = onChange;
    this.fixable = !!fixable;
    this.phases = [];
    this.element = element("div", "phase-editor");
  }

  setPhases(phases) {
    this.phases = phases;
    this.render();
  }

  _changed() {
    // The last phase shows neither its time nor its conditions, so nothing
    // unfinished may stay behind there: the check would name a hidden field.
    const last = this.phases[this.phases.length - 1];
    if (!(last.seconds > 0)) last.seconds = 60;
    last.ends = last.ends.filter((end) => end.value > 0);
    this.render();
    this.onChange();
  }

  _button(label, title, disabled, onClick) {
    const button = element("button", "", label);
    button.title = title;
    button.setAttribute("aria-label", title);
    button.disabled = disabled;
    button.addEventListener("click", onClick);
    return button;
  }

  // An input for `object[key]`, with a word before it and the unit after it.
  _number(object, key, before, unit, max, placeholder) {
    const wrap = element("label", "field");
    if (before) wrap.appendChild(element("span", "label", before));
    const input = element("input", "short");
    input.type = "number";
    input.step = "any";
    input.min = "0";
    input.max = String(max);
    input.value = object[key] > 0 ? String(object[key]) : "";
    if (placeholder) input.placeholder = placeholder;
    input.addEventListener("input", () => {
      object[key] = parseFloat(input.value) || 0;
      this.onChange();
    });
    wrap.appendChild(input);
    wrap.appendChild(element("span", "suffix", unit));
    return wrap;
  }

  _select(options, value, onPick) {
    const select = element("select");
    for (const [key, label] of options) {
      const option = element("option", "", label);
      option.value = key;
      select.appendChild(option);
    }
    select.value = value;
    select.addEventListener("change", () => onPick(select.value));
    return select;
  }

  _move(index, by) {
    const [phase] = this.phases.splice(index, 1);
    this.phases.splice(index + by, 0, phase);
    this._changed();
  }

  render() {
    this.element.innerHTML = "";
    this.phases.forEach((phase, index) => this.element.appendChild(this._phase(phase, index)));

    const row = element("div", "row");
    const add = element("button", "", "Add phase");
    add.disabled = this.phases.length >= MAX_PHASES;
    add.addEventListener("click", () => {
      this.phases.push({ name: "Phase " + (this.phases.length + 1), seconds: 10, lead: "bar", bar: 9, flow: 0,
                         ramp: 0, fromMeasured: false, ends: [] });
      this._changed();
    });
    row.appendChild(add);
    if (add.disabled) row.appendChild(element("span", "slot-hint", "The machine holds at most " + MAX_PHASES + "."));
    this.element.appendChild(row);
  }

  _phase(phase, index) {
    const last = index === this.phases.length - 1;
    const box = element("div", "phase");

    const head = element("div", "row");
    head.appendChild(element("span", "number", String(index + 1)));
    const name = element("input", "name");
    name.value = phase.name;
    name.setAttribute("aria-label", "Name of phase " + (index + 1));
    name.addEventListener("input", () => {
      phase.name = cleanText(name.value).replace(/,/g, " ");
      this.onChange();
    });
    head.appendChild(name);
    head.appendChild(this._button("↑", "Move up", index === 0, () => this._move(index, -1)));
    head.appendChild(this._button("↓", "Move down", last, () => this._move(index, 1)));
    head.appendChild(this._button("✕", "Remove this phase", this.phases.length === 1, () => {
      this.phases.splice(index, 1);
      this._changed();
    }));
    box.appendChild(head);

    const pump = element("div", "row");
    pump.appendChild(element("span", "label", "Pump"));
    pump.appendChild(this._select([["bar", "holds a pressure of"], ["flow", "gives a flow of"], ["off", "is off"]],
      phase.lead, (lead) => {
        phase.lead = lead;
        if (lead !== "off" && !(phase[lead] > 0)) phase[lead] = lead === "bar" ? 9 : 2;
        this._changed();
      }));
    if (phase.lead === "bar") {
      pump.appendChild(this._number(phase, "bar", "", "bar", MAX_BAR));
      pump.appendChild(this._number(phase, "flow", "with at most", "ml/s", PHASE_MAX_FLOW, "any"));
    } else if (phase.lead === "flow") {
      pump.appendChild(this._number(phase, "flow", "", "ml/s", PHASE_MAX_FLOW));
      pump.appendChild(this._number(phase, "bar", "with at most", "bar", MAX_BAR, String(PHASE_DEFAULT_MAX_BAR)));
    }
    box.appendChild(pump);

    if (phase.lead !== "off") {
      const ramp = element("div", "row");
      ramp.appendChild(this._number(phase, "ramp", "Gets there over", "s,", MAX_SECONDS, "0"));
      ramp.appendChild(this._select([["", "from the phase before"], ["measured", "from the measured value"]],
        phase.fromMeasured ? "measured" : "", (from) => {
          phase.fromMeasured = from === "measured";
          this.onChange();
        }));
      box.appendChild(ramp);
    }

    if (last) {
      box.appendChild(element("div", "hint", "The last phase goes on until the shot ends, by weight, time or lever." +
        (phase.ends.length ? " Its conditions are kept, but only count once another phase follows." : "")));
      return box;
    }

    phase.ends.forEach((end, i) => {
      const { unit, max } = PHASE_ENDS.find((known) => known.sign === end.sign);
      const row = element("div", "row");
      row.appendChild(element("span", "label", i === 0 ? "Next phase when" : "or when"));
      row.appendChild(this._select(PHASE_ENDS.map((known) => [known.sign, known.label]), end.sign, (sign) => {
        end.sign = sign;
        end.value = PHASE_ENDS.find((known) => known.sign === sign).value;
        delete end.fixed;
        this._changed();
      }));
      row.appendChild(this._number(end, "value", "", unit, max));
      if (this.fixable && /^(ml|g)>$/.test(end.sign)) {
        const box = element("input");
        box.type = "checkbox";
        box.checked = !!end.fixed;
        box.addEventListener("change", () => {
          if (box.checked) end.fixed = true;
          else delete end.fixed;
          this.onChange();
        });
        const wrap = element("label", "field");
        wrap.title = "Does not change with the dose, such as the water that fills the empty basket";
        wrap.appendChild(box);
        wrap.appendChild(element("span", "suffix", "fixed"));
        row.appendChild(wrap);
      }
      row.appendChild(this._button("✕", "Remove this condition", false, () => {
        phase.ends.splice(i, 1);
        this._changed();
      }));
      box.appendChild(row);
    });
    const time = element("div", "row");
    time.appendChild(this._number(phase, "seconds", phase.ends.length ? "or after" : "Next phase after", "s", MAX_SECONDS));
    if (phase.ends.length < PHASE_MAX_ENDS) {
      time.appendChild(this._button("Add condition", "Another reading that ends this phase", false, () => {
        const unused = PHASE_ENDS.find((known) => !phase.ends.some((end) => end.sign === known.sign));
        phase.ends.push({ sign: unused.sign, value: unused.value });
        this._changed();
      }));
    }
    box.appendChild(time);
    return box;
  }
}

// ── What the cards share ─────────────────────────────────────────────────

const STYLE = `
      ha-card { padding: 12px 16px 16px; }
      .head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
      .head h2 { margin: 0; flex: 1; font-size: 1.1em; font-weight: 500; color: var(--primary-text-color); }
      h3 { margin: 18px 0 8px; font-size: 1em; font-weight: 500; color: var(--primary-text-color); }
      select, input, button {
        font: inherit; color: var(--primary-text-color);
        background: var(--secondary-background-color);
        border: 1px solid var(--divider-color); border-radius: 6px; padding: 5px 8px;
      }
      button { cursor: pointer; }
      button:disabled { opacity: 0.45; cursor: default; }
      button.primary:not(:disabled) { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .muted { color: var(--secondary-text-color); }
      .back { margin-top: 2px; }
      .active-row { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; font-size: 0.95em; }
      .mode-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .mode-row .label { color: var(--secondary-text-color); margin-right: 4px; }
      .mode-row > button { margin-left: auto; }
      .recipe { display: flex; align-items: center; gap: 10px; padding: 8px 6px; border-top: 1px solid var(--divider-color); }
      .recipe:first-child { border-top: none; }
      .recipe.editing { background: var(--secondary-background-color); border-radius: 6px; }
      .recipe .text { flex: 1; min-width: 0; cursor: pointer; }
      .recipe .title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--primary-text-color); font-weight: 500; }
      .recipe .summary { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 2px; }
      .chip { font-size: 0.75em; font-weight: 500; padding: 1px 7px; border-radius: 10px;
              background: var(--secondary-background-color); color: var(--secondary-text-color); border: 1px solid var(--divider-color); }
      .chip.active { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .editor { margin-top: 12px; padding-top: 4px; border-top: 1px solid var(--divider-color); }
      .file { font-size: 0.8em; color: var(--secondary-text-color); margin-top: -4px; margin-bottom: 8px; }
      .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
      .field { display: inline-flex; align-items: center; gap: 6px; }
      .field .label { color: var(--secondary-text-color); font-size: 0.9em; }
      .field .suffix { color: var(--secondary-text-color); font-size: 0.9em; }
      input.name { flex: 1; min-width: 160px; }
      input.short { width: 68px; }
      .segmented { display: inline-flex; }
      .segmented button { border-radius: 0; margin-left: -1px; min-width: 42px; }
      .segmented button:first-child { border-radius: 6px 0 0 6px; margin-left: 0; }
      .segmented button:last-child { border-radius: 0 6px 6px 0; }
      .segmented button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .slot-hint { font-size: 0.85em; color: var(--secondary-text-color); }
      .beans { margin-top: 14px; }
      .beans summary { cursor: pointer; font-weight: 500; color: var(--primary-text-color); }
      .beans summary .muted { font-weight: 400; font-size: 0.9em; margin-left: 10px; }
      .beans .row { gap: 8px 14px; }
      .curve-head { display: flex; align-items: center; gap: 8px; margin-top: 16px; }
      .curve-head h3 { margin: 0; flex: 1; }
      svg { width: 100%; height: auto; touch-action: none; display: block; margin-top: 6px; }
      .grid { stroke: var(--divider-color); stroke-width: 1; }
      .axis { fill: var(--secondary-text-color); font-size: 10px; }
      .curve { fill: none; stroke: var(--primary-color); stroke-width: 2.5; stroke-linejoin: round; }
      .area { fill: var(--primary-color); opacity: 0.12; }
      .handle { fill: var(--card-background-color); stroke: var(--primary-color); stroke-width: 2.5; cursor: grab; }
      .handle.jump { fill: var(--primary-color); }
      .handle.selected { stroke: var(--accent-color, #ff9800); stroke-width: 3.5; }
      .detail label { color: var(--secondary-text-color); font-size: 0.9em; }
      .hint { margin-top: 8px; font-size: 0.85em; color: var(--secondary-text-color); }
      .phase { margin-top: 10px; padding: 0 12px 12px; border: 1px solid var(--divider-color); border-radius: 8px; }
      .phase .label { color: var(--secondary-text-color); font-size: 0.9em; }
      .phase .number { min-width: 1em; font-weight: 500; color: var(--primary-color); }
      .phase input.name { min-width: 90px; }
      .steps { margin: 6px 0 0; padding: 0; list-style: none; }
      .steps li { padding: 6px 0; border-top: 1px solid var(--divider-color); }
      .steps li:first-child { border-top: none; }
      .steps .what { color: var(--secondary-text-color); font-size: 0.9em; margin-top: 2px; }
      .notice { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; padding: 8px 10px;
                border: 1px solid var(--accent-color, #ff9800); border-radius: 8px; font-size: 0.95em; }
      .notice button { margin-left: auto; }
      .chip.warn { border-color: var(--accent-color, #ff9800); color: var(--primary-text-color); }
      .actions { display: flex; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
      .actions .spacer { flex: 1; }
      .status { margin-top: 10px; min-height: 1.2em; font-size: 0.9em; color: var(--secondary-text-color); }
      .status.error { color: var(--error-color); }
      .empty { padding: 24px 4px; color: var(--secondary-text-color); }
    `;

// The options of a "replace with…" list, which always shows its prompt.
// Left alone while nothing changed, or a message from the machine would close a
// list that is open.
function fillTemplates(select, prompt, templates) {
  const wanted = JSON.stringify([prompt, templates.map(({ key, label }) => [key, label])]);
  if (select.dataset.filled === wanted) return;
  select.dataset.filled = wanted;
  select.innerHTML = "";
  for (const { key, label } of [{ key: "", label: prompt }].concat(templates)) {
    const option = element("option", "", label);
    option.value = key;
    select.appendChild(option);
  }
}

/*
 * The frame of a card: its MQTT subscriptions, the heading with the button for
 * a new entry, and the small parts its form is made of. A card says which
 * topics it wants in _topics() and gets every message in _onMqtt().
 */
class MaraxCard extends HTMLElement {
  static getStubConfig() {
    return { prefix: "marax" };
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._prefix = "marax";
    this._edit = null;                // the entry being edited
    this._status = "";
    this._busy = false;
    this._subscriptions = [];
    this._built = false;
  }

  setConfig(config) {
    this._prefix = (config && config.prefix) || "marax";
    this._title = (config && config.title) || this._defaultTitle;
  }

  getCardSize() {
    return this._edit ? 14 : 5;
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._subscribe();
  }

  connectedCallback() {
    if (this._hass) this._subscribe();
  }

  disconnectedCallback() {
    for (const handle of this._subscriptions) {
      if (typeof handle === "function") handle();
    }
    this._subscriptions = [];
  }

  // ── MQTT ────────────────────────────────────────────────────────────────

  async _subscribe() {
    if (!this._hass || this._subscriptions.length) return;
    const topics = this._topics();
    // Claim the slots before awaiting, so a second call cannot subscribe twice.
    this._subscriptions = topics.map(() => null);
    try {
      this._subscriptions = await Promise.all(topics.map((leaf) =>
        this._hass.connection.subscribeMessage(
          (message) => this._onMqtt(message.topic.slice(this._prefix.length + 1), message.payload || ""),
          { type: "mqtt/subscribe", topic: this._prefix + "/" + leaf })));
    } catch (error) {
      this._subscriptions = [];
      this._status = "Cannot subscribe to MQTT: " + (error.message || error);
    }
    this._render();
  }

  _publish(topic, payload, retain) {
    return this._hass.callService("mqtt", "publish", {
      topic: this._prefix + "/" + topic,
      payload: payload,
      retain: !!retain,
    });
  }

  // Called for every edit in the curve or the fields. A leftover error from
  // an earlier attempt no longer describes what is on screen, so it goes.
  _edited() {
    if (/^error/.test(this._status)) this._status = "";
    this._render();
  }

  _field(label, input, suffix) {
    const wrap = element("label", "field");
    wrap.appendChild(element("span", "label", label));
    wrap.appendChild(input);
    if (suffix) wrap.appendChild(element("span", "suffix", suffix));
    return wrap;
  }

  _segmented(values, labels, onPick) {
    const group = element("div", "segmented");
    const buttons = values.map((value, i) => {
      const button = element("button", "", labels[i]);
      button.dataset.value = String(value);
      button.addEventListener("click", () => onPick(value));
      group.appendChild(button);
      return button;
    });
    return { group, buttons };
  }

  _numberInput(step) {
    const input = element("input", "short");
    input.type = "number";
    input.step = step;
    input.min = "0";
    return input;
  }

  // Asks before unsaved changes are lost. True when there are none.
  _mayLeave() {
    return !this._dirty() || window.confirm("Discard the unsaved changes?");
  }

  _button(label, className, onClick) {
    const button = element("button", className, label);
    button.addEventListener("click", onClick);
    return button;
  }

  // The parts every card has, down to an empty editor.
  _buildFrame(newLabel, onNew) {
    this._built = true;
    const root = this.shadowRoot;
    root.innerHTML = "";
    root.appendChild(element("style", "", STYLE));
    const card = document.createElement("ha-card");
    root.appendChild(card);
    this._empty = element("div", "empty");
    card.appendChild(this._empty);
    this._body = element("div");
    card.appendChild(this._body);

    const head = element("div", "head");
    head.appendChild(element("h2", "", this._title || this._defaultTitle));
    this._newButton = this._button(newLabel, "", () => {
      if (this._mayLeave()) onNew();
    });
    head.appendChild(this._newButton);
    this._body.appendChild(head);
    this._activeRow = element("div", "active-row");
    this._body.appendChild(this._activeRow);
    this._list = element("div", "list");
    this._body.appendChild(this._list);

    this._editor = element("div", "editor");
    this._body.appendChild(this._editor);
    if (this._opensAlone) {
      this._editor.appendChild(this._button("‹ All " + this._noun + "s", "back", () => {
        if (this._mayLeave()) this._closeEditor();
      }));
    }
    this._editorHeading = element("h3");
    this._editor.appendChild(this._editorHeading);
    this._fileLabel = element("div", "file");
    this._editor.appendChild(this._fileLabel);
    this._buildEditor();
    this._statusLine = element("div", "status");
    this._body.appendChild(this._statusLine);
  }

  // Whether an open entry takes the place of the list, or shows below it.
  get _opensAlone() {
    return false;
  }

  // Shows the list or the open entry, and starts an entry at its top.
  _renderPlace() {
    if (!this._opensAlone) return;
    const wasOpen = this._list.style.display === "none";
    this._list.style.display = this._edit ? "none" : "";
    this._activeRow.style.display = this._edit || !this._activeRow.childNodes.length ? "none" : "";
    if (!this._edit || wasOpen) return;
    // Only when its top is out of sight, and clear of Home Assistant's header.
    this.style.scrollMarginTop = "calc(var(--header-height, 56px) + 8px)";
    if (this.getBoundingClientRect().top < 0) this.scrollIntoView({ block: "start" });
  }

  _renderStatus() {
    this._renderPlace();
    const error = /^error/.test(this._status);
    let status = this._status;
    if (this._dirty() && !this._busy && !error) {
      status = status ? status + " · unsaved changes" : "Unsaved changes";
    }
    this._statusLine.textContent = status;
    this._statusLine.className = "status" + (error ? " error" : "");
  }

  _buildName(placeholder) {
    const row = element("div", "row");
    this._nameField = element("input", "name");
    this._nameField.placeholder = placeholder;
    this._nameField.addEventListener("input", () => {
      this._edit.recipe.name = cleanText(this._nameField.value);
      this._edited();
    });
    const field = this._field("Name", this._nameField);
    field.style.flex = "1";
    row.appendChild(field);
    this._editor.appendChild(row);
  }

  // Dose, yield and ratio.
  _amountInputs() {
    const model = () => this._edit.recipe;
    this._doseField = this._numberInput("0.1");
    this._doseField.addEventListener("input", () => {
      model().dose = parseFloat(this._doseField.value) || 0;
      this._updateRatioField();
      this._edited();
    });
    this._yieldField = this._numberInput("0.1");
    this._yieldField.addEventListener("input", () => {
      model().yield = parseFloat(this._yieldField.value) || 0;
      this._updateRatioField();
      this._edited();
    });
    // Typing a ratio sets the yield from the dose — the usual way to dial in.
    this._ratioField = this._numberInput("0.1");
    this._ratioField.addEventListener("change", () => {
      const ratio = parseFloat(this._ratioField.value);
      if (ratio > 0 && model().dose > 0) {
        model().yield = Math.round(model().dose * ratio * 10) / 10;
        this._yieldField.value = model().yield.toFixed(1);
      }
      this._updateRatioField();
      this._edited();
    });
    return [this._field("In", this._doseField, "g"), this._field("Out", this._yieldField, "g"),
            this._field("Ratio 1:", this._ratioField)];
  }

  _updateRatioField() {
    const r = this._edit.recipe;
    this._ratioField.value = r.dose > 0 && r.yield > 0 ? (r.yield / r.dose).toFixed(2) : "";
  }

  _buildTemp(label) {
    const row = element("div", "row");
    const temps = this._segmented(TEMPERATURES, TEMPERATURES, (value) => {
      const r = this._edit.recipe;
      r.temp = r.temp === value ? "" : value;   // tap again to clear
      this._edited();
    });
    this._tempButtons = temps.buttons;
    row.appendChild(this._field(label, temps.group));
    this._tempHint = element("span", "slot-hint");
    row.appendChild(this._tempHint);
    this._editor.appendChild(row);
  }

  _renderTemp() {
    for (const button of this._tempButtons) button.classList.toggle("on", button.dataset.value === this._edit.recipe.temp);
  }
}

/*
 * What the pump does during the shot: the curve or the phases, with the switch
 * between them and the lists to start from. Edits the recipe it is handed.
 * `templates` gives { curves, phases }, each a list of { key, label, … }.
 */
class CourseEditor {
  constructor(onChange, templates, fixable) {
    this.onChange = onChange;
    this.templates = templates;
    this.recipe = null;
    this.phasesAside = null;
    this.showPreview = false;
    this.element = element("div");
    this._build(fixable);
  }

  setRecipe(recipe) {
    this.recipe = recipe;
    this.phasesAside = null;
    this.showPreview = false;
    this._curveEditor.setPoints(recipe.points);
    this._phaseEditor.setPhases(recipe.phases);
    this.render();
  }

  // Whether the shot follows the curve or phases. The phases are set aside, not
  // thrown away, so going back to them before saving loses nothing.
  _setPhased(phased) {
    const r = this.recipe;
    if (phased === r.phases.length > 0) return;
    if (phased) {
      r.phases = this.phasesAside || STARTER_PHASES[0].lines.map(parsePhaseLine);
      this.phasesAside = null;
    } else {
      this.phasesAside = r.phases;
      r.phases = [];
    }
    this.showPreview = false;
    this._phaseEditor.setPhases(r.phases);
    this.onChange();
  }

  render() {
    const r = this.recipe;
    const phased = r.phases.length > 0;
    for (const button of this._shotButtons) {
      button.classList.toggle("on", (button.dataset.value === "true") === phased);
      button.disabled = !!r.phasesUnread;
    }
    this._shotHint.textContent = r.phasesUnread
      ? "This recipe has phases the card cannot show. They are kept as they are, and the machine follows them. The curve below is only the preview."
      : phased ? "Each phase runs until something is measured, then the next one begins. The pump gives about 5 ml/s at most."
      : this.phasesAside ? "The phases are removed when you save." : "";
    this._shotHint.style.display = this._shotHint.textContent ? "" : "none";
    this._phaseBox.style.display = phased ? "" : "none";
    this._curveBox.style.display = phased && !this.showPreview ? "none" : "";
    this._curveHeading.textContent = phased || r.phasesUnread ? "Preview curve" : "Pressure curve";
    this._previewButton.textContent = this.showPreview ? "Hide the preview curve" : "Show the preview curve";

    const { curves, phases } = this.templates();
    fillTemplates(this._curveSelect, "Replace the curve with…", curves);
    fillTemplates(this._phaseSelect, "Replace the phases with…", phases);
  }

  _templateSelect(kind, take) {
    const select = element("select");
    select.addEventListener("change", () => {
      const template = this.templates()[kind].find((t) => t.key === select.value);
      select.value = "";
      if (!template) return;
      take(JSON.parse(JSON.stringify(template[kind === "curves" ? "points" : "phases"])));
      this.onChange();
    });
    return select;
  }

  _build(fixable) {
    const add = (parent, node) => parent.appendChild(node);
    const shotRow = add(this.element, element("div", "row"));
    const field = add(shotRow, element("div", "field"));
    add(field, element("span", "label", "The shot follows"));
    const group = add(field, element("div", "segmented"));
    this._shotButtons = [[false, "Curve"], [true, "Phases"]].map(([phased, label]) => {
      const button = add(group, element("button", "", label));
      button.dataset.value = String(phased);
      button.addEventListener("click", () => this._setPhased(phased));
      return button;
    });
    this._shotHint = add(this.element, element("div", "hint"));

    this._phaseBox = add(this.element, element("div"));
    const phaseHead = add(this._phaseBox, element("div", "curve-head"));
    add(phaseHead, element("h3", "", "Phases"));
    this._phaseSelect = add(phaseHead, this._templateSelect("phases", (phases) => {
      this.recipe.phases = phases;
      this._phaseEditor.setPhases(phases);
    }));
    this._phaseEditor = new PhaseEditor(() => this.onChange(), fixable);
    add(this._phaseBox, this._phaseEditor.element);
    const previewRow = add(this._phaseBox, element("div", "row"));
    this._previewButton = add(previewRow, element("button"));
    this._previewButton.addEventListener("click", () => {
      this.showPreview = !this.showPreview;
      this.render();
    });
    add(previewRow, element("span", "slot-hint", "Drawn on the brew page before the shot. The pump does not follow it."));

    this._curveBox = add(this.element, element("div"));
    const curveHead = add(this._curveBox, element("div", "curve-head"));
    this._curveHeading = add(curveHead, element("h3"));
    this._curveSelect = add(curveHead, this._templateSelect("curves", (points) => {
      this.recipe.points = points;
      this._curveEditor.setPoints(points);
    }));
    this._curveEditor = new CurveEditor(() => this.onChange());
    add(this._curveBox, this._curveEditor.element);
  }
}

class MaraxRecipeCard extends MaraxCard {
  constructor() {
    super();
    this._recipeBodies = new Map();   // file name → CSV as last published
    this._recipeList = null;          // file names on the card; null until the machine says
    this._active = "";                // the selected recipe, "" for none
    this._mode = null;                // brew by recipe: true, false, or null until known
    this._home = ["", "", ""];
    this._edit = null;                // { stem, isNew, recipe, savedCsv, slot, savedSlot }
    this._waiter = null;
  }

  get _defaultTitle() {
    return "Recipes";
  }

  _topics() {
    return ["recipe/list", "recipe/active", "recipe/home", "recipe/mode", "recipe/result", "recipe/body/+"];
  }

  _onMqtt(leaf, payload) {
    if (leaf === "recipe/list") {
      this._recipeList = payload.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (leaf === "recipe/active") {
      this._active = payload.trim() === NONE_OPTION ? "" : payload.trim();
    } else if (leaf === "recipe/home") {
      const slots = payload.split(",").map((s) => s.trim());
      this._home = [0, 1, 2].map((i) => slots[i] || "");
      if (this._edit && !this._edit.isNew && !this._slotDirty()) {
        this._edit.slot = this._edit.savedSlot = this._slotOf(this._edit.stem);
      }
    } else if (leaf === "recipe/result") {
      if (this._waiter) {
        const resolve = this._waiter;
        this._waiter = null;
        resolve(payload);
      } else {
        this._status = payload;
      }
    } else if (leaf.startsWith("recipe/body/")) {
      this._onRecipeBody(leaf.slice("recipe/body/".length), payload);
    } else if (leaf === "recipe/mode") {
      this._mode = payload.trim() === "ON";
    }
    this._render();
  }

  // A body arriving for the recipe being edited replaces it only while there
  // are no unsaved edits. Our own save coming back matches what is on screen
  // already, so it simply marks the editor clean.
  _onRecipeBody(stem, payload) {
    if (payload) this._recipeBodies.set(stem, payload);
    else this._recipeBodies.delete(stem);

    const edit = this._edit;
    if (!edit || edit.isNew || edit.stem !== stem) return;
    if (!payload) {
      this._closeEditor();
      return;
    }
    const incoming = formatRecipeCsv(parseRecipeCsv(payload));
    if (incoming === this._currentCsv()) {
      edit.savedCsv = incoming;
    } else if (!this._recipeDirty()) {
      this._openEditor(stem);
    }
  }

  // Publishes a command and waits for its answer on the result topic. The
  // firmware holds one command at a time and drops a second that arrives
  // before the first is done, so every command here goes through this, one
  // after the other.
  async _command(topic, payload) {
    const answer = new Promise((resolve) => {
      this._waiter = resolve;
      setTimeout(() => {
        if (this._waiter === resolve) {
          this._waiter = null;
          resolve("error: no answer from the machine");
        }
      }, COMMAND_TIMEOUT_MS);
    });
    try {
      await this._publish(topic, payload);
    } catch (error) {
      this._waiter = null;
      return "error: publish failed: " + (error.message || error);
    }
    return answer;
  }

  async _run(label, steps) {
    if (this._busy) return;
    this._busy = true;
    this._status = label;
    this._render();
    try {
      for (const [topic, payload] of steps()) {
        const answer = await this._command(topic, payload);
        this._status = answer;
        if (/^error/.test(answer)) break;
      }
    } finally {
      this._busy = false;
      this._render();
    }
  }

  // ── Model ───────────────────────────────────────────────────────────────

  _stems() {
    const list = this._recipeList || [];
    // The list is the authority: a body can outlive its file on the broker.
    return list.filter((stem) => this._recipeBodies.has(stem));
  }

  _recipe(stem) {
    return parseRecipeCsv(this._recipeBodies.get(stem) || "");
  }

  _slotOf(stem) {
    return this._home.indexOf(stem) + 1;   // 0 when not on a tile
  }

  _currentCsv() {
    return this._edit ? formatRecipeCsv(this._edit.recipe) : "";
  }

  _recipeDirty() {
    return !!this._edit && (this._edit.isNew || this._currentCsv() !== this._edit.savedCsv);
  }

  _slotDirty() {
    return !!this._edit && this._edit.slot !== this._edit.savedSlot;
  }

  _dirty() {
    return this._recipeDirty() || this._slotDirty();
  }

  _openEditor(stem) {
    const recipe = this._recipe(stem);
    const slot = this._slotOf(stem);
    this._edit = { stem, isNew: false, recipe, savedCsv: formatRecipeCsv(recipe), slot, savedSlot: slot };
    this._loadEditor();
  }

  _newRecipe() {
    // A flat 9 bar shot to start from; "Replace the curve with…" offers others.
    const points = JSON.parse(JSON.stringify(STARTER_CURVES[0].points));
    const recipe = { name: "New recipe", grind: "", dose: 18, yield: 36, temp: "", bean: {}, points, phases: [], extra: [] };
    this._edit = { stem: "", isNew: true, recipe, savedCsv: "", slot: 0, savedSlot: 0 };
    this._loadEditor();
  }

  _closeEditor() {
    this._edit = null;
    this._render();
  }

  // Every curve a recipe can start from: the built-in starters, then the
  // other recipes.
  _templates() {
    const templates = STARTER_CURVES.map((curve, i) => ({
      key: "starter:" + i, label: curve.name, points: curve.points,
    }));
    for (const stem of this._stems()) {
      if (this._edit && stem === this._edit.stem) continue;
      const recipe = this._recipe(stem);
      if (recipe.points.length >= 2) {
        templates.push({ key: "recipe:" + stem, label: "Recipe: " + (recipe.name || stem), points: recipe.points });
      }
    }
    return { curves: templates, phases: this._phaseTemplates() };
  }

  // The same for phases.
  _phaseTemplates() {
    const templates = STARTER_PHASES.map((starter, i) => ({
      key: "starter:" + i, label: starter.name, phases: starter.lines.map(parsePhaseLine),
    }));
    for (const stem of this._stems()) {
      if (this._edit && stem === this._edit.stem) continue;
      const recipe = this._recipe(stem);
      if (recipe.phases.length) {
        templates.push({ key: "recipe:" + stem, label: "Recipe: " + (recipe.name || stem), phases: recipe.phases });
      }
    }
    return templates;
  }

  _validate() {
    const r = this._edit.recipe;
    if (!r.name.trim()) return "error: give the recipe a name";
    if (byteLength(r.name) > NAME_MAX_BYTES) return "error: the name is too long for the display";
    if (byteLength(r.grind) > GRIND_MAX_BYTES) return "error: the grind setting is too long";
    if (!(r.yield >= 1 && r.yield <= YIELD_MAX)) return "error: the yield must be between 1 and " + YIELD_MAX + " g";
    if (!(r.dose >= 0 && r.dose <= DOSE_MAX)) return "error: the dose must be between 0 and " + DOSE_MAX + " g";
    if (r.points.length < 2) return "error: the curve needs at least two points";
    return checkBeans(r.bean, new Date()) || checkPhases(r) || checkSize(formatRecipeCsv(r));
  }

  _save() {
    const problem = this._validate();
    if (problem) {
      this._status = problem;
      this._render();
      return;
    }
    const edit = this._edit;
    edit.recipe.name = edit.recipe.name.trim();
    if (edit.isNew) edit.stem = stemForName(edit.recipe.name, this._recipeList || []);
    const stem = edit.stem;
    const body = formatRecipeCsv(edit.recipe);

    this._run("Saving…", function* () {
      if (this._recipeDirty()) {
        yield ["recipe/save/" + stem, body];
        edit.isNew = false;
        edit.savedCsv = body;
      }
      if (this._slotDirty()) {
        // A recipe sits on at most one tile, and a tile holds one recipe.
        const home = this._home.map((s) => (s === stem ? "" : s));
        if (edit.slot > 0) home[edit.slot - 1] = stem;
        yield ["recipe/home/set", home.join(",")];
        edit.savedSlot = edit.slot;
      }
    }.bind(this));
  }

  _setMode(on) {
    this._run(on ? "Switching brew by recipe on…" : "Switching brew by recipe off…", function* () {
      yield ["recipe/mode/set", on ? "ON" : "OFF"];
    });
  }

  _use(stem) {
    this._run("Setting the machine up…", function* () {
      yield ["recipe/select", stem || NONE_OPTION];
    });
  }

  _delete() {
    const edit = this._edit;
    if (edit.isNew) {
      this._closeEditor();
      return;
    }
    if (!window.confirm("Delete the " + this._noun + " '" + (edit.recipe.name || edit.stem) + "' from the SD card?")) return;
    this._run("Deleting…", function* () {
      yield ["recipe/delete/" + edit.stem, "delete"];
    });
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  _render() {
    if (!this._built) this._build();

    const ready = this._recipeList !== null;
    this._empty.style.display = ready ? "none" : "";
    this._empty.textContent = this._status || "Waiting for the machine…";
    this._body.style.display = ready ? "" : "none";
    if (!ready) return;

    this._newButton.disabled = this._busy;
    this._renderActive();
    this._renderList();
    this._renderEditorState();
    this._renderStatus();
  }

  _renderActive() {
    this._activeRow.innerHTML = "";

    // The settings page's switch: off, the machine brews as a stock Mara X.
    const modeRow = element("div", "mode-row");
    modeRow.appendChild(element("span", "label", "Brew by recipe"));
    const mode = this._segmented([true, false], ["On", "Off"], (on) => {
      if (on !== this._mode) this._setMode(on);
    });
    for (const button of mode.buttons) {
      button.classList.toggle("on", this._mode !== null && (button.dataset.value === "true") === this._mode);
      button.disabled = this._busy || this._mode === null;
    }
    modeRow.appendChild(mode.group);
    this._activeRow.appendChild(modeRow);

    const recipeRow = element("div", "mode-row");
    if (!this._active) {
      recipeRow.appendChild(element("span", "muted", "No " + this._noun + " selected — pick one below or on the machine."));
    } else {
      const recipe = this._recipe(this._active);
      recipeRow.appendChild(element("span", "", "Selected: "));
      recipeRow.appendChild(element("strong", "", recipe.name || this._active));
      if (this._mode === false) {
        recipeRow.appendChild(element("span", "muted", "(not used while brew by recipe is off)"));
      }
      const stop = element("button", "", "Clear");
      stop.title = "Select no " + this._noun;
      stop.disabled = this._busy;
      stop.addEventListener("click", () => this._use(""));
      recipeRow.appendChild(stop);
    }
    this._activeRow.appendChild(recipeRow);
  }

  // What a row of the list shows besides the name and the amounts.
  _rowDetails(recipe) {
    return { chips: recipe.phases.length || recipe.phasesUnread ? [["Phases", ""]] : [], lines: [] };
  }

  _renderList() {
    this._list.innerHTML = "";
    const stems = this._stems();
    if (!stems.length) {
      this._list.appendChild(element("div", "muted", "No " + this._noun + "s on the machine yet."));
      return;
    }
    const sorted = stems
      .map((stem) => ({ stem, recipe: this._recipe(stem) }))
      .sort((a, b) => (a.recipe.name || a.stem).localeCompare(b.recipe.name || b.stem));

    for (const { stem, recipe } of sorted) {
      const row = element("div", "recipe" + (this._edit && this._edit.stem === stem ? " editing" : ""));
      const text = element("div", "text");
      const title = element("div", "title");
      title.appendChild(element("span", "", recipe.name || stem));
      const slot = this._slotOf(stem);
      if (slot) title.appendChild(element("span", "chip", "Home " + slot));
      if (stem === this._active) title.appendChild(element("span", "chip active", "Active"));
      const { chips, lines } = this._rowDetails(recipe);
      for (const [label, className] of chips) title.appendChild(element("span", "chip" + className, label));
      text.appendChild(title);
      text.appendChild(element("div", "summary", recipeSummary(recipe)));
      for (const line of lines) text.appendChild(element("div", "summary", line));
      const beans = beanSummary(recipe.bean, new Date());
      if (beans) text.appendChild(element("div", "summary", beans));
      text.addEventListener("click", () => {
        if (!this._mayLeave()) return;
        if (!this._busy) this._status = "";
        this._openEditor(stem);
        this._foldBeans();
      });
      row.appendChild(text);

      // Using a recipe also switches brew by recipe on, so the selected one
      // still offers "Use" while that is off.
      const inUse = stem === this._active && this._mode === true;
      const use = element("button", "", inUse ? "In use" : "Use");
      use.title = "Brew by this recipe: its curve or phases for the pump, its yield for the scale";
      use.disabled = this._busy || inUse;
      use.addEventListener("click", () => this._use(stem));
      row.appendChild(use);
      this._list.appendChild(row);
    }
  }

  // Loads the model into the editor's fields. Only called when a different
  // recipe is opened, so typing is never interrupted by a re-render.
  _loadEditor() {
    const r = this._edit.recipe;
    this._nameField.value = r.name;
    this._grindField.value = r.grind;
    this._doseField.value = r.dose > 0 ? r.dose.toFixed(1) : "";
    this._yieldField.value = r.yield > 0 ? r.yield.toFixed(1) : "";
    this._updateRatioField();
    this._loadBeanFields();
    this._loadCourse();
    this._render();
  }

  _loadCourse() {
    this._course.setRecipe(this._edit.recipe);
  }

  _loadBeanFields() {
    const bean = this._edit.recipe.bean;
    for (const { key, type } of BEAN_FIELDS) {
      const input = this._beanInputs[key];
      if (!input) continue;
      if (type === "check") input.checked = bean[key] === "yes";
      else input.value = bean[key] || "";
    }
  }

  // One bean detail, wired to the recipe being edited. What a file holds that
  // the input cannot show stays in the recipe until the input is changed.
  _beanInput(field) {
    const input = element(field.type === "select" ? "select" : "input");
    if (field.type === "select") {
      for (const value of [""].concat(field.options)) {
        const option = element("option", "", value || "–");
        option.value = value;
        input.appendChild(option);
      }
    } else {
      input.type = field.type === "check" ? "checkbox" : field.type;
    }
    if (field.type === "number") {
      input.step = "any";
      input.min = String(field.min);
      input.max = String(field.max);
    }
    if (field.type === "number" || field.short) input.className = "short";
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.type === "text" && field.options) {
      const list = element("datalist");
      list.id = field.key + "_options";
      for (const value of field.options) {
        const option = element("option");
        option.value = value;
        list.appendChild(option);
      }
      this._beans.appendChild(list);
      input.setAttribute("list", list.id);
    }
    input.addEventListener(field.type === "text" || field.type === "number" ? "input" : "change", () => {
      const bean = this._edit.recipe.bean;
      let value = field.type === "check" ? (input.checked ? "yes" : "") : cleanText(input.value).trim();
      if (field.key === "roaster_time") value = value.replace(/\s*[-–—]\s*/g, "-");
      if (value) bean[field.key] = value;
      else delete bean[field.key];
      this._edited();
    });
    this._beanInputs[field.key] = input;
    return this._field(field.label, input, field.suffix);
  }

  // Called when another recipe is opened, not when the open one is saved.
  _foldBeans() {}

  _buildBeans() {
    this._beanInputs = {};
    this._beans = element("details", "beans");
    const heading = element("summary", "", "Beans");
    this._beansNote = element("span", "muted");
    heading.appendChild(this._beansNote);
    this._beans.appendChild(heading);

    const rows = [
      ["bean_roaster", "bean_origin", "bean_variety", "bean_process"],
      ["bean_roast", "bean_robusta", "bean_decaf"],
      ["bean_roasted", "bean_opened"],
      ["bean_frozen", "prep_spray"],
      ["roaster_dose", "roaster_yield", "roaster_time", "roaster_temp"],
    ];
    for (const keys of rows) {
      if (keys[0] === "roaster_dose") {
        this._beans.appendChild(element("div", "hint",
          "What the roaster recommends. It is only noted here and does not change the recipe."));
      }
      const row = element("div", "row");
      for (const key of keys) row.appendChild(this._beanInput(BEAN_FIELDS.find((f) => f.key === key)));
      if (keys[0] === "bean_roasted") {
        this._bagButton = element("button", "", "New bag");
        this._bagButton.title = "Same coffee, new bag: clears both dates and counts the bag";
        this._bagButton.addEventListener("click", () => {
          startNewBag(this._edit.recipe.bean);
          this._loadBeanFields();
          this._edited();
        });
        row.appendChild(this._bagButton);
        this._bagLabel = element("span", "slot-hint");
        row.appendChild(this._bagLabel);
      }
      this._beans.appendChild(row);
    }
    this._editor.appendChild(this._beans);
  }

  _renderCourse() {
    this._course.render();
  }

  _renderEditorState() {
    const edit = this._edit;
    this._editor.style.display = edit ? "" : "none";
    if (!edit) return;

    this._editorHeading.textContent = (edit.isNew ? "New " : "Edit ") + this._noun;
    this._fileLabel.textContent = edit.isNew
      ? "Saved as /recipes/" + stemForName(edit.recipe.name || "recipe", this._recipeList || []) + ".csv"
      : "/recipes/" + edit.stem + ".csv";

    this._renderTemp();
    for (const button of this._slotButtons) {
      button.classList.toggle("on", Number(button.dataset.value) === edit.slot);
    }

    this._beansNote.textContent = beanSummary(edit.recipe.bean, new Date());
    this._bagLabel.textContent = "Bag " + bagNumber(edit.recipe.bean);

    const occupant = edit.slot > 0 ? this._home[edit.slot - 1] : "";
    this._slotHint.textContent = occupant && occupant !== edit.stem
      ? "Replaces " + (this._recipe(occupant).name || occupant) + " on tile " + edit.slot + "."
      : "";

    this._renderCourse();
    const dirty = this._dirty();
    this._saveButton.disabled = this._busy || !dirty;
    this._revertButton.disabled = this._busy || !dirty || edit.isNew;
    this._useButton.disabled = this._busy || edit.isNew || dirty;
    this._useButton.title = dirty ? "Save first — the machine uses what is on the card" : "";
    this._deleteButton.disabled = this._busy;
    this._deleteButton.textContent = edit.isNew ? "Discard" : "Delete";
  }

  _build() {
    this._buildFrame(this._newLabel, () => this._newRecipe());
  }

  get _noun() {
    return "recipe";
  }

  get _newLabel() {
    return "New " + this._noun;
  }

  _buildEditor() {
    this._buildName("Roaster and coffee");
    const row = element("div", "row");
    row.appendChild(this._grindInput());
    for (const field of this._amountInputs()) row.appendChild(field);
    this._editor.appendChild(row);
    this._buildTemp("Temperature switch");
    this._buildTile();
    this._buildBeans();
    this._course = new CourseEditor(() => {
      this._edit.recipe.profile = null;   // no longer the profile's
      this._edited();
    }, () => this._templates());
    this._editor.appendChild(this._course.element);
    this._buildActions();
  }

  _grindInput() {
    this._grindField = element("input", "short");
    this._grindField.placeholder = "e.g. 2.4";
    this._grindField.addEventListener("input", () => {
      this._edit.recipe.grind = cleanText(this._grindField.value).trim();
      this._edited();
    });
    return this._field("Grind", this._grindField);
  }

  _buildTile() {
    const row = element("div", "row");
    const slots = this._segmented([0, 1, 2, 3], ["Off", "1", "2", "3"], (value) => {
      this._edit.slot = value;
      this._edited();
    });
    this._slotButtons = slots.buttons;
    row.appendChild(this._field("Home screen tile", slots.group));
    this._slotHint = element("span", "slot-hint");
    row.appendChild(this._slotHint);
    this._editor.appendChild(row);
  }

  _buildActions() {
    const actions = element("div", "actions");
    const add = (button) => actions.appendChild(button);
    this._saveButton = add(this._button("Save", "primary", () => this._save()));
    this._revertButton = add(this._button("Revert", "", () => this._openEditor(this._edit.stem)));
    this._useButton = add(this._button("Use on machine", "", () => this._use(this._edit.stem)));
    add(element("span", "spacer"));
    this._deleteButton = add(this._button("Delete", "", () => this._delete()));
    add(this._button("Close", "", () => {
      if (this._mayLeave()) this._closeEditor();
    }));
    this._editor.appendChild(actions);
  }
}

/*
 * The beans page. A bean is a recipe on the machine like any other, but instead
 * of drawing its curve here one picks a profile. The phases, the curve and the
 * yield follow from the profile and the dose, and are written into the recipe,
 * so the machine never needs to know about profiles.
 *
 * A bean keeps its version when the profile is edited, until one presses
 * Update: a tweak for one coffee must not quietly change another.
 *
 * It tells the shot card which bean is open, through window.maraxBeans and the
 * event "marax-beans".
 */
class MaraxBeanCard extends MaraxRecipeCard {
  constructor() {
    super();
    this._profiles = new Map();       // name of the topic → profile, with its rev
  }

  get _defaultTitle() {
    return "Beans";
  }

  get _noun() {
    return "bean";
  }

  get _opensAlone() {
    return true;
  }

  _topics() {
    return super._topics().concat("profiles/+");
  }

  _onMqtt(leaf, payload) {
    if (!leaf.startsWith("profiles/")) {
      super._onMqtt(leaf, payload);
      return;
    }
    const stem = leaf.slice("profiles/".length);
    const profile = payload ? parseProfile(payload) : null;
    if (profile) this._profiles.set(stem, { ...profile, rev: profileRev(profile) });
    else this._profiles.delete(stem);
    this._render();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this._announce(true);
  }

  // Which bean is open, and which recipes' shots belong to each bean.
  _announce(gone) {
    const groups = {};
    for (const stem of gone ? [] : this._stems()) {
      const recipe = this._recipe(stem);
      const before = (recipe.bean.bean_was || "").split(/[ ,]+/).filter(Boolean);
      groups[stem] = { name: recipe.name || stem, stems: [stem].concat(before) };
    }
    // A new bean is not on the machine's list yet, so it is not open to others.
    const beans = { open: this._edit && groups[this._edit.stem] ? this._edit.stem : "", groups };
    if (JSON.stringify(beans) === JSON.stringify(window.maraxBeans)) return;
    window.maraxBeans = beans;
    window.dispatchEvent(new CustomEvent("marax-beans"));
  }

  // ── Model ───────────────────────────────────────────────────────────────

  // A recipe's profile and whether that is still what the recipe was made from.
  _link(recipe) {
    if (!recipe.profile) return { state: "none" };
    const profile = this._profiles.get(recipe.profile.stem);
    return { profile, state: !profile ? "deleted" : profile.rev === recipe.profile.rev ? "current" : "changed" };
  }

  _newRecipe() {
    const recipe = parseRecipeCsv("name,New bean\ndose,18");
    this._status = "";
    this._edit = { stem: "", isNew: true, recipe, savedCsv: "", slot: 0, savedSlot: 0 };
    this._loadEditor();
    this._foldBeans();
  }

  // Once filled in, the details make way for the dose and the profile.
  _foldBeans() {
    this._beans.open = !Object.keys(this._edit.recipe.bean).length;
  }

  _validate() {
    const r = this._edit.recipe;
    if (r.name.trim() && r.points.length < 2) return "error: choose a profile";
    return super._validate();
  }

  // Works out the yield, the phases and the curve for the dose. The numbers
  // come from the profile, or while that is not its current version from the
  // bean as it was opened, never from the last result: typing a dose digit by
  // digit would otherwise wear them down.
  _adapt(typedYield) {
    const edit = this._edit;
    const r = edit.recipe;
    const { state, profile } = this._link(r);
    r.yield = typedYield !== undefined ? typedYield : Math.round(r.dose * edit.ratio * 10) / 10;
    const source = state === "current" ? profile : edit.base;
    if (r.yield > 0 && !r.phasesUnread) Object.assign(r, adaptPhases(source, r.yield));
    if (typedYield === undefined) this._yieldField.value = r.yield > 0 ? r.yield.toFixed(1) : "";
    this._edited();
  }

  // The ratio is only written down when it is not the profile's.
  _setRatio(ratio) {
    const { state, profile } = this._link(this._edit.recipe);
    this._edit.ratio = ratio;
    const same = state === "none" || (state === "current" && Math.abs(ratio - profile.yield / profile.dose) < 0.003);
    this._edit.recipe.ratio = same ? 0 : Math.round(ratio * 1000) / 1000;
  }

  _takeProfile(stem) {
    const profile = this._profiles.get(stem);
    if (!profile) return;
    const r = this._edit.recipe;
    const ownRatio = r.profile && r.profile.stem === stem ? r.ratio : 0;
    r.profile = { stem, rev: profile.rev, name: profile.name };
    // Which way the pump is driven goes with the curve or phases.
    const isCourse = (line) => /^(pump|phase|fixed),/.test(line);
    r.extra = r.extra.filter((line) => !isCourse(line)).concat(profile.extra.filter(isCourse));
    r.phasesUnread = profile.phasesUnread;
    if (!(r.dose > 0)) r.dose = profile.dose;
    if (r.temp === "") r.temp = profile.temp;
    this._setRatio(ownRatio || profile.yield / profile.dose);
    // From here on this is the bean's version, should the profile be edited.
    this._edit.base = JSON.parse(JSON.stringify(profile));
    this._doseField.value = r.dose.toFixed(1);
    this._updateRatioField();
    this._adapt();
  }

  // For recipes from before there were profiles, and for a deleted one.
  async _makeProfile() {
    const r = this._edit.recipe;
    if (!(r.dose > 0 && r.yield > 0)) {
      this._status = "error: a profile needs a dose and a yield to go by";
      this._render();
      return;
    }
    let name = r.name.trim() || "Profile";
    while (byteLength(name + " curve") > NAME_MAX_BYTES) name = name.slice(0, -1);
    const profile = { ...parseProfile(""), name: name + (r.phases.length ? " phases" : " curve"), dose: r.dose, yield: r.yield,
                      temp: r.temp, points: r.points, phases: r.phases, extra: r.extra.filter((line) => /^pump,/.test(line)) };
    const stem = stemForName(profile.name, [...this._profiles.keys()]);
    try {
      await this._publish("profiles/" + stem, formatProfile(profile), true);
    } catch (error) {
      this._status = "error: publish failed: " + (error.message || error);
      this._render();
      return;
    }
    r.profile = { stem, rev: profileRev(profile), name: profile.name };
    r.ratio = 0;
    this._status = "Profile '" + profile.name + "' made";
    this._render();
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  _render() {
    super._render();
    if (this._recipeList !== null) this._announce();
  }

  _rowDetails(recipe) {
    const { state } = this._link(recipe);
    return {
      chips: state === "changed" ? [["Profile changed", " warn"]] : [],
      lines: [recipe.profile ? recipe.profile.name : recipe.phases.length || recipe.phasesUnread ? "Own phases" : "Own curve"],
    };
  }

  _loadEditor() {
    const edit = this._edit;
    const r = edit.recipe;
    edit.base = JSON.parse(JSON.stringify(r));
    const { state, profile } = this._link(r);
    const known = r.ratio || (state === "current" ? profile.yield / profile.dose : 0);
    // What the file brews counts, should it not fit the ratio.
    edit.ratio = r.dose > 0 && r.yield > 0 && Math.abs(r.dose * known - r.yield) > 0.06 ? r.yield / r.dose : known;
    super._loadEditor();
  }

  _updateRatioField() {
    this._ratioField.value = this._edit.ratio > 0 ? String(Math.round(this._edit.ratio * 100) / 100) : "";
  }

  _amountInputs() {
    this._doseField = this._numberInput("0.1");
    this._doseField.addEventListener("input", () => {
      this._edit.recipe.dose = parseFloat(this._doseField.value) || 0;
      this._adapt();
    });
    this._ratioField = this._numberInput("0.1");
    this._ratioField.addEventListener("change", () => {
      const { state, profile } = this._link(this._edit.recipe);
      const ratio = parseFloat(this._ratioField.value) || (state === "current" ? profile.yield / profile.dose : this._edit.ratio);
      this._setRatio(ratio);
      this._updateRatioField();
      this._adapt();
    });
    this._yieldField = this._numberInput("0.1");
    this._yieldField.addEventListener("input", () => {
      const grams = parseFloat(this._yieldField.value) || 0;
      if (grams > 0 && this._edit.recipe.dose > 0) this._setRatio(grams / this._edit.recipe.dose);
      this._updateRatioField();
      this._adapt(grams);
    });
    return [this._field("In", this._doseField, "g"), this._field("Ratio 1:", this._ratioField),
            this._field("Out", this._yieldField, "g")];
  }

  _buildEditor() {
    this._buildName("Roaster and coffee");
    this._buildBeans();

    this._editor.appendChild(element("h3", "", "How it is brewed"));
    const row = element("div", "row");
    this._profileSelect = element("select");
    this._profileSelect.addEventListener("change", () => this._takeProfile(this._profileSelect.value));
    row.appendChild(this._field("Profile", this._profileSelect));
    this._editor.appendChild(row);
    this._notice = element("div", "notice");
    this._noticeText = this._notice.appendChild(element("span"));
    this._noticeButton = this._notice.appendChild(element("button"));
    this._noticeButton.addEventListener("click", () => {
      const r = this._edit.recipe;
      if (this._link(r).state === "changed") this._takeProfile(r.profile.stem);
      else this._makeProfile();
    });
    this._editor.appendChild(this._notice);

    const amounts = element("div", "row");
    for (const field of this._amountInputs()) amounts.appendChild(field);
    this._editor.appendChild(amounts);
    const grind = element("div", "row");
    grind.appendChild(this._grindInput());
    this._editor.appendChild(grind);
    this._buildTemp("Temperature switch");
    this._buildTile();

    this._courseTitle = this._editor.appendChild(element("h3"));
    this._steps = this._editor.appendChild(element("ol", "steps"));
    this._picture = new CurveEditor(() => {}, true);
    this._editor.appendChild(this._picture.element);
    this._buildActions();
  }

  // Shown afresh with every edit; there is nothing to type in here.
  _loadCourse() {}

  _renderCourse() {
    const r = this._edit.recipe;
    const { state, profile } = this._link(r);

    const options = [...this._profiles].map(([stem, one]) => ({ key: stem, label: one.name || stem }))
      .sort((a, b) => a.label.localeCompare(b.label));
    if (state === "deleted") options.unshift({ key: r.profile.stem, label: r.profile.name + " (deleted)" });
    fillTemplates(this._profileSelect, options.length === 0 ? "Make one on the Profiles page first"
      : r.points.length ? "None, its own" : "Choose…", options);
    this._profileSelect.value = r.profile ? r.profile.stem : "";
    this._profileSelect.options[0].disabled = !!r.profile;

    this._notice.style.display = state === "changed" || state === "deleted" || (state === "none" && r.points.length >= 2) ? "" : "none";
    this._noticeText.textContent = state === "changed" ? "The profile was edited. This bean still brews the version it had."
      : state === "deleted" ? "The profile was deleted. This bean still brews it."
      : "This bean has its own " + (r.phases.length || r.phasesUnread ? "phases" : "curve") + ".";
    this._noticeButton.textContent = state === "changed" ? "Update" : "Make it a profile";
    this._noticeButton.disabled = this._busy || !!r.phasesUnread;

    this._tempHint.textContent = profile && profile.temp && profile.temp !== r.temp ? "The profile suggests " + profile.temp + "." : "";

    this._courseTitle.textContent = r.points.length < 2 ? ""
      : r.phases.length ? "Phases for " + formatGrams(r.dose) + " g in, " + formatGrams(r.yield) + " g out"
      : r.phasesUnread ? "Phases the card cannot show; the machine follows them" : "Pressure curve";
    this._steps.style.display = r.phases.length ? "" : "none";
    this._steps.innerHTML = "";
    r.phases.forEach((phase, i) => {
      const { pump, until } = describePhase(phase, i === r.phases.length - 1);
      const item = element("li");
      item.appendChild(element("div", "", (i + 1) + "  " + phase.name));
      item.appendChild(element("div", "what", pump + " · " + until));
      this._steps.appendChild(item);
    });
    this._picture.element.style.display = !r.phases.length && !r.phasesUnread && r.points.length >= 2 ? "" : "none";
    this._picture.setPoints(r.points);
  }
}

/*
 * The profiles page. Profiles are retained messages on the MQTT broker, so they
 * can be edited while the machine is off.
 */
class MaraxProfileCard extends MaraxCard {
  constructor() {
    super();
    this._texts = new Map();          // name of the topic → profile as text
    this._recipeBodies = new Map();
    this._recipeList = [];
    this._waiter = null;
  }

  get _defaultTitle() {
    return "Profiles";
  }

  get _noun() {
    return "profile";
  }

  get _opensAlone() {
    return true;
  }

  _topics() {
    return ["profiles/+", "recipe/list", "recipe/body/+"];
  }

  _onMqtt(leaf, payload) {
    const stem = leaf.slice(leaf.lastIndexOf("/") + 1);
    if (leaf === "recipe/list") {
      this._recipeList = payload.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (leaf.startsWith("recipe/body/")) {
      if (payload) this._recipeBodies.set(stem, payload);
      else this._recipeBodies.delete(stem);
    } else {
      if (payload) this._texts.set(stem, payload);
      else this._texts.delete(stem);
      const edit = this._edit;
      if (edit && !edit.isNew && edit.stem === stem) {
        const incoming = payload && formatProfile(parseProfile(payload));
        if (!payload) this._edit = null;
        else if (incoming === formatProfile(edit.recipe)) edit.savedCsv = incoming;
        else if (!this._dirty()) this._openEditor(stem);
      }
      if (this._waiter && this._waiter.stem === stem) this._waiter.resolve(true);
    }
    this._render();
  }

  // Publishes a profile, or "" to delete it, and waits until the broker has
  // handed it back.
  async _store(stem, text) {
    this._busy = true;
    this._status = text ? "Saving…" : "Deleting…";
    this._render();
    const stored = new Promise((resolve) => {
      this._waiter = { stem, resolve };
      setTimeout(() => resolve(false), COMMAND_TIMEOUT_MS);
    });
    let problem = "";
    try {
      await this._publish("profiles/" + stem, text, true);
      if (!(await stored)) problem = "error: no answer from the MQTT broker";
    } catch (error) {
      problem = "error: publish failed: " + (error.message || error);
    }
    this._waiter = null;
    this._busy = false;
    return problem;
  }

  // ── Model ───────────────────────────────────────────────────────────────

  // The beans that were made from a profile, by name.
  _usedBy(stem) {
    return this._recipeList.filter((bean) => this._recipeBodies.has(bean))
      .map((bean) => ({ bean, recipe: parseRecipeCsv(this._recipeBodies.get(bean)) }))
      .filter(({ recipe }) => recipe.profile && recipe.profile.stem === stem)
      .map(({ bean, recipe }) => recipe.name || bean).sort();
  }

  _dirty() {
    return !!this._edit && (this._edit.isNew || formatProfile(this._edit.recipe) !== this._edit.savedCsv);
  }

  _openEditor(stem) {
    const recipe = parseProfile(this._texts.get(stem));
    this._edit = { stem, isNew: false, recipe, savedCsv: formatProfile(recipe) };
    this._loadEditor();
  }

  _newProfile(from) {
    const recipe = from || { ...parseProfile("name,New profile\ndose,18\nyield,36"),
      points: JSON.parse(JSON.stringify(STARTER_CURVES[1].points)), phases: STARTER_PHASES[0].lines.map(parsePhaseLine) };
    this._edit = { stem: "", isNew: true, recipe, savedCsv: "" };
    this._status = "";
    this._loadEditor();
  }

  _templates() {
    const others = [...this._texts].filter(([stem]) => !this._edit || stem !== this._edit.stem)
      .map(([stem, text]) => ({ key: "profile:" + stem, profile: parseProfile(text) }))
      .map(({ key, profile }) => ({ key, label: "Profile: " + profile.name, points: profile.points, phases: profile.phases }));
    return {
      curves: STARTER_CURVES.map((curve, i) => ({ key: "starter:" + i, label: curve.name, points: curve.points }))
        .concat(others.filter((one) => one.points.length >= 2)),
      phases: STARTER_PHASES.map((starter, i) => ({ key: "starter:" + i, label: starter.name, phases: starter.lines.map(parsePhaseLine) }))
        .concat(others.filter((one) => one.phases.length)),
    };
  }

  _validate() {
    const r = this._edit.recipe;
    if (!r.name.trim()) return "error: give the profile a name";
    if (byteLength(r.name.trim()) > NAME_MAX_BYTES) return "error: the name is too long";
    if (!(r.dose >= 1 && r.dose <= DOSE_MAX)) return "error: the dose must be between 1 and " + DOSE_MAX + " g";
    if (!(r.yield >= 1 && r.yield <= YIELD_MAX)) return "error: the output must be between 1 and " + YIELD_MAX + " g";
    if (r.points.length < 2) return "error: the curve needs at least two points";
    return checkPhases(r) || checkSize(formatProfile(r));
  }

  async _save() {
    const problem = this._validate();
    if (problem || this._busy) {
      this._status = problem || this._status;
      this._render();
      return;
    }
    const edit = this._edit;
    edit.recipe.name = edit.recipe.name.trim();
    if (edit.isNew) edit.stem = stemForName(edit.recipe.name, [...this._texts.keys()]);
    const text = formatProfile(edit.recipe);
    const revBefore = edit.isNew ? "" : profileRev(parseProfile(edit.savedCsv));
    const failed = await this._store(edit.stem, text);
    this._status = failed || "ok: saved";
    if (!failed) {
      edit.isNew = false;
      edit.savedCsv = text;
      const beans = this._usedBy(edit.stem);
      if (beans.length && profileRev(edit.recipe) !== revBefore) {
        this._status += ". " + beans.join(", ") + (beans.length > 1 ? " keep their" : " keeps its") +
          " version until you press Update on the Beans page";
      }
    }
    this._render();
  }

  async _delete() {
    const edit = this._edit;
    if (edit.isNew) {
      this._closeEditor();
      return;
    }
    const beans = this._usedBy(edit.stem);
    if (!window.confirm("Delete the profile '" + (edit.recipe.name || edit.stem) + "'?" +
        (beans.length ? " " + beans.join(", ") + " will go on brewing the version already there." : ""))) return;
    this._status = (await this._store(edit.stem, "")) || "ok: deleted";
    this._render();
  }

  _closeEditor() {
    this._edit = null;
    this._status = "";
    this._render();
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  _render() {
    if (!this._built) this._buildFrame("New profile", () => this._newProfile());
    const ready = this._subscriptions.length > 0 && this._subscriptions.every((handle) => typeof handle === "function");
    this._empty.style.display = ready ? "none" : "";
    this._empty.textContent = this._status || "Connecting…";
    this._body.style.display = ready ? "" : "none";
    if (!ready) return;
    this._newButton.disabled = this._busy;
    this._renderList();
    this._renderEditorState();
    this._renderStatus();
  }

  _renderList() {
    this._list.innerHTML = "";
    if (!this._texts.size) this._list.appendChild(element("div", "muted", "No profiles yet."));
    const profiles = [...this._texts].map(([stem, text]) => ({ stem, profile: parseProfile(text) }))
      .sort((a, b) => a.profile.name.localeCompare(b.profile.name));
    for (const { stem, profile } of profiles) {
      const row = element("div", "recipe" + (this._edit && this._edit.stem === stem ? " editing" : ""));
      const text = element("div", "text");
      text.appendChild(element("div", "title", profile.name || stem));
      text.appendChild(element("div", "summary", recipeSummary(profile)));
      text.appendChild(element("div", "summary", profile.phases.length
        ? profile.phases.map((phase) => phase.name).join(" → ")
        : profile.phasesUnread ? "Phases the card cannot show"
        : "Curve, " + (profile.points.length ? profile.points[profile.points.length - 1].t : 0) + " s"));
      const beans = this._usedBy(stem);
      if (beans.length) text.appendChild(element("div", "summary", "Used by " + beans.join(", ")));
      text.addEventListener("click", () => {
        if (!this._mayLeave()) return;
        this._status = "";
        this._openEditor(stem);
      });
      row.appendChild(text);
      this._list.appendChild(row);
    }
  }

  _loadEditor() {
    const r = this._edit.recipe;
    this._nameField.value = r.name;
    this._doseField.value = r.dose > 0 ? r.dose.toFixed(1) : "";
    this._yieldField.value = r.yield > 0 ? r.yield.toFixed(1) : "";
    this._updateRatioField();
    this._noteField.value = r.note;
    this._course.setRecipe(r);
    this._render();
  }

  _buildEditor() {
    this._buildName("e.g. Bloom, then 9 bar");
    const amounts = element("div", "row");
    for (const field of this._amountInputs()) amounts.appendChild(field);
    this._editor.appendChild(amounts);
    this._editor.appendChild(element("div", "hint",
      "What the profile is written for. Each bean has its own dose; its output, and the grams and ml that end a phase, follow from the ratio."));
    this._buildTemp("Suggested temperature switch");
    this._noteField = element("input", "name");
    this._noteField.addEventListener("input", () => {
      this._edit.recipe.note = cleanText(this._noteField.value).trim();
      this._edited();
    });
    const note = element("div", "row");
    const field = this._field("Note", this._noteField);
    field.style.flex = "1";
    note.appendChild(field);
    this._editor.appendChild(note);

    this._course = new CourseEditor(() => this._edited(), () => this._templates(), true);
    this._editor.appendChild(this._course.element);

    const actions = element("div", "actions");
    const add = (button) => actions.appendChild(button);
    this._saveButton = add(this._button("Save", "primary", () => this._save()));
    this._revertButton = add(this._button("Revert", "", () => this._openEditor(this._edit.stem)));
    this._copyButton = add(this._button("Duplicate", "", () => {
      const copy = parseProfile(formatProfile(this._edit.recipe));
      while (byteLength(copy.name + " copy") > NAME_MAX_BYTES) copy.name = copy.name.slice(0, -1);
      copy.name += " copy";
      this._newProfile(copy);
    }));
    add(element("span", "spacer"));
    this._deleteButton = add(this._button("Delete", "", () => this._delete()));
    add(this._button("Close", "", () => {
      if (this._mayLeave()) this._closeEditor();
    }));
    this._editor.appendChild(actions);
  }

  _renderEditorState() {
    const edit = this._edit;
    this._editor.style.display = edit ? "" : "none";
    if (!edit) return;
    this._editorHeading.textContent = edit.isNew ? "New profile" : "Edit profile";
    const beans = edit.isNew ? [] : this._usedBy(edit.stem);
    this._fileLabel.textContent = beans.length ? "Used by " + beans.join(", ") : "";
    this._renderTemp();
    this._course.render();
    const dirty = this._dirty();
    this._saveButton.disabled = this._busy || !dirty;
    this._revertButton.disabled = this._busy || !dirty || edit.isNew;
    this._copyButton.disabled = this._busy || edit.isNew;
    this._deleteButton.disabled = this._busy;
    this._deleteButton.textContent = edit.isNew ? "Discard" : "Delete";
  }
}

customElements.define("marax-recipe-card", MaraxRecipeCard);
customElements.define("marax-bean-card", MaraxBeanCard);
customElements.define("marax-profile-card", MaraxProfileCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "marax-recipe-card",
  name: "Mara X recipes",
  description: "Keep a recipe per coffee — grind, dose, yield, temperature and pressure curve or phases — and choose which appear on the machine's home screen.",
}, {
  type: "marax-bean-card",
  name: "Mara X beans",
  description: "Your beans, each with a profile adapted to its dose. Put marax-shot-card on the same page for the bean's shots and ratings.",
}, {
  type: "marax-profile-card",
  name: "Mara X profiles",
  description: "Make and edit the profiles that the beans are brewed by: pressure curves, or phases that react to the puck.",
});
