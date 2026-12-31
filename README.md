# AgriEdge: Intelligent Closed-Loop Irrigation Control System

AgriEdge evolves an ESP32 greenhouse monitor into a **deterministic, fail-safe, closed-loop irrigation controller** with edge-level safety interlocks, a resilient Node.js/SQLite backend watchdog, structured observability, watering audit history, and a live React operator console.

## Three-Layer Defense Summary

| Layer | Mechanisms |
|-------|------------|
| **1. Hardware Fail-Safe** | Pump relay forced `OFF` at power-on/boot, normally-closed (NC) debounced physical E-stop (wire-break trips safe), tank water-level dry-run interlock (`GPIO 35`). |
| **2. Firmware Interlocks** | Deterministic non-blocking state machine, 3-sample moisture debounce, NaN/out-of-range & rail-fault rejection, `>10s` sensor timeout lockout, local `millis()` max watering duration & cooldown (works offline), `esp_task_wdt` watchdog, bounded `512`-byte MQTT callback. |
| **3. Backend Reliability & Audit** | SQLite `WAL` + `busy_timeout=5000`, `>10s` telemetry watchdog (marks device `OFFLINE` and closes open watering events), defensive REST guards, Pino JSON structured logs with `requestId`, `/health` vs `/ready` probes, centralized error handling, process-level crash guards, Docker healthcheck + auto-restart. |

## Architecture

```text
+--------------------------------------------------+
|         ESP32 Edge Controller (v2)               |
|  - Soil moisture ADC (GPIO 34, 3-sample debounce)|
|  - Water tank level interlock (GPIO 35)          |
|  - DHT22 ambient telemetry (GPIO 4)              |
|  - Pump relay (GPIO 26, forced OFF on boot)      |
|  - NC physical E-stop (GPIO 27, debounced)       |
|  - 16x2 I2C LCD, LEDs, buzzer, esp_task_wdt      |
+------------------------+-------------------------+
                         | MQTT (TCP 1883, buf=512B)
                         | pub: greenhouse/data
                         | sub: greenhouse/control
                         v
+--------------------------------------------------+
|             MQTT Broker (Mosquitto)              |
|   - Native MQTT: :1883  |  WebSocket: :9001      |
+------------+-------------------------+-----------+
             |                         |
             | MQTT (:1883)            | WS (:9001)
             v                         v
+------------------------+  +----------------------+
|  Backend (Express 5)   |  |  Dashboard (React 19)|
|  - SQLite (WAL mode)   |  |  - Live Recharts UI  |
|  - >10s Watchdog       |  |  - Safe controls     |
|  - Defensive REST API  |  |  - Watering history  |
|  - Pino JSON logging   |  |  - Error boundary    |
|  - /health & /ready    |  |  - Offline-resilient |
+------------------------+  +----------------------+
```

## Deterministic State Machine (`firmware/sketch_may17a.ino`)

| State | Pump Relay | Description & Exit Conditions |
|-------|------------|-------------------------------|
| `IDLE` | `OFF` | Safe resting state. In `auto`, enters `WATERING` after **3 consecutive valid readings** `< threshold_low` (default `35%`). In `manual`, accepts remote start when interlocks pass. |
| `WATERING` | `ON` | Active irrigation. Stops to `COOLDOWN` when `moisture >= threshold_high` (`55%`, auto mode), `max_duration` (`60s`, enforced locally via `millis()`), or manual stop. Enters `FAULT_LOCKOUT` on dry-run (`water_level < 10%`) or `>10s` sensor timeout. |
| `COOLDOWN` | `OFF` | Mandatory rest period (default `120s`) preventing pump short-cycling and allowing water percolation. Blocks both auto and manual starts until expiry, then returns to `IDLE`. |
| `FAULT_LOCKOUT` | `OFF` | Safety lockout triggered by invalid/missing soil readings (`>10s`) or low water level (`pump_fault`). Requires explicit `reset` command once hardware checks pass. |
| `EMERGENCY_STOP` | `OFF` | Highest-priority latched state from physical NC E-stop or remote `estop` command. Overrides all modes/commands and requires explicit `reset` (blocked if button remains active). |

