# Motorised grinder

A stepper motor turns the grind knob of a Eureka Mignon Zero, so picking a
recipe on the Mara X sets the grinder too. ESPHome on a Seeed XIAO ESP32-C6
drives the motor, and a Home Assistant automation connects it to the machine.

1. A recipe is selected: a home tile, **Use** on the recipe card, or the
   *Recipe* select.
2. The automation reads the recipe's `grind` and sets the grinder's
   **Grind setting** to it.
3. The next time the grinder runs, the motor turns the knob to that number.
   The grinder counts as running when its smart plug reads above 30 W.

The knob only moves while the grinder runs. Turning the burrs finer while the
grinder is stopped can jam beans between them. A side effect is that you can
change recipes as often as you like between shots, and only the last one
counts. The first moment of a dose still grinds at the old setting.

What each recipe action does to the grinder, and which grind values it can
follow, is in [the recipe docs](../recipes/recipes.md#the-grinder).

| File | What it is |
| --- | --- |
| `grinder/grinder-stepper.yaml` | ESPHome config for the XIAO |
| `grinder/secrets.example.yaml` | Template for the Wi-Fi and key secrets |
| `grinder/3d/grinder_stepper_plate.3mf` | Slicer project with every printed part |
| `grinder/3d/*.stl` | The same parts, for other slicers |
| `homeassistant/grinder-follows-recipe.yaml` | The automation |

## Hardware

| Part | Notes |
| --- | --- |
| Eureka Mignon Zero | The grinder |
| Seeed XIAO ESP32-C6 | Runs ESPHome. Powered through its USB-C port |
| TMC2209 driver | STEP/DIR standalone mode, no UART. MS1 and MS2 unconnected: 1/8 microstepping |
| NEMA 14 stepper | 200 steps per turn, so 1600 microsteps per turn of the knob |
| Motor supply for the driver | Within the ratings of the driver and the motor |
| Smart plug with power metering | Must be in Home Assistant. It tells the firmware when the grinder runs |
| Homing sensor (optional) | Active low. Not needed: the firmware works without one |

### Wiring

| XIAO pin | GPIO | Connected to | Notes |
| --- | --- | --- | --- |
| D0 | GPIO0 | TMC2209 STEP | |
| D1 | GPIO1 | TMC2209 DIR | Inverted in the config if the motor turns the wrong way |
| D2 | GPIO2 | TMC2209 EN | Active low. The driver is switched off whenever the motor is idle |
| D3 | GPIO21 | Homing sensor | Active low, internal pull-up. May stay unconnected |
| – | GPIO3 | RF switch enable | Held low by the config |
| – | GPIO14 | Antenna select | Held low: the built-in ceramic antenna |

**Connect or disconnect the motor only while the driver's motor supply is
off.** Plugging a motor into a powered TMC2209 can destroy the driver.

### Printed parts

`grinder/3d/grinder_stepper_plate.3mf` is an OrcaSlicer project. Plate 1 holds
the clamp ring, the knob cap, the Oldham disc and the motor hub. Plate 2 holds
the collar bracket. Every part is set up in PLA, with its walls and infill
stored in the project. The project was made for an Anycubic Kobra S1 with a
0.4 mm nozzle, so pick your own printer before slicing.

| STL | Part |
| --- | --- |
| `grinder_collar_bracket-fins-0.4nozzle-0.2layer.stl` | Collar bracket, the mount that holds the motor on the grinder. Made for a 0.4 mm nozzle and 0.2 mm layers |
| `clamp_ring.stl` | Clamp ring for the mount |
| `motor_hub.stl` | Coupling hub on the motor shaft |
| `oldham_disc.stl` | Oldham disc between the two hubs |
| `knob_cap.stl` | Coupling hub on the grind knob |

The project also holds an earlier collar bracket without fins. It sits off
the plates and is not printed.

## Firmware

ESPHome 2025.6 or newer is needed for the ESP32-C6 with ESP-IDF.

1. Copy `grinder/secrets.example.yaml` to `grinder/secrets.yaml` and fill it
   in. Git ignores `secrets.yaml`.
2. In `grinder-stepper.yaml`, set `plug_power_entity` to your smart plug's
   power sensor. If your grinder draws less than 30 W while grinding, or more
   while idle, change `running_watts`.
3. Connect the XIAO by USB-C, with nothing else attached, and flash it:

   ```sh
   esphome run grinder-stepper.yaml --device /dev/ttyACM0
   ```

   If it won't connect, hold the BOOT button while plugging the cable in.
   Later updates go over Wi-Fi: use `--device grinder-stepper.local` or the
   grinder's IP address. Replace `run` with `logs` to watch the log without
   flashing.
4. In Home Assistant, add the grinder under **Settings → Devices & services →
   ESPHome**, usually from the discovered devices. Enter the `grinder_api_key`
   from `secrets.yaml` when Home Assistant asks for the encryption key.

| Entity | What it does |
| --- | --- |
| **Grind setting** | The dial number to grind at, 0–100 in steps of 0.5. Applied the next time the grinder runs |
| **Grind position** | Where the firmware thinks the dial is |
| **Grinder running** | On while the plug reads above `running_watts` |
| **Only adjust while running** | On: moves wait for the grinder to run. Off: moves start at once, for setup |
| **Calibrate: current dial reading** | Tells the firmware what the dial shows now. Nothing moves |
| **Steps per dial unit** | Motor steps that move the dial by one number |
| **Stop grind motor** | Stops a move |
| **Home grind** | Drives coarser until the homing sensor triggers, then sets the position to `home_dial_value`. Only use it with a sensor fitted |
| **Grind home sensor** | The homing sensor's state |

How the motor behaves:

- **It only moves while the grinder runs**, unless **Only adjust while
  running** is off. A setting changed while the grinder is off waits for the
  next run. If the grinder stops mid-move, the move halts and resumes on the
  next run.
- **Every move ends going finer**, so play in the coupling and the knob is
  always taken up the same way. A move coarser overshoots by `backlash_steps`,
  then comes back.
- **The driver is off while the motor is idle.** The knob still turns by hand,
  but then the firmware no longer knows where it is (see
  [Recalibrating](#recalibrating)).
- **The position survives reboots.** The motor never moves on boot.

## The Home Assistant automation

`homeassistant/grinder-follows-recipe.yaml` copies the selected recipe's grind
to the grinder. To add it, go to **Settings → Automations & scenes → Create
automation → Create new**, open **⋮ → Edit in YAML**, replace everything there
with the file and save.

The automation triggers when the *Recipe* select changes to a recipe. It then
reads that recipe's file from the retained topic
`marax/recipe/body/<name>`, takes the `grind` line and sets **Grind
setting**. It triggers on the select, not on `marax/recipe/active`, because
the controller republishes that topic on every tile change, save, mode switch
and reconnect, which would keep resetting the grinder.

The automation assumes the default entity IDs: `select.mara_x_recipe` and
`number.grinder_grind_setting`. If yours differ, or if you changed the MQTT
topic prefix `marax`, edit the IDs and the topic in the file.

## First setup and dial-in

Five things decide whether a recipe's grind lands on the right number:

| What | Meaning | Where | Starts at |
| --- | --- | --- | --- |
| Dial sign | Whether higher dial numbers are coarser | `dial_sign` in the config | `"1"`: higher is coarser |
| Motor direction | Which way the motor turns for coarser | `dir_pin` in the config | Not inverted |
| Dial reading | Where the knob is right now | **Calibrate: current dial reading** | Unknown |
| Steps per dial unit | Motor steps for one number on the dial | **Steps per dial unit** | 160 |
| Backlash | Overshoot when going coarser | `backlash_steps` in the config | 200 steps |

You need the mounted motor and coupling, a multimeter, a strip of tape, and
Home Assistant on a phone next to the grinder.

### Before you start

1. **Wire only with the motor supply off.** See [Wiring](#wiring).
2. **Find where the burrs touch.** Empty the hopper and the grind chamber.
   Run the grinder and turn the knob finer slowly until the burrs just start
   to chirp, then turn back coarser at once. Note that number: no **Grind
   setting** or recipe may go at or below it.
3. **No beans during dial-in.** The tests move the knob with the grinder off.
4. **Don't press Home grind without a homing sensor.** It would drive the knob
   up to `home_search_steps` (20 000 steps) coarser, for up to 60 s, looking
   for one.

**Driver current.** Set the TMC2209's current with its potentiometer before
the motor goes on the knob. Start low and raise it until the knob turns
reliably without skipping, staying under the motor's rated current. How the
reference voltage maps to current depends on the driver board, so check its
documentation. Too little current skips steps, which later shows up as a dial
that drifts away from **Grind position**.

### Step 1: first run, motor off the knob

1. With all power off, connect the motor's two coils to the driver: one coil
   on A1/A2, the other on B1/B2. The two wires of one coil read a few ohms on
   the multimeter. Wires from different coils read open.
2. Power the XIAO, then switch on the motor supply.
3. Turn **Only adjust while running** off. Every test below needs the motor to
   move without the grinder running.
4. Put a tape flag on the motor shaft and note where it points. The shaft
   turns freely by hand, because the driver is off while idle.
5. Set **Steps per dial unit** to 160 and **Calibrate: current dial reading**
   to 10. Nothing moves.
6. Set **Grind setting** to 20. The motor turns one revolution plus 200 steps
   one way, then 200 steps back. The flag ends where it started.
7. Set **Grind setting** back to 10. The motor turns one revolution the other
   way, with no overshoot.

If the flag ends somewhere else, the driver isn't at 1/8 microstepping. If the
shaft is locked while idle and the motor never moves, the enable pin works the
wrong way round.

### Step 2: mount the motor and enter the dial reading

1. **Check the dial sign by hand.** Turn the knob coarser. If the numbers go
   up, keep `dial_sign: "1"`. If they go down, set it to `"-1"` and flash.
2. **Switch off the motor supply and the grinder's plug** while you work on
   the grinder. The motor stays connected; only the power goes off.
3. Mount the motor and couple it to the knob. Line the coupling up by turning
   the knob.
4. Switch the motor supply back on. Leave the grinder's plug off.
5. Read the dial as precisely as its scale allows and enter the number in
   **Calibrate: current dial reading**. Nothing moves, and **Grind position**
   and **Grind setting** now show that number.

Don't select recipes until Step 6. With **Only adjust while running** off, the
automation would move the knob straight away.

### Step 3: check the motor direction

1. Make sure the knob sits a few numbers coarser than the point where the
   burrs touch.
2. Set **Grind setting** 1 lower than the current reading. A finer move has no
   overshoot, so a motor running backwards only goes a little coarser.
3. If the dial number went down, the direction is right. If it went up,
   change `dir_pin: GPIO1` to `dir_pin: {number: GPIO1, inverted: true}`,
   flash, enter the dial reading again and repeat.

### Step 4: measure steps per dial unit

Measure over a long move, since reading errors shrink the further the dial
travels.

1. Read the dial and enter the number in **Calibrate: current dial reading**.
   Call it A.
2. Set **Grind setting** to A + N, where N is at least 5.
3. Read the dial again. Call it B.
4. Enter the new value in **Steps per dial unit**: current value × N / (B − A).
   For example, starting at 160 with N = 5, the dial moves from 4 to 9.8:
   160 × 5 / 5.8 = 138.
5. Enter B in **Calibrate: current dial reading**, then set **Grind setting**
   back to A. The dial should now read A.
6. Repeat until the dial lands as precisely as you can read it.

### Step 5: check the backlash

Pick a test number X in the middle of your recipes, at least 3 numbers coarser
than the point where the burrs touch.

1. From the coarse side: set **Grind setting** to X + 2, then to X. Read the
   dial: R1.
2. From the fine side: set **Grind setting** to X − 2, then to X. Read the
   dial: R2.
3. If R1 and R2 match, the backlash setting is fine. If R2 sits coarser than
   R1, the play is bigger than the overshoot. Raise `backlash_steps`, for
   example to 400, then flash, recalibrate and test again.

The dial only shows play between the motor and the knob. If the same number
grinds differently depending on which side you came from, the play is inside
the grinder: raise `backlash_steps` too.

### Step 6: test with a recipe

1. Turn **Only adjust while running** back on and switch the grinder's plug on.
2. Check that every recipe's grind is a number on this dial, above the point
   where the burrs touch.
3. On the Mara X, tap a recipe whose grind differs from the current **Grind
   setting**. **Grind setting** changes within a second. The knob doesn't move
   yet.
4. Grind a dose. Half a second after the plug passes 30 W, **Grinder running**
   turns on and the knob turns to the recipe's grind.

Once you know where the burrs touch, consider raising `min_value` of **Grind
setting** in the config to just above it. Then neither a recipe nor a typo can
drive the burrs together.

## Recalibrating

Enter the dial reading in **Calibrate: current dial reading** after any of
these:

- You turned the knob by hand.
- The power went off during a move.
- The dial and **Grind position** show different numbers.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Grinder entities unavailable | The XIAO has no power or no Wi-Fi | Check its USB-C supply, then watch `esphome logs` |
| Motor hums or shakes but doesn't turn | Coil pairs mixed up, or the current is too low | Power off and recheck the pairs; raise the driver current |
| Shaft locked while idle, motor never moves | The enable pin works the wrong way round | Flip the `sleep_pin` inversion in the config |
| Flag doesn't return to its start in Step 1 | The driver isn't at 1/8 microstepping | MS1 and MS2 must both be unconnected |
| Knob moves the wrong way | Motor direction | Invert `dir_pin` (Step 3) |
| Same number reads differently from above and below | Overshoot smaller than the play | Raise `backlash_steps` (Step 5) |
| Dial drifts away from **Grind position** | Skipped steps: current too low, knob too stiff, or too fast | Raise the driver current, or lower `normal_speed` (800 steps/s) |
| Knob doesn't move while grinding | The plug reads under `running_watts` | Watch the plug's power while grinding; lower `running_watts` |
| **Grind setting** doesn't follow a recipe | See [the recipe docs](../recipes/recipes.md#the-grinder) | Check the automation's traces, and **Settings → System → Logs** for a `grinder_recipe` warning |
