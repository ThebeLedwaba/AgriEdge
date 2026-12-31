import { useState, useEffect, useRef, useCallback } from "react";
import mqtt from "mqtt";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  ReferenceLine,
} from "recharts";

// --------------------------------------------------------------------------
// Configuration (override via Vite environment variables)
// --------------------------------------------------------------------------
const BROKER_URL = import.meta.env.VITE_BROKER_URL || "ws://localhost:9001";
const TOPIC_DATA = "greenhouse/data";
const API_URL = import.meta.env.VITE_API_URL || "http://localhost:3001";
const MAX_HISTORY = 30;
const STATUS_POLL_MS = 2000;
const WATERING_POLL_MS = 5000;

const STATE_STYLES = {
  IDLE: { bg: "#172554", color: "#93c5fd", border: "#2563eb" },
  WATERING: { bg: "#14532d", color: "#4ade80", border: "#16a34a" },
  COOLDOWN: { bg: "#451a03", color: "#fbbf24", border: "#d97706" },
  FAULT_LOCKOUT: { bg: "#4c1d95", color: "#c4b5fd", border: "#7c3aed" },
  EMERGENCY_STOP: { bg: "#450a0a", color: "#fca5a5", border: "#dc2626" },
};

const STOP_REASON_LABELS = {
  threshold_met: "Threshold Met",
  max_duration: "Max Duration",
  estop: "E-Stop",
  sensor_fault: "Sensor Fault",
  pump_fault: "Pump / Dry-Run",
  manual_stop: "Manual Stop",
  offline_watchdog: "Offline Watchdog",
};

