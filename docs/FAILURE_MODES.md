# AgriEdge Failure Modes & Safety Mitigations

This document analyzes **11 critical failure modes** across hardware, firmware, networking, backend persistence, and operator control, aligned with AgriEdge's **three-layer defense strategy**:

1. **Hardware Fail-Safe Layer** — Relay forced `OFF` at boot, normally-closed (NC) physical E-stop wired to ground (breaks safe on wire cut), and tank water-level dry-run interlock (`GPIO 35`).
2. **Firmware Safety Layer** — Deterministic non-blocking state machine (`IDLE`, `WATERING`, `COOLDOWN`, `FAULT_LOCKOUT`, `EMERGENCY_STOP`), local `millis()` max-duration and cooldown timers, 3-sample moisture debounce, sensor validation/`>10s` lockout, bounded MQTT callback (`512` bytes), and `esp_task_wdt` task watchdog.
3. **Backend Observability & Audit Layer** — SQLite `WAL` mode with `busy_timeout=5000`, `>10s` telemetry watchdog (marks device `OFFLINE`, forces state pump `OFF`, closes open watering event), defensive REST validation, Pino structured JSON logging with `requestId`, `/health` vs `/ready` probes, centralized error handling, process crash guards, and Docker `restart: unless-stopped`.

---

## Summary Matrix

| # | Failure Mode | Primary Layer | Detection Method | Fail-Safe Mitigation | Recovery |
|---|--------------|---------------|------------------|----------------------|----------|
| 1 | **Soil sensor disconnect** | Firmware | ADC rail-check (`<=10` or `>=4085`), `NaN`/out-of-range (`0–100%`), `>10s` without valid reading | Reject invalid samples, reset debounce counter, force pump `OFF`, enter `FAULT_LOCKOUT` (`sensor_fault`) | Reconnect probe; verify valid reading; issue explicit `reset` |
| 2 | **Soil sensor stuck / frozen** | Firmware | Track consecutive identical raw ADC values (`identicalSoilCnt >= 15` ≈ 30s during watering) | Warn over Serial; `max_duration` (`60s` default) hard-stops pump and enters `COOLDOWN` so flooding is bounded | Replace/clean probe; consider capacitive sensor + rate-of-change check |
| 3 | **Pump dry-run (empty tank)** | Hardware + Firmware | Water-level sensor (`GPIO 35`) reads below `MIN_WATER_LEVEL_PCT` (`10%`) | Block start in `IDLE` and stop immediately in `WATERING`; force pump `OFF`, enter `FAULT_LOCKOUT` (`pump_fault`); backend also rejects start | Refill reservoir; verify level `>= 10%`; issue explicit `reset` |
| 4 | **Relay stuck ON (welded contacts)** | Hardware (residual risk) | Firmware `relay_state=0` while moisture keeps climbing above `threshold_high` / tank level drops during `IDLE`/`COOLDOWN` | Software cannot un-weld contacts; mitigate physically with external thermal cutoff/float switch in series with pump supply + NC E-stop contactor | Hit physical NC E-stop disconnecting pump power rail; replace relay with appropriately rated SSR/contactor |
| 5 | **MCU crash / brownout / hang** | Hardware + Firmware | `esp_task_wdt` (`15s` timeout) triggers panic reset on loop stall; ESP32 hardware brownout detector resets chip | On boot, `setup()` forces `PUMP_RELAY_PIN` `OFF` **first** before Wi-Fi/LCD init and starts in `IDLE`; backend watchdog marks device `OFFLINE` after `>10s` | Automatic safe restart; inspect power supply stability and `free_heap` telemetry |
| 6 | **Wi-Fi drop / intermittent link** | Firmware + Backend | `WiFi.status() != WL_CONNECTED` (edge) and `>10s` telemetry gap (backend watchdog) | Non-blocking reconnect loop (`10s` interval). Edge continues autonomous control, **still enforcing `max_duration`, `cooldown`, dry-run, and E-stop locally**; backend marks `OFFLINE` and closes open event with `offline_watchdog` | Automatic reconnect when AP returns; dashboard resumes live updates |
| 7 | **MQTT broker down** | Firmware + Backend | `!mqtt.connected()` (edge & backend), `GET /ready` returns HTTP `503` (`mqtt: "disconnected"`) | Edge runs safely offline enforcing all interlocks; backend rejects control endpoints with `503 MQTT_UNAVAILABLE` (except E-stop trigger, which still latches locally in DB); Mosquitto runs with `restart: unless-stopped` | Broker restarts; clients auto-reconnect and resubscribe to `greenhouse/data` & `greenhouse/control` |
| 8 | **Backend crash / DB lock** | Backend + Docker | `GET /health` liveness probe fails; `unhandledRejection`/`uncaughtException` logs fatal JSON and calls `process.exit(1)` | SQLite `WAL` + `busy_timeout=5000` minimizes lock contention; Docker restarts container automatically (`unless-stopped`); **ESP32 remains safe and autonomous** without backend | Container restarts cleanly and re-ingests MQTT telemetry; inspect Pino JSON logs by `requestId`/`event` |
| 9 | **User manual runaway** | Firmware + Backend + UI | Operator switches to `manual` and starts pump, or leaves UI open / spams REST requests | UI disables `Start` during cooldown/E-stop/lockout/offline/auto mode; backend rejects invalid starts with `409`; **firmware enforces `max_duration` (`60s`), dry-run interlock, and mandatory `cooldown` (`120s`) even in manual mode** | Pump stops automatically at `max_duration`, records `stop_reason = max_duration`, enters `COOLDOWN` |
| 10 | **E-stop wire break (or button press)** | Hardware + Firmware | `ESTOP_PIN` (`GPIO 27`) configured with `INPUT_PULLUP` and **Normally-Closed (NC)** switch to GND + `50ms` debounce; wire cut opens circuit → pull-up drives `HIGH` | Immediate latch into `EMERGENCY_STOP`, pump forced `OFF`, all auto/manual starts blocked until physical circuit is restored AND explicit `reset` is sent | Repair wire/release mushroom button; confirm safe site; issue explicit `reset` |
| 11 | **Malformed / oversized MQTT payload** | Firmware + Backend | `length > 511` bytes or `deserializeJson()` error (edge); `JSON.parse()` exception (backend) | Edge drops oversized/invalid payloads before parsing using bounded stack buffers (`mqtt.setBufferSize(512)` + explicit null termination); backend logs `telemetry_parse_error` without crashing | Investigate publisher topic ACLs/credentials; enable MQTT auth + TLS in production |

