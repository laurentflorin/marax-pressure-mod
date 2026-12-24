// Checks the recipe card against the firmware.
//
// The card and the machine each read the same recipe file with their own
// parser. If they ever disagree — on the yield, the temperature switch, or a
// single point of the curve — the card shows one coffee while the machine
// pours another. So every recipe is run through both and compared field by
// field and sample by sample; the same goes for the starting curves the card
// offers for new recipes.
const fs = require("fs");
const { execFileSync } = require("child_process");

const [dumpRecipe] = process.argv.slice(2);
const cardSource = fs.readFileSync("homeassistant/marax-recipe-card.js", "utf8");

// Everything above the first class is dependency-free helper code.
const helpers = cardSource.slice(0, cardSource.indexOf("class CurveEditor"));
const { parseRecipeCsv, formatRecipeCsv, curveVertices, stemForName, STARTER_CURVES,
        BEAN_FIELDS, daysSince, beanSummary, startNewBag, checkBeans, checkSize } =
  new Function(helpers + "\nreturn { parseRecipeCsv, formatRecipeCsv, curveVertices, stemForName, STARTER_CURVES, " +
    "BEAN_FIELDS, daysSince, beanSummary, startNewBag, checkBeans, checkSize };")();

function cardCurveAt(points, t) {
  const vertices = curveVertices(points);
  if (t <= vertices[0][0]) return vertices[0][1];
  for (let i = 1; i < vertices.length; i++) {
    if (t >= vertices[i][0]) continue;
    const [t0, p0] = vertices[i - 1];
    const [t1, p1] = vertices[i];
    if (t1 === t0) return p1;
    return p0 + ((t - t0) / (t1 - t0)) * (p1 - p0);
  }
  return vertices[vertices.length - 1][1];
}

let failures = 0;
function report(ok, label, detail) {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
}

function worstDelta(points, samples) {
  let worst = 0;
  for (const line of samples.trim().split("\n")) {
    const [t, expected] = line.split(" ").map(Number);
    worst = Math.max(worst, Math.abs(cardCurveAt(points, t) - expected));
  }
  return worst;
}

// ── Recipes: fields and curve ──────────────────────────────────────────────
const recipes = {
  "full recipe":
    "# marax recipe v1\nname,Ethiopia Guji\ngrind,2.4\ndose,18.0\nyield,40.0\ntemp,II\n" +
    "point,0.0,3.0,ramp\npoint,8.0,9.0,jump\npoint,26.0,6.0,ramp\n",
  "comma in the grind, digits for the temperature":
    "name,House blend\ngrind,2,4\ndose,17.5\nyield,36\ntemp,1\npoint,0,9\npoint,30,9\n",
  "only a curve":
    "point,0,3\npoint,10,9\n",
  "out-of-range values are clamped the same way":
    "name,X\ndose,99\nyield,-3\ntemp,III\npoint,0,99\npoint,9999,-4\n",
  "padding, CRLF and a byte-order mark":
    "﻿name,  Padded  \r\ngrind,  3 \r\ntemp, II \r\npoint,0,3\r\npoint,9,6\r\n",
  "unknown keys are carried along":
    "name,Notes\nnote,from the roaster's card\npoint,0,4,ramp\npoint,20,9,jump\n",
  "bean and roaster details":
    "name,Java Natural\ngrind,2\ndose,20\nyield,40\ntemp,I\nbean_roaster,Kaffee, Tee & Söhne\n" +
    "bean_origin,Java\nbean_process,natural\nbean_roast,light\nbean_roasted,2026-12-01\nbean_decaf,yes\n" +
    "roaster_dose,18\nroaster_yield,36\nroaster_time,25-30\nroaster_temp,93\n" +
    "point,0,3,ramp\npoint,5,0,jump\npoint,15,8,jump\npoint,40,6,ramp\n",
};
for (const file of fs.readdirSync("sd_card_examples/recipes").filter((f) => f.endsWith(".csv"))) {
  recipes["shipped: " + file] = fs.readFileSync("sd_card_examples/recipes/" + file, "utf8");
}

