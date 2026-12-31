const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const mqtt = require("mqtt");
const { createDatabase, DEFAULT_DEVICE_ID, DEFAULT_DB_PATH } = require("./db");
const { logger, eventLogger } = require("./logger");

// ---------------------------------------------------------------------------
// Configuration (environment-driven, zero hardcoded LAN IPs)
// ---------------------------------------------------------------------------
const BROKER_URL = process.env.BROKER_URL || "mqtt://localhost:1883";
const TOPIC_DATA = process.env.TOPIC_DATA || "greenhouse/data";
const TOPIC_CONTROL = process.env.TOPIC_CONTROL || "greenhouse/control";
const PORT = Number.parseInt(process.env.PORT || "3001", 10);
const DEVICE_TIMEOUT_MS = Number.parseInt(process.env.DEVICE_TIMEOUT_MS || "10000", 10);
const SENSOR_STALE_MS = Number.parseInt(process.env.SENSOR_STALE_MS || "10000", 10);
const WATCHDOG_INTERVAL_MS = 1000;
const MIN_WATER_LEVEL_PCT = 10;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function httpError(status, message, code = "BAD_REQUEST") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function enrichStatus(row, mqttConnected, nowMs = Date.now()) {
  const lastSeenMs = row.last_seen ? Date.parse(row.last_seen) : NaN;
  const lastValidMs = row.last_valid_sensor_at ? Date.parse(row.last_valid_sensor_at) : NaN;

  const ageMs = Number.isFinite(lastSeenMs) ? Math.max(0, nowMs - lastSeenMs) : null;
  const online = row.online === 1 && ageMs !== null && ageMs <= DEVICE_TIMEOUT_MS;
  const sensorStale =
    row.sensor_valid === 0 ||
    !Number.isFinite(lastValidMs) ||
    nowMs - lastValidMs > SENSOR_STALE_MS;

  let cooldownRemainingLive = row.cooldown_remaining || 0;
  if (row.state === "COOLDOWN" && cooldownRemainingLive > 0 && row.updated_at) {
    const elapsedSec = Math.floor((nowMs - Date.parse(row.updated_at)) / 1000);
    cooldownRemainingLive = Math.max(0, cooldownRemainingLive - Math.max(0, elapsedSec));
  } else if (row.state !== "COOLDOWN") {
    cooldownRemainingLive = 0;
  }

  return {
    device_id: row.device_id,
    state: row.state,
    mode: row.mode,
    relay_state: online ? row.relay_state === 1 : false,
    moisture: row.moisture,
    temperature: row.temperature,
    humidity: row.humidity,
    water_level: row.water_level,
    threshold_low: row.threshold_low,
    threshold_high: row.threshold_high,
    max_duration: row.max_duration,
    cooldown_duration: row.cooldown_duration,
    cooldown_remaining: cooldownRemainingLive,
    estop_latched: row.estop_latched === 1,
    sensor_valid: row.sensor_valid === 1,
    sensor_stale: sensorStale,
    online,
    last_seen: row.last_seen,
    last_valid_sensor_at: row.last_valid_sensor_at,
    active_event_id: row.active_event_id,
    mqtt_connected: Boolean(mqttConnected),
    updated_at: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// App Factory (enables clean unit/integration testing)
// ---------------------------------------------------------------------------
function createApp({
  store,
  mqttClient,
  deviceId = DEFAULT_DEVICE_ID,
  publishControl = null,
}) {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "32kb" }));

  // Request correlation ID & structured request logging
  app.use((req, res, next) => {
    const requestId = req.headers["x-request-id"] || crypto.randomUUID();
    req.requestId = String(requestId);
    res.setHeader("X-Request-Id", req.requestId);
    req.log = eventLogger({ deviceId, requestId: req.requestId });

    const startMs = Date.now();
    res.on("finish", () => {
      if (req.path === "/health") return;
      req.log.info(
        {
          event: "http_request",
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
          durationMs: Date.now() - startMs,
        },
        "HTTP request handled"
      );
    });
    next();
  });

  function isMqttConnected() {
    return Boolean(mqttClient?.connected);
  }

  function sendCommand(payload, reqLog) {
    if (typeof publishControl === "function") {
      publishControl(TOPIC_CONTROL, JSON.stringify(payload));
      return;
    }
    if (!isMqttConnected()) {
      throw httpError(503, "MQTT broker unavailable — command not sent", "MQTT_UNAVAILABLE");
    }
    mqttClient.publish(TOPIC_CONTROL, JSON.stringify(payload), { qos: 1 }, (err) => {
      if (err) {
        reqLog.error({ event: "mqtt_publish_failed", error: err.message, payload }, "MQTT publish failed");
      }
    });
  }

  function getLiveStatus() {
    const raw = store.getSystemState(deviceId);
    return enrichStatus(raw, isMqttConnected());
  }

  // -------------------------------------------------------------------------
  // Liveness vs Readiness probes
  // -------------------------------------------------------------------------
  // Liveness: lightweight process uptime only — no DB or MQTT checks
  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      uptime: Math.round(process.uptime() * 100) / 100,
    });
  });

  // Readiness: verifies SQLite SELECT 1 AND MQTT broker connection
  app.get(
    "/ready",
    asyncHandler(async (_req, res) => {
      let dbReady = false;
      try {
        dbReady = store.ping();
      } catch {
        dbReady = false;
      }
      const mqttReady = isMqttConnected();
      const ready = dbReady && mqttReady;

      res.status(ready ? 200 : 503).json({
        status: ready ? "ready" : "not_ready",
        checks: {
          sqlite: dbReady ? "ok" : "error",
          mqtt: mqttReady ? "ok" : "disconnected",
        },
      });
    })
  );

  // -------------------------------------------------------------------------
  // Irrigation Status & History APIs
  // -------------------------------------------------------------------------
  app.get(
    "/api/status",
    asyncHandler(async (_req, res) => {
      res.json(getLiveStatus());
    })
  );

  app.get(
    "/api/history/watering",
    asyncHandler(async (req, res) => {
      const parsedLimit = Number.parseInt(req.query.limit ?? "50", 10);
      const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 50;

      const rows = store.db
        .prepare(
          `SELECT id, device_id, start_time, end_time, trigger_type, stop_reason, duration_seconds
           FROM watering_events
           WHERE device_id = ?
           ORDER BY id DESC
           LIMIT ?`
        )
        .all(deviceId, limit);

      res.json(rows);
    })
  );

  app.get(
    "/api/history",
    asyncHandler(async (req, res) => {
      const parsedLimit = Number.parseInt(req.query.limit ?? "100", 10);
      const parsedOffset = Number.parseInt(req.query.offset ?? "0", 10);
      const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : 100;
      const offset = Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

      const rows = store.db
        .prepare(
          `SELECT * FROM sensor_readings
           WHERE device_id = ?
           ORDER BY id DESC
           LIMIT ? OFFSET ?`
        )
        .all(deviceId, limit, offset);

      res.json(rows);
    })
  );

  app.get(
    "/api/stats",
    asyncHandler(async (_req, res) => {
      const sensorStats = store.db
        .prepare(
          `SELECT
             COUNT(*) as total_readings,
             MIN(moisture) as min_moisture,
             MAX(moisture) as max_moisture,
             AVG(moisture) as avg_moisture,
             MIN(temperature) as min_temp,
             MAX(temperature) as max_temp,
             AVG(temperature) as avg_temp,
             MIN(humidity) as min_hum,
             MAX(humidity) as max_hum,
             AVG(humidity) as avg_hum
           FROM sensor_readings
           WHERE device_id = ? AND datetime(timestamp) > datetime('now', '-24 hours')`
        )
        .get(deviceId);

      const wateringStats = store.db
        .prepare(
          `SELECT
             COUNT(*) as total_watering_events,
             COALESCE(SUM(duration_seconds), 0) as total_watering_seconds
           FROM watering_events
           WHERE device_id = ? AND datetime(start_time) > datetime('now', '-24 hours')`
        )
        .get(deviceId);

      res.json({ ...sensorStats, ...wateringStats });
    })
  );

  // -------------------------------------------------------------------------
  // Control Endpoints (with defensive safety checks)
  // -------------------------------------------------------------------------
  app.post(
    "/api/control/mode",
    asyncHandler(async (req, res) => {
      const { mode } = req.body || {};
      if (mode !== "auto" && mode !== "manual") {
        throw httpError(400, "mode must be 'auto' or 'manual'", "INVALID_MODE");
      }

      const status = getLiveStatus();
      if (!status.online) {
        throw httpError(409, "Device is offline — mode change rejected", "DEVICE_OFFLINE");
      }
      if (status.estop_latched || status.state === "EMERGENCY_STOP") {
        throw httpError(409, "EMERGENCY_STOP is latched — reset required first", "ESTOP_LATCHED");
      }

      const cmd = { command: "mode", value: mode };
      sendCommand(cmd, req.log);
      req.log.info({ event: "mode_command_sent", mode }, "Dispatched mode change command");
      res.json({ ok: true, command: cmd });
    })
  );

  app.post(
    "/api/control/pump",
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      let start;
      if (body.action === "start" || body.state === true) {
        start = true;
      } else if (body.action === "stop" || body.state === false) {
        start = false;
      } else {
        throw httpError(400, "Provide action: 'start' | 'stop' (or boolean state)", "INVALID_ACTION");
      }

      const status = getLiveStatus();
      if (!status.online) {
        throw httpError(409, "Device is offline — pump command rejected", "DEVICE_OFFLINE");
      }

      if (start) {
        if (status.estop_latched || status.state === "EMERGENCY_STOP") {
          throw httpError(409, "EMERGENCY_STOP is latched — manual pump start blocked", "ESTOP_LATCHED");
        }
        if (status.state === "FAULT_LOCKOUT") {
          throw httpError(409, "FAULT_LOCKOUT active — resolve fault and reset first", "FAULT_LOCKOUT");
        }
        if (status.state === "COOLDOWN" || status.cooldown_remaining > 0) {
          throw httpError(
            409,
            `Pump is in COOLDOWN (${status.cooldown_remaining}s remaining)`,
            "COOLDOWN_ACTIVE"
          );
        }
        if (status.mode !== "manual") {
          throw httpError(409, "Switch to MANUAL mode before starting pump manually", "NOT_MANUAL_MODE");
        }
        if (status.water_level !== null && status.water_level < MIN_WATER_LEVEL_PCT) {
          throw httpError(409, "Water tank level too low — dry-run interlock active", "LOW_WATER_LEVEL");
        }
      }

      const cmd = { command: "manual_pump", value: start };
      sendCommand(cmd, req.log);
      req.log.info(
        { event: start ? "manual_pump_start_sent" : "manual_pump_stop_sent" },
        "Dispatched manual pump command"
      );
      res.json({ ok: true, command: cmd });
    })
  );

  app.post(
    "/api/control/estop",
    asyncHandler(async (req, res) => {
      const action = req.body?.action || "trigger";
      if (action !== "trigger" && action !== "reset") {
        throw httpError(400, "action must be 'trigger' or 'reset'", "INVALID_ACTION");
      }

      if (action === "trigger") {
        // Persist fail-safe latch immediately regardless of broker status
        const result = store.setEstopState(deviceId);
        let mqttSent = false;
        if (isMqttConnected() || typeof publishControl === "function") {
          sendCommand({ command: "estop", value: true }, req.log);
          mqttSent = true;
        }
        req.log.warn(
          { event: "estop_triggered", mqttSent, closedEvent: result.closedEvent },
          "Emergency stop latched"
        );
        return res.json({
          ok: true,
          action: "trigger",
          mqtt_sent: mqttSent,
          status: enrichStatus(result.state, isMqttConnected()),
        });
      }

      // Reset requires device online so hardware & sensor state can be verified
      const status = getLiveStatus();
      if (!status.online) {
        throw httpError(409, "Device is offline — cannot confirm safe E-stop reset", "DEVICE_OFFLINE");
      }
      sendCommand({ command: "reset" }, req.log);
      req.log.info({ event: "estop_reset_sent" }, "Dispatched E-stop/fault reset command");
      res.json({ ok: true, action: "reset" });
    })
  );

  app.post(
    "/api/config",
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const status = getLiveStatus();

      const low = body.threshold_low !== undefined ? Number(body.threshold_low) : status.threshold_low;
      const high = body.threshold_high !== undefined ? Number(body.threshold_high) : status.threshold_high;
      const maxDuration =
        body.max_duration !== undefined ? Number(body.max_duration) : status.max_duration;
      const cooldown =
        body.cooldown_duration !== undefined
          ? Number(body.cooldown_duration)
          : body.cooldown !== undefined
            ? Number(body.cooldown)
            : status.cooldown_duration;

      if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high > 100 || low >= high) {
        throw httpError(
          400,
          "Invalid moisture thresholds: require 0 <= threshold_low < threshold_high <= 100",
          "INVALID_THRESHOLDS"
        );
      }
      if (!Number.isInteger(maxDuration) || maxDuration < 1 || maxDuration > 600) {
        throw httpError(400, "max_duration must be an integer between 1 and 600 seconds", "INVALID_MAX_DURATION");
      }
      if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 3600) {
        throw httpError(400, "cooldown_duration must be an integer between 0 and 3600 seconds", "INVALID_COOLDOWN");
      }

      if (!status.online) {
        throw httpError(409, "Device is offline — configuration update rejected", "DEVICE_OFFLINE");
      }

      const cmd = {
        command: "thresholds",
        low,
        high,
        max_duration: maxDuration,
        cooldown,
      };
      sendCommand(cmd, req.log);
      store.updateConfigCache(deviceId, {
        threshold_low: low,
        threshold_high: high,
        max_duration: maxDuration,
        cooldown_duration: cooldown,
      });

      req.log.info({ event: "config_updated", cmd }, "Updated irrigation configuration");
      res.json({ ok: true, config: { threshold_low: low, threshold_high: high, max_duration: maxDuration, cooldown_duration: cooldown } });
    })
  );

  // 404 handler
  app.use((req, _res, next) => {
    next(httpError(404, `Route not found: ${req.method} ${req.path}`, "NOT_FOUND"));
  });

  // Centralized error-handling middleware
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = Number.isInteger(err.status) ? err.status : 500;
    const code = err.code || (status === 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR");
    const logFn = status >= 500 ? "error" : "warn";

    (req.log || logger)[logFn](
      {
        event: "http_error",
        code,
        statusCode: status,
        error: err.message,
      },
      "Request failed"
    );

    res.status(status).json({
      error: status >= 500 ? "Internal server error" : err.message,
      code,
      requestId: req.requestId,
    });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Backend Watchdog Helper
// ---------------------------------------------------------------------------
function runWatchdogCheck(store, deviceId = DEFAULT_DEVICE_ID, timeoutMs = DEVICE_TIMEOUT_MS, nowMs = Date.now()) {
  const row = store.getSystemState(deviceId);
  if (!row.last_seen) return false;

  const lastSeenMs = Date.parse(row.last_seen);
  if (!Number.isFinite(lastSeenMs)) return false;

  if (nowMs - lastSeenMs > timeoutMs && (row.online === 1 || row.relay_state === 1 || row.active_event_id)) {
    const { closedEvent, wasOnline } = store.markOffline(deviceId, new Date(nowMs).toISOString());
    if (wasOnline || closedEvent) {
      eventLogger({ deviceId, event: "device_offline_watchdog" }).warn(
        { closedEvent, elapsedMs: nowMs - lastSeenMs },
        "Device telemetry timeout — marked OFFLINE and forced pump state OFF"
      );
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Server Bootstrap (only when executed directly)
// ---------------------------------------------------------------------------
function startServer() {
  const store = createDatabase(DEFAULT_DB_PATH);
  const mqttClient = mqtt.connect(BROKER_URL, {
    reconnectPeriod: 3000,
    connectTimeout: 5000,
  });

  mqttClient.on("connect", () => {
    eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "mqtt_connected" }).info(
      { brokerUrl: BROKER_URL },
      "Connected to MQTT broker"
    );
    mqttClient.subscribe(TOPIC_DATA, { qos: 1 }, (err) => {
      if (err) {
        eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "mqtt_subscribe_failed" }).error(
          { error: err.message, topic: TOPIC_DATA },
          "Failed to subscribe to telemetry topic"
        );
      }
    });
  });

  mqttClient.on("error", (err) => {
    eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "mqtt_error" }).warn(
      { error: err.message },
      "MQTT client error"
    );
  });

  mqttClient.on("offline", () => {
    eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "mqtt_offline" }).warn(
      "MQTT broker connection lost"
    );
  });

  mqttClient.on("message", (topic, message) => {
    if (topic !== TOPIC_DATA) return;
    try {
      const payload = JSON.parse(message.toString());
      const { state, openedEvent, closedEvent } = store.recordTelemetry(payload);
      const log = eventLogger({ deviceId: state.device_id, event: "telemetry_ingested" });
      log.debug(
        { state: state.state, moisture: state.moisture, relay: state.relay_state },
        "Stored sensor reading"
      );
      if (openedEvent) {
        eventLogger({ deviceId: state.device_id, event: "watering_started" }).info(
          openedEvent,
          "Watering event started"
        );
      }
      if (closedEvent) {
        eventLogger({ deviceId: state.device_id, event: "watering_stopped" }).info(
          closedEvent,
          "Watering event closed"
        );
      }
    } catch (err) {
      eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "telemetry_parse_error" }).warn(
        { error: err.message },
        "Rejected invalid telemetry JSON payload"
      );
    }
  });

  const watchdogTimer = setInterval(() => {
    try {
      runWatchdogCheck(store, DEFAULT_DEVICE_ID, DEVICE_TIMEOUT_MS);
    } catch (err) {
      eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "watchdog_error" }).error(
        { error: err.message },
        "Watchdog tick failed"
      );
    }
  }, WATCHDOG_INTERVAL_MS);

  const app = createApp({ store, mqttClient, deviceId: DEFAULT_DEVICE_ID });
  const server = app.listen(PORT, () => {
    eventLogger({ deviceId: DEFAULT_DEVICE_ID, event: "server_started" }).info(
      { port: PORT, brokerUrl: BROKER_URL, dbPath: DEFAULT_DB_PATH },
      "AgriEdge backend API listening"
    );
  });

  // Graceful shutdown
  const shutdown = (signal) => {
    eventLogger({ event: "server_shutdown" }).info({ signal }, "Shutting down gracefully");
    clearInterval(watchdogTimer);
    mqttClient.end(true);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Process-level fail-fast guards
  process.on("unhandledRejection", (reason) => {
    logger.fatal(
      { event: "unhandled_rejection", error: reason instanceof Error ? reason.message : String(reason) },
      "Unhandled promise rejection — exiting"
    );
    process.exit(1);
  });

  process.on("uncaughtException", (err) => {
    logger.fatal(
      { event: "uncaught_exception", error: err.message, stack: err.stack },
      "Uncaught exception — exiting"
    );
    process.exit(1);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  createApp,
  enrichStatus,
  runWatchdogCheck,
};
