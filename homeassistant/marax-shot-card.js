/*
 * Mara X shot card
 * https://github.com/laurentflorin/marax-pressure-mod
 *
 * Shows the last shots brewed by recipe: what the pump and the cup did, how a
 * shot compares with the best one of the same recipe, and how it tasted. The
 * rating is stored on the machine's SD card next to the shot.
 *
 * It reads the shot records the firmware publishes and works every number out
 * itself. The file formats are described in doc/recipes/shots.md.
 *
 * Topics (the `prefix` option changes the `marax` part):
 *   marax/shot/list              subscribed — shot numbers, newest first
 *   marax/shot/body/<number>     subscribed — each shot's record
 *   marax/shot/rating/<number>   subscribed — its rating, if there is one
 *   marax/shot/result            subscribed — the answer to the last rating
 *   marax/shot/rate/<number>     published  — a rating to store
 *
 * Next to marax-bean-card it shows the shots of the bean that is open there.
 *
 * Install: copy to <config>/www/marax-shot-card.js, then add it under
 * Settings → Dashboards → Resources as /local/marax-shot-card.js
 * (JavaScript module).
 */

const COMMAND_TIMEOUT_MS = 8000;
const RATING_MAX_BYTES = 1023;       // RECIPE_BODY_MAX_LEN - 1
const FIRST_DRIP_G = 1;              // this much above the start is coffee, not noise
const FLOW_HALF_WINDOW_S = 1;        // the scale reports in steps, so flow needs 2 s
const SESSION_GAP_S = 3600;          // a longer break than this starts a new session

function round(value, digits) {
  return Number(value.toFixed(digits));
}

function valueAfterKey(line) {
  const comma = line.indexOf(",");
  return comma < 0 ? "" : line.slice(comma + 1).trim();
}

function numberOrNull(text) {
  const value = parseFloat(text);
  return Number.isFinite(value) ? value : null;
}

/*
 * A record as writeShotRecord() in the firmware writes it. Values that are
 * missing from the file stay null: no scale, no clock, no final weight.
 */
function parseShot(text) {
  const shot = {
    id: "", start: null, stem: "", stop: "", stopS: null, stopG: null, leverS: null, finalG: null,
    settled: true, scale: "", brewC: null, steamC: null, truncated: false,
    recipe: { name: "", grind: "", dose: null, yield: null, temp: "", roasted: "", profile: "" }, samples: [],
  };
  for (const rawLine of String(text).split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const key = line.slice(0, line.indexOf(","));
    const value = valueAfterKey(line);
    if (key === "s") {
      const [t, target, bar, grams] = value.split(",");
      shot.samples.push({ t: parseFloat(t), target: parseFloat(target), bar: parseFloat(bar), g: numberOrNull(grams) });
    } else if (key === "r") {
      const recipeKey = value.split(",")[0].trim();
      const recipeValue = valueAfterKey(value);
      if (recipeKey === "name" || recipeKey === "grind" || recipeKey === "temp") shot.recipe[recipeKey] = recipeValue;
      else if (recipeKey === "dose" || recipeKey === "yield") shot.recipe[recipeKey] = numberOrNull(recipeValue);
      else if (recipeKey === "bean_roasted") shot.recipe.roasted = recipeValue;
      else if (recipeKey === "profile") shot.recipe.profile = recipeValue.split(",").slice(2).join(",");
    } else if (key === "id") shot.id = value;
    else if (key === "start") shot.start = numberOrNull(value);
    else if (key === "recipe") shot.stem = value;
    else if (key === "stop") shot.stop = value;
    else if (key === "stop_s") shot.stopS = numberOrNull(value);
    else if (key === "stop_g") shot.stopG = numberOrNull(value);
    else if (key === "lever_s") shot.leverS = numberOrNull(value);
    else if (key === "final_g") shot.finalG = numberOrNull(value);
    else if (key === "settled") shot.settled = value !== "0";
    else if (key === "scale") shot.scale = value;
    else if (key === "brew_c") shot.brewC = numberOrNull(value);
    else if (key === "steam_c") shot.steamC = numberOrNull(value);
    else if (key === "truncated") shot.truncated = value === "1";
  }
  return shot.id !== "" && shot.samples.length > 1 ? shot : null;
}

// The weights without single readings that stick out, such as a knock on the
// scale: each is the middle one of itself and its neighbours.
function steadyWeights(samples) {
  return samples.map((sample, i) => {
    if (sample.g === null || i === 0 || i === samples.length - 1) return sample.g;
    const around = [samples[i - 1].g, sample.g, samples[i + 1].g].filter((g) => g !== null);
    return around.length === 3 ? around.sort((a, b) => a - b)[1] : sample.g;
  });
}

// Grams per second at each sample: the slope of a straight line through the
// weights one second either way.
function flowCurve(samples, weights) {
  return samples.map((sample) => {
    let n = 0, sumT = 0, sumG = 0, sumTT = 0, sumTG = 0;
    samples.forEach((other, j) => {
      const t = other.t - sample.t;
      if (weights[j] === null || Math.abs(t) > FLOW_HALF_WINDOW_S + 0.01) return;
      n++; sumT += t; sumG += weights[j]; sumTT += t * t; sumTG += t * weights[j];
    });
    const spread = n * sumTT - sumT * sumT;
    return n >= 3 && spread > 0 ? (n * sumTG - sumT * sumG) / spread : null;
  });
}

