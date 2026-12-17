# XMAS-tree calibration

This set of pages and scripts allows to track leds on tree and generate CPP code to put into [XMAS-tree](https://github.com/rogozhin/xmas-tree).

## how to use
Create _.env_ file with tree settings (check _.env-example_).

Start the server: `npm npm run start:dev`

Now on `http://localhost:3000` page you can track leds. Data will appear in `calibrationData.data`.

Put data to _process/data.XXX.ts_ (check existing examples) and run `npm run process data.XXX.ts`, result should be putted into `getMatrixLeds` of _led_matrix.hpp_.

Also, run `npm run process:angles` and put the results into `ledAngles` of _led_matrix.hpp_.

## color tuning
Needs firmware with the `/correction` endpoint. Open _control.html_ and scroll to **Color tuning**. The sliders change the tree at once.

1. Choose **white** and move red, green and blue until the tree is as white as the sample on the page. Keep the largest one at 255.
2. Choose **gray**: it has to be the same white, only darker. Then check **orange** and the other colors. If they look pale, raise gamma; if they are too dark, lower it.
3. Copy the two `#define` lines under the sliders to _led_settings.h_ of the firmware, as the tree forgets them after restart.

## binary calibration (fast)
Needs firmware with the `/calbits` endpoint. Instead of lighting LEDs one by one, the tree shows every bit of every LED's number at once (plus the inverse frame and a parity bit), so one angle takes about 20 captures instead of one per LED.

Put the camera somewhere fixed (a tripod or a pile of books) and **turn the tree**, not the camera. The camera must not move during the whole run.

1. Start the camera, set the tree address and pick the color channel. Set **angle** to 0 and **then add** to the step you plan to turn by (30° is good).
2. Press **Binary calibration**. The page waits for each pattern to really reach the camera before using it, so camera lag does not matter; raise **extra wait ms** only if it reports that the picture does not settle.
3. Found LEDs are drawn over the camera picture, and the angle box moves on by the step.
4. Turn the tree by about that much, so the side facing the camera moves to the left, and press the button again. Go all the way round if you can (about 12 captures); if the tree stands against a wall, half a turn still works. Steps should stay at about 45° or less, so that neighbouring views share many LEDs.
5. Press **Copy data** and paste into _process/data.XXX.ts_, then run `npx ts-node process/positions.ts data.XXX.ts > ../xmas-tree/led_positions.h`.

The angles only need to be rough: `positions.ts` finds the real turn of every capture, the camera's focal length and tilt, and every LED's 3D position together (bundle adjustment, _process/solver.ts_), so the typed angle is just a starting guess. It prints a report to stderr: the solved angle of each capture, how well each view fits (rms px), how many LEDs were seen in two or more views, and the LEDs that fit worst. A view with a much larger rms than the rest usually means the camera moved; capture it again. `--legacy` uses the old solver, which trusts the typed angles and treats the camera as infinitely far away.

LEDs whose light overlaps another LED on camera (closer than their glow is wide) can come out a few pixels off; LEDs on their own are found to a fraction of a pixel. A dimmer **LED color** (e.g. 666) makes glows smaller, so neighbours overlap less and reflections on branches are weaker.

Tests on simulated trees:

```
node --test test/binary-decoder.test.js
node --test -r ts-node/register test/solver.test.ts
```
