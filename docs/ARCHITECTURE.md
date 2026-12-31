# Architecture & System Design (v2 — Intelligent Closed-Loop Irrigation)

AgriEdge v2 upgrades the original reactive greenhouse monitor into a **deterministic, fail-safe, closed-loop irrigation control system**. See [README.md](../README.md) for the state machine transition table and [FAILURE_MODES.md](./FAILURE_MODES.md) for all 11 documented failure modes and mitigations.

## System Topology

```text
+--------------------------------------------------+
|         ESP32 Edge Controller                    |
|  - Soil moisture (GPIO 34, ADC1)                 |
|  - Water tank level (GPIO 35, ADC1)              |
|  - DHT22 temp/humidity (GPIO 4)                  |
|  - Pump relay (GPIO 26, OFF at boot)             |
|  - NC E-stop (GPIO 27, INPUT_PULLUP, debounced)  |
|  - 16x2 I2C LCD (GPIO 21/22), LEDs, Buzzer       |
|  - esp_task_wdt watchdog (15s)                   |
+------------------------+-------------------------+
                         | MQTT TCP :1883 (512B buffer)
                         | pub: greenhouse/data
                         | sub: greenhouse/control
                         v
+--------------------------------------------------+
|           Mosquitto MQTT Broker                  |
|   TCP :1883  |  WebSocket :9001                  |
+------------+-------------------------+-----------+
             |                         |
             v                         v
+------------------------+  +----------------------+
| Backend (Node 22)      |  | Dashboard (React 19) |
| - Express 5 + Pino     |  | - Live Recharts      |
| - SQLite WAL + 5s busy |  | - Control console    |
| - >10s offline watchdog|  | - Watering history   |
| - /health & /ready     |  | - Error boundary     |
+------------------------+  +----------------------+
```

## Three-Layer Defense Architecture

1. **Hardware Fail-Safe**: Relay forced `OFF` on boot, NC E-stop (wire-break safe), water-level dry-run interlock.
2. **Firmware Interlocks**: Non-blocking deterministic state machine (`IDLE`, `WATERING`, `COOLDOWN`, `FAULT_LOCKOUT`, `EMERGENCY_STOP`), 3-sample moisture debounce, `>10s` sensor timeout lockout, local `millis()` max-duration and cooldown enforcement (survives Wi-Fi/MQTT/backend loss), `esp_task_wdt`, bounded `mqttCallback`.
3. **Backend Reliability & Audit**: SQLite `WAL` + `busy_timeout=5000`, `sensor_readings` + `watering_events` + `system_state` tables, `>10s` telemetry watchdog closing open events with `offline_watchdog`, defensive REST validation (`409 Conflict` / `400 Bad Request` / `503 Service Unavailable`), structured Pino JSON logging (`deviceId`, `event`, `requestId`), `/health` (liveness) vs `/ready` (readiness), centralized error handler, fail-fast `unhandledRejection`/`uncaughtException` guards, Docker healthcheck + `restart: unless-stopped`.

## Database Schema (`backend/db.js`)

- `sensor_readings`: Time-series telemetry (`device_id`, `timestamp`, `moisture`, `temperature`, `humidity`, `water_level`, `state`, `mode`, `relay_state`, `sensor_valid`, `wifi_rssi`, `uptime`, `free_heap`).
- `watering_events`: Audit trail of every pump run (`id`, `device_id`, `start_time`, `end_time`, `trigger_type`, `stop_reason`, `duration_seconds`).
- `system_state`: Canonical latest device snapshot, online flag, latch status, config cache, and active event reference.

## Security & Production Hardening Notes

- Configure broker URLs and API URLs exclusively via environment variables (see `.env.example`).
- For production deployments, replace anonymous plaintext MQTT (`1883`/`9001`) with TLS (`mqtts://`/`wss://`), broker authentication/ACLs, and API authentication.
- Add a physical `10 kΩ` pull-down resistor on `GPIO 26` and a series contactor on the pump power rail to cover welded-relay residual risk.
