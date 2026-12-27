# Camera settings

Open a camera tile's action menu and choose Settings. The dialog reads the
camera's current values through Xiaomi and uses the same power confirmation
and verified readback as the earlier tile control. Both channels on a C500
Dual refer to one physical camera. Home Surveillance and available tracking
switches are read on demand. A write compares the value originally read,
sends one MIoT request and reads the result back. Settings are sourced from
the camera rather than copied to Supabase.

| Model | Home Surveillance read/write | Tracking read/write |
| --- | --- | --- |
| isa.camera.hlc7, isa.camera.hlc9a | service 5, property 1 | unavailable |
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
| isa.camera.hlc7, isa.camera.hlc9a | Indicator light, time watermark |
| chuangmi.camera.046c04 | Indicator light, wide dynamic range, low-light color |
| chuangmi.camera.061a03 | Indicator light, time watermark, low-light color, distortion correction |
| mxiang.camera.c301 | Indicator light, time watermark, low-light color |
| mxiang.camera.c500os | Indicator light, time watermark, low-light color, distortion correction, AI frame |
| mxiang.camera.moc006 | Indicator light, time watermark, distortion correction, AI frame |

The C500 Dual WDR property was not reported during qualification and is only
shown read-only if it becomes readable. Recording policy and notification schedules remain outside the settings dialog.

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

References: [HLC7](https://home.miot-spec.com/spec/isa.camera.hlc7),
[AW200](https://home.miot-spec.com/en/spec/isa.camera.hlc9a),
[SE+](https://home.miot-spec.com/en/spec/chuangmi.camera.046c04),
[C500 Pro](https://home.miot-spec.com/en/spec/chuangmi.camera.061a03),
[C301](https://home.miot-spec.com/en/spec/mxiang.camera.c301),
[C500 Dual](https://home.miot-spec.com/en/spec/mxiang.camera.c500os),
[CW300](https://home.miot-spec.com/en/spec/mxiang.camera.moc006).
