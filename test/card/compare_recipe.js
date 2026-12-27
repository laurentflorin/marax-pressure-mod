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
const { parseRecipeCsv, formatRecipeCsv, parsePhaseLine, formatPhaseLine, checkPhases, STARTER_PHASES, PHASE_ENDS, curveVertices, stemForName, STARTER_CURVES,
        parseProfile, formatProfile, profileRev, adaptPhases, describePhase, BEAN_FIELDS, daysSince, beanSummary, startNewBag, checkBeans, checkSize } =
  new Function(helpers + "\nreturn { parseRecipeCsv, formatRecipeCsv, parsePhaseLine, formatPhaseLine, checkPhases, STARTER_PHASES, PHASE_ENDS, curveVertices, stemForName, STARTER_CURVES, " +
    "parseProfile, formatProfile, profileRev, adaptPhases, describePhase, " +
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
  "phases":
    "name,Java adaptive\ngrind,2\ndose,20\nyield,40\ntemp,I\n" +
    "phase,Prefill,5,flow=8\nphase,Fill,12,flow=8,bar>3\nphase,Compress,12,bar=3,flow=6.8,flow<3\nphase,Drip,6,off\n" +
    "phase,Pressurize,6,bar=11,flow=3.5,ramp=6,bar>7.7\nphase,Extraction,60,flow=3.5,bar=8.6,ramp=60,from=measured\n" +
    "point,0,3\npoint,45,8\n",
  "every way to end a phase, padding and values out of range":
    "name,X\npump,strokes\npoint,0,3\npoint,45,8\n" +
    "phase, Padded name ,5,flow=2,bar>3,bar<1.25,flow>1.5,flow<.5\r\nphase,B,5.,bar=40,flow=40,ml>10,g>4\nphase,C,9999,bar=2,ramp=9999,from=measured\n",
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
  // Phases need pump strokes, so having them is seen in the pump as well.
  if (card.phases.length && firmware.pump !== "1") mismatches.push(`pump ${firmware.pump}`);
  const n = (value) => value.toFixed(2);
  const cardPhases = card.phases.map((p) => [p.name, n(p.seconds), p.lead, n(p.bar), n(p.flow), n(p.ramp),
    p.fromMeasured && p.ramp > 0 ? 1 : 0, ...p.ends.map((e) => e.sign + n(e.value))].join("|"));
  const machinePhases = Object.keys(firmware).filter((key) => /^phase\d+$/.test(key)).map((key) => firmware[key]);
  if (cardPhases.join("\n") !== machinePhases.join("\n")) mismatches.push(`phases ${cardPhases.join(" / ")} vs ${machinePhases.join(" / ")}`);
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

// ── Phases ─────────────────────────────────────────────────────────────────
console.log("\nphases");
const phased = recipes["phases"];
report(parseRecipeCsv(phased).phases.length === 6 && !parseRecipeCsv(phased).phasesUnread, "all six are there to edit");
report(formatRecipeCsv(parseRecipeCsv(phased)).includes(phased.match(/^(phase,.*\n)+/m)[0]), "and are written back as they were");
const withPhases = (...lines) => "name,X\n" + lines.map((l) => l + "\n").join("") + "point,0,3\npoint,10,9\n";
// Both have to refuse the same lines. The card then leaves the phases alone.
for (const line of ["phase,X,5", "phase,X,0,bar=3", "phase,X,five,bar=3", "phase,X,5,bar=3,off", "phase,X,5,ramp=3", "phase,X,5,bar=3,flow",
                    "phase,X,5,bar=3,temp=93", "phase,X,5,bar=3,bar>", "phase,X,5,bar=3,bar>7x", "phase,X,5,bar=3,ml<4", "phase,X,5,bar=-3",
                    "phase,X,5,bar=3, bar>2", "phase,X,5,bar=3,volume>4", "phase,X,5,bar=3,bar>1,bar>2,bar>3,bar>4,bar>5", "phase,,5,bar=3"]) {
  const csv = withPhases("phase,Good,5,bar=3", line);
  const card = parseRecipeCsv(csv);
  report(!firmwareAccepts(csv) && card.phasesUnread === true && card.phases.length === 0 &&
         formatRecipeCsv(card).includes("phase,Good,5,bar=3\n" + line + "\n"), "refused by both, and kept: " + line);
}

const good = { name: "Fill", seconds: 12, lead: "bar", bar: 3, flow: 2, ramp: 0, fromMeasured: false, ends: [{ sign: "bar>", value: 2 }] };
const checked = (change, extra = []) => checkPhases({ extra, phases: [good, { ...good, ...change }] });
report(checked({}) === "" && checkPhases({ extra: [], phases: [] }) === "", "good phases pass, and none");
for (const [label, change] of Object.entries({
  "no name": { name: " " }, "a name that is too long": { name: "ä".repeat(10) }, "no time": { seconds: 0 }, "too long a time": { seconds: 601 },
  "no pressure": { bar: 0 }, "too much pressure": { bar: 13 }, "a flow limit that is too high": { flow: 11 },
  "no flow": { lead: "flow", flow: 0 }, "a negative ramp": { ramp: -1 }, "a condition without a value": { ends: [{ sign: "ml>", value: 0 }] },
})) {
  report(/^error: .*phase 2/.test(checked(change)), "refused: " + label, checked(change));
}
report(/pump,percent/.test(checked({}, ["pump,percent"])), "refused: with pump,percent");
report(checkPhases({ extra: [], phases: Array(10).fill(good) }) === "" && checkPhases({ extra: [], phases: Array(11).fill(good) }) !== "",
  "ten phases are the most");
report(firmwareAccepts(withPhases(...Array(10).fill("phase,X,5,bar=3"))) && !firmwareAccepts(withPhases(...Array(11).fill("phase,X,5,bar=3"))),
  "...for the firmware too");
// Whatever the form can produce, the machine has to take.
const widest = { name: "x".repeat(19), seconds: 599.99, lead: "flow", bar: 11.99, flow: 9.99, ramp: 599.99, fromMeasured: true,
                 ends: PHASE_ENDS.slice(0, 4).map((end) => ({ sign: end.sign, value: 9.99 })) };
const widestCsv = withPhases(formatPhaseLine(widest));
report(checkPhases({ extra: [], phases: [widest] }) === "" && firmwareAccepts(widestCsv) && checkSize(widestCsv) === "",
  "the longest phase fits a line", formatPhaseLine(widest).length + " of 127 bytes");
for (const end of PHASE_ENDS) {
  const line = formatPhaseLine({ ...good, ends: [{ sign: end.sign, value: end.value }] });
  report(firmwareAccepts(withPhases(line)) && parsePhaseLine(line) !== null, "accepted by both: " + line);
}
for (const starter of STARTER_PHASES) {
  const phases = starter.lines.map(parsePhaseLine);
  report(!phases.includes(null) && checkPhases({ extra: [], phases }) === "" && firmwareAccepts(withPhases(...phases.map(formatPhaseLine))),
    "to start from: " + starter.name);
}

// ── Profiles and beans ─────────────────────────────────────────────────────
console.log("\nprofiles adapted to a bean's dose");
const lever = "# marax profile v1\nname,Lever, long\ndose,16.0\nyield,32.0\ntemp,0\nnote,by someone, somewhere\nfixed,1.1\n" +
  "phase,Fill,8,flow=6,bar=2,ml>22\nphase,Soak,8,flow=2.2,bar=3,g>1,ml>11\nphase,Peak,30,bar=8.8,flow=5,g>16,bar<2,flow>4\n" +
  "phase,Decline,30,bar=5.5,flow=3,ramp=6\npoint,0.0,1.0,ramp\npoint,13.0,8.8,ramp\n";
const leverProfile = parseProfile(lever);
report(formatProfile(leverProfile) === lever && leverProfile.note === "by someone, somewhere", "a profile is written back as it was");
const endsOf = ({ phases }) => phases.map((phase) => phase.ends.map((end) => end.sign + end.value).join(" ")).join(" | ");
const adapted = adaptPhases(leverProfile, 38);   // 19 g at 1:2
report(endsOf(adapted) === "ml>22 | g>1.2 ml>13.1 | g>19 bar<2 flow>4 | ", "grams and ml follow the dose, fixed ones, bar and flow do not", endsOf(adapted));
report(JSON.stringify(adapted.phases.map(({ ends, ...rest }) => rest)) === JSON.stringify(leverProfile.phases.map(({ ends, ...rest }) => rest)) &&
  JSON.stringify(adapted.points) === JSON.stringify(leverProfile.points), "pressure, flow, times and the curve stay");
report(endsOf(leverProfile) === "ml>22 | g>1 ml>11 | g>16 bar<2 flow>4 | ", "and the profile itself is left alone");
report(endsOf(adaptPhases(leverProfile, 32)) === endsOf(leverProfile), "for its own dose nothing changes");
report(endsOf(adaptPhases({ yield: 40, points: [], phases: [parsePhaseLine("phase,A,5,bar=3,g>0.2")] }, 4)) === "g>0.1", "an amount never becomes 0");

// What the bean card sends has to brew the same on the machine.
const bean = { ...parseRecipeCsv("name,Brasil\ngrind,16\ndose,19\ntemp,0\nbean_origin,Brasil\nbean_was,brasil_strokes"), yield: 38, ...adapted,
               profile: { stem: "lever", rev: profileRev(leverProfile), name: leverProfile.name }, ratio: 2.05 };
const beanCsv = formatRecipeCsv(bean);
const dumpedBean = execFileSync(dumpRecipe, { input: beanCsv, encoding: "utf8" });
report(/phase1=Fill.*ml>22\.00\n/.test(dumpedBean) && /phase2=.*g>1\.20\|ml>13\.10\n/.test(dumpedBean) && /phase3=.*g>19\.00\|/.test(dumpedBean) &&
  /yield=38\.0/.test(dumpedBean), "the machine reads the adapted amounts");
report(formatRecipeCsv(parseRecipeCsv(beanCsv)) === beanCsv, "a bean is read back with its profile, ratio and fixed amounts");
const readBean = parseRecipeCsv(beanCsv);
report(readBean.profile.name === "Lever, long" && readBean.ratio === 2.05 && readBean.phases[0].ends[0].fixed === true, "...each in its place");
report(endsOf(adaptPhases(readBean, 32)) === endsOf(leverProfile), "and can be adapted again without its profile");

const rev = profileRev(leverProfile);
report(/^[0-9a-f]{8}$/.test(rev) && profileRev(parseProfile(formatProfile(leverProfile))) === rev, "a profile's version is the same each time", rev);
for (const [label, from, to, differs] of [
  ["another name", "name,Lever, long", "name,Lever", false], ["another note", "note,by someone, somewhere\n", "", false],
  ["another temperature", "temp,0", "temp,I", false], ["another amount", "g>16", "g>15", true], ["another ratio", "yield,32.0", "yield,30.0", true],
  ["nothing fixed", "fixed,1.1\n", "", true], ["another curve", "13.0,8.8", "12.0,8.8", true], ["another way to drive the pump", "point,0.0", "pump,strokes\npoint,0.0", true]]) {
  const other = lever.replace(from, to);
  report(other !== lever && (profileRev(parseProfile(other)) !== rev) === differs, `${label}: ${differs ? "beans can be updated" : "beans need no update"}`);
}
report(describePhase(leverProfile.phases[1], false).until === "until 1 g in the cup, or 11 ml pumped, 8 s at most", "in words",
  describePhase(leverProfile.phases[1], false).until);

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
