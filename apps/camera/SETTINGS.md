# Camera settings

Open a camera tile's action menu and choose Settings. The dialog reads the
camera's current values through Xiaomi. Models with a qualified power control
use the same confirmation and readback as before. AW200 has the same settings
and storage report without a power switch, because switching it off did not
stop its picture. Both channels on a C500
Dual refer to one physical camera. Home Surveillance and available tracking
switches are read on demand. A write compares the value originally read,
sends one MIoT request and reads the result back. Settings are sourced from
the camera rather than copied to Supabase.

| Model                    | Home Surveillance read/write | Tracking read/write             |
| ------------------------ | ---------------------------- | ------------------------------- |
| isa.camera.hlc7          | service 5, property 1        | unavailable                     |
| isa.camera.hlc9a (AW200) | 5.1                          | unavailable                     |
| chuangmi.camera.046c04   | 5.1                          | motion 2.8                      |
| chuangmi.camera.061a03   | 5.1                          | human 2.11                      |
| mxiang.camera.c301       | 5.1                          | motion 2.8                      |
| mxiang.camera.c500os     | 5.1                          | human 2.9, motion 2.8 read-only |
| mxiang.camera.moc006     | 5.1                          | human 2.9                       |

These property changes were checked on the installed models and restored to
the original values. C500 Dual firmware reported motion tracking 2.8 but did
not confirm a change to it. The additional controls were individually changed,
read back and restored on the owner's installed models:

| Model                  | Additional verified read/write settings                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| isa.camera.hlc7        | Indicator light, time watermark                                                   |
| isa.camera.hlc9a       | Indicator light, time watermark                                                   |
| chuangmi.camera.046c04 | Indicator light, wide dynamic range, low-light color                              |
| chuangmi.camera.061a03 | Indicator light, time watermark, low-light color, distortion correction           |
| mxiang.camera.c301     | Indicator light, time watermark, low-light color                                  |
| mxiang.camera.c500os   | Indicator light, time watermark, low-light color, distortion correction, AI frame |
| mxiang.camera.moc006   | Indicator light, time watermark, distortion correction, AI frame                  |

The C500 Dual WDR property was not reported during qualification and is only
shown read-only if it becomes readable.

### Detection controls

The MIoT home surveillance service exposes the interval in minutes (5.2)
and sensitivity (5.3) independently of the surveillance switch. Read each
property before editing it. Some firmware uses just two levels:

| Camera                  | Low | Medium | High |
| ----------------------- | --- | ------ | ---- |
| HLC7 / HLC9A            | 1   | 2      | 3    |
| 046c04                  | 0   | —      | 1    |
| 061a03                  | 0   | —      | 2    |
| C301, C500 Dual, MOC006 | 0   | 1      | 2    |

Only offer choices for a recognized current value. A change uses the
current camera value as a precondition and requires readback. The alert
interval controls notifications, independently of recording length.

A sensitivity change and an interval change (10 to 5 minutes) were
read back and restored separately on a camera of each listed model.
The interval range is 1–30 minutes in the MIoT profiles. The camera's
readback is authoritative if firmware rejects or normalizes a choice.

### Surveillance hours

046c04, 061a03, C301, C500 Dual, MOC006 and AW200 offer an editor when both times
(5.4 and 5.5) are reported; their MIoT profiles declare both as writable.
HLC7 reports none, so its dialog shows no hours. On the installed cameras a whole day reads as 00:00:00–23:59:59, or
00:00:00–23:59:00 on two of them. The dialog calls both "all day" and writes
the first form. The editor accepts overnight windows and leaves the
surveillance switch alone. It does not interpret equal times as a request for
all-day coverage. C500 Dual and MOC006 also declare repeat days (5.6), which
HomeHub neither reads nor changes. The bridge compares both existing times before sending changed
properties as one request and confirms both reported times on readback.
This path has been tested with a simulated camera, including a partial
update and a lost reply. On 2026-12-30 the end was changed to 23:58:00 on one
installed camera of each of the six models, read back separately and restored.
Each write took four to five seconds, the surveillance switch did not change,
and an accepted value kept its seconds.