/*
 * The numbers a shot is compared by. "Pressing" is the time after the first
 * drip while the curve asks for pressure: a pause in the curve would otherwise
 * make a fast shot look slow.
 */
function shotNumbers(shot) {
  const { samples } = shot;
  const weights = steadyWeights(samples);
  const end = shot.stopS === null ? Infinity : shot.stopS + 0.01;
  const hasScale = weights.some((g) => g !== null);
  const startG = weights.find((g) => g !== null);

  const dripIndex = weights.findIndex((g) => g !== null && g >= startG + FIRST_DRIP_G);
  const firstDrip = dripIndex >= 0 && samples[dripIndex].t <= end ? samples[dripIndex].t : null;

  let grams = 0, seconds = 0, barSeconds = 0, barTime = 0, peak = null;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].t > end) break;
    if (peak === null || samples[i].bar > peak) peak = samples[i].bar;
    if (i === 0 || !(samples[i - 1].target > 0)) continue;
    const dt = samples[i].t - samples[i - 1].t;
    if (dripIndex >= 0 && i > dripIndex && weights[i] !== null && weights[i - 1] !== null) {
      grams += weights[i] - weights[i - 1];
      seconds += dt;
    }
    if (samples[i].target > 0 && (dripIndex < 0 || i > dripIndex)) {
      barSeconds += samples[i].bar * dt;
      barTime += dt;
    }
  }
  return {
    hasScale, weights, firstDrip,
    flow: seconds >= 2 ? grams / seconds : null,
    peakBar: peak,
    meanBar: barTime > 0 ? barSeconds / barTime : null,
    afterStop: shot.finalG !== null && shot.stopG !== null ? shot.finalG - shot.stopG : null,
  };
}

// How old the beans were when the shot was pulled, or null.
function beanAge(shot) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(shot.recipe.roasted);
  if (!match || shot.start === null) return null;
  const day = new Date(shot.start * 1000);
  const days = Math.round((Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) -
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) / 86400000);
  return days >= 0 ? days : null;
}

// Whether the shot followed a long break, when group and grinder are cold or
// hold old coffee. Null when there is no earlier shot to tell.
function firstOfSession(shot, shots) {
  const earlier = shots.filter((other) => other.id < shot.id && other.start !== null);
  if (shot.start === null || !earlier.length) return null;
  return shot.start - Math.max(...earlier.map((other) => other.start)) > SESSION_GAP_S;
}

// ── Ratings ──────────────────────────────────────────────────────────────

function parseRating(text) {
  const rating = { versus: "", verdict: "", best: "", balance: "", body: "", dose: "", grind: "", exclude: false, note: "" };
  for (const line of String(text).split("\n")) {
    const key = line.slice(0, Math.max(0, line.indexOf(","))).trim();
    if (key === "exclude") rating.exclude = valueAfterKey(line) === "1";
    else if (key in rating) rating[key] = valueAfterKey(line);
  }
  return rating;
}

function formatRating(rating) {
  let out = "# marax rating v1\n";
  for (const key of ["versus", "verdict", "best", "balance", "body", "dose", "grind"]) {
    if (rating[key] !== "") out += key + "," + rating[key] + "\n";
  }
  if (rating.exclude) out += "exclude,1\n";
  if (rating.note !== "") out += "note," + rating.note + "\n";
  return out;
}

// The bean a shot belongs to, from what the bean card says: { open, groups },
// with groups[bean] = { name, stems }. A bean can claim the shots of recipes it
// had before, even while those are still there. An old recipe that is open itself
// shows its own.
function beanOf(stem, beans) {
  const open = beans.groups[beans.open];
  if (open && open.stems.includes(stem)) return beans.open;
  return Object.keys(beans.groups).find((bean) => bean !== stem && beans.groups[bean].stems.includes(stem)) || stem;
}

/*
 * The best shot of a recipe, from its ratings in the order the shots were
 * pulled. `ratings` is a list of { id, rating }. Older ratings may no longer
 * be on the broker, so the first one that is left says what was best then.
 * Shots kept out of learning do not count.
 */
function bestShot(ratings) {
  let best = "";
  for (const { id, rating } of [...ratings].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (rating.exclude) continue;
    if (rating.verdict === "first" || rating.verdict === "better") best = id;
    else if (best === "" && rating.verdict !== "") best = rating.best;
  }
  return best;
}

/*
 * What is sent for a shot. `draft` is what was picked on screen, `versus` the
 * shot it was compared with ("" for the first of its recipe). Dose and grind
 * are only written when they were not the recipe's.
 */
function ratingFor(shot, draft, versus) {
  const verdict = draft.exclude ? "" : versus === "" ? "first" : draft.verdict;
  const sameDose = draft.dose === "" || Number(draft.dose) === shot.recipe.dose;
  return {
    versus: draft.exclude ? "" : versus,
    verdict,
    best: verdict === "" ? "" : verdict === "first" || verdict === "better" ? shot.id : versus,
    balance: draft.balance, body: draft.body,
    dose: sameDose ? "" : draft.dose,
    grind: draft.grind === shot.recipe.grind ? "" : draft.grind,
    exclude: draft.exclude,
    note: draft.note,
  };
}

