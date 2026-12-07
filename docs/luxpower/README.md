# LuxPower GETA changes and verification

This branch targets `dev` and uses the supplied LuxCloud 5.0.0 APK as static evidence. The available hardware for follow-up is the owner's **3.6 kW GETA**. No live inverter was accessed during development. Device power rating is not inferred from the model discriminator.

Read the [technical report](TECHNICAL-REPORT.md) and the [implemented control evidence](implemented-controls.json). The decompiled LuxCloud code and the full analysis bundle are kept outside this repository: they are the vendor's code, and this public GPL repository must not redistribute them. The `evidence` fields name the class and line in that private bundle.

## Changes

- Shared Wi-Fi/BLE polling/push decoder: SOC uses input5 low byte. BMS limits81/82 use the app model predicates and input80 bit10. Type2/three-phase type0 force /100; types6/7/8 force /10; other types follow bit10. Lithium reports or zero flags are accepted. Missing model/flags and other battery types omit these measurements; app placeholder currents are not published. Model context expires after five minutes; old measurements are not merged into partial pushes.
- Wi-Fi: `tls_policy` is `off` (default), `required`, or `auto`. TLS1.2, DHE-PSK-AES128-GCM-SHA256, identity `Client_identity`, PSK = first16 bytes of HMAC-SHA256(key `LuxPowerTek!`, exact dongle serial). Auto falls back on a **fresh socket before sending any application frame**. A failed/uncertain setting write is never replayed by fallback. This is vendor-compatible TLS: its PSK is reproducible from the dongle serial and app literal, not an independently provisioned private secret.
- BLE: `ble_write_mode` is `long-response` (default) or `chunked-no-response` (LuxCloud strategy). Chunk size respects the negotiated MTU/characteristic maximum, and WNR must be advertised. Default inter-chunk delay is300ms; optional JSON configuration `ble_chunk_delay_ms` accepts0–1000ms. This conservative delay is not a claim that the app always waits300ms: Android wakes earlier on write callbacks. No automatic mode-switch retry.
- Local protocol is selectable (5 retained by default; app uses2). Settings/Test and polling use the selected options. Existing validated long writes and 32-bit energy counters are preserved.
- Test reads holding identity/model/firmware, reporting discovery errors separately from a successful telemetry read. Monitoring and named Controls continue to use the poller's shared connection where available.
- Twelve additional named controls, listed below, require a fresh single-phase/type13 GETA identity, valid current value, typed expected value, serialization, and exact full-word readback. They live in `geta_controls`, separate from generic widget register permissions. Existing eight SOC controls remain available with their existing guards.
- Controls → **Download verification** collects sequential raw holding/input reads, model/firmware, serials, current-limit flags/divisor, decoded settings, transport diagnostics, per-range errors/timestamps and the device change log. It works with writes locked/off and sends no settings writes. Downloads are snapshots, not atomic samples or proof that labels are correct.

| New control | Holding word | Value |
|---|---:|---|
| Battery charging power limit |64 /0x0040|0–100%, step1|
| Battery discharging power limit |65 /0x0041|0–100%, step1|
| Grid charging power limit |66 /0x0042|0–100%, step1 in the traced general-family UI|
| Grid charging enable |21 /0x0015|bit7|
| Charge-first enable |21 /0x0015|bit11|
| Forced-discharge enable |21 /0x0015|bit10|
| Grid charging window1 start/end |68/69|hour low byte, minute high byte|
| Grid charging window2 start/end |70/71|hour low byte, minute high byte|
| Grid charging window3 start/end |72/73|hour low byte, minute high byte|

The model predicate is an app-family check, **not hardware certification**. Firmware can reject/limit a value. A model mismatch or invalid current format blocks new controls. Do not bypass this with expert raw writes; record the verification data for review instead. Zero/equal or overnight schedule interpretation needs checking against the actual unit; this branch does not invent disable or duration semantics. Grid/protection settings, model changes, RTC writes, firmware, provisioning and resets are outside this PR. C1 heartbeat behavior remains an investigation, not a claimed disconnect fix.