### Speaker volume

C500 Pro (061a03), C301 and C500 Dual report speaker volume at 6.1.
The control accepts 0–100%, compares the previously read value and sends
one write only after Save. On four cameras a five-point decrease was
verified and reversed with readback. This is the camera speaker setting,
independent of the HomeHub playback volume.

### Additional device controls

The following properties were changed once and restored on the installed
cameras. Each write and restore was confirmed by a separate Xiaomi read:

| Camera    | Verified controls                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------ |
| C500 Pro  | Loud sound, baby cry and pet detection (8.11, 8.10, 8.12); speaker mute (6.2)                          |
| C301      | People and motion detection (8.6, 8.7); speaker mute (6.2)                                             |
| C500 Dual | People, motion, pet and baby cry detection (8.6, 8.7, 8.3, 8.8); speaker mute (6.2); HDR switch (2.13) |
| CW300     | People and motion detection (8.22, 8.23); 50/60 Hz anti-flicker (2.18)                                 |

The Dual's HDR switch is separate from its unqualified WDR property (2.6).
C500 Pro retains its three HDR choices. These detection settings control the
camera's detectors. Tracking and physical movement are separate.

### Saved angles

The motor cameras report where they look over the picture's own connection (command
0x112, operation 6): `angle` and `elevation`, each 0–100 of the range. Operation 13, which
should set them, is accepted and ignored by all five installed motor models. HomeHub
therefore moves in steps and reads the angle until it is reached.

| Model                  | One step (pan / tilt) | List of saved angles  |
| ---------------------- | --------------------- | --------------------- |
| chuangmi.camera.061a03 | 4 / 7                 | Xiaomi, property 10.1 |
| chuangmi.camera.046c04 | 3.5 / 13              | HomeHub               |
| mxiang.camera.moc006   | 3.5 / 9               | HomeHub               |
| mxiang.camera.c301     | 4 / 7.8               | Xiaomi, property 10.1 |
| mxiang.camera.c500os   | 1.8 / 11              | Xiaomi, property 10.1 |

The angle is also reported while the motor turns, between repeats of the angle at which the
movement began. (C301 gives its elevation on another scale then.) Steps keep the motor
going, and the reports tell when the last one is due, so that each motor makes one
movement. Operation 0, tried as a stop, does nothing.

What is left within half a step stays: reaching it would take a way back, which is seen as
a jump. When the other motor has a long way, a part shorter than a step comes first and is
cut off by the start of the long one. After a change of direction some models carry out a
second step only about a second after the first, so a short movement waits for that.

### Recording and monitoring report

Card capacity and free space come from a single reply (properties 2 and 3 of the
card service). Keep the raw counts. Present approximate binary sizes and two
decimals of percentage, including small positive values. Unknown capacity is
distinct from zero free space. No automatic reformat is triggered by a low reading.

The three recording modes are numbered in two directions, also within one maker:

| Camera            | Always | Motion | Off       | Card codes | Restart          | Format |
| ----------------- | ------ | ------ | --------- | ---------- | ---------------- | ------ |
| HLC7 / HLC9A      | 0      | 1      | 2         | 0–5        | 6.1              | 4.1    |
| 046c04 (SE+)      | 0      | 1      | 2         | 0–7        | `restart_device` | 4.1    |
| C301              | 0      | 1      | not known | 0–11       | 2.2              | 3.1    |
| 061a03 (C500 Pro) | 0      | 1      | not known | 0–11       | `restart_device` | 4.1    |
| C500 Dual / CW300 | 2      | 1      | 0         | 0–5        | 2.2              | 3.1    |

