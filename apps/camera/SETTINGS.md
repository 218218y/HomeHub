# Camera settings

Open a camera tile's action menu and choose Settings. The dialog reads the
camera's current values through Xiaomi. Models with a qualified power control
use the same confirmation and readback as before. AW200 exposes its settings
and storage report without a power switch, with editing disabled pending
qualification of that route. Both channels on a C500
Dual refer to one physical camera. Home Surveillance and available tracking
switches are read on demand. A write compares the value originally read,
sends one MIoT request and reads the result back. Settings are sourced from
the camera rather than copied to Supabase.

| Model | Home Surveillance read/write | Tracking read/write |
| --- | --- | --- |
| isa.camera.hlc7 | service 5, property 1 | unavailable |
| isa.camera.hlc9a (AW200) | 5.1 read-only | unavailable |
| chuangmi.camera.046c04 | 5.1 | motion 2.8 |
| chuangmi.camera.061a03 | 5.1 | human 2.11 |
| mxiang.camera.c301 | 5.1 | motion 2.8 |
| mxiang.camera.c500os | 5.1 | human 2.9, motion 2.8 read-only |
| mxiang.camera.moc006 | 5.1 | human 2.9 |

These property changes were checked on the installed models and restored to
the original values. C500 Dual firmware reported motion tracking 2.8 but did
not confirm a change to it. The additional controls were individually changed,
read back and restored on the owner's installed models:

| Model | Additional verified read/write settings |
| --- | --- |
| isa.camera.hlc7 | Indicator light, time watermark |
| isa.camera.hlc9a | Indicator light, time watermark (read-only in HomeHub) |
| chuangmi.camera.046c04 | Indicator light, wide dynamic range, low-light color |
| chuangmi.camera.061a03 | Indicator light, time watermark, low-light color, distortion correction |
| mxiang.camera.c301 | Indicator light, time watermark, low-light color |
| mxiang.camera.c500os | Indicator light, time watermark, low-light color, distortion correction, AI frame |
| mxiang.camera.moc006 | Indicator light, time watermark, distortion correction, AI frame |

The C500 Dual WDR property was not reported during qualification and is only
shown read-only if it becomes readable.

### Detection controls

The MIoT home surveillance service exposes the interval in minutes (5.2)
and sensitivity (5.3) independently of the surveillance switch. Read each
property before editing it. Some firmware uses just two levels:

| Camera | Low | Medium | High |
| --- | --- | --- | --- |
| HLC7 / HLC9A | 1 | 2 | 3 |
| 046c04 | 0 | — | 1 |
| 061a03 | 0 | — | 2 |
| C301, C500 Dual, MOC006 | 0 | 1 | 2 |

Only offer choices for a recognized current value. A change uses the
current camera value as a precondition and requires readback. The alert
interval controls notifications, independently of recording length.

A sensitivity change and an interval change (10 to 5 minutes) were
read back and restored separately on a camera of each listed model.
The interval range is 1–30 minutes in the MIoT profiles. The camera's
readback is authoritative if firmware rejects or normalizes a choice.

### Speaker volume

C500 Pro (061a03), C301 and C500 Dual report speaker volume at 6.1.
The control accepts 0–100%, compares the previously read value and sends
one write only after Save. On four cameras a five-point decrease was
verified and reversed with readback. This is the camera speaker setting,
independent of the HomeHub playback volume.

### Additional device controls

The following properties were changed once and restored on the installed
cameras. Each write and restore was confirmed by a separate Xiaomi read:

| Camera | Verified controls |
| --- | --- |
| C500 Pro | Loud sound, baby cry and pet detection (8.11, 8.10, 8.12); speaker mute (6.2) |
| C301 | People and motion detection (8.6, 8.7); speaker mute (6.2) |
| C500 Dual | People, motion, pet and baby cry detection (8.6, 8.7, 8.3, 8.8); speaker mute (6.2); HDR switch (2.13) |
| CW300 | People and motion detection (8.22, 8.23); 50/60 Hz anti-flicker (2.18) |

The Dual's HDR switch is separate from its unqualified WDR property (2.6).
C500 Pro retains its three HDR choices. These detection settings control the
camera's detectors. Tracking and physical movement are separate.

### Recording and monitoring report

Card capacity and free space come from a single reply (properties 2 and 3 of the
card service). Keep the raw counts. Present approximate binary sizes and two
decimals of percentage, including small positive values. Unknown capacity is
distinct from zero free space. No automatic reformat is triggered by a low reading.

The recording policy and card switch are independent. C301, CW300, C500 Dual
and C500 Pro define 0/1/2 as off/motion/continuous. C301 and C500 Pro
accepted reversible policy writes. Other profiles with ambiguous mappings
stay read-only for policy. The C301 local-storage switch (2.12) was verified
against the actual recording index by disabling and restoring it on one camera.
Its clips resumed even with policy 0. Do not infer active recording solely from
a policy readback. The switch is also declared on C500 Dual and CW300.
SE+ exposes a distinct 2.9 switch, shown as a report only.

Only named operations are accepted. A current settings response offers a
short-lived, single-use confirmation bound to the target. Before a change,
the worker checks the model, service, state and capacity again. A policy or
switch write requires a matching previous value and verified readback.
Restart (2.2 on C301/C500 Dual/CW300, 6.1 on HLC7) is distinct from PTZ
calibration. Card format (3.1 or 4.1) erases the entire card. Require a
recognized card status, capacity comparison, typed confirmation and an idle
viewer. Mappings are based on the profiles below. Format and restart are
tested with simulated accounts only. Acknowledgement means accepted, not
complete. Check the camera after it reconnects. Never replay on lost response.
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
