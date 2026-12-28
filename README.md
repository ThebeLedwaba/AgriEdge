# AgriEdge: Smart Greenhouse Monitor

ESP32 firmware reads temperature and humidity from a DHT22 sensor and publishes over MQTT to a Mosquitto broker, feeding a Node.js/SQLite backend API and a live React dashboard with historical analytics and hardware control panels.

## Architecture

```text
+-----------------------------------+
|         ESP32 + DHT22 Node        |
|  - DHT22 read every 2s            |
|  - 10-sample rolling average      |
|  - 16x2 I2C LCD, LEDs, buzzer     |
|  - Button toggles average view    |
+-----------------+-----------------+
                  | MQTT (TCP 1883)
                  | pub: greenhouse/data
                  | sub: greenhouse/control
                  v
+-----------------------------------+
|       MQTT Broker (Mosquitto)     |
|  - Native MQTT: port 1883         |
|  - WebSocket:   port 9001         |
+--------+-----------------+--------+
         |                 |
         | WS (9001)       | WS (9001)
         v                 v
+-----------------+ +--------------------+
|     Backend     | |     Dashboard      |
| Node.js/Express | |   React 19 + Vite  |
|  better-sqlite3 | |  Recharts + mqtt.js|
|  REST API :3001 | |   Live UI :5173    |
+-----------------+ +--------------------+
```

## Demo

Watch the system demo video at [./media/demo.mp4](./media/demo.mp4) (or raw on GitHub once pushed: `https://github.com/ThebeLedwaba/AgriEdge/raw/master/media/demo.mp4`).

## Repository Structure

```text
AgriEdge/
├── firmware/                  # ESP32 Arduino firmware (DHT22, LCD, MQTT, local alerts)
│   └── sketch_may17a.ino
├── backend/                   # Express.js MQTT ingester, SQLite store, REST & analytics API
│   ├── server.js
│   └── package.json
├── dashboard/                 # React 19 + Vite real-time monitoring dashboard
│   ├── src/components/
│   │   └── GreenhouseDashboard.jsx
│   └── package.json
├── docs/                      # Architecture, installation, contributing, report, slides
│   ├── ARCHITECTURE.md
│   ├── INSTALL.md
│   ├── CONTRIBUTING.md
│   ├── technical-report.pdf
│   └── project-presentation.pptx
└── media/                     # Recorded hardware/dashboard demo
    └── demo.mp4
```

Quick links: [./firmware](./firmware) · [./backend](./backend) · [./dashboard](./dashboard) · [./docs](./docs) · [./media](./media)

## Quick Start

Follow the step-by-step setup instructions in [./docs/INSTALL.md](./docs/INSTALL.md).

> **Note:** `docs/INSTALL.md` and `docs/ARCHITECTURE.md` currently reference the previous directory names (`Final code c++/`, `greenhouse-backend/`, `greenhouse-dashboard/`). Map them to `./firmware`, `./backend`, and `./dashboard`.

### Backend API Endpoints (`backend/server.js`)

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/history?limit=100&offset=0` | Recent readings (newest first) |
| `GET` | `/api/history/range?start=...&end=...` | Readings between timestamps |
| `GET` | `/api/stats` | 24-hour min/max/avg summary |
| `GET` | `/api/health` | Server uptime and row count |
| `GET` | `/api/visualization/hourly` | Hourly aggregates (last 24h) |
| `GET` | `/api/visualization/daily` | Daily summary (last 30d) |
| `GET` | `/api/visualization/alert-distribution` | Alert vs. normal ratio (last 7d) |
| `GET` | `/api/visualization/temp-distribution` | Rounded temperature histogram (last 24h) |
| `GET` | `/api/visualization/threshold-breach` | Readings breaching thresholds (last 24h) |
| `GET` | `/api/visualization/current` | Latest stored reading |
| `DELETE` | `/api/history/cleanup?days=30` | Delete readings older than `days` |

## Key Design & Verification Notes

- **Sensor averaging (`firmware/sketch_may17a.ino`)**: Samples the DHT22 every 2 seconds (guarding against `NaN` reads), displays live values by default, and computes a rolling average across 10 valid readings (`tempSum` / `humSum`) toggled via the hardware button on `BUTTON_PIN` (`GPIO 18`). Before the first 10 samples complete (`avgReady == false`), the current valid reading is used as the initial average.
- **State separation (`dashboard/src/components/GreenhouseDashboard.jsx`)**: Separates incoming device telemetry (`liveThrTemp`, `liveThrHum`) from local form input (`draftThrTemp`, `draftThrHum`) so 2-second MQTT updates never overwrite a user typing new threshold values.
- **Fault isolation**: If WiFi or MQTT is unavailable, the ESP32 falls back to offline operation—continuing DHT22 polling, local threshold alerts on LEDs/buzzer, and 16x2 I2C LCD output. The dashboard handles MQTT disconnects and backend fetch failures independently (`status` badge vs. `dbConnected` indicator). SQLite runs in WAL mode (`PRAGMA journal_mode = WAL`) for resilient local persistence.

## Production Hardening Roadmap

- **Full `mqttCallback` command dispatch**: `firmware/sketch_may17a.ino` now defines a bounded, null-terminated `mqttCallback` that safely logs and parses incoming JSON on `greenhouse/control`, avoiding the previous linker error. Next step: wire up `buzzer`, `buzzer_auto`, `led`, `led_auto`, `threshold_temp`, `threshold_hum`, and `lcd_message` handlers and include `thr_temp`, `thr_hum`, `wifi_rssi`, `uptime`, and `free_heap` in published telemetry.
- **TLS & authentication**: Replace unencrypted `mqtt://` (`1883`) and `ws://` (`9001`) connections with TLS (`mqtts://` / `wss://`), broker username/password or client certificates, API authentication, and environment-based configuration (removing hardcoded broker IPs from `backend/server.js` and `dashboard/src/components/GreenhouseDashboard.jsx`).
- **Dynamic thresholds & alignment**: Make firmware thresholds configurable at runtime (persisted in NVS/Preferences) and align the firmware default alert threshold (`17.0°C` currently) with the dashboard default (`32.0°C`).
- **Backend & dashboard hygiene**: Normalize SQLite timestamp comparisons in `backend/server.js` (`datetime(timestamp)` vs. ISO-8601 strings), fix `AudioContext` reuse in `GreenhouseDashboard.jsx`, and update `.github/workflows/ci.yml` to target `master` and the new directory paths.

## License

[ISC](./LICENSE)