The published profile of C301 and C500 Pro calls 0 "No Record". On 2026-12-28 the
three installed cameras of these models reported 0 while Xiaomi Home showed
continuous recording, and their card indexes held the whole day without a gap.
Changing one camera of each model to motion in Xiaomi Home changed the report to 1,
and changing them back to always returned both to 0.
Two mxiang models (mod11, mod13) publish 0 as "All Record" as well. The meaning of
2 is therefore not known on these two models: it is neither shown nor offered.
Every other row follows the published profile, and the installed cameras report the
value of "always" in it.

Xiaomi answers with the time at which each value was last reported. The installed HLC7
went on reporting the card state "absent" from before its card was inserted, beside a
fresh capacity. An "absent" that is older than a capacity is therefore dropped: the
capacity proves the card, and the state is left out rather than guessed.

Card codes 0–5 have the same names on all of these models: ready, absent, full,
fault, formatting, ejected. C500 Dual and CW300 publish a range without names, so a
higher code is shown as a number and offers no action.

The recording mode and the card switch (2.12, on SE+ 2.9) are independent. The C301
switch was verified against the actual recording index by disabling and restoring
it on one camera; the others follow the published profile, with a readback.

Only named operations are accepted. A current settings response offers a
short-lived, single-use confirmation bound to the target. Before a change,
the worker checks the model, service, state and capacity again. A mode or
switch write names the previous and the wanted value and requires verified readback.
Restart is distinct from PTZ calibration (2.1). It stands at the head of the settings and does not
depend on the card: it is also offered when the card service does not answer. Format erases the entire card. It is
offered on every model, for a usable card and for one that is faulty, uninitialized
or incompatible, which reports no capacity; never while the card is absent, ejected or
at work. It requires a typed confirmation, an unchanged capacity and a camera that
nobody uses: the page closes its own picture first and opens it again afterwards.
046c04 and 061a03 publish no restart, and both refused 2.2 on 2026-12-29 (046c04 with
-704040005). The older method `restart_device` was then sent once to the installed camera
of each model: both replied `["OK"]`, stopped answering about ten seconds later and
answered again after 20 to 30 seconds. Their card indexes miss 91 seconds (061a03) and
27 seconds (046c04), then recording goes on. For at least six minutes afterwards 061a03
answered its card state with -704220043 while it reported the capacity and recorded, so
a capacity without a state counts as a usable card. Restart on the other models is tested
with simulated accounts only. Acknowledgement means accepted, not complete. Check the
camera after it reconnects. Never replay on lost response.

On 2026-12-29 one installed camera accepted a format and did nothing; after a restart
the same request erased the card. The owner knows this from Xiaomi Home too. The settings
window therefore reads the card every five seconds for up to two minutes after a format and
sends nothing again (`card-format.mts`). Used space that fell below half, or a faulty card
that reports a capacity again, proves the format. The former content means that the camera
did not do it, and the window asks for a restart. A card that was almost empty before proves
neither, unless it was seen formatting; the window says so. This follow-up is tested with
simulated cards only.
Both lenses share a card. The inspected profiles offer no deletion by date
or clip. HomeHub does not emulate it with a format.

[Xiaomi C500 Dual storage](https://www.mi.com/global/support/faq/details/KA-509023/) ·
[Xiaomi C301 storage](https://www.mi.com/uk/support/faq/details/KA-217000/)

An unavailable supplementary service does not block the existing controls.

References: [HLC7](https://home.miot-spec.com/spec/isa.camera.hlc7),
[AW200](https://home.miot-spec.com/en/spec/isa.camera.hlc9a),
[SE+](https://home.miot-spec.com/en/spec/chuangmi.camera.046c04),
[C500 Pro](https://home.miot-spec.com/en/spec/chuangmi.camera.061a03),
[C301](https://home.miot-spec.com/en/spec/mxiang.camera.c301),
[C500 Dual](https://home.miot-spec.com/en/spec/mxiang.camera.c500os),
[CW300](https://home.miot-spec.com/en/spec/mxiang.camera.moc006).