## Verify the 3.6 kW GETA

1. Record the inverter and dongle label model/serial,3.6kW rating, firmware shown in LuxCloud, battery type and local clock. Keep existing settings unchanged initially. Use Settings → Sources → LuxPower GETA with the label serials and correct network host or Bluetooth address. Leave protocol5 and the existing transport defaults first. Saving restarts polling.
2. Close LuxCloud before Epilykos connects; the dongle may allow only one client. For a temporary connection Test, stop/disable an existing poller for the same dongle first. For saved devices, use Controls verification/read buttons, which share the poller's connection.
3. With changes locked/off, download a **before** verification JSON. Check `complete`; failed reads are recorded explicitly. Confirm identity says single-phase/type13 GETA and compare every proposed new setting with LuxCloud, taking turns owning the connection. If a value/label differs, do not change that control. Do not infer applicability from a value merely falling in0–100.
4. Compare SOC, rawinput5, input80 flags, inputs81/82 and the selected divisor with the app. A zero/high SOC byte must not inflate the percentage. Current-limit comparison concerns BMS limits, not instantaneous battery current; it may be unavailable on non-lithium reports. Changes to real operating current/load are not a substitute for inspecting the flags.
5. Verify Wi-Fi and Bluetooth separately. Record `tls_policy`, protocol and selected mode. Try TLS-required only as a read test; record unsupported handshakes. Explicit auto may choose plain fallback. Compare the two BLE strategies using read-only requests first and record MTU/chunk size from a verification file. The availability of a software mode does not imply this dongle supports it.
6. After confirming meanings, unlock Controls and enable device changes. Read a single control. For a percentage above0, a one-point reduction is a useful first test; do not increase a device's charge/discharge limits simply for testing. Confirm the intended original/new values in the dialog. Check the reported readback and download **after** JSON. Independently verify LuxCloud/panel shows the new value. Record any actual charging/output effect separately under suitable operating conditions.
7. For flags, compare holding21 before/after: only the selected bit should change. For a schedule, confirm the local clock and compare both hour/minute bytes. Keep grid/charge-first/forced-discharge modes appropriate to the installation while testing schedules. Do not run an automated toggle or control sweep.
8. Restore the recorded original value only through another explicit read/change/readback, using the latest expected value. Download a **restored** JSON. A timeout or `sent_unverified` means the command may already have applied: read/check it before any retry or restore. Lock changes when finished.
9. Retain before/after/restored snapshots and a completed [verification record](verification-record.json). The files include serials and settings. Share them only where appropriate. A matched register readback establishes persistence, not the physical meaning or correctness of every function.

Optional offline persistence check (no device I/O):

```sh
node scripts/verify-luxpower-snapshots.js before.json after.json charge_power_percent 49
node scripts/verify-luxpower-snapshots.js before.json after.json ac_charge_enabled true
node scripts/verify-luxpower-snapshots.js before.json after.json ac_charge_start_time_1 10:30
```

Supply the value actually requested, not these illustrative values. The tool checks identity/serial consistency, valid formats, expected raw word and preservation of unrelated bits. Other holding changes are reported for review; dynamic input readings are not expected to match. It does not certify hardware semantics.

## Developer validation

Run `npm test`. Focused checks: `node test/luxpower-analysis.test.js`, `node test/luxpower-tls.test.js`, `node test/luxpower-controls.test.js`, `node test/luxpower-ble-write.test.js`, `node test/luxpower-ble.test.js`, `node test/device-controls.test.js`, and `node test/phocos-controls-ui.test.js`. The TLS tests use a real local PSK server; BLE writes and inverter operations use fake clients/devices. See `validation.json` for the final result. Hardware results are intentionally unfilled until the owner's test.