function checkRating(rating) {
  if (!rating.exclude && rating.verdict === "") return "error: pick worse, same or better first";
  if (rating.dose !== "" && !(Number(rating.dose) > 0 && Number(rating.dose) <= 40)) {
    return "error: the dose must be between 0 and 40 g";
  }
  return new TextEncoder().encode(formatRating(rating)).length <= RATING_MAX_BYTES ? "" : "error: the note is too long";
}

// Round values for an axis, from 0 to at least `max`.
function axisTicks(max, count) {
  const top = Math.max(max, 0.1);
  const rough = top / count;
  const power = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 3, 5, 10].map((m) => m * power).find((s) => s >= rough - 1e-9);
  const ticks = [];
  for (let i = 0; i === 0 || ticks[i - 1] < top - 1e-9; i++) ticks.push(round(i * step, 6));
  return ticks;
}

function svg(tag, attributes, text) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes || {})) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function cleanText(text) {
  return String(text).replace(/[\r\n]/g, " ").trim();
}

/*
 * Pressure, weight and flow one above the other on a shared time axis, each
 * with its own scale. Pointing at it, or the arrow keys, reads out the values
 * at that moment.
 */
class ShotChart {
  constructor() {
    this.element = element("div", "chart");
    this._legend = element("div", "legend");
    this._readout = element("div", "readout");
    this._holder = element("div");
    for (const part of [this._legend, this._readout, this._holder]) this.element.appendChild(part);
    this._series = [];
    this._width = 0;
    this._at = null;
    new ResizeObserver(() => {
      if (Math.round(this._holder.clientWidth) !== this._width) this.draw();
    }).observe(this._holder);
  }

  // Each series: { label, className, shot, numbers }. The first is the shot
  // itself, and the target curve is drawn for that one only.
  show(series) {
    this._series = series.map((s) => ({ ...s, flow: flowCurve(s.shot.samples, s.numbers.weights) }));
    this._at = null;
    this._legend.innerHTML = "";
    const keys = [...series.map((s) => [s.label, s.className]), ["Target", "target"]];
    for (const [label, className] of keys) {
      const entry = element("span", "key");
      const swatch = svg("svg", { width: 18, height: 8, "aria-hidden": "true" });
      swatch.appendChild(svg("line", { x1: 1, x2: 17, y1: 4, y2: 4, class: "line " + className }));
      entry.appendChild(swatch);
      entry.appendChild(element("span", "", label));
      this._legend.appendChild(entry);
    }
    this.draw();
  }

  _panels() {
    const main = this._series[0];
    const panels = [{ title: "Pressure, bar", height: 120, value: (s, i) => s.shot.samples[i].bar,
      extra: main.shot.samples.map((sample) => sample.target) }];
    if (this._series.some((s) => s.numbers.hasScale)) {
      panels.push({ title: "Weight, g", height: 100, value: (s, i) => s.numbers.weights[i], extra: [main.shot.recipe.yield || 0] });
      panels.push({ title: "Flow, g/s", height: 80, value: (s, i) => (s.flow[i] === null ? null : Math.max(0, s.flow[i])), extra: [1] });
    }
    return panels;
  }

  draw() {
    this._width = Math.round(this._holder.clientWidth);
    this._holder.innerHTML = "";
    this._readoutText();
    if (!this._series.length || this._width < 100) return;

    const left = 30, right = 8, gap = 26;
    const panels = this._panels();
    const seconds = Math.max(...this._series.map((s) => s.shot.samples[s.shot.samples.length - 1].t));
    const toX = (t) => left + (t / seconds) * (this._width - left - right);
    const height = panels.reduce((sum, panel) => sum + panel.height + gap, 0) + 18;
    const root = svg("svg", { width: this._width, height, viewBox: `0 0 ${this._width} ${height}`, tabindex: 0, role: "img",
      "aria-label": "Pressure, weight and flow over time. Use the arrow keys to read values." });
    const main = this._series[0].shot;

    let top = 0;
    for (const panel of panels) {
      top += gap - 6;
      const values = this._series.flatMap((s) => s.shot.samples.map((_, i) => panel.value(s, i)).filter((v) => v !== null));
      const ticks = axisTicks(Math.max(...values, ...panel.extra), 4);
      const base = top + panel.height;
      const toY = (v) => base - (v / ticks[ticks.length - 1]) * panel.height;
      root.appendChild(svg("text", { x: left, y: top - 7, class: "title" }, panel.title));
      for (const tick of ticks) {
        root.appendChild(svg("line", { x1: left, x2: this._width - right, y1: toY(tick), y2: toY(tick), class: "grid" }));
        root.appendChild(svg("text", { x: left - 6, y: toY(tick) + 4, class: "axis", "text-anchor": "end" }, String(tick)));
      }
      if (panel === panels[0]) {
        const pressed = main.samples.filter((sample) => main.stopS === null || sample.t < main.stopS);
        root.appendChild(svg("path", { class: "line target", d: this._path(pressed.map((s) => [toX(s.t), toY(s.target)])) }));
      }
      // The shot itself last, so it lies on top.
      for (const s of [...this._series].reverse()) {
        const points = s.shot.samples.map((sample, i) => {
          const value = panel.value(s, i);
          return value === null ? null : [toX(sample.t), toY(value)];
        });
        root.appendChild(svg("path", { class: "line " + s.className, d: this._path(points) }));
      }
      top = base + 6;
    }

    const bottom = top - 6;
    if (main.stopS !== null) {
      root.appendChild(svg("line", { x1: toX(main.stopS), x2: toX(main.stopS), y1: gap - 6, y2: bottom, class: "stop" }));
      root.appendChild(svg("text", { x: toX(main.stopS) - 4, y: 13, class: "axis", "text-anchor": "end" }, "pump off"));
    }
    const step = seconds <= 50 ? 10 : seconds <= 100 ? 20 : 30;
    for (let t = 0; t <= seconds; t += step) {
      root.appendChild(svg("text", { x: toX(t), y: bottom + 16, class: "axis", "text-anchor": "middle" }, t + " s"));
    }
    this._cross = svg("line", { y1: gap - 6, y2: bottom, class: "cross", visibility: "hidden" });
    root.appendChild(this._cross);
    this._toX = toX;

    const point = (event) => {
      const x = event.clientX - root.getBoundingClientRect().left;
      this._moveTo(((x - left) / (this._width - left - right)) * seconds);
    };
    root.addEventListener("pointermove", point);
    root.addEventListener("pointerdown", point);
    root.addEventListener("pointerleave", (event) => {
      if (event.pointerType === "mouse") this._moveTo(null);
    });
    root.addEventListener("keydown", (event) => {
      const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (!by) return;
      event.preventDefault();
      this._moveTo((this._at === null ? 0 : this._at) + by);
    });
    this._seconds = seconds;
    this._holder.appendChild(root);
  }

