# Recipes

A recipe is one coffee, dialled in: everything someone else needs to pull the
same shot you did.

| Field | What the machine does with it |
| --- | --- |
| Name | Shown on the home tile and at the top of the brew page |
| Grind | Shown on the tile and the brew page. With the [motorised grinder](#the-grinder), the grinder is set to it too; otherwise it is guidance |
| Dose (g in) | Shown, and used for the ratio |
| Yield (g out) | **The brew-by-weight target** |
| Temperature (0 / I / II) | Shown. The Mara X switch is mechanical, so this is guidance |
| Pressure curve | **What the pump follows** |

Recipes are made and edited in Home Assistant with the recipe card (see
[the Home Assistant guide](../homeassistant/homeassistant.md#recipes)) and
stored on the SD card. Up to three of them can sit on the machine's home
screen.

## Brewing by recipe

**On the machine** — tap a recipe tile on the home screen. The machine loads
the recipe and opens the brew page. The panel beside the graph says what to
grind, how much to dose and where to put the temperature switch; pull the
lever and the shot follows the curve and stops at the yield.

**In Home Assistant** — press **Use** on the recipe card, or pick it with the
*Recipe* select entity. Same effect, minus the page change.

### Brew by recipe on and off

The settings page has one switch, **Brew by recipe** (also a switch entity in
Home Assistant):

| | Pump | Weight cut-off | Brew page |
| --- | --- | --- | --- |
| **On**, recipe selected | Follows the recipe's curve | At the recipe's yield; without the scale, after the recipe's [remembered time](#without-the-scale) | Recipe name, panel filled in |
| **On**, no recipe selected | Full power, as stock | None | "No recipe selected" |
| **Off** | Full power, as stock | None | "Brew by recipe off" |

With the switch off the machine brews exactly as it would without this mod.
The selected recipe is kept, so switching back on returns to it. Picking a
recipe — a tile, **Use**, the *Recipe* select — switches it back on, since
that is a request to brew by it.

The selected recipe and the switch both survive a power cycle.

### Without the scale

With the scale connected, the weight always ends the shot. Without it the
yield cannot be weighed, so the shot stops after as long as the same recipe
last took to reach its yield by weight. A recipe the scale has never stopped
has no time yet, and the lever ends the shot as usual. If the scale drops out
mid-shot, the remembered time takes over from there.

While no scale is connected, the brew page header shows the time after the
recipe's name, rounded to the second: *Ethiopia Guji (27 s)*. It disappears as
soon as the scale connects.

A time that was measured wrong would stop every later shot without the scale
at the wrong moment, so a shot only sets the time when nothing about it looked
off. Any of these rules it out, and the time from before stays:

| Rejected when | Catches |
| --- | --- |
| The scale was not connected and sending when the lever went up | Shots the weight did not stop |
| It read more than 2 g either way as the lever went up | A scale that was not tared, or tared with a different cup |
| The weight moved faster than 8 g/s between two readings, plus 1 g for jitter, up or down | The cup set down or lifted, a knock, a tare mid-shot |
| More than 2 s passed between two readings | A stalled stream: the cut-off may have acted on an old weight |
| The shot took under 10 s, or faster than 8 g/s on average to the yield | Anything else that ended it implausibly early |
| The shot took over 2 minutes | A choked puck |

Only the readings up to the cut-off count, so taking the cup away straight
after the pump stops is fine. The serial log says which check ruled a shot
out (`[SHOT] Not remembering 6.2s for 'House blend': too short to be a real
shot`) and when a time is kept.

The time belongs to the recipe as it was measured. Editing anything but the
name — yield, dose, grind, temperature or the curve — leaves the recipe without
a time until the scale has stopped a shot of it again; changing it back
restores the old one. Deleting a recipe forgets its time. Times are kept in the
controller's flash (NVS), not on the SD card, since they depend on the machine
rather than the recipe file.

### What changes the selected recipe

| Action | Effect |
| --- | --- |
| Tapping a tile, **Use**, or the *Recipe* select | That recipe is selected, and brew by recipe switched on |
| *Recipe* select set to `(none)`, or **Clear** on the card | No recipe selected |
| Saving the selected recipe in Home Assistant | Reloaded straight away |
| Deleting the selected recipe | No recipe selected |

Nothing changes during a shot: commands are refused while the lever is up, and
the switch snaps back if flipped mid-shot.

### The grinder

With the [motorised Eureka grinder](../grinder/grinder.md), selecting a recipe
sets the grind too. A Home Assistant automation copies the recipe's `grind` to
the grinder, and the grinder turns its knob the next time it runs. The brew
page still shows the grind, so a glance at the dial confirms it.

| Action | Grinder |
| --- | --- |
| Tapping a tile, **Use**, or the *Recipe* select, for a different recipe | Set to that recipe's grind |
| Picking the recipe that is already selected | Unchanged, since the selection did not change |
| Editing the grind of the selected recipe | Unchanged until the recipe is selected again |
| *Recipe* select set to `(none)`, **Clear**, or deleting the selected recipe | Unchanged |
| The machine restarting or reconnecting | Unchanged |

The grinder can only follow a plain number on its dial: `5`, `5.5` or `5,5`.
It is rounded to the grinder's steps of 0.5 and must lie between 0 and 100.
Any other grind, such as `14 clicks`, leaves the grinder where it is and logs
a `grinder_recipe` warning in Home Assistant; the brew page shows it as
before. Keep every grind coarser than the point where the burrs touch.

If the grinder is offline when the recipe changes, the change is lost. Set
**Grind setting** in Home Assistant once it is back.

## Files

Recipes live in `/recipes/*.csv` on the SD card, at most 24 of them. The file
name is the recipe's identity — letters, digits, `_` and `-` only. A file with
any other name is skipped and logged.

Every line is `key,value`, so unknown keys are ignored and the format can grow
without breaking older firmware:

```csv
# marax recipe v1
name,Ethiopia Guji
grind,2.4
dose,18.0
yield,40.0
temp,II
point,0.0,3.0,ramp
point,8.0,3.0,ramp
point,8.0,9.0,jump
point,18.0,9.0,ramp
point,30.0,6.0,ramp
```

| Key | Value |
| --- | --- |
| `name` | Display name, up to 31 bytes. Defaults to the file name |
| `grind` | Free text up to 15 bytes: `2.4`, `14 clicks`, even `2,4`. The [grinder](#the-grinder) follows only a plain number |
| `dose` | Grams in, 0–40 |
| `yield` | Grams out, 1–150. Left out, the shot is not cut by weight |
| `temp` | `0`, `I` or `II` (`1` and `2` work too) |
| `point` | `point,<seconds>,<bar>[,ramp|jump]` — see below. At least two |

`name` and `grind` run to the end of the line, commas included. Double quotes
and backslashes are replaced by `'` and `/`, because they would break the
display command that shows the text. Unknown keys are ignored by the firmware
and kept by the recipe card, so a note added by hand survives an edit.

A recipe that fails to parse — no curve, or points out of order — is left out
of the list entirely, so it can never end up on a home tile.

### Bean details

Notes about the coffee itself, all optional. The machine ignores them: they
change neither the shot nor the [remembered time](#without-the-scale). They are
copied into every [shot record](shots.md), so shots can be compared later.

| Key | Value |
| --- | --- |
| `bean_roaster`, `bean_origin`, `bean_variety`, `bean_process` | Text |
| `bean_roast` | `light`, `medium-light`, `medium`, `medium-dark` or `dark` |
| `bean_robusta` | Percent |
| `bean_roasted`, `bean_opened` | Dates, `2026-12-24` |
| `bean_decaf`, `bean_frozen`, `prep_spray` | `yes`, or left out. The last one: beans sprayed with water before grinding |
| `bean_bag` | Which bag of this coffee it is, left out for the first |
| `roaster_dose`, `roaster_yield`, `roaster_time`, `roaster_temp` | What the roaster recommends: grams, grams, seconds (`28` or `25-30`), °C |

One line may be 127 bytes long, key included, and the whole recipe 1023; an
umlaut counts as two. The firmware refuses a recipe over either limit, so the
recipe card checks both before saving.

### The pressure curve

The curve is a **polyline**. Each point anchors a target pressure at an
absolute time from the start of the shot, and says how the curve gets there:

| Mode | Meaning |
| --- | --- |
| `ramp` | Pressure moves linearly from the previous point to this one |
| `jump` | The previous pressure is held until this point's time, then steps to it |

Between them these cover every shape the machine can pull — a flat staircase,
a smooth declining curve, or a mixture: hold 3 bar through the pre-infusion,
jump straight to 9, hold, then ramp down to 6.

- `seconds` is measured from the start of the shot, *not* a segment length.
  Points must be in ascending time order; `ramp` is assumed when the mode is
  left off.
- Two points may share the same time — that is how a vertical edge is drawn,
  and it is equivalent to a `jump`.
- At most 16 points, pressure capped at 12 bar, time at 600 s. One point
  describes no span of time, so a curve needs at least two.
- After the last point its pressure is held until the shot ends — by weight,
  by the remembered time without the scale, or by the lever — so a curve
  shorter than the shot never drops the pump to zero.

The firmware evaluates the curve on every loop iteration rather than once a
second, so a ramp is genuinely smooth rather than a finer staircase. The brew
page's preview, the Home Assistant card and the pump all follow the same
curve, sample for sample.

### Home tiles

Which recipe sits on which tile is kept in `/recipes/home_slots.txt`, one line
with the two tiles left to right and an empty entry for an unused one:

```
ethiopia_guji,house_blend
```

The third tile switches between brew and steam mode, see
[Heat control](../build/build.md#heat-control). A file from before that, with
three names, still loads; the third is ignored.

It lives apart from the recipes so a tile can only ever hold one recipe.
Deleting a recipe takes it off its tile. A tile naming a recipe that is not on
the card is simply not shown.

`sd_card_examples/recipes/` has three example recipes and a tile file.

## Why the curve is inside the recipe

A curve shared between recipes would mean that fine-tuning it for one coffee
quietly changes another. Keeping the curve in the recipe makes every recipe
self-contained, and dialling one in never touches the rest. New recipes start
from one of the recipe card's built-in curves or a copy of another recipe's.

## Testing

```sh
sh test/run.sh
```

The recipe parser, the curve maths, the home-tile text and the tile file are
tested on the host, and the recipe card is checked against the firmware: every
example recipe and built-in starting curve is read by both, field by field and
curve sample by curve sample, and must read back identically after the card
has saved it. The length limits are tried against the firmware's parser too.