## 24 V GETA 3.6 kW profile

`profiles/dongles/luxpower-geta-3k6-24v.json` ("LuxPowerTek GETA 3.6kW 24V") is the same dongle family (Wi-Fi / Bluetooth, `luxpower-tcp`, explicit mapping) cut down to what the 24 V unit (GETA-LB-EU 3.6K/24V: one MPPT, single phase, 230 V) has, from the LuxPowerTek Modbus RTU register table and the 24 V register polling configuration:

- 114 entities instead of 225. Left out: PV2 to PV6, the S and T phases, split-phase (L1N/L2N), AFCI and the grid auto-test, smart load and the AC couple limits (the AC coupling on/off control is added below), meter offsets and the lead-acid temperature guards.
- Input and holding registers are read in five 40-register blocks (0-39 to 160-199) that never cross a boundary; the general profile also reads 200-279.
- Same twelve named controls and the SOC settings the 24 V documents list (stop-discharge SOC on grid and off grid, grid and generator charge start/stop SOC). Two the documents do not list (charge-first stop SOC, stop-charge SOC) are not offered.
- Temperatures are signed.
- Voltages are 0.1 V (240 = 24.0 V). Read the battery settings (charge voltage 99, cut-off 100, float 144, grid-charge 158 to 169) on the unit before writing any of them.
- Battery SOH shares input register 5 with SOC (high byte); a source maps one metric to a register, so only SOC is offered.

The documents also describe the RS-485 frame (the 10-character serial number inside every request). That wired transport is not implemented: this profile is for the dongle.

The older profile, `luxpower-geta`, is now named **LuxPowerTek Generic Hybrid**: it is the one for the other LuxPowerTek models, with PV2 to PV6, the S and T phases, split-phase, smart load and AC couple. Its id is unchanged, so saved sources keep working.

## Parity with the Home Assistant integration