  _path(points) {
    let path = "", pen = false;
    for (const point of points) {
      if (point === null) { pen = false; continue; }
      path += (pen ? "L" : "M") + point[0].toFixed(1) + " " + point[1].toFixed(1);
      pen = true;
    }
    return path;
  }

  _moveTo(t) {
    this._at = t === null ? null : Math.min(this._seconds, Math.max(0, t));
    this._cross.setAttribute("visibility", this._at === null ? "hidden" : "visible");
    if (this._at !== null) {
      this._cross.setAttribute("x1", this._toX(this._at));
      this._cross.setAttribute("x2", this._toX(this._at));
    }
    this._readoutText();
  }

  _readoutText() {
    this._readout.innerHTML = "";
    if (this._at === null) {
      this._readout.appendChild(element("div", "", "Point at the chart to read the values."));
      return;
    }
    for (const s of this._series) {
      const { samples } = s.shot;
      let i = 0;
      samples.forEach((sample, j) => {
        if (Math.abs(sample.t - this._at) < Math.abs(samples[i].t - this._at)) i = j;
      });
      const row = element("div");
      const parts = [samples[i].bar.toFixed(1) + " bar"];
      if (s === this._series[0] && samples[i].target > 0) parts[0] += " (target " + samples[i].target.toFixed(1) + ")";
      if (s.numbers.weights[i] !== null) parts.push(s.numbers.weights[i].toFixed(1) + " g");
      if (s.flow[i] !== null) parts.push(Math.max(0, s.flow[i]).toFixed(1) + " g/s");
      row.appendChild(element("span", "", s.label + " at " + samples[i].t.toFixed(1) + " s: "));
      row.appendChild(element("strong", "", parts.join(" · ")));
      this._readout.appendChild(row);
    }
  }
}

const VERDICTS = [["worse", "Worse"], ["same", "Same"], ["better", "Better"]];
const BALANCE = [["", "Can't tell"], ["-2", "Very sour"], ["-1", "Sour"], ["0", "Just right"], ["1", "Bitter"], ["2", "Very bitter"]];
const BODY = [["", "Can't tell"], ["-2", "Very thin"], ["-1", "Thin"], ["0", "Just right"], ["1", "Heavy"], ["2", "Very heavy"]];
const VERDICT_CHIPS = { first: "First", better: "Better", same: "Same", worse: "Worse" };

class MaraxShotCard extends HTMLElement {
  static getStubConfig() {
    return { prefix: "marax" };
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._prefix = "marax";
    this._list = null;             // shot numbers, newest first; null until the machine says
    this._shots = new Map();       // number → { shot, numbers }
    this._ratings = new Map();     // number → rating
    this._selected = "";
    this._draft = null;            // what is picked on screen for the selected shot
    this._saved = "";              // the draft as it was loaded, to tell unsaved changes
    this._overlay = true;
    this._status = "";
    this._busy = false;
    this._waiter = null;
    this._subscriptions = [];
    this._built = false;
    this._beans = { open: "", groups: {} };
    this._onBeans = () => {
      const open = this._beans.open;
      this._beans = window.maraxBeans || { open: "", groups: {} };
      this._newest = this._ids()[0] || "";
      if (this._beans.open !== open && !this._dirty()) this._select(this._newest);
      if (this._hass) this._render();
    };
  }

  setConfig(config) {
    this._prefix = (config && config.prefix) || "marax";
    this._title = (config && config.title) || "Shots";
    this._grindEntity = (config && config.grind_entity) || "";
  }

  getCardSize() {
    return 14;
  }

  set hass(hass) {
    const first = !this._hass;
    const wasDark = this._dark;
    this._hass = hass;
    this._dark = !!(hass.themes && hass.themes.darkMode);
    if (first) this._subscribe();
    else if (wasDark !== this._dark && this._built) this._render();
  }

