# Test logs

## wilson-boat-2026-12-02.bin

A dataflash log, unchanged, from UAVLogViewer
(`Williangalvani/UAVLogViewer`, `test/testlogfiles/wilson-boat-2026-12-02.bin` on branch
`cursor/magfit-lsq-undo-cal-295a` at `45bf1e6`), where its `magfitlog.spec.js` uses it too. The vehicle's
owner agreed to publish it.

The vehicle is an ArduRover 4.7.0 boat on a Navigator. It was never armed: it was rolled and pitched by hand
with logging while disarmed, with a GPS fix near 48.43, -123.37.

What is wrong in it:

- The calibrations of slots 1 and 2 are swapped: slot 1 (IIS2MDC, `COMPASS_DEV_ID` 1580553, external) has the
  calibration of slot 2 (MMC5983, 1245450, internal) and the other way around. Slot 3 is an external RM3100
  (1122353).
- The slot 1 orientation is wrong, it fits far better with rotation 8 (Roll180).
- The battery current is a constant -133 A while `COMPASS_MOTCT` is 2 with non-zero `COMPASS_MOT` params, so
  the logged field has motor compensation from a bogus current.

`wilsonBoat.test.ts` runs the calibration on it as the dialog does and checks that it suggests rotation 8 for
slot 1 only, fits offsets and scale (no motor compensation, too little coverage for iron) with the expected
offsets, scales and errors, rejects the battery current and turns motor compensation off, and that the plan
changes `COMPASS_ORIENT` to 8 (with a reboot), keeps the compass priorities and use flags, warns about the
slot 3 scale, applies to the other slots on a vehicle with slots 1 and 2 swapped and refuses when a compass is
missing.
