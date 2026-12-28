// Checks the shot card: it must read the records exactly as the firmware
// wrote them, and the numbers it works out must be the ones a person would
// get from the same shot.
//
// The records come from test/shot_record, which runs the sketch's own code.
const fs = require("fs");
const path = require("path");

const [recordDir] = process.argv.slice(2);
const cardSource = fs.readFileSync("homeassistant/marax-shot-card.js", "utf8");

// Everything above the first class is dependency-free helper code.
const helpers = cardSource.slice(0, cardSource.indexOf("class ShotChart"));
const names = ["parseShot", "shotNumbers", "steadyWeights", "flowCurve", "beanAge", "firstOfSession",
  "parseRating", "formatRating", "bestShot", "ratingFor", "checkRating", "axisTicks", "beanOf"];
const { parseShot, shotNumbers, steadyWeights, flowCurve, beanAge, firstOfSession,
        parseRating, formatRating, bestShot, ratingFor, checkRating, axisTicks, beanOf } =
  new Function(helpers + "\nreturn { " + names.join(", ") + " };")();

let failures = 0;
function report(ok, label, detail) {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`);
}
const near = (a, b, by) => a !== null && Math.abs(a - b) <= (by || 0.05);

// ── Beans ──────────────────────────────────────────────────────────────────
console.log("\nshots and their beans");
const withProfile = parseShot("id,000020\nrecipe,brasil\nr,name,Brasil\nr,profile,lever,1a2b3c4d,Lever, long\ns,0.01,2.00,0.00,0.00\ns,0.21,2.00,0.50,0.00\n");
report(withProfile && withProfile.recipe.profile === "Lever, long", "the profile a shot was brewed by");
const beans = { open: "", groups: { brasil: { name: "Brasil", stems: ["brasil", "brasil_strokes"] },
                                    brasil_strokes: { name: "Brasil strokes", stems: ["brasil_strokes"] } } };
report(beanOf("brasil", beans) === "brasil" && beanOf("brasil_strokes", beans) === "brasil", "a bean claims the shots of a recipe it had before");
report(beanOf("brasil_strokes", { ...beans, open: "brasil_strokes" }) === "brasil_strokes" &&
  beanOf("brasil_strokes", { ...beans, open: "brasil" }) === "brasil", "that recipe shows them too while it is open itself");
report(beanOf("java", beans) === "java" && beanOf("java", { open: "", groups: {} }) === "java", "any other recipe is its own");

// ── Records from the firmware ──────────────────────────────────────────────
// Puts a parsed shot back into the firmware's words, without the recipe lines,
// which the card only reads in part.
function rewrite(shot) {
  const line = (key, value, digits) => (value === null ? "" : `${key},${digits === undefined ? value : value.toFixed(digits)}\n`);
  return `id,${shot.id}\n` + line("start", shot.start) + `recipe,${shot.stem}\nstop,${shot.stop}\n` +
    line("stop_s", shot.stopS, 1) + line("stop_g", shot.stopG, 2) + line("lever_s", shot.leverS, 1) +
    line("final_g", shot.finalG, 2) + (shot.settled ? "" : "settled,0\n") + `scale,${shot.scale}\n` +
    line("brew_c", shot.brewC) + line("steam_c", shot.steamC) + (shot.truncated ? "truncated,1\n" : "") +
    shot.samples.map((s) => `s,${s.t.toFixed(2)},${s.target.toFixed(2)},${s.bar.toFixed(2)},${s.g === null ? "" : s.g.toFixed(2)}\n`).join("");
}

console.log("\nrecords read exactly as the firmware wrote them");
const files = fs.readdirSync(recordDir).filter((f) => /^\d+\.csv$/.test(f)).sort();
const wrong = [];
const shots = files.map((file) => {
  const text = fs.readFileSync(path.join(recordDir, file), "utf8");
  const shot = parseShot(text);
  let kept = text.split("\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("r,"));
  // The card does not show the pump strokes, the phases and the flow at the stop. It has to read past them.
  if (kept.some((l) => l.startsWith("mains,"))) {
    kept = kept.filter((l) => !/^(mains|pumped|p|stop_flow),/.test(l)).map((l) => (l.startsWith("s,") ? l.replace(/,\d+$/, "") : l));
  }
  const original = kept.join("\n") + "\n";
  if (!shot || rewrite(shot) !== original) wrong.push(file);
  else shotNumbers(shot);
  return shot;
});
report(files.length >= 10 && wrong.length === 0, `${files.length} records, every value`, wrong.join(" "));
const byStop = (stop) => shots.find((s) => s.stop === stop);
report(byStop("weight").recipe.name === "Ethiopia Guji" && byStop("weight").recipe.yield === 36, "the recipe in the record");
const blind = shots.find((s) => s.samples.every((sample) => sample.g === null));
report(!!blind && !shotNumbers(blind).hasScale && shotNumbers(blind).flow === null && shotNumbers(blind).meanBar > 0,
  "without the scale: pressure, but no weight or flow");
const choked = shots.find((s) => s.finalG === 0);
report(!!choked && shotNumbers(choked).firstDrip === null, "a choked shot has no first drip");
report(shots.some((s) => s.truncated) && shots.some((s) => !s.settled), "cut-off and still dripping are noticed");
report(parseShot("") === null && parseShot("# marax shot v1\nid,000001\n") === null, "half a record is no shot");

// ── Numbers, against a shot worked out by hand ─────────────────────────────
// 5 s at 3 bar, a 10 s pause, then 20 s at 8 bar. It drips 0.3 g/s from second
// 6 on and runs 2 g/s once the pump presses again: 2.7 g at 15 s, 42.7 g at 35 s.
console.log("\nnumbers against a shot worked out by hand");
function madeUp(change) {
  const samples = [];
  for (let i = 0; i <= 200; i++) {
    const t = i / 5;
    const target = t < 5 ? 3 : t < 15 ? 0 : t < 35 ? 8 : 0;
    const g = t < 6 ? 0 : t < 15 ? (t - 6) * 0.3 : t < 35 ? 2.7 + (t - 15) * 2 : Math.min(45, 42.7 + (t - 35));
    samples.push({ t, target, bar: target === 8 ? 7.5 : target, g });
  }
  const shot = parseShot("id,000009\nstop,weight\nstop_s,35.0\nstop_g,42.7\nfinal_g,45.0\nscale,ok\ns,0,0,0,0\ns,1,0,0,0\n");
  shot.samples = samples;
  if (change) change(shot);
  return shot;
}
const numbers = shotNumbers(madeUp());
report(near(numbers.firstDrip, 9.4, 0.01), "first drip at 1 g", numbers.firstDrip + " s");
report(near(numbers.flow, 2.0), "the pause does not slow the flow down", numbers.flow.toFixed(2) + " g/s");
report(near(numbers.meanBar, 7.5) && near(numbers.peakBar, 7.5), "pressure while pressing", numbers.meanBar.toFixed(2) + " bar");
report(near(numbers.afterStop, 2.3, 0.01), "weight after the stop", numbers.afterStop.toFixed(1) + " g");
const flow = flowCurve(madeUp().samples, steadyWeights(madeUp().samples));
report(near(flow[50], 0.3) && near(flow[125], 2.0), "flow at 10 s and 25 s", flow[50].toFixed(2) + ", " + flow[125].toFixed(2));

const knocked = madeUp((shot) => { shot.samples[10].g = 25; shot.samples[185].g = 90; });
report(shotNumbers(knocked).firstDrip === numbers.firstDrip && Math.max(...shotNumbers(knocked).weights) <= 45.01,
  "a knock on the scale is not a drip");
const offset = madeUp((shot) => shot.samples.forEach((s) => { s.g += 120; }));
report(shotNumbers(offset).firstDrip === numbers.firstDrip, "a cup that was not tared does not move the first drip");
// The scale reports about every 0.4 s, so the weight comes in steps.
const stepped = madeUp((shot) => shot.samples.forEach((s, i) => { if (i % 2) s.g = shot.samples[i - 1].g; }));
report(flowCurve(stepped.samples, steadyWeights(stepped.samples)).slice(82, 168).every((v) => near(v, 2.0, 0.25)),
  "steps from the scale do not show in the flow");

const dated = (roasted, start) => ({ start, recipe: { roasted } });
const noon = new Date(2026, 11, 24, 12).getTime() / 1000;
report(beanAge(dated("2026-12-12", noon)) === 12 && beanAge(dated("", noon)) === null &&
       beanAge(dated("2026-12-12", null)) === null && beanAge(dated("2026-12-30", noon)) === null, "bean age on the day of the shot");
const day = [{ id: "000001", start: 1000 }, { id: "000002", start: 2000 }, { id: "000003", start: 9000 }];
report(firstOfSession(day[0], day) === null && firstOfSession(day[1], day) === false && firstOfSession(day[2], day) === true,
  "the first shot after a break");

// ── Ratings ────────────────────────────────────────────────────────────────
console.log("\nratings");
const documented = fs.readFileSync("doc/recipes/shots.md", "utf8").match(/# marax rating v1\n[\s\S]*?(?=```)/)[0];
report(formatRating(parseRating(documented)) === documented.replace("exclude,0\n", ""), "the documented example survives");
const rate = (id, verdict, more) => ({ id, rating: { ...parseRating(""), verdict, ...more } });
report(bestShot([]) === "", "no ratings, no best shot");
report(bestShot([rate("000004", "first"), rate("000005", "worse"), rate("000006", "same")]) === "000004", "worse and same keep the best");
report(bestShot([rate("000006", "worse"), rate("000005", "better"), rate("000004", "first")]) === "000005", "better replaces it, in the order of the shots");
report(bestShot([rate("000030", "worse", { best: "000007" }), rate("000031", "same", { best: "000007" })]) === "000007",
  "a best shot that is no longer listed is still known");