function formatTime(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  return d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDateTime(iso) {
  if (!iso) return "Active";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--";
  return d.toLocaleString([], {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export default function GreenhouseDashboard() {
  const [live, setLive] = useState(null);
  const [backendStatus, setBackendStatus] = useState(null);
  const [history, setHistory] = useState([]);
  const [wateringEvents, setWateringEvents] = useState([]);

  const [mqttStatus, setMqttStatus] = useState("Connecting...");
  const [apiConnected, setApiConnected] = useState(false);
  const [apiError, setApiError] = useState(null);
  const [actionMsg, setActionMsg] = useState(null);
  const [busyAction, setBusyAction] = useState(null);

  const [lastSeenMs, setLastSeenMs] = useState(null);
  const [secondsAgo, setSecondsAgo] = useState(null);
  const [cooldownCountdown, setCooldownCountdown] = useState(0);

  // Dual-state pattern: drafts are never overwritten by 2s telemetry ticks
  const [draftLow, setDraftLow] = useState("35");
  const [draftHigh, setDraftHigh] = useState("55");
  const [draftMaxDur, setDraftMaxDur] = useState("60");
  const [draftCooldown, setDraftCooldown] = useState("120");
  const draftsSeededRef = useRef(false);

  const mqttRef = useRef(null);

  // Derived canonical status (prefers live MQTT for immediacy, backend for watchdog truth)
  const systemState = backendStatus?.online === false
    ? backendStatus?.state || live?.state || "IDLE"
    : live?.state || backendStatus?.state || "IDLE";

  const mode = live?.mode || backendStatus?.mode || "auto";
  const deviceOnline = backendStatus
    ? Boolean(backendStatus.online)
    : secondsAgo !== null && secondsAgo <= 10;

  const relayOn = deviceOnline
    ? Boolean(live?.relay_state ?? backendStatus?.relay_state)
    : false;

  const estopLatched = Boolean(
    live?.estop_latched || backendStatus?.estop_latched || systemState === "EMERGENCY_STOP"
  );
  const faultLockout = systemState === "FAULT_LOCKOUT";
  const inCooldown = systemState === "COOLDOWN" || cooldownCountdown > 0;

  const moisture = live?.moisture ?? backendStatus?.moisture ?? null;
  const waterLevel = live?.water_level ?? backendStatus?.water_level ?? null;
  const temperature = live?.temperature ?? backendStatus?.temperature ?? null;
  const humidity = live?.humidity ?? backendStatus?.humidity ?? null;

  const thrLow = live?.threshold_low ?? backendStatus?.threshold_low ?? 35;
  const thrHigh = live?.threshold_high ?? backendStatus?.threshold_high ?? 55;
  const maxDuration = live?.max_duration ?? backendStatus?.max_duration ?? 60;
  const cooldownDuration = live?.cooldown_duration ?? backendStatus?.cooldown_duration ?? 120;

  const sensorStale = Boolean(
    backendStatus?.sensor_stale ||
      live?.sensor_valid === false ||
      (secondsAgo !== null && secondsAgo > 10)
  );

  // Seed draft form fields once from the first available device/backend config
  const seedDraftsIfNeeded = useCallback((cfg) => {
    if (draftsSeededRef.current || !cfg) return;
    if (cfg.threshold_low !== undefined) setDraftLow(String(cfg.threshold_low));
    if (cfg.threshold_high !== undefined) setDraftHigh(String(cfg.threshold_high));
    if (cfg.max_duration !== undefined) setDraftMaxDur(String(cfg.max_duration));
    if (cfg.cooldown_duration !== undefined) setDraftCooldown(String(cfg.cooldown_duration));
    draftsSeededRef.current = true;
  }, []);

  // --------------------------------------------------------------------------
  // REST helpers (never throw uncaught errors)
  // --------------------------------------------------------------------------
  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/status`);
      if (!res.ok) throw new Error(`Status HTTP ${res.status}`);
      const json = await res.json();
      setBackendStatus(json);
      setApiConnected(true);
      setApiError(null);
      if (json.cooldown_remaining !== undefined) {
        setCooldownCountdown(json.cooldown_remaining);
      }
      if (json.last_seen) {
        const parsed = Date.parse(json.last_seen);
        if (!Number.isNaN(parsed)) setLastSeenMs(parsed);
      }
      seedDraftsIfNeeded(json);
    } catch (err) {
      setApiConnected(false);
      setApiError(err?.message || "Backend unreachable");
    }
  }, [seedDraftsIfNeeded]);

  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/history?limit=${MAX_HISTORY}`);
      if (!res.ok) throw new Error(`History HTTP ${res.status}`);
      const rows = await res.json();
      if (Array.isArray(rows)) {
        const formatted = [...rows].reverse().map((r) => ({
          ...r,
          time: formatTime(r.timestamp),
        }));
        setHistory(formatted.slice(-MAX_HISTORY));
      }
    } catch {
      // Handled gracefully by apiConnected indicator
    }
  }, []);

  const fetchWateringHistory = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/api/history/watering?limit=25`);
      if (!res.ok) throw new Error(`Watering history HTTP ${res.status}`);
      const rows = await res.json();
      if (Array.isArray(rows)) {
        setWateringEvents(rows);
      }
    } catch {
      // Handled gracefully without crashing UI
    }
  }, []);

  const sendControlRequest = async (path, body, label) => {
    setBusyAction(label);
    setActionMsg(null);
    try {
      const res = await fetch(`${API_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (!res.ok) {
        setActionMsg({
          type: "error",
          text: json?.error || `Request failed (${res.status})`,
        });
        return;
      }
      setActionMsg({ type: "ok", text: `${label} command sent.` });
      fetchStatus();
      fetchWateringHistory();
    } catch (err) {
      setActionMsg({
        type: "error",
        text: err?.message || "Network error contacting backend",
      });
    } finally {
      setBusyAction(null);
    }
  };

  // --------------------------------------------------------------------------
  // Initial load & periodic polling
  // --------------------------------------------------------------------------
  useEffect(() => {
    const initTimer = setTimeout(() => {
      fetchStatus();
      fetchHistory();
      fetchWateringHistory();
    }, 0);

    const statusTimer = setInterval(fetchStatus, STATUS_POLL_MS);
    const wateringTimer = setInterval(fetchWateringHistory, WATERING_POLL_MS);
    return () => {
      clearTimeout(initTimer);
      clearInterval(statusTimer);
      clearInterval(wateringTimer);
    };
  }, [fetchStatus, fetchHistory, fetchWateringHistory]);

  // --------------------------------------------------------------------------
  // Live 1-second timers (outside render for React Compiler / ESLint purity)
  // --------------------------------------------------------------------------
  useEffect(() => {
    const timer = setInterval(() => {
      if (lastSeenMs !== null) {
        setSecondsAgo(Math.max(0, Math.round((Date.now() - lastSeenMs) / 1000)));
      }
      setCooldownCountdown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [lastSeenMs]);

  // --------------------------------------------------------------------------
  // MQTT WebSocket subscription (resilient to disconnects)
  // --------------------------------------------------------------------------
  useEffect(() => {
    let client;
    let fallbackTimer;
    try {
      client = mqtt.connect(BROKER_URL, {
        reconnectPeriod: 3000,
        connectTimeout: 5000,
      });
      mqttRef.current = client;

      client.on("connect", () => {
        setMqttStatus("Connected");
        client.subscribe(TOPIC_DATA);
      });

      client.on("message", (topic, message) => {
        if (topic !== TOPIC_DATA) return;
        try {
          const parsed = JSON.parse(message.toString());
          const nowMs = Date.now();
          setLive(parsed);
          setLastSeenMs(nowMs);
          setSecondsAgo(0);
          if (parsed.cooldown_remaining !== undefined) {
            setCooldownCountdown(Math.max(0, Math.round(parsed.cooldown_remaining)));
          }
          seedDraftsIfNeeded(parsed);

          setHistory((prev) =>
            [
              ...prev,
              {
                ...parsed,
                timestamp: new Date(nowMs).toISOString(),
                time: formatTime(new Date(nowMs).toISOString()),
              },
            ].slice(-MAX_HISTORY)
          );
        } catch {
          // Ignore malformed telemetry frames without crashing
        }
      });

      client.on("error", () => setMqttStatus("Error"));
      client.on("offline", () => setMqttStatus("Offline"));
      client.on("close", () => setMqttStatus("Disconnected"));
    } catch {
      fallbackTimer = setTimeout(() => setMqttStatus("Unavailable"), 0);
    }

    return () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (client) client.end(true);
    };
  }, [seedDraftsIfNeeded]);

  // --------------------------------------------------------------------------
  // Manual control availability & explanation
  // --------------------------------------------------------------------------
  const startDisabledReason = !deviceOnline
    ? "Device offline"
    : estopLatched
      ? "Emergency Stop latched"
      : faultLockout
        ? "Fault Lockout active"
        : inCooldown
          ? `Cooldown active (${cooldownCountdown}s left)`
          : mode !== "manual"
            ? "Switch to Manual mode first"
            : waterLevel !== null && waterLevel < 10
              ? "Water tank level too low"
              : relayOn
                ? "Pump already running"
                : null;

  const stopDisabledReason = !deviceOnline ? "Device offline" : null;

  const handleSaveConfig = () => {
    const low = Number(draftLow);
    const high = Number(draftHigh);
    const maxDur = Number(draftMaxDur);
    const cool = Number(draftCooldown);

    if (!Number.isFinite(low) || !Number.isFinite(high) || low < 0 || high > 100 || low >= high) {
      setActionMsg({
        type: "error",
        text: "Thresholds must satisfy 0 <= low < high <= 100.",
      });
      return;
    }
    if (!Number.isInteger(maxDur) || maxDur < 1 || maxDur > 600) {
      setActionMsg({
        type: "error",
        text: "Max watering duration must be an integer between 1 and 600 seconds.",
      });
      return;
    }
    if (!Number.isInteger(cool) || cool < 0 || cool > 3600) {
      setActionMsg({
        type: "error",
        text: "Cooldown must be an integer between 0 and 3600 seconds.",
      });
      return;
    }

    sendControlRequest(
      "/api/config",
      {
        threshold_low: low,
        threshold_high: high,
        max_duration: maxDur,
        cooldown_duration: cool,
      },
      "Save config"
    );
  };

  const stateStyle = STATE_STYLES[systemState] || STATE_STYLES.FAULT_LOCKOUT;

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#0b0e14",
        color: "#e2e8f0",
        padding: "1.5rem 2rem 2.5rem",
        maxWidth: "1400px",
        margin: "0 auto",
      }}
    >
      {/* Header */}
      <header
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "1rem",
          marginBottom: "1.5rem",
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: "1.65rem", color: "#f8fafc", letterSpacing: "-0.02em" }}>
            AgriEdge
          </h1>
          <p style={{ margin: "4px 0 0", fontSize: "0.875rem", color: "#94a3b8" }}>
            Intelligent Closed-Loop Irrigation Control Console
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
          <Badge
            label={deviceOnline ? "DEVICE ONLINE" : "DEVICE OFFLINE"}
            bg={deviceOnline ? "#14532d" : "#450a0a"}
            color={deviceOnline ? "#4ade80" : "#fca5a5"}
            border={deviceOnline ? "#16a34a" : "#dc2626"}
          />
          <Badge
            label={systemState}
            bg={stateStyle.bg}
            color={stateStyle.color}
            border={stateStyle.border}
          />
          <Badge
            label={`MQTT: ${mqttStatus}`}
            bg={mqttStatus === "Connected" ? "#0f2a3d" : "#27272a"}
            color={mqttStatus === "Connected" ? "#38bdf8" : "#a1a1aa"}
            border={mqttStatus === "Connected" ? "#0284c7" : "#52525b"}
          />
          <Badge
            label={apiConnected ? "API: OK" : "API: DOWN"}
            bg={apiConnected ? "#14532d" : "#450a0a"}
            color={apiConnected ? "#86efac" : "#fca5a5"}
            border={apiConnected ? "#15803d" : "#b91c1c"}
          />
        </div>
      </header>

      {/* Alert Banners */}
      {estopLatched && (
        <Banner
          bg="#450a0a"
          border="#dc2626"
          color="#fecaca"
          pulse
          text="EMERGENCY STOP LATCHED — Pump relay forced OFF. Verify physical safety and press Reset."
        />
      )}
      {faultLockout && !estopLatched && (
        <Banner
          bg="#2e1065"
          border="#7c3aed"
          color="#ddd6fe"
          pulse
          text="FAULT LOCKOUT — Pump disabled due to sensor timeout or dry-run interlock. Inspect hardware and press Reset."
        />
      )}
      {sensorStale && deviceOnline && (
        <Banner
          bg="#451a03"
          border="#d97706"
          color="#fde68a"
          text="SENSOR STALE WARNING — No valid soil moisture reading received recently (>10s)."
        />
      )}
      {apiError && (
        <Banner
          bg="#1e293b"
          border="#64748b"
          color="#cbd5e1"
          text={`Backend API notice: ${apiError}. Live MQTT telemetry remains visible when connected.`}
        />
      )}
      {actionMsg && (
        <Banner
          bg={actionMsg.type === "error" ? "#3f1414" : "#0f2f1e"}
          border={actionMsg.type === "error" ? "#ef4444" : "#22c55e"}
          color={actionMsg.type === "error" ? "#fca5a5" : "#86efac"}
          text={actionMsg.text}
        />
      )}

      {/* Primary KPI Grid */}
      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(195px, 1fr))",
          gap: "1rem",
          marginBottom: "1.5rem",
        }}
      >
        <KpiCard
          label="Soil Moisture"
          value={moisture !== null ? `${Number(moisture).toFixed(1)}%` : "--"}
          sub={`Target: ${thrLow}% – ${thrHigh}%`}
          accent={
            moisture === null
              ? "#64748b"
              : moisture < thrLow
                ? "#f59e0b"
                : moisture >= thrHigh
                  ? "#22c55e"
                  : "#38bdf8"
          }
        />
        <KpiCard
          label="Pump / Relay"
          value={relayOn ? "ON" : "OFF"}
          sub={relayOn ? `Active (${live?.trigger_type || "auto"})` : "Safe / de-energized"}
          accent={relayOn ? "#4ade80" : "#94a3b8"}
        />
        <KpiCard
          label="Mode"
          value={mode.toUpperCase()}
          sub={mode === "auto" ? "Closed-loop active" : "Operator override"}
          accent={mode === "auto" ? "#38bdf8" : "#c084fc"}
        />
        <KpiCard
          label="Cooldown Timer"
          value={inCooldown ? `${cooldownCountdown}s` : "Ready"}
          sub={`Configured: ${cooldownDuration}s`}
          accent={inCooldown ? "#fbbf24" : "#4ade80"}
        />
        <KpiCard
          label="Water Tank"
          value={waterLevel !== null ? `${Number(waterLevel).toFixed(0)}%` : "--"}
          sub={waterLevel !== null && waterLevel < 10 ? "LOW — dry-run block" : "Min interlock: 10%"}
          accent={waterLevel !== null && waterLevel < 10 ? "#ef4444" : "#60a5fa"}
        />
        <KpiCard
          label="Ambient (DHT22)"
          value={temperature !== null ? `${Number(temperature).toFixed(1)}°C` : "--"}
          sub={humidity !== null ? `Humidity: ${Number(humidity).toFixed(0)}%` : "Optional sensor"}
          accent="#a78bfa"
        />
      </section>

      {/* Live Moisture Chart */}
      <section style={panelStyle}>
        <div style={panelHeaderStyle}>
          <h2 style={panelTitleStyle}>Live Soil Moisture</h2>
          <span style={{ fontSize: "0.78rem", color: "#64748b" }}>
            Last {history.length} readings · Low {thrLow}% · High {thrHigh}%
          </span>
        </div>
        <div style={{ width: "100%", height: 240 }}>
          {history.length === 0 ? (
            <div style={emptyChartStyle}>Waiting for soil moisture telemetry...</div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={history} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
                <XAxis dataKey="time" stroke="#64748b" fontSize={11} />
                <YAxis domain={[0, 100]} stroke="#64748b" fontSize={11} unit="%" />
                <Tooltip
                  contentStyle={{
                    background: "#111827",
                    border: "1px solid #334155",
                    borderRadius: "8px",
                    fontSize: "0.8rem",
                  }}
                />
                <ReferenceLine y={thrLow} stroke="#f59e0b" strokeDasharray="5 5" label={{ value: "Low", fill: "#f59e0b", fontSize: 11 }} />
                <ReferenceLine y={thrHigh} stroke="#22c55e" strokeDasharray="5 5" label={{ value: "High", fill: "#22c55e", fontSize: 11 }} />
                <Line
                  type="monotone"
                  dataKey="moisture"
                  stroke="#38bdf8"
                  strokeWidth={2.5}
                  dot={false}
                  isAnimationActive={false}
                  connectNulls={false}
                />
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </section>

      {/* Control Console & Configuration */}
      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
          gap: "1rem",
          marginBottom: "1.5rem",
        }}
      >
        {/* Mode & Manual Pump Control */}
        <div style={panelStyle}>
          <h2 style={{ ...panelTitleStyle, marginBottom: "1rem" }}>Pump & Mode Controls</h2>

          <div style={{ marginBottom: "1.25rem" }}>
            <div style={subLabelStyle}>Operating Mode</div>
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <button
                type="button"
                disabled={!deviceOnline || estopLatched || busyAction !== null}
                onClick={() => sendControlRequest("/api/control/mode", { mode: "auto" }, "Auto mode")}
                style={toggleBtnStyle(mode === "auto", "#0284c7")}
              >
                AUTO
              </button>
              <button
                type="button"
                disabled={!deviceOnline || estopLatched || busyAction !== null}
                onClick={() => sendControlRequest("/api/control/mode", { mode: "manual" }, "Manual mode")}
                style={toggleBtnStyle(mode === "manual", "#7c3aed")}
              >
                MANUAL
              </button>
            </div>
          </div>

          <div style={{ marginBottom: "1.25rem" }}>
            <div style={subLabelStyle}>Manual Pump Override</div>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={Boolean(startDisabledReason) || busyAction !== null}
                onClick={() => sendControlRequest("/api/control/pump", { action: "start" }, "Start pump")}
                style={actionBtnStyle("#16a34a")}
              >
                Start Pump
              </button>
              <button
                type="button"
                disabled={Boolean(stopDisabledReason) || busyAction !== null}
                onClick={() => sendControlRequest("/api/control/pump", { action: "stop" }, "Stop pump")}
                style={actionBtnStyle("#475569")}
              >
                Stop Pump
              </button>
            </div>
            {startDisabledReason && (
              <p style={{ margin: "8px 0 0", fontSize: "0.78rem", color: "#fbbf24" }}>
                Start blocked: {startDisabledReason}
              </p>
            )}
          </div>

          <div style={{ borderTop: "1px solid #1f2937", paddingTop: "1rem" }}>
            <div style={subLabelStyle}>Emergency Safety Interlock</div>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => sendControlRequest("/api/control/estop", { action: "trigger" }, "Emergency stop")}
                style={{
                  ...actionBtnStyle("#dc2626"),
                  fontWeight: 700,
                  letterSpacing: "0.03em",
                }}
              >
                EMERGENCY STOP
              </button>
              <button
                type="button"
                disabled={!deviceOnline || (!estopLatched && !faultLockout) || busyAction !== null}
                onClick={() => sendControlRequest("/api/control/estop", { action: "reset" }, "Reset interlock")}
                style={actionBtnStyle("#d97706")}
              >
                Reset Latch
              </button>
            </div>
          </div>
        </div>

        {/* Threshold & Safety Timer Config */}
        <div style={panelStyle}>
          <div style={panelHeaderStyle}>
            <h2 style={panelTitleStyle}>Irrigation Configuration</h2>
            <span style={{ fontSize: "0.75rem", color: "#64748b" }}>
              Live: {thrLow}%–{thrHigh}% / {maxDuration}s / {cooldownDuration}s
            </span>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "0.85rem",
              marginBottom: "1rem",
            }}
          >
            <ConfigField
              label="Threshold Low (%)"
              value={draftLow}
              onChange={setDraftLow}
              min={0}
              max={99}
            />
            <ConfigField
              label="Threshold High (%)"
              value={draftHigh}
              onChange={setDraftHigh}
              min={1}
              max={100}
            />
            <ConfigField
              label="Max Duration (s)"
              value={draftMaxDur}
              onChange={setDraftMaxDur}
              min={1}
              max={600}
            />
            <ConfigField
              label="Cooldown (s)"
              value={draftCooldown}
              onChange={setDraftCooldown}
              min={0}
              max={3600}
            />
          </div>

          <button
            type="button"
            disabled={!deviceOnline || busyAction !== null}
            onClick={handleSaveConfig}
            style={actionBtnStyle("#2563eb")}
          >
            Apply Configuration
          </button>
          <p style={{ margin: "10px 0 0", fontSize: "0.76rem", color: "#64748b" }}>
            Hard safety limits (max duration, dry-run interlock, E-stop) remain enforced on the ESP32 even if Wi-Fi drops.
          </p>
        </div>
      </section>

      {/* Watering History Table */}
      <section style={panelStyle}>
        <div style={panelHeaderStyle}>
          <h2 style={panelTitleStyle}>Watering Event History</h2>
          <button
            type="button"
            onClick={fetchWateringHistory}
            style={{
              background: "#1f2937",
              border: "1px solid #334155",
              color: "#cbd5e1",
              borderRadius: "6px",
              padding: "4px 10px",
              fontSize: "0.75rem",
              cursor: "pointer",
            }}
          >
            Refresh
          </button>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr style={{ background: "#111827" }}>
                {["Start", "End", "Duration", "Trigger", "Stop Reason"].map((col) => (
                  <th key={col} style={thStyle}>
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {wateringEvents.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ ...tdStyle, textAlign: "center", color: "#64748b" }}>
                    No watering events recorded yet.
                  </td>
                </tr>
              ) : (
                wateringEvents.map((ev) => (
                  <tr key={ev.id} style={{ borderTop: "1px solid #1f2937" }}>
                    <td style={tdStyle}>{formatDateTime(ev.start_time)}</td>
                    <td style={tdStyle}>{ev.end_time ? formatDateTime(ev.end_time) : "Running..."}</td>
                    <td style={tdStyle}>
                      {ev.duration_seconds !== null && ev.duration_seconds !== undefined
                        ? `${ev.duration_seconds}s`
                        : "--"}
                    </td>
                    <td style={tdStyle}>
                      <span
                        style={{
                          padding: "2px 8px",
                          borderRadius: "10px",
                          fontSize: "0.72rem",
                          background: ev.trigger_type === "manual" ? "#3b0764" : "#082f49",
                          color: ev.trigger_type === "manual" ? "#d8b4fe" : "#7dd3fc",
                        }}
                      >
                        {ev.trigger_type}
                      </span>
                    </td>
                    <td style={tdStyle}>
                      {ev.stop_reason ? (
                        <span
                          style={{
                            padding: "2px 8px",
                            borderRadius: "10px",
                            fontSize: "0.72rem",
                            background:
                              ev.stop_reason === "threshold_met"
                                ? "#14532d"
                                : ev.stop_reason === "estop" || ev.stop_reason === "sensor_fault" || ev.stop_reason === "pump_fault"
                                  ? "#450a0a"
                                  : "#451a03",
                            color:
                              ev.stop_reason === "threshold_met"
                                ? "#86efac"
                                : ev.stop_reason === "estop" || ev.stop_reason === "sensor_fault" || ev.stop_reason === "pump_fault"
                                  ? "#fca5a5"
                                  : "#fde68a",
                          }}
                        >
                          {STOP_REASON_LABELS[ev.stop_reason] || ev.stop_reason}
                        </span>
                      ) : (
                        <span style={{ color: "#4ade80", fontSize: "0.75rem" }}>In progress</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Footer Telemetry */}
      <footer
        style={{
          background: "#131722",
          border: "1px solid #1f2937",
          borderRadius: "10px",
          padding: "0.75rem 1.25rem",
          display: "flex",
          gap: "1.5rem",
          flexWrap: "wrap",
          fontSize: "0.8rem",
          color: "#94a3b8",
        }}
      >
        <span>Device: {backendStatus?.device_id || live?.device_id || "agriedge-01"}</span>
        <span>Last seen: {secondsAgo !== null ? `${secondsAgo}s ago` : "Never"}</span>
        {live?.wifi_rssi !== undefined && <span>Wi-Fi: {live.wifi_rssi} dBm</span>}
        {live?.uptime !== undefined && <span>Uptime: {live.uptime}s</span>}
        {live?.free_heap !== undefined && <span>Free Heap: {live.free_heap} KB</span>}
      </footer>
    </div>
  );
}

// ==========================================================================
// Sub-components & Shared Styles
// ==========================================================================
function Badge({ label, bg, color, border }) {
  return (
    <span
      style={{
        padding: "5px 12px",
        borderRadius: "999px",
        fontSize: "0.74rem",
        fontWeight: 600,
        letterSpacing: "0.03em",
        background: bg,
        color,
        border: `1px solid ${border}`,
      }}
    >
      {label}
    </span>
  );
}

function Banner({ bg, border, color, text, pulse }) {
  return (
    <div
      style={{
        background: bg,
        border: `1px solid ${border}`,
        color,
        borderRadius: "10px",
        padding: "12px 16px",
        marginBottom: "1rem",
        fontSize: "0.875rem",
        fontWeight: 500,
        animation: pulse ? "pulse 2s infinite" : undefined,
      }}
    >
      {text}
    </div>
  );
}

function KpiCard({ label, value, sub, accent }) {
  return (
    <div
      style={{
        background: "#131722",
        border: `1px solid ${accent}44`,
        borderRadius: "12px",
        padding: "1.1rem 1.25rem",
      }}
    >
      <p style={{ margin: "0 0 6px", fontSize: "0.75rem", color: "#94a3b8", textTransform: "uppercase", letterSpacing: "0.05em" }}>
        {label}
      </p>
      <p style={{ margin: "0 0 4px", fontSize: "1.8rem", fontWeight: 700, color: accent }}>
        {value}
      </p>
      <p style={{ margin: 0, fontSize: "0.76rem", color: "#64748b" }}>{sub}</p>
    </div>
  );
}

function ConfigField({ label, value, onChange, min, max }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "0.78rem", color: "#94a3b8" }}>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={{
          background: "#0b0e14",
          border: "1px solid #334155",
          borderRadius: "6px",
          color: "#f8fafc",
          padding: "8px 10px",
          fontSize: "0.9rem",
        }}
      />
    </label>
  );
}

