# Shot records

Every shot brewed by recipe is written to the SD card: the recipe exactly as it
was, the pressure and weight curves, and what ended the shot. The last 20 are
also published over MQTT. A rating, with how the shot tasted, is kept in a file
next to it.

- **Recorded:** every shot with a recipe in charge that ran the pump for at least
  10 seconds, with or without the scale. A choked shot counts, even with an
  empty cup.
- **Not recorded:** cleaning runs, shots with *Brew by recipe* off, and shorter
  flushes. Without an SD card nothing is recorded, and the shot is unaffected.

While the lever is up, a record exists in memory only. It is written after the
lever comes down and the weight has settled, so switching the machine off in the
first seconds after a shot can cost that one record.

## The record: `/shots/000123.csv`

```csv
# marax shot v1
id,000123
start,1798012345
recipe,ethiopia_guji
stop,weight
stop_s,27.4
stop_g,34.10
lever_s,31.0
final_g,36.20
scale,ok
brew_c,93
steam_c,124
r,# marax recipe v1
r,name,Ethiopia Guji
r,grind,2.4
r,point,0.0,3.0,ramp
s,0.00,3.00,0.00,0.00
s,0.20,3.00,0.92,0.00
```

| Line | Meaning |
| --- | --- |
| `id` | The shot's number, the same as the file name. Numbers are never reused |
| `start` | Lever up, in UTC seconds. Missing if the clock was never set |
| `recipe` | File name of the recipe |
| `stop` | What turned the pump off: `weight`, `time` (the remembered time) or `lever` |
| `stop_s`, `stop_g` | Pump off: seconds since lever up, and the weight then |
| `stop_flow` | Grams per second into the cup that the weight stop [went by](recipes.md#stopping-at-the-yield). Missing when something else stopped the shot, or the pressure had to decide |
| `lever_s` | Lever down |
| `final_g` | Weight after settling: at most 0.1 g more in two seconds, with the lever down. Missing without the scale, or when the lever went up again too soon |
| `settled` | `0` when `final_g` is not the end of it: still rising ten seconds after the lever went down, the lever still up a minute after the pump stopped, or the cup taken away or the scale tared before (then it is the weight just before). Left out otherwise. In shots without `mains`, and the first ones with it, the weight was taken five seconds after the pump stopped at the latest |
| `scale` | `ok`, or why its readings cannot be trusted |
| `brew_c`, `steam_c` | The machine's temperatures at lever up |
| `mains` | Edges and zero crossings per second seen on the dimmer's signal. The second should be 100. Missing in shots brewed before the pump ran by [strokes](recipes.md#pump-strokes) |
| `pumped` | Ml pumped until the pump went off, [worked out](recipes.md#water-per-stroke) from the strokes |
| `p,…` | Only with [phases](recipes.md#phases), one line as each begins: seconds, name, what ended the one before (`bar`, `flow`, `ml`, `g`, `time`, or `lever` for the first), bar, ml per second, ml pumped so far |
| `truncated` | `1` when the shot ran longer than the 600 samples (two minutes) kept |
| `r,…` | The recipe file, line by line |
| `s,…` | Seconds, target bar, measured bar, grams. Five a second, until the weight has settled. The target is 0 once the pump is off, and in a phase that gives no pressure; grams are empty without the scale. The fifth value is the pump strokes since lever up, missing where `mains` is |

Weights are what the scale showed. A cup that was not tared is included.
Pressure is the average since the last sample: every stroke is a pulse of about 1 bar, and
single readings, like those on the display, hit it or miss it. In shots without `mains` it is a
single reading.

The date comes from the internet time server in `#define ntp_server`. Put your
router's address there to keep the request in the house, if it serves NTP.

## The rating: `/ratings/000123.csv`

Sent on `marax/shot/rate/000123` and stored as it arrives. Sending it again
replaces it. The shot record itself is never changed.

```csv
# marax rating v1
versus,000118
verdict,better
best,000123
balance,-1
body,0
dose,18.1
grind,2.5
exclude,0
note,bit sharp
```

| Line | Meaning |
| --- | --- |
| `versus`, `verdict` | The shot it is compared with, and `first`, `better`, `same` or `worse` |
| `best` | The best shot after this verdict |
| `balance` | -2 sour to +2 bitter or dry, 0 just right. Left out for "can't tell" |
| `body` | -2 thin to +2 heavy, the same way |
| `dose`, `grind` | What was really used, if it differed from the recipe |
| `exclude` | `1` to keep the shot out of learning. Such a shot needs no verdict and is never the best |
| `note` | Free text |

The controller only checks that the shot exists and that the text is under 1024
bytes. Ratings are given on the
[shot card](../homeassistant/homeassistant.md#the-shot-card). Topics are in the
[Home Assistant docs](../homeassistant/homeassistant.md#shot-records).

## The brew log: `/logs/brews.csv`

One line per shot weighed by the scale, with or without a recipe, flushes
included. It is there to compare the [stop rule](recipes.md#stopping-at-the-yield) with
what landed in the cup (`extra_weight`). `timestamp_ms` counts from when the controller was
switched on. `brew_time_s` runs until the lever went down, or until the pump
stopped if the lever stayed up for more than a minute; the shot record has both
times.

## Testing

`sh test/shot_record/run.sh` pulls simulated shots through the sketch's own
brew detection, cut-offs and recording, and checks the files it writes and the
messages it sends. Given a folder, it leaves the records there to look at.