report(bestShot([rate("000004", "first"), rate("000005", "better", { exclude: true })]) === "000004", "a shot left out is never the best");

const shot = { id: "000005", recipe: { dose: 20, grind: "2" } };
const draft = { verdict: "better", balance: "-1", body: "", dose: "20", grind: "2", exclude: false, note: "" };
report(formatRating(ratingFor(shot, draft, "000004")) ===
  "# marax rating v1\nversus,000004\nverdict,better\nbest,000005\nbalance,-1\n", "only what differs from the recipe is written");
report(ratingFor(shot, { ...draft, verdict: "worse" }, "000004").best === "000004", "a worse shot leaves the best one");
const first = ratingFor(shot, { ...draft, verdict: "" }, "");
report(first.verdict === "first" && first.best === "000005", "the first rating of a recipe needs no comparison");
const changed = ratingFor(shot, { ...draft, dose: "19.5", grind: "2.5" }, "000004");
report(changed.dose === "19.5" && changed.grind === "2.5", "another dose and grind are written");
const left = ratingFor(shot, { ...draft, exclude: true, note: "spilled" }, "000004");
report(formatRating(left) === "# marax rating v1\nbalance,-1\nexclude,1\nnote,spilled\n" && checkRating(left) === "", "a shot left out needs no verdict");
report(/^error/.test(checkRating(ratingFor(shot, { ...draft, verdict: "" }, "000004"))), "a comparison without a verdict is refused");
report(/^error/.test(checkRating(ratingFor(shot, { ...draft, dose: "200" }, "000004"))), "an impossible dose is refused");
report(/too long/.test(checkRating({ ...changed, note: "ö".repeat(500) })), "a rating over the machine's limit is refused");

report(String(axisTicks(7.9, 4)) === "0,2,4,6,8" && String(axisTicks(44, 4)) === "0,20,40,60" && String(axisTicks(0, 4)).startsWith("0,"),
  "round numbers on the axes", String(axisTicks(7.9, 4)));

console.log(failures ? "\nFAILURES" : "\nall checks passed");
process.exit(failures ? 1 : 0);
