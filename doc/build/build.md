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
| **BREW** | The boost is held back, the steam boiler stays at about 115-119 °C |
| **STEAM** | A boost starts and is kept up. Back to BREW by a tap, or by itself after 10 minutes |

The GiCar keeps the heater off while it thinks a shot is running. In brew mode
the brew relay therefore stays closed after the lever has come down (a *hold*),
and opens only to let the GiCar heat. The pump sits behind the GiCar's relay
**and** the dimmer, and the dimmer is shut for the whole hold, so the pump gets
no power.

The GiCar has a time limit of its own. In the first test, on 2026-12-24, it
dropped its pump request about 150 s into a "shot" and started the boost, with
the relay still closed. So:

- The relay opens after two minutes at the latest, for 20 s, or 10 s while the
  boiler is above 118 °C. The GiCar heats a little and can refill the boiler; as
  long as it does, there is no new hold. That makes about 12 relay cycles in the
  half hour after a shot.
- The two minutes include the shot before the hold.
- A shot that starts when the relay has been closed for more than a minute gets
  half a second with the relay open first, so the limit starts afresh. The pump
  starts that much later. The shot is timed and recorded from the lever as
  always.
- When the GiCar drops its pump request during a hold, the hold ends at once.

A hold ends, which leaves a stock machine, when there was no temperature reading
for 10 s, on the cleaning page, and when the pressure
jumps by more than 3 bar in 2 s. The last one means that the pump runs although
the dimmer is shut: brew mode then stays off until a restart. It is a rough
check. Water expanding in the HX raises the pressure too, only more slowly, and
the limit has not been tried on the machine. 30 minutes after the last lever
pull the holds stop, the GiCar does one last boost and goes to standby half an
hour later. A watchdog restarts the ESP32 if it hangs for 30 s.

Shots, their count and their records follow the lever, not the relay.

### Test at the machine

Holds of two minutes have only run in a simulation so far, so brew mode is off
at power-on (`BREW_MODE_AT_POWER_ON`). Stay at the machine for this, with
the Mara X device open in Home Assistant. **If the pump hums while the lever is
down, tap the tile back to steam, or switch the machine off.**

| # | Do | Expect |
| --- | --- | --- |
| 1 | Tile on STOCK HEAT, pull a normal shot | *Heat control event*: `pump request on throughout`. `never on` means the field is something else |
| 2 | Tap the tile to BREW, pull a second shot, lower the lever and wait 10 min | *Heat control* alternates between `holding` for up to 2 min and `brew` for 10-20 s. The event says `released: time limit`, never `GiCar let go`. Pump silent, steam settles at 115-119 °C, *Line pressure* does not jump |
| 3 | Pull a shot when it has said `holding` for at least 90 s | The pump starts about half a second late, the shot runs to its weight and is recorded once. The event says `signal renewed` and `on throughout`. `dropped at … s` means that the break was too short for the GiCar (`SIGNAL_GAP_MS`) |
| 4 | Take about 200 ml from the hot water tap, tile on BREW | At the next release, within two minutes, the pump refills the boiler |
| 5 | Tap the tile to STEAM | *Heating element* on, about 126 °C within two minutes |

If all five are right, set `BREW_MODE_AT_POWER_ON` to `true`.

## Power

Using a step down converter, we can use the 12V output of the Gicar to power everything that needs 5V. For me it did not work to power the ESP32 like that via the 5V pin of the ESP32, normally it should work. I tried with a Arduino nano and it worked. The monitor, pressure sensor and SD card reader are all powered via the Gicar 12V output.

## ESP 32

The ESP32 as well as the step down converter are mounted in a box outside of the MaraX.