## Demo

[![AgriEdge ESP32 hardware demo preview](./media/demo-preview.gif)](./media/demo.mp4)

[Watch full 720p demo video (`media/demo.mp4`, 6.5 MB)](./media/demo.mp4)

## Repository Structure

```text
AgriEdge/
├── firmware/                  # ESP32 non-blocking state machine & safety interlocks
│   └── sketch_may17a.ino
├── backend/                   # Express 5 API, MQTT consumer, watchdog, SQLite WAL, Pino
│   ├── db.js
│   ├── logger.js
│   ├── server.js
│   ├── Dockerfile
│   ├── package.json
│   └── tests/api.test.js      # Automated node:test suite
├── dashboard/                 # React 19 + Vite closed-loop operator console
│   ├── Dockerfile
│   ├── package.json
│   └── src/
│       ├── App.jsx            # Error boundary wrapper
│       └── components/GreenhouseDashboard.jsx
├── mosquitto/
│   └── mosquitto.conf         # TCP 1883 + WebSocket 9001 broker config
├── docs/
│   ├── FAILURE_MODES.md       # 11 documented failure modes & mitigations
│   ├── ARCHITECTURE.md
│   ├── INSTALL.md
│   ├── CONTRIBUTING.md
│   ├── technical-report.pdf
│   └── project-presentation.pptx
├── docker-compose.yml         # Mosquitto + Backend (healthcheck) + Dashboard
├── .env.example
└── media/
```

## REST API (`backend/server.js`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/health` | **Liveness probe** — lightweight process uptime only (no DB/MQTT check). |
| `GET` | `/ready` | **Readiness probe** — checks SQLite `SELECT 1` and MQTT connection (`200` / `503`). |
| `GET` | `/api/status` | Live `system_state`, `online`, `sensor_stale`, `cooldown_remaining`, `mqtt_connected`. |
| `GET` | `/api/history/watering?limit=50` | Watering audit trail (`start_time`, `end_time`, `trigger_type`, `stop_reason`, `duration_seconds`). |
| `GET` | `/api/history?limit=100&offset=0` | Recent `sensor_readings` rows (newest first). |
| `GET` | `/api/stats` | 24-hour sensor and watering duration summary. |
| `POST` | `/api/control/mode` | Switch `{ "mode": "auto" \| "manual" }` (rejects `409` if offline or E-stop latched). |
| `POST` | `/api/control/pump` | Manual `{ "action": "start" \| "stop" }` (rejects `409` if offline, cooldown, E-stop, fault, auto mode, or low tank). |
| `POST` | `/api/control/estop` | `{ "action": "trigger" \| "reset" }` (trigger persists latch immediately even if broker is down). |
| `POST` | `/api/config` | Update `threshold_low`, `threshold_high`, `max_duration`, `cooldown_duration` with validation. |

## Quick Start

### Option 1: Docker Compose (Recommended)
```bash
cp .env.example .env
docker compose up --build -d
```
- Dashboard: `http://localhost:5173`
- Backend API: `http://localhost:3001/health` and `http://localhost:3001/ready`
- Mosquitto: `mqtt://localhost:1883` / `ws://localhost:9001`

### Option 2: Local Development
```bash
# Backend
cd backend
npm install
npm test
npm start

# Dashboard (separate terminal)
cd dashboard
npm install
npm run lint
npm run dev
```

## Documentation

- [Failure Modes & Mitigations (`docs/FAILURE_MODES.md`)](./docs/FAILURE_MODES.md)
- [Architecture Overview (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)
- [Installation Guide (`docs/INSTALL.md`)](./docs/INSTALL.md)

## License

[ISC](./LICENSE)