  connectedCallback() {
    window.addEventListener("marax-beans", this._onBeans);
    this._onBeans();
    if (this._hass) this._subscribe();
  }

  disconnectedCallback() {
    window.removeEventListener("marax-beans", this._onBeans);
    for (const handle of this._subscriptions) {
      if (typeof handle === "function") handle();
    }
    this._subscriptions = [];
  }

  // ── MQTT ────────────────────────────────────────────────────────────────

  async _subscribe() {
    if (!this._hass || this._subscriptions.length) return;
    const topics = ["shot/list", "shot/body/+", "shot/rating/+", "shot/result"];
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

  _onMqtt(leaf, payload) {
    const id = leaf.slice(leaf.lastIndexOf("/") + 1);
    if (leaf === "shot/list") {
      this._list = payload.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (leaf === "shot/result") {
      if (this._waiter) this._waiter(payload);
      return;
    } else if (leaf.startsWith("shot/body/")) {
      const shot = payload ? parseShot(payload) : null;
      if (shot) this._shots.set(id, { shot, numbers: shotNumbers(shot) });
      else this._shots.delete(id);
    } else if (leaf.startsWith("shot/rating/")) {
      if (payload) this._ratings.set(id, parseRating(payload));
      else this._ratings.delete(id);
      if (id === this._selected && !this._dirty()) this._loadDraft();
    }
    // A new shot is what one wants to rate, so the card moves on to it, unless
    // a rating is half filled in.
    const newest = this._ids()[0] || "";
    const moved = newest !== this._newest;
    this._newest = newest;
    if (!this._shots.has(this._selected) || (moved && !this._dirty())) this._select(newest);
    this._render();
  }

  // Sends the rating and waits for the machine's answer. It handles one
  // command at a time.
  async _save() {
    const rating = this._ratingNow();
    const problem = checkRating(rating);
    if (problem || this._busy) {
      this._status = problem || this._status;
      this._render();
      return;
    }
    const id = this._selected;
    this._busy = true;
    this._status = "Saving…";
    this._render();
    const answer = new Promise((resolve) => {
      this._waiter = resolve;
      setTimeout(() => resolve("error: no answer from the machine"), COMMAND_TIMEOUT_MS);
    });
    try {
      await this._hass.callService("mqtt", "publish",
        { topic: this._prefix + "/shot/rate/" + id, payload: formatRating(rating), retain: false });
      this._status = await answer;
      if (/^ok/.test(this._status)) {
        this._ratings.set(id, rating);
        if (id === this._selected) this._loadDraft();
      }
    } catch (error) {
      this._status = "error: publish failed: " + (error.message || error);
    }
    this._waiter = null;
    this._busy = false;
    this._render();
  }

  // ── Model ───────────────────────────────────────────────────────────────

  // Every shot, newest first.
  _allIds() {
    // The list is the authority: a body can outlive its file on the broker.
    return (this._list || []).filter((id) => this._shots.has(id));
  }

  // The shots to show: all, or those of the open bean.
  _ids() {
    const { open } = this._beans;
    return this._allIds().filter((id) => !open || beanOf(this._shots.get(id).shot.stem, this._beans) === open);
  }

  _sameRecipe(stem) {
    const bean = beanOf(stem, this._beans);
    return this._ids().filter((id) => beanOf(this._shots.get(id).shot.stem, this._beans) === bean);
  }

  _beanName(shot) {
    const bean = this._beans.groups[beanOf(shot.stem, this._beans)];
    return bean ? bean.name : shot.recipe.name || shot.stem;
  }

  _best(stem, without) {
    return bestShot(this._sameRecipe(stem)
      .filter((id) => id !== without && this._ratings.has(id))
      .map((id) => ({ id, rating: this._ratings.get(id) })));
  }

  // The shot the selected one is compared with. A rating that exists already
  // keeps the one it was given against.
  _versus() {
    const rating = this._ratings.get(this._selected);
    if (rating && rating.verdict) return rating.versus;
    return this._best(this._shots.get(this._selected).shot.stem, this._selected);
  }

  _select(id) {
    this._selected = id;
    this._status = "";
    this._loadDraft();
  }

  _loadDraft() {
    if (!this._selected) {
      this._draft = null;
      return;
    }
    const { recipe } = this._shots.get(this._selected).shot;
    const rating = this._ratings.get(this._selected);
    let grind = recipe.grind;
    // The grinder still stands where it was only for the shot just pulled.
    const state = this._grindEntity && this._hass.states && this._hass.states[this._grindEntity];
    if (!rating && this._selected === this._allIds()[0] && state && Number.isFinite(parseFloat(state.state)) &&
        parseFloat(state.state) !== parseFloat(recipe.grind.replace(",", "."))) {
      grind = String(parseFloat(state.state));
    }
    this._draft = {
      verdict: rating ? rating.verdict : "",
      balance: rating ? rating.balance : "",
      body: rating ? rating.body : "",
      dose: rating && rating.dose ? rating.dose : recipe.dose === null ? "" : String(recipe.dose),
      grind: rating && rating.grind ? rating.grind : grind,
      exclude: !!rating && rating.exclude,
      note: rating ? rating.note : "",
    };
    this._saved = JSON.stringify(this._draft);
    if (this._built) this._fillFields();
  }

  _dirty() {
    return !!this._draft && JSON.stringify(this._draft) !== this._saved;
  }

  _ratingNow() {
    return ratingFor(this._shots.get(this._selected).shot, this._draft, this._versus());
  }

  // ── Rendering ───────────────────────────────────────────────────────────

  _when(shot) {
    if (shot.start === null) return "Shot " + Number(shot.id);
    const language = this._hass.locale && this._hass.locale.language;
    return new Date(shot.start * 1000).toLocaleString(language || undefined,
      { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  _render() {
    if (!this._built) this._build();
    this._card.classList.toggle("dark", this._dark);
    const current = this._shots.get(this._selected);
    this._empty.style.display = current ? "none" : "";
    this._body.style.display = current ? "" : "none";
    if (!current) {
      this._empty.textContent = this._status || (this._list === null
        ? "Waiting for the machine…"
        : "No shots " + (this._beans.open ? "with " + this._beans.groups[this._beans.open].name + " " : "") +
          "yet. Brew by recipe for at least 10 seconds and the shot appears here.");
      return;
    }
    const best = this._best(current.shot.stem);
    this._renderHead(current, best);
    this._renderRating(current.shot);
    this._renderChart(current, best);
    this._renderHistory(current.shot, best);
  }

  _chip(text, className) {
    return element("span", "chip" + (className ? " " + className : ""), text);
  }

  _renderHead({ shot, numbers }, best) {
    this._name.innerHTML = "";
    this._name.appendChild(element("span", "", shot.recipe.name || shot.stem));
    if (shot.id === best) this._name.appendChild(this._chip("Best", "on"));
    if (shot.id === this._newest) this._name.appendChild(this._chip("Latest"));

    const about = [this._when(shot)];
    if (shot.recipe.profile) about.push(shot.recipe.profile);
    if (shot.start !== null) about.push("shot " + Number(shot.id));
    const age = beanAge(shot);
    if (age !== null) about.push("beans " + age + (age === 1 ? " day" : " days") + " old");
    if (firstOfSession(shot, this._allIds().map((id) => this._shots.get(id).shot))) about.push("first after a break");
    this._about.textContent = about.join(" · ");

    const warnings = [];
    if (!numbers.hasScale) warnings.push("No weights: " + shot.scale + ".");
    else if (shot.scale && shot.scale !== "ok") warnings.push("The weights may be off: " + shot.scale + ".");
    if (!shot.settled) warnings.push("Still dripping when the final weight was taken.");
    if (shot.truncated) warnings.push("Only the first two minutes were recorded.");
    this._warnings.textContent = warnings.join(" ");

    this._tiles.innerHTML = "";
    const tile = (label, value, detail) => {
      const box = element("div", "tile");
      box.appendChild(element("div", "label", label));
      box.appendChild(element("div", "value", value));
      box.appendChild(element("div", "label", detail || " "));
      this._tiles.appendChild(box);
    };
    const ended = { weight: "stopped by weight", time: "stopped by time", lever: "stopped by the lever" }[shot.stop];
    if (shot.stopS !== null) tile("Time", shot.stopS.toFixed(1) + " s", ended);
    const cup = shot.finalG !== null ? shot.finalG : shot.stopG;
    if (cup !== null) tile("In the cup", cup.toFixed(1) + " g", shot.recipe.yield ? "of " + shot.recipe.yield + " g" : "");
    if (numbers.firstDrip !== null) tile("First drip", numbers.firstDrip.toFixed(1) + " s");
    if (numbers.flow !== null) tile("Flow", numbers.flow.toFixed(1) + " g/s", "while pressing");
    if (numbers.meanBar !== null) tile("Pressure", numbers.meanBar.toFixed(1) + " bar", "peak " + numbers.peakBar.toFixed(1));
    if (numbers.afterStop !== null) tile("After the stop", "+" + Math.max(0, numbers.afterStop).toFixed(1) + " g");
  }

  _renderRating(shot) {
    const draft = this._draft;
    const versus = this._versus();
    this._verdictRow.style.display = draft.exclude || versus === "" ? "none" : "";
    this._verdictText.textContent = draft.exclude ? "Not compared with other shots."
      : versus === "" ? "The first rated shot of this recipe. Later ones are compared with it."
      : "Compared with the best so far, " + (this._shots.has(versus)
        ? this._when(this._shots.get(versus).shot) : "shot " + Number(versus)) + ":";
    for (const [group, value] of [[this._verdict, draft.verdict], [this._balance, draft.balance], [this._bodyRow, draft.body]]) {
      for (const button of group.children) button.classList.toggle("on", button.dataset.value === value);
    }
    this._exclude.checked = draft.exclude;

    const rated = this._ratings.has(shot.id);
    this._saveButton.textContent = rated ? "Change rating" : "Save rating";
    this._saveButton.disabled = this._busy || (rated && !this._dirty());
    const error = /^error/.test(this._status);
    this._statusLine.textContent = this._status || (this._dirty() ? "Not saved yet" : rated ? "Rated" : "");
    this._statusLine.className = "status" + (error ? " error" : "");
  }

  _renderChart({ shot, numbers }, best) {
    const other = best !== shot.id ? this._shots.get(best) : undefined;
    this._overlayLabel.style.display = other ? "" : "none";
    this._overlayBox.checked = this._overlay;
    // Redrawn only when something in it changed, so typing a note is smooth.
    const key = [shot.id, other && this._overlay ? best : "", this._dark].join();
    if (key === this._chartKey) return;
    this._chartKey = key;
    const series = [{ label: "This shot", className: "this", shot, numbers }];
    if (other && this._overlay) series.push({ label: "Best shot", className: "best", ...other });
    this._chart.show(series);
  }

  _renderHistory(shot, best) {
    this._historyTitle.textContent = "Shots with " + this._beanName(shot);
    this._history.innerHTML = "";
    for (const id of this._sameRecipe(shot.stem)) this._history.appendChild(this._historyRow(id, best));
    const same = this._sameRecipe(shot.stem);
    const others = this._ids().filter((id) => !same.includes(id));
    this._othersTitle.style.display = others.length ? "" : "none";
    this._others.innerHTML = "";
    for (const id of others) this._others.appendChild(this._historyRow(id, "", true));
  }

  _historyRow(id, best, withName) {
    const { shot, numbers } = this._shots.get(id);
    const rating = this._ratings.get(id);
    const row = element("button", "shot" + (id === this._selected ? " selected" : ""));
    const title = element("div", "title");
    const name = shot.recipe.name || shot.stem;
    title.appendChild(element("span", "", (withName || name !== this._beanName(shot) ? name + ", " : "") + this._when(shot)));
    if (id === best) title.appendChild(this._chip("Best", "on"));
    else if (rating && rating.exclude) title.appendChild(this._chip("Left out"));
    else if (rating && VERDICT_CHIPS[rating.verdict]) title.appendChild(this._chip(VERDICT_CHIPS[rating.verdict]));
    row.appendChild(title);

    const facts = shot.recipe.profile ? [shot.recipe.profile] : [];
    const grind = rating && rating.grind ? rating.grind : shot.recipe.grind;
    if (grind) facts.push("grind " + grind);
    if (shot.stopS !== null) facts.push(shot.stopS.toFixed(1) + " s");
    if (numbers.firstDrip !== null) facts.push("drip " + numbers.firstDrip.toFixed(1) + " s");
    if (numbers.flow !== null) facts.push(numbers.flow.toFixed(1) + " g/s");
    if (shot.finalG !== null) facts.push(shot.finalG.toFixed(1) + " g");
    const age = beanAge(shot);
    if (age !== null) facts.push(age + " d old");
    row.appendChild(element("div", "summary", facts.join(" · ")));
    if (rating && rating.note) row.appendChild(element("div", "summary", "“" + rating.note + "”"));
    row.addEventListener("click", () => {
      if (id === this._selected) return;
      if (this._dirty() && !window.confirm("Discard the rating you have not saved?")) return;
      this._select(id);
      this._render();
      this._card.scrollIntoView({ block: "start", behavior: "smooth" });
    });
    return row;
  }

  _fillFields() {
    this._doseField.value = this._draft.dose;
    this._grindField.value = this._draft.grind;
    this._noteField.value = this._draft.note;
  }

  _edited(key, value) {
    this._draft[key] = value;
    this._status = "";
    this._render();
  }

  _choices(options, key) {
    const group = element("div", "segmented");
    for (const [value, label] of options) {
      const button = element("button", "", label);
      button.dataset.value = value;
      button.addEventListener("click", () => this._edited(key, value));
      group.appendChild(button);
    }
    return group;
  }

  _field(label, input, suffix) {
    const wrap = element("label", "field");
    wrap.appendChild(element("span", "label", label));
    wrap.appendChild(input);
    if (suffix) wrap.appendChild(element("span", "label", suffix));
    return wrap;
  }

  _build() {
    this._built = true;
    const root = this.shadowRoot;
    const style = document.createElement("style");
    style.textContent = `
      ha-card { padding: 12px 16px 16px; color: var(--primary-text-color);
                --shot-this: #257de0; --shot-best: #f47230; }
      ha-card.dark { --shot-this: #338ced; --shot-best: #e76624; }
      h2 { margin: 0 0 8px; font-size: 1.1em; font-weight: 500; }
      h3 { margin: 20px 0 6px; font-size: 1em; font-weight: 500; }
      select, input, button { font: inherit; color: var(--primary-text-color); background: var(--secondary-background-color);
        border: 1px solid var(--divider-color); border-radius: 6px; padding: 6px 8px; box-sizing: border-box; }
      button { cursor: pointer; }
      button:disabled { opacity: 0.45; cursor: default; }
      button.primary:not(:disabled) { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 1.15em; font-weight: 500; }
      .about, .label, .summary, .hint { color: var(--secondary-text-color); font-size: 0.9em; }
      .warnings { margin-top: 4px; font-size: 0.9em; }
      .chip { font-size: 0.75rem; font-weight: 500; padding: 1px 7px; border-radius: 10px;
              background: var(--secondary-background-color); color: var(--secondary-text-color); border: 1px solid var(--divider-color); }
      .chip.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(98px, 1fr)); gap: 8px; margin-top: 10px; }
      .tile .value { font-size: 1.15em; font-weight: 500; }
      .tile .label { font-size: 0.8em; }
      .versus { margin-bottom: 8px; }
      .segmented { display: flex; margin: 4px 0 10px; }
      .segmented button { flex: 1 1 0; min-width: 0; min-height: 42px; padding: 4px 2px; border-radius: 0; margin-left: -1px;
                          font-size: 0.85em; line-height: 1.15; }
      .segmented button:first-child { border-radius: 6px 0 0 6px; margin-left: 0; }
      .segmented button:last-child { border-radius: 0 6px 6px 0; }
      .segmented button.on { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
      .row { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; margin-top: 8px; }
      .field { display: inline-flex; align-items: center; gap: 6px; }
      .field.wide { display: flex; margin-top: 10px; }
      .field.wide input { flex: 1; min-width: 0; }
      input.short { width: 72px; }
      .status { color: var(--secondary-text-color); font-size: 0.9em; }
      .status.error { color: var(--error-color); }
      .legend { display: flex; gap: 4px 14px; flex-wrap: wrap; font-size: 0.85em; color: var(--secondary-text-color); }
      .key { display: inline-flex; align-items: center; gap: 5px; }
      .readout { min-height: 2.7em; margin-top: 6px; font-size: 0.85em; color: var(--secondary-text-color); }
      .readout strong { font-weight: 500; color: var(--primary-text-color); }
      .chart > div > svg { display: block; touch-action: pan-y; }
      .grid { stroke: var(--divider-color); stroke-width: 1; }
      .axis, .title { fill: var(--secondary-text-color); font-size: 11px; }
      .line { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
      .line.this { stroke: var(--shot-this); }
      .line.best { stroke: var(--shot-best); }
      .line.target { stroke: var(--secondary-text-color); stroke-width: 1.5; stroke-dasharray: 4 4; }
      .stop { stroke: var(--secondary-text-color); stroke-width: 1; opacity: 0.6; }
      .cross { stroke: var(--primary-text-color); stroke-width: 1; }
      .shot { display: block; width: 100%; text-align: left; background: none; border: none; border-radius: 0;
              border-top: 1px solid var(--divider-color); padding: 8px 6px; }
      .shot .title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-weight: 500; }
      .shot.selected { background: var(--secondary-background-color); border-radius: 6px; }
      .empty { padding: 24px 4px; color: var(--secondary-text-color); }
    `;
    root.appendChild(style);

    this._card = document.createElement("ha-card");
    root.appendChild(this._card);
    this._card.appendChild(element("h2", "", this._title || "Shots"));
    this._empty = element("div", "empty");
    this._card.appendChild(this._empty);
    this._body = element("div");
    this._card.appendChild(this._body);
    const add = (node, parent) => (parent || this._body).appendChild(node);

    this._name = add(element("div", "name"));
    this._about = add(element("div", "about"));
    this._warnings = add(element("div", "warnings"));
    this._tiles = add(element("div", "tiles"));

    add(element("h3", "", "How was it?"));
    this._verdictText = add(element("div", "label versus"));
    this._verdictRow = add(element("div"));
    this._verdict = add(this._choices(VERDICTS, "verdict"), this._verdictRow);
    add(element("div", "label", "Balance"));
    this._balance = add(this._choices(BALANCE, "balance"));
    add(element("div", "label", "Body"));
    this._bodyRow = add(this._choices(BODY, "body"));

    const used = add(element("div", "row"));
    this._doseField = element("input", "short");
    this._doseField.type = "number";
    this._doseField.step = "0.1";
    this._doseField.addEventListener("input", () => this._edited("dose", this._doseField.value));
    add(this._field("Dose used", this._doseField, "g"), used);
    this._grindField = element("input", "short");
    this._grindField.addEventListener("input", () => this._edited("grind", cleanText(this._grindField.value)));
    add(this._field("Grind used", this._grindField), used);

    this._noteField = element("input");
    this._noteField.maxLength = 200;
    this._noteField.addEventListener("input", () => this._edited("note", cleanText(this._noteField.value)));
    add(this._field("Note", this._noteField)).classList.add("wide");

    this._exclude = element("input");
    this._exclude.type = "checkbox";
    this._exclude.addEventListener("change", () => this._edited("exclude", this._exclude.checked));
    const excludeRow = add(element("div", "row"));
    add(this._field("Don't learn from this shot", this._exclude), excludeRow);

    const actions = add(element("div", "row"));
    this._saveButton = add(element("button", "primary"), actions);
    this._saveButton.addEventListener("click", () => this._save());
    this._statusLine = add(element("span", "status"), actions);

    add(element("h3", "", "The shot"));
    this._overlayBox = element("input");
    this._overlayBox.type = "checkbox";
    this._overlayBox.addEventListener("change", () => {
      this._overlay = this._overlayBox.checked;
      this._render();
    });
    this._overlayLabel = add(this._field("Lay the best shot over it", this._overlayBox));
    this._chart = new ShotChart();
    add(this._chart.element);

    this._historyTitle = add(element("h3"));
    this._history = add(element("div"));
    this._othersTitle = add(element("h3", "", "Other shots"));
    this._others = add(element("div"));
    if (this._draft) this._fillFields();
  }
}

customElements.define("marax-shot-card", MaraxShotCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "marax-shot-card",
  name: "Mara X shots",
  description: "The last shots by recipe: pressure, weight and flow, compared with the best one, and a rating for how it tasted.",
});