---

## Detailed Engineering Notes

### Why Normally-Closed (NC) E-Stop Wiring Matters
A Normally-Open (NO) E-stop fails **dangerously** if a wire vibrates loose or is severed — pressing the button does nothing. By wiring an **NC** switch between `GPIO 27` and `GND` with `INPUT_PULLUP`:
- **Healthy closed loop** pulls the pin `LOW`.
- **Pressing the button OR cutting either wire** opens the loop, the pull-up brings the pin `HIGH`, and the debounced check immediately latches `EMERGENCY_STOP`.
- `attemptReset()` refuses to clear `EMERGENCY_STOP` while `estopStableRaw` remains tripped, preventing remote override of a physical fault.

### Residual Physical Risks & Production Recommendations
- **Welded relay contacts**: No firmware can open a mechanically welded relay. For AC/high-inrush pumps, place a physical **contactor / safety relay** in series with the E-stop circuit and add a current-sense or flow sensor to detect unintended flow.
- **External hardware pull-down on relay pin**: Add a physical `10 kΩ` pull-down resistor on `PUMP_RELAY_PIN` (`GPIO 26`) so the pump cannot chatter during the brief high-impedance window before `setup()` configures the pin as `OUTPUT`.
- **Broker authentication & TLS**: Replace anonymous plaintext MQTT (`1883`/`9001`) with `mqtts://`/`wss://`, per-device credentials or client certificates, and API authentication before Internet/field exposure.