const panelStyle = {
  background: "#131722",
  border: "1px solid #1f2937",
  borderRadius: "12px",
  padding: "1.25rem",
  marginBottom: "1.5rem",
};

const panelHeaderStyle = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "0.5rem",
  marginBottom: "1rem",
};

const panelTitleStyle = {
  margin: 0,
  fontSize: "1rem",
  fontWeight: 600,
  color: "#f1f5f9",
};

const subLabelStyle = {
  fontSize: "0.75rem",
  color: "#94a3b8",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  marginBottom: "8px",
};

const emptyChartStyle = {
  height: "100%",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "#64748b",
  fontSize: "0.875rem",
};

const tableStyle = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "0.85rem",
};

const thStyle = {
  padding: "10px 14px",
  textAlign: "left",
  color: "#94a3b8",
  fontWeight: 600,
  fontSize: "0.75rem",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};

const tdStyle = {
  padding: "10px 14px",
  color: "#cbd5e1",
};

function actionBtnStyle(bg) {
  return {
    background: bg,
    color: "#fff",
    border: "none",
    borderRadius: "6px",
    padding: "9px 16px",
    fontSize: "0.85rem",
    fontWeight: 600,
    cursor: "pointer",
  };
}

function toggleBtnStyle(active, activeColor) {
  return {
    background: active ? activeColor : "#1f2937",
    color: active ? "#fff" : "#94a3b8",
    border: `1px solid ${active ? activeColor : "#334155"}`,
    borderRadius: "6px",
    padding: "8px 18px",
    fontSize: "0.82rem",
    fontWeight: 600,
    cursor: "pointer",
  };
}