console.log("\nrecipes read identically by the card and the firmware");
for (const [label, csv] of Object.entries(recipes)) {
  const dumped = execFileSync(dumpRecipe, { input: csv, encoding: "utf8" });
  const [head, samples] = dumped.split("---\n");
  const firmware = Object.fromEntries(head.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const card = parseRecipeCsv(csv);
  // An empty name is shown under the file name on both sides.
  const cardName = card.name || "recipe";

  const mismatches = [];
  if (cardName !== firmware.name) mismatches.push(`name ${JSON.stringify(cardName)} vs ${JSON.stringify(firmware.name)}`);
  if (card.grind !== firmware.grind) mismatches.push(`grind ${JSON.stringify(card.grind)} vs ${JSON.stringify(firmware.grind)}`);
  if (card.dose.toFixed(1) !== firmware.dose) mismatches.push(`dose ${card.dose} vs ${firmware.dose}`);
  if (card.yield.toFixed(1) !== firmware.yield) mismatches.push(`yield ${card.yield} vs ${firmware.yield}`);
  if (card.temp !== firmware.temp) mismatches.push(`temp ${card.temp} vs ${firmware.temp}`);
  const delta = worstDelta(card.points, samples);
  if (delta >= 0.001) mismatches.push(`curve off by ${delta.toFixed(4)} bar`);
  report(mismatches.length === 0, label.padEnd(48), mismatches.join("; "));

  // What the card writes back must read back to the same recipe on the
  // machine, so a save never quietly changes a coffee.
  const rewritten = formatRecipeCsv(card);
  const again = execFileSync(dumpRecipe, { input: rewritten, encoding: "utf8" });
  report(again === dumped, `${label} survives a save`.padEnd(48));
}

// ── Bean details ───────────────────────────────────────────────────────────
console.log("\nbean details");
const firmwareAccepts = (csv) => {
  try {
    execFileSync(dumpRecipe, { input: csv, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
    return true;
  } catch (error) {
    return false;
  }
};
const today = new Date(2026, 11, 24, 0, 30);   // just past midnight, local time
const beans = parseRecipeCsv(recipes["bean and roaster details"]).bean;
report(beans.bean_roaster === "Kaffee, Tee & Söhne", "a comma in the roaster's name is kept");
report(parseRecipeCsv(formatRecipeCsv(parseRecipeCsv(recipes["bean and roaster details"]))).bean.roaster_time === "25-30",
  "details survive a save");
report(formatRecipeCsv(parseRecipeCsv(recipes["full recipe"])) === recipes["full recipe"],
  "a recipe without details is written as before");
report(daysSince("2026-12-24", today) === 0 && daysSince("2026-12-23", today) === 1, "days are counted by calendar");
report(daysSince("2026-03-28", new Date(2026, 2, 30, 0, 30)) === 2, "...also over the clock change");
report(daysSince("soon", today) === null && daysSince(undefined, today) === null, "...and only from a real date");
report(beanSummary(beans, today) === "roasted 23 days ago · decaf", "summary in the list", beanSummary(beans, today));
report(beanSummary({}, today) === "", "no details, no summary");

const nextBag = { ...beans, bean_opened: "2026-12-05" };
startNewBag(nextBag);
report(nextBag.bean_bag === "2" && !nextBag.bean_roasted && !nextBag.bean_opened && nextBag.bean_origin === "Java",
  "a new bag clears both dates and nothing else");
startNewBag(nextBag);
report(nextBag.bean_bag === "3", "...and keeps counting");

report(checkBeans(beans, today) === "", "good details pass");
for (const [label, bad] of Object.entries({
  "robusta over 100 %": { bean_robusta: "120" },
  "a roaster dose over the machine's limit": { roaster_dose: "60" },
  "a time that is not seconds": { roaster_time: "half a minute" },
  "a roast date in the future": { bean_roasted: "2026-12-25" },
  "opened before roasted": { bean_roasted: "2026-12-10", bean_opened: "2026-12-01" },
})) {
  report(/^error/.test(checkBeans(bad, today)), "refused: " + label, checkBeans(bad, today));
}

// The limits are the firmware's. A line or a body the card lets through must
// be one the machine accepts, and the first it refuses must be refused here.
const withOrigin = (text) => formatRecipeCsv({ ...parseRecipeCsv(recipes["full recipe"]), bean: { bean_origin: text } });
const room = 127 - "bean_origin,".length;
report(checkSize(withOrigin("x".repeat(room))) === "" && firmwareAccepts(withOrigin("x".repeat(room))),
  "the longest line is accepted by both");
report(/Origin is too long/.test(checkSize(withOrigin("x".repeat(room + 1)))) && !firmwareAccepts(withOrigin("x".repeat(room + 1))),
  "one more is refused by both");
report(checkSize(withOrigin("ö".repeat(room / 2 + 1))) !== "", "umlauts count as two");
const everything = {
  name: "x".repeat(31), grind: "x".repeat(15), dose: 20, yield: 40, temp: "II", extra: [],
  bean: Object.fromEntries(BEAN_FIELDS.map((f) => [f.key, f.type === "text" ? "x".repeat(20) : "2026-12-24"])),
  points: Array.from({ length: 16 }, (_, i) => ({ t: 100 + i, p: 10, jump: true })),
};
const everythingCsv = formatRecipeCsv(everything);
report(checkSize(everythingCsv) === "" && firmwareAccepts(everythingCsv),
  "every detail and the longest curve fit together", Buffer.byteLength(everythingCsv) + " of 1023 bytes");
everything.bean.bean_origin = everything.bean.bean_roaster = everything.bean.bean_variety = "x".repeat(110);
report(/too long for the machine/.test(checkSize(formatRecipeCsv(everything))), "a body over the limit is refused",
  checkSize(formatRecipeCsv(everything)));

// ── Starting curves ────────────────────────────────────────────────────────
// A starter the firmware rejected — too many points, out of order — would
// make every recipe started from it unsaveable.
console.log("\nstarting curves accepted by the firmware and drawn the way the pump follows them");
for (const curve of STARTER_CURVES) {
  const body = formatRecipeCsv({ name: curve.name, grind: "", dose: 0, yield: 36, temp: "", points: curve.points, extra: [] });
  let dumped;
  try {
    dumped = execFileSync(dumpRecipe, { input: body, encoding: "utf8" });
  } catch (error) {
    report(false, curve.name.padEnd(48), "rejected by the firmware");
    continue;
  }
  const delta = worstDelta(curve.points, dumped.split("---\n")[1]);
  report(delta < 0.001, curve.name.padEnd(48), `max delta ${delta.toFixed(5)} bar`);
}

// ── File names for new recipes ─────────────────────────────────────────────
console.log("\nfile names for new recipes");
const valid = /^[A-Za-z0-9_-]{1,26}$/;
report(stemForName("Ethiopia Guji", []) === "ethiopia_guji", "a plain name");
report(stemForName("Café Crème — 2024!", []) === "cafe_creme_2024", "accents and punctuation");
report(stemForName("Ethiopia Guji", ["ethiopia_guji"]) === "ethiopia_guji_2", "an existing file is not overwritten");
report(stemForName("???", []) === "recipe", "a name with nothing usable");
const long = stemForName("A very long roaster name and a longer coffee name", []);
report(valid.test(long), "a long name is cut to what the firmware accepts", long);
const longTaken = stemForName("A very long roaster name and a longer coffee name", [long]);
report(valid.test(longTaken) && longTaken !== long, "...and stays valid with a suffix", longTaken);

console.log(failures ? "\nFAILURES" : "\nall checks passed");
process.exit(failures ? 1 : 0);
