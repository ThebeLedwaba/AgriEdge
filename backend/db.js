const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "agriedge.db");
const DEFAULT_DEVICE_ID = process.env.DEVICE_ID || "agriedge-01";

const VALID_STOP_REASONS = new Set([
  "threshold_met",
  "max_duration",
  "estop",
  "sensor_fault",
  "pump_fault",
  "manual_stop",
  "offline_watchdog",
]);

function createDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS sensor_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL DEFAULT 'agriedge-01',
      timestamp TEXT NOT NULL,
      moisture REAL,
      temperature REAL,
      humidity REAL,
      water_level REAL,
      state TEXT,
      mode TEXT,
      relay_state INTEGER DEFAULT 0,
      sensor_valid INTEGER DEFAULT 1,
      wifi_rssi INTEGER,
      uptime INTEGER,
      free_heap INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_sensor_readings_device_time
      ON sensor_readings (device_id, timestamp DESC);

    CREATE TABLE IF NOT EXISTS watering_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL DEFAULT 'agriedge-01',
      start_time TEXT NOT NULL,
      end_time TEXT,
      trigger_type TEXT NOT NULL CHECK (trigger_type IN ('auto', 'manual')),
      stop_reason TEXT CHECK (
        stop_reason IS NULL OR stop_reason IN (
          'threshold_met',
          'max_duration',
          'estop',
          'sensor_fault',
          'pump_fault',
          'manual_stop',
          'offline_watchdog'
        )
      ),
      duration_seconds REAL
    );

    CREATE INDEX IF NOT EXISTS idx_watering_events_start
      ON watering_events (start_time DESC);

    CREATE TABLE IF NOT EXISTS system_state (
      device_id TEXT PRIMARY KEY,
      state TEXT NOT NULL DEFAULT 'IDLE',
      mode TEXT NOT NULL DEFAULT 'auto',
      relay_state INTEGER NOT NULL DEFAULT 0,
      moisture REAL,
      temperature REAL,
      humidity REAL,
      water_level REAL,
      threshold_low REAL NOT NULL DEFAULT 35,
      threshold_high REAL NOT NULL DEFAULT 55,
      max_duration INTEGER NOT NULL DEFAULT 60,
      cooldown_duration INTEGER NOT NULL DEFAULT 120,
      cooldown_remaining INTEGER NOT NULL DEFAULT 0,
      estop_latched INTEGER NOT NULL DEFAULT 0,
      sensor_valid INTEGER NOT NULL DEFAULT 0,
      online INTEGER NOT NULL DEFAULT 0,
      last_seen TEXT,
      last_valid_sensor_at TEXT,
      active_event_id INTEGER,
      updated_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO system_state (device_id, updated_at)
    VALUES (?, ?)
  `).run(DEFAULT_DEVICE_ID, now);

  const insertReadingStmt = db.prepare(`
    INSERT INTO sensor_readings (
      device_id, timestamp, moisture, temperature, humidity, water_level,
      state, mode, relay_state, sensor_valid, wifi_rssi, uptime, free_heap
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertWateringEventStmt = db.prepare(`
    INSERT INTO watering_events (device_id, start_time, trigger_type)
    VALUES (?, ?, ?)
  `);

  const closeWateringEventStmt = db.prepare(`
    UPDATE watering_events
    SET end_time = ?,
        stop_reason = ?,
        duration_seconds = ?
    WHERE id = ? AND end_time IS NULL
  `);

  const getOpenEventStmt = db.prepare(`
    SELECT * FROM watering_events
    WHERE device_id = ? AND end_time IS NULL
    ORDER BY id DESC
    LIMIT 1
  `);

  const getStateStmt = db.prepare(`SELECT * FROM system_state WHERE device_id = ?`);

  const upsertStateStmt = db.prepare(`
    INSERT INTO system_state (
      device_id, state, mode, relay_state, moisture, temperature, humidity, water_level,
      threshold_low, threshold_high, max_duration, cooldown_duration, cooldown_remaining,
      estop_latched, sensor_valid, online, last_seen, last_valid_sensor_at, active_event_id, updated_at
    ) VALUES (
      @device_id, @state, @mode, @relay_state, @moisture, @temperature, @humidity, @water_level,
      @threshold_low, @threshold_high, @max_duration, @cooldown_duration, @cooldown_remaining,
      @estop_latched, @sensor_valid, @online, @last_seen, @last_valid_sensor_at, @active_event_id, @updated_at
    )
    ON CONFLICT(device_id) DO UPDATE SET
      state = excluded.state,
      mode = excluded.mode,
      relay_state = excluded.relay_state,
      moisture = excluded.moisture,
      temperature = excluded.temperature,
      humidity = excluded.humidity,
      water_level = excluded.water_level,
      threshold_low = excluded.threshold_low,
      threshold_high = excluded.threshold_high,
      max_duration = excluded.max_duration,
      cooldown_duration = excluded.cooldown_duration,
      cooldown_remaining = excluded.cooldown_remaining,
      estop_latched = excluded.estop_latched,
      sensor_valid = excluded.sensor_valid,
      online = excluded.online,
      last_seen = excluded.last_seen,
      last_valid_sensor_at = excluded.last_valid_sensor_at,
      active_event_id = excluded.active_event_id,
      updated_at = excluded.updated_at
  `);

  function getSystemState(deviceId = DEFAULT_DEVICE_ID) {
    let row = getStateStmt.get(deviceId);
    if (!row) {
      const ts = new Date().toISOString();
      db.prepare(`INSERT INTO system_state (device_id, updated_at) VALUES (?, ?)`).run(deviceId, ts);
      row = getStateStmt.get(deviceId);
    }
    return row;
  }

  function normalizeStopReason(reason, fallback = "threshold_met") {
    if (reason && VALID_STOP_REASONS.has(reason)) {
      return reason;
    }
    return fallback;
  }

  function closeOpenWateringEvent(deviceId, endTimeIso, reason) {
    const open = getOpenEventStmt.get(deviceId);
    if (!open) return null;

    const startMs = Date.parse(open.start_time);
    const endMs = Date.parse(endTimeIso);
    const durationSec = Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.max(0, Math.round(((endMs - startMs) / 1000) * 10) / 10)
      : 0;

    const safeReason = normalizeStopReason(reason, "offline_watchdog");
    closeWateringEventStmt.run(endTimeIso, safeReason, durationSec, open.id);
    return { id: open.id, stop_reason: safeReason, duration_seconds: durationSec };
  }

  const recordTelemetryTx = db.transaction((payload, receivedAtIso = new Date().toISOString()) => {
    const deviceId = typeof payload.device_id === "string" && payload.device_id.trim()
      ? payload.device_id.trim()
      : DEFAULT_DEVICE_ID;

    const prev = getSystemState(deviceId);

    const moisture = typeof payload.moisture === "number" && Number.isFinite(payload.moisture)
      ? payload.moisture
      : null;
    const temperature = typeof payload.temperature === "number" && Number.isFinite(payload.temperature)
      ? payload.temperature
      : null;
    const humidity = typeof payload.humidity === "number" && Number.isFinite(payload.humidity)
      ? payload.humidity
      : null;
    const waterLevel = typeof payload.water_level === "number" && Number.isFinite(payload.water_level)
      ? payload.water_level
      : prev.water_level;

    const sensorValid = payload.sensor_valid === undefined
      ? (moisture !== null ? 1 : 0)
      : (payload.sensor_valid ? 1 : 0);

    const nextState = typeof payload.state === "string" ? payload.state : prev.state;
    const nextMode = payload.mode === "manual" || payload.mode === "auto" ? payload.mode : prev.mode;
    const nextRelay = payload.relay_state ? 1 : 0;
    const estopLatched = payload.estop_latched !== undefined
      ? (payload.estop_latched ? 1 : 0)
      : (nextState === "EMERGENCY_STOP" ? 1 : 0);

    insertReadingStmt.run(
      deviceId,
      receivedAtIso,
      moisture,
      temperature,
      humidity,
      waterLevel ?? null,
      nextState,
      nextMode,
      nextRelay,
      sensorValid,
      Number.isFinite(payload.wifi_rssi) ? payload.wifi_rssi : null,
      Number.isFinite(payload.uptime) ? payload.uptime : null,
      Number.isFinite(payload.free_heap) ? payload.free_heap : null
    );

    let activeEventId = prev.active_event_id;
    let openedEvent = null;
    let closedEvent = null;

    const wasWatering = prev.relay_state === 1 || prev.state === "WATERING";
    const isWatering = nextRelay === 1 || nextState === "WATERING";

    if (isWatering && !activeEventId) {
      const trigger = payload.trigger_type === "manual" ? "manual" : "auto";
      const result = insertWateringEventStmt.run(deviceId, receivedAtIso, trigger);
      activeEventId = Number(result.lastInsertRowid);
      openedEvent = { id: activeEventId, trigger_type: trigger, start_time: receivedAtIso };
    } else if (!isWatering && (wasWatering || activeEventId)) {
      const fallbackReason =
        nextState === "EMERGENCY_STOP" ? "estop"
        : nextState === "FAULT_LOCKOUT" ? "sensor_fault"
        : "threshold_met";
      closedEvent = closeOpenWateringEvent(deviceId, receivedAtIso, payload.stop_reason || fallbackReason);
      activeEventId = null;
    }

    const lastValidSensorAt = sensorValid ? receivedAtIso : prev.last_valid_sensor_at;

    const updated = {
      device_id: deviceId,
      state: nextState,
      mode: nextMode,
      relay_state: nextRelay,
      moisture,
      temperature,
      humidity,
      water_level: waterLevel ?? null,
      threshold_low: Number.isFinite(payload.threshold_low) ? payload.threshold_low : prev.threshold_low,
      threshold_high: Number.isFinite(payload.threshold_high) ? payload.threshold_high : prev.threshold_high,
      max_duration: Number.isFinite(payload.max_duration) ? Math.round(payload.max_duration) : prev.max_duration,
      cooldown_duration: Number.isFinite(payload.cooldown_duration)
        ? Math.round(payload.cooldown_duration)
        : prev.cooldown_duration,
      cooldown_remaining: Number.isFinite(payload.cooldown_remaining)
        ? Math.max(0, Math.round(payload.cooldown_remaining))
        : 0,
      estop_latched: estopLatched,
      sensor_valid: sensorValid,
      online: 1,
      last_seen: receivedAtIso,
      last_valid_sensor_at: lastValidSensorAt,
      active_event_id: activeEventId,
      updated_at: receivedAtIso,
    };

    upsertStateStmt.run(updated);

    return {
      state: updated,
      openedEvent,
      closedEvent,
    };
  });

  const markOfflineTx = db.transaction((deviceId = DEFAULT_DEVICE_ID, nowIso = new Date().toISOString()) => {
    const prev = getSystemState(deviceId);
    const closedEvent = closeOpenWateringEvent(deviceId, nowIso, "offline_watchdog");

    const updated = {
      ...prev,
      online: 0,
      relay_state: 0,
      active_event_id: null,
      updated_at: nowIso,
    };
    upsertStateStmt.run(updated);

    return { state: updated, closedEvent, wasOnline: prev.online === 1 };
  });

  const setEstopStateTx = db.transaction((deviceId = DEFAULT_DEVICE_ID, nowIso = new Date().toISOString()) => {
    const prev = getSystemState(deviceId);
    const closedEvent = closeOpenWateringEvent(deviceId, nowIso, "estop");

    const updated = {
      ...prev,
      state: "EMERGENCY_STOP",
      relay_state: 0,
      estop_latched: 1,
      active_event_id: null,
      updated_at: nowIso,
    };
    upsertStateStmt.run(updated);

    return { state: updated, closedEvent };
  });

  function updateConfigCache(deviceId, patch, nowIso = new Date().toISOString()) {
    const prev = getSystemState(deviceId);
    const updated = {
      ...prev,
      threshold_low: patch.threshold_low ?? prev.threshold_low,
      threshold_high: patch.threshold_high ?? prev.threshold_high,
      max_duration: patch.max_duration ?? prev.max_duration,
      cooldown_duration: patch.cooldown_duration ?? prev.cooldown_duration,
      updated_at: nowIso,
    };
    upsertStateStmt.run(updated);
    return updated;
  }

  return {
    db,
    getSystemState,
    recordTelemetry: recordTelemetryTx,
    markOffline: markOfflineTx,
    setEstopState: setEstopStateTx,
    updateConfigCache,
    ping() {
      const row = db.prepare("SELECT 1 AS ok").get();
      return row?.ok === 1;
    },
    close() {
      db.close();
    },
  };
}

module.exports = {
  createDatabase,
  DEFAULT_DEVICE_ID,
  DEFAULT_DB_PATH,
  VALID_STOP_REASONS,
};