The generic profile now also reads what [ant0nkr/luxpower-ha-integration](https://github.com/ant0nkr/luxpower-ha-integration) (`lxp_modbus`) reads, with the addresses, scales and signs from its source and the LuxPower protocol document it transcribes:

- Input: AFCI currents, flag and arc values (140-152).
- Holding: grid connection and protection settings, Q(V)/P(V) curves, derating, power percentages (charge-first, forced discharge, export, the 0.1 % variants 138-143), grid-charge SOC limit and current, battery alarm and transfer thresholds, SOC calibration, peak shaving, generator rating, function enables 4 and 5, quick charge time and more: 111 registers, all read-only metrics.
- `ct_power_offset` (119) is signed and `charge_first_soc_limit` (75) is the low byte of its register, as in the integration.

New named controls use the same write path as the GETA ones (identity read, current value in range, expected value, other bits kept, full-word readback), and carry a `family`:

- `geta` (the default, the twelve LuxCloud controls): single-phase/type 13 GETA identity only.
- `luxpower` (the 51 added to the generic profile): any LuxPower identity, because the protocol document and the integration don't split these settings by model. `evidence` names the protocol register.

| Added control | Holding word | Value |
|---|---:|---|
| Grid charging SOC limit | 67 | 0-100 % |
| Charge-first power, forced discharging power, export power limit | 74, 82, 103 | 0-100 % |
| Forced discharging stops at | 83 low byte | 0-100 % |
| Max charging, discharging and grid charging current | 101, 102, 168 | 0-140 A |
| Export to grid | 21 bit 15 | on/off |
| Fast zero export, charge last, buzzer, green mode, eco mode | 110 bits 1, 4, 7, 14, 15 | on/off |
| Take load together | 110 bit 10 | on/off |
| AC coupling | 179 bit 11 | on/off |
| AC couple start and end SOC | 220, 221 | 0-100 % |
| AC couple start and end voltage | 222, 223 (0.1 V) | 40-59.5 V, 42-80 V |
| Grid peak shaving | 179 bit 7 | on/off |
| Peak shaving: grid supplies at most | 206 (0.1 kW) | 0-25.5 kW |
| Peak shaving stops at | 207 | 0-100 % |
| Peak shaving windows 1 and 2 | 209-212 | HH:MM |
| Grid charging rule | 120 bits 1-3 | off, time windows, battery voltage, battery level, or either with time windows |
| Discharge stop rule, on-grid discharge stop rule, generator charging rule | 120 bits 4-5, 6, 7 | battery voltage, battery level (or both) |
| Output priority, AC input mode | 145, 146 | battery/solar/grid first; appliance/UPS/generator |
| Charge-first, forced-discharge and AC-first windows 1-3 | 76-81, 84-89, 152-157 | HH:MM |

The 24 V GETA profile gets the thirteen of these whose registers its own register table lists (67, 101, 102, 168, 21 bit 15, 110 bits 7/10/14/15, 120 bits 1-5, 145, 146), plus AC coupling (179 bit 11), with the GETA identity check. None of them has been tried on hardware.

AC coupling turns the generator port into an input for a grid-tied solar inverter wired to it. Turning it on or off changes what that port does, so change it only if you know what is connected there. It and grid peak shaving (bit 7, generic profile only) are the only bits of function enable 4 (179) that can be changed: the others hold CT direction, rapid shutdown, arc detection and grid-code switches, and no control writes the whole register. The integration allows an AC couple end SOC up to 255; this profile stops at 100. The 24 V GETA profile has the AC coupling on/off control and its reading, though its register table does not name bit 11: a verification download from a 3.6 kW 24 V unit read 179 as 0x8800, with bit 11 (and bit 15, on-grid always on) set. It has no AC couple limits: it does not read 220-223, and the integration's voltage ranges are for 48 V batteries.

Grid peak shaving (generic profile only) uses the battery to cover the load above a set power, so the grid supplies no more than that, until the battery falls to the stop level, within the two windows. Register 206 holds the power: the integration's register list says W, but its own setting for it, and the peak shaving schedule (668 on), use 0.1 kW (0-25.5 kW), so this profile does too. Read the current value before changing it: one that looks a thousand times off means the unit is not what the setting assumes. The 24 V GETA profile has none of it: the GETA app does not offer peak shaving. The voltage-based stop levels (208, 219) and the second power register (232, still unresolved) are not offered.

### Function enable bits

Function enables 3 (110) and 4 (179) are also shown one bit at a time, as on/off readings named `<setting>_flag` (1 = on), with the bit names from the integration. In the generic profile: 110 bits 0-4, 7, 10, 11, 14 and 15 (PV grid off, fast zero export, micro-grid, shared battery, charge last, buzzer, take load together, on-grid working mode, green mode, eco mode) and 179 bits 0, 1, 3, 4 and 6-15 (AC and PV CT direction, battery wake-up / PV sell first, volt-watt, active power command, grid and generator peak shaving, charge and discharge control by voltage, AC coupling, PV arc detection, generator port as smart load, rapid shutdown disabled, on-grid always on). The multi-bit fields (110 bits 5-6, 8-9, 12-13) and the alarm-clear and trip-time-unit bits (179 bits 2, 5) are not shown as flags. The 24 V GETA profile shows the bits its register table names, 110 bits 7, 10, 11, 14, 15 and 179 bits 9, 10, plus 179 bit 11 (AC coupling). These are read-only; the raw words stay as they were.

Not added: SOH and other second values in an already-mapped register (a source maps one metric to a register), the per-battery block at input 5000+, registers the integration flags as unresolved or contradicts itself on (136, 183, 232, 252, 260, 261; 206 is settled above), the LCD password, the 7-day schedules (500-723, multi-register writes only), and controls for grid protection, identity, resets/standby, backup output, EPS voltage/frequency and battery voltage thresholds (the integration's voltage ranges are for 48 V and rescaled by a user-chosen class).
