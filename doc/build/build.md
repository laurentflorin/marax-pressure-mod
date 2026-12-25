# Build Info

## General MaraX Infos

### Overview of  the OPV area

![OPVarea](/assets/t_fitting.jpg)

### Marax GiCar MCU

A detailed overview of the GiCard unit of the MaraX V2 is availabe here: [the guide of m1n1.de](https://www.m1n1.de/en/lelit-mara-x-v2-gicar-internals)

## Build Information

```
Do not take this as a build guide, just a documentation of this mod!
```

## Wire Diagram

This is the overall circuit of the mod. I did not solder anything. I use a breakout board on the ESP32 to securely fit cables to it. I use some Dupont connectors in other parts as well as Wago connectors and crimp connectors.
![TWiring](/assets/MaraX_pressure_mod.svg)

## Pressure Sensor

![TFitting](/assets/t_fitting.jpg)
The T fitting is mounted between the pump and the pressure gauge T fitting.
On the other side of the T Fitting the pressure sensor is mounted.

> Note: Lelit does use 5mm fittings these are found on high pressure systems. Make sure you use the correct diameter.

## Dimmer

The dimmer is wired between the Gicar and the Pump. I use some hot glue to make sure the dupont headers do not disconnect from the dimmer module.

![Dimmer](/assets/dimmer.jpg)

### Idle boiler fill

Because the dimmer sits downstream of the GiCar's pump relay, the GiCar cannot
fill the boiler through a closed dimmer, and nothing tells it why the pump did
not run. `updateIdlePumpControl()` therefore only cuts the pump when the reading
is genuinely a full boiler: above 1 bar cold or 5 bar once steam is over 80 °C,
held for 400 ms, on a filter that has had a second to settle after being seeded.
Even then the cut is released after 45 s if the pressure no longer backs it up.

If the boiler ever fails to fill on start-up, the serial log says so directly —
look for a `[FILL]` line next to the `[DIMMER] 255 → 0` that cut the pump.

## Brew Switch and Relay

![Brewswitch](/assets/brew_switch.jpg)
I have connected the Nano to the original brew switch, this way the Nano can detect if a brew is active. I have used a relay to still "switch" the brew switch for the MCU of the Marax. This way the MCU of the Marax still thinks is stock and will also know if a brew is active and heat the boiler accordingly.

![Brewswitch_side](/assets/brew_switch_sied.jpg)
On the side of the brew switch you can see which wire/connector is COM and which is NO

![Relay](/assets/relay.jpg)
I just put the relay on top of the Gicar unit.

> Note, the MCU of the Marax will switch ground over this switch!

## Heat control

After every lever cycle the GiCar heats the steam boiler to 126-128 °C for four
minutes, and the heat exchanger (HX) runs hot. The third tile on the home screen
decides whether it may:

| Tile | What happens |
| --- | --- |
| **STOCK HEAT** | As after power-on: the GiCar does what it always did |
| **BREW** | The boost is held back, the steam boiler stays at about 112-116 °C |
| **STEAM** | A boost starts and is kept up. Back to BREW by a tap, or by itself after 10 minutes |

The GiCar keeps the heater off while it thinks a shot is running. In brew mode
the brew relay therefore stays closed after the lever has come down (a *hold*),
and opens only to let the GiCar heat. The pump sits behind the GiCar's relay
**and** the dimmer, and the dimmer is shut for the whole hold, so the pump gets
no power.

The GiCar has a time limit of its own. In the first test, on 2026-12-24, it
dropped its pump request about 150 s into a "shot" and started the boost, with
the relay still closed. So:

- The relay opens after two minutes at the latest, for 20 s. The GiCar heats a
  little and can refill the boiler; as long as it does (heater off although the
  steam is below its target), there is no new hold. That makes about 12 relay
  cycles in the half hour after a shot.
- While the boiler is above its limit (115 °C with a warm HX), the relay only
  opens for half a second, which starts the GiCar's limit afresh. Every 6 minutes
  it opens for 10 s, for a refill. On 2026-12-25 it still was 10 s every time: the
  GiCar put back nearly all the heat, and the boiler took 12-15 minutes from 127 to
  121 °C, where a stock machine takes 4. In a simulation fitted to that afternoon
  it now gets from 128 to 115 °C in about 12 minutes instead of 39. If the GiCar
  does not show its pump request 8 s after such a break, it may have begun a
  refill in it, and the hold ends (`GiCar did not go on`).
- The two minutes include the shot before the hold.
- A shot that starts when the relay has been closed for more than a minute gets
  half a second with the relay open first, so the limit starts afresh. The pump
  starts that much later. The shot is timed and recorded from the lever as
  always.
- When the GiCar drops its pump request during a hold, the hold ends at once.

While the HX is still cold, after switching on or waking the machine from
standby, the boiler may get hotter, so that the HX warms up faster: up to 125 °C
while the HX is below 75 °C, falling to the usual 115 °C at HX 88 °C. A stock
machine goes to 138 °C from cold and to 128 °C from standby, and then needs a
quarter of an hour or more to cool down again. In a model fitted to 42 warm-ups the
HX reaches 90 °C after 19 instead of 15 minutes from cold, but stays at 90-94 °C
from then on, instead of from minute 30. Whether the GiCar takes a hold during
its warm-up from cold is not known yet. If its frames do not show one after 8 s,
the firmware leaves it alone until it is warm.

A hold ends, which leaves a stock machine, when there was no temperature reading
for 10 s, on the cleaning page, and when the line pressure looks like a pump that
runs although the dimmer is shut:

- it jumps by more than 3 bar in 2 s, or
- it stays above 8 bar all the time from second 2 to second 4 of a hold.

The third such hold in a row is a **pump fault**: brew mode then stays off until a
restart. One or two are not, because water expanding in the HX can be as fast as
a pump. The event counts them, e.g. `released: pressure jumped, 1 of 3`. A dimmer
that lets everything through is found after 9-12 s of pump in all, in a
simulation. The first two seconds of a hold do not count: the line reads 0 bar at
rest and jumps with every hold, once to 8.6 bar. Comparing it with the pressure
before the hold gave a false alarm in the cold start of 2026-12-25. The limits
have not been tried with a broken dimmer on the machine.

30 minutes after the last lever pull the holds stop, the GiCar does one last boost
and goes to standby half an hour later. A watchdog restarts the ESP32 if it hangs
for 30 s.

Shots, their count and their records follow the lever, not the relay.

### Flush

At rest the HX probe shows 92-93 °C. From 98 °C on, in brew mode, the tile says
**TOO HOT** and offers a flush, but only once the steam boiler is down to 120 °C,
about eight minutes after a warm-up. With a hotter boiler a flush does not last:
at 127 °C the HX was at 104 °C two minutes after one, up from 98 °C.

1. Tap the tile. It says **FLUSH, Pull lever**. A second tap goes on to steam.
2. Take the portafilter out, put a cup under the group and pull the lever within
   a minute. The pump runs at full power, and the tile shows the HX temperature.
3. The pump stops by itself: after two seconds for every degree above 93 °C, 25 s
   at most, or earlier if the probe is already down to 96 °C. The tile says
   **FLUSHED, Lever down**.
4. For up to two minutes the tile says **COOLING** while the probe catches up.
   If the HX is still at 98 °C or more after that, there is another offer.

The time does the work because the probe is slow: after ten seconds of water it
still showed the old 106 °C, and then took a minute or two to come down. Two
seconds per degree is an estimate from four lever pulls. One second was too
short: 8 s at 101 °C only got it to 97 °C, and it was back at 99 °C 40 s later.
*Heat control event* has the numbers to tune it with, e.g. `flush
result: HX 104 to 94 with 22.0 s of water, steam 115`: if the HX ends up well
below 92 °C, lower `FLUSH_MS_PER_C`; if it stays above 96 °C, raise it.

A flush is not a shot: it is not counted or recorded, and is not in the brew log.
Without the tap a lever pull is always a shot, even when the machine is too hot.
The firmware does not guess, because a flush looks just like a choked shot. There
is no offer in the first three minutes after a shot, so that one tap is enough
for steam.

### Test at the machine

Steps 1, 4 and 6 have passed (24 and 25 December 2026). Steps 2 (the short breaks
are new), 3, 5 and 7 are open, so brew mode is still off at power-on
(`BREW_MODE_AT_POWER_ON`). Stay at the machine for this, with the Mara X device
open in Home Assistant. **If the pump hums while the lever is
down, tap the tile back to steam, or switch the machine off.**

| # | Do | Expect |
| --- | --- | --- |
| 1 | Tile on STOCK HEAT, pull a normal shot | *Heat control event*: `pump request on throughout`. `never on` means the field is something else |
| 2 | Tap the tile to BREW, pull a second shot, lower the lever and wait 10 min | Above 115 °C *Heat control* says `holding` for 6 min, with `hold: signal renewed` every 2 min and the steam falling by about 1 °C a minute. Below, it alternates between `holding` for up to 2 min and `brew` for 20 s. The event never says `GiCar let go`. Pump silent, steam settles at 112-117 °C and the HX at 92-94 °C, from a hot start only after 20 min or more |
| 3 | Pull a shot 90 s or more after the last `hold` event | The pump starts about half a second late, the shot runs to its weight and is recorded once. The event says `signal renewed` and `on throughout`. `dropped at … s` means that the break was too short for the GiCar (`SIGNAL_GAP_MS`) |
| 4 | Take about 200 ml from the hot water tap, tile on BREW | At the next release, within two minutes, or six above 115 °C, the pump refills the boiler |
| 5 | When the tile says TOO HOT: flush as described above | The pump stops by itself. Two minutes later the event `flush result` shows an HX of about 92-96 °C. Nothing new in the shot card |
| 6 | Tap the tile to STEAM | *Heating element* on, about 126 °C within two minutes |
| 7 | Switch the cold machine on and tap the tile to BREW straight away | After about ten minutes the event says `hold: warm-up`, and the steam stays below about 130 °C. `GiCar keeps heating in its warm-up` means that it does not take a hold there: then it goes to 138 °C as before |

If all seven are right, set `BREW_MODE_AT_POWER_ON` to `true`.

## Power

Using a step down converter, we can use the 12V output of the Gicar to power everything that needs 5V. For me it did not work to power the ESP32 like that via the 5V pin of the ESP32, normally it should work. I tried with a Arduino nano and it worked. The monitor, pressure sensor and SD card reader are all powered via the Gicar 12V output.

## ESP 32

The ESP32 as well as the step down converter are mounted in a box outside of the MaraX.
