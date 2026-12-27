# LELIT MaraX Pressure Mod with brew by weight

This mod is a fork of [marax-pressure-mod](https://github.com/larszi/marax-pressure-mod). It is adapted for the MaraX V2 and includes brew by weight using the Felicita Arc.

## Changes compared to the original

- Using [the guide of m1n1.de](https://www.m1n1.de/en/lelit-mara-x-v2-gicar-internals) the wirering from the Gicar to the Arduino was adapted (see wireing diagram)
- Using [the guide of m1n1.de](https://www.m1n1.de/en/lelit-mara-x-v2-gicar-internals) the display and ESP32 can be powered via the 12V output of the Gicar using a step down voltage converter, everthing else needing 5V power is also powerd via the Gicar.
- Using the Felicita Arc brew by weight was implemented. A simple lienear model, using current weight, current pressure and current flow rate is used to predict the final weight (when the pump is turned of there is still pressure in the group head, so the final weight is not when the pump is turned off, final weight is defined when weight does not change more tha 0.5 grams for 3 seconds)
- So the parameters for the linear model can be learned and constantly updated storage is needed, so a SD card is added to the build.
- SD card stores the recipes, each with its own pressure curve.
- Slightly larger display is used.
- Different pressure sensor is used, so no resistors are needed
- OTA updates are possible
- Implemented on a ESP32 S3 instead of an Arduino
- Pressure curves are polylines rather than four fixed steps: each point anchors a pressure at a time, and reaches it either by ramping linearly from the previous point or by jumping to it, so a curve can hold a pressure, step straight to another, and then ramp away.
- Home Assistant integration over MQTT with auto-discovery, including custom Lovelace cards to keep the beans and the profiles they are brewed with, adapt a profile to the dose, and look at and rate the last shots. See [the Home Assistant docs](doc/homeassistant/homeassistant.md).
- Recipes: one per coffee, with grind setting, dose, yield, temperature switch position and its own pressure curve, kept on the SD card and edited in Home Assistant. Up to three sit on the machine's home screen; a tap sets the machine up and opens the brew page, which shows what to grind, dose and set, so anyone can pull the shot you dialled in. One switch on the machine turns brewing by recipe off, for a stock Mara X shot. See [the recipe docs](doc/recipes/recipes.md).
- Phases: a recipe can react to the puck instead of following a fixed curve. Each phase holds a pressure or a flow until a pressure, a flow, an amount of water or a weight is reached. The flow is worked out from counted pump strokes, without a flow meter. See [Phases](doc/recipes/recipes.md#phases).
- Without the scale, a recipe's shot stops after as long as the scale last took to reach its yield. Shots with a scale that was not tared, got bumped or stopped sending do not count, so a bad measurement is never repeated. See [Without the scale](doc/recipes/recipes.md#without-the-scale).
- Shot records: every shot by recipe is saved to the SD card with its recipe, its pressure and weight curves and what ended it, and the last 20 are published over MQTT. A card compares them with the best shot of the recipe and takes a taste rating. See [Shot records](doc/recipes/shots.md).
- Motorised grinder: a stepper motor turns the grind knob of a Eureka Mignon Zero, run by ESPHome on a Seeed XIAO ESP32-C6. Selecting a recipe sets the grinder to its grind through a Home Assistant automation, and the knob turns the next time the grinder runs. The firmware, the printable parts and the dial-in guide are in [the grinder docs](doc/grinder/grinder.md).

### Similar projects

- [Gaggiuino](https://github.com/Zer0-bit/gaggiuino)
- [MaraX Shot Timer](https://github.com/alexrus/marax_timer)

## License

Apache License Version 2.0
