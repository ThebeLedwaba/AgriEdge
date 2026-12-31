const test = require("node:test");
const assert = require("node:assert/strict");
const { createDatabase } = require("../db");
const { createApp, runWatchdogCheck } = require("../server");

async function startTestServer({ mqttConnected = true } = {}) {
  const store = createDatabase(":memory:");
  const published = [];
  const mqttMock = {
    connected: mqttConnected,
  };

  const app = createApp({
    store,
    mqttClient: mqttMock,
    deviceId: "agriedge-01",
    publishControl: (topic, message) => {
      published.push({ topic, payload: JSON.parse(message) });
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store,
    published,
    mqttMock,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    },
  };
}

test("GET /health returns lightweight liveness without DB checks", async () => {
  const ctx = await startTestServer({ mqttConnected: false });
  try {
    const res = await fetch(`${ctx.baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
    assert.equal(typeof body.uptime, "number");
    assert.ok(res.headers.get("x-request-id"));
  } finally {
    await ctx.close();
  }
});

test("GET /ready returns 503 when MQTT is disconnected and 200 when ready", async () => {
  const ctx = await startTestServer({ mqttConnected: false });
  try {
    const res1 = await fetch(`${ctx.baseUrl}/ready`);
    assert.equal(res1.status, 503);
    const body1 = await res1.json();
    assert.equal(body1.checks.sqlite, "ok");
    assert.equal(body1.checks.mqtt, "disconnected");

    ctx.mqttMock.connected = true;
    const res2 = await fetch(`${ctx.baseUrl}/ready`);
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.status, "ready");
  } finally {
    await ctx.close();
  }
});

test("defensive checks reject manual pump start when offline, cooldown, estop, or auto mode", async () => {
  const ctx = await startTestServer();
  try {
    // Offline by default
    let res = await fetch(`${ctx.baseUrl}/api/control/pump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(res.status, 409);

    // Online in COOLDOWN
    ctx.store.recordTelemetry({
      device_id: "agriedge-01",
      moisture: 30,
      water_level: 80,
      state: "COOLDOWN",
      mode: "manual",
      relay_state: 0,
      cooldown_remaining: 90,
      sensor_valid: true,
    });
    res = await fetch(`${ctx.baseUrl}/api/control/pump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "COOLDOWN_ACTIVE");

    // Online in AUTO mode
    ctx.store.recordTelemetry({
      device_id: "agriedge-01",
      moisture: 30,
      water_level: 80,
      state: "IDLE",
      mode: "auto",
      relay_state: 0,
      sensor_valid: true,
    });
    res = await fetch(`${ctx.baseUrl}/api/control/pump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "NOT_MANUAL_MODE");

    // Online in MANUAL IDLE -> allowed
    ctx.store.recordTelemetry({
      device_id: "agriedge-01",
      moisture: 30,
      water_level: 80,
      state: "IDLE",
      mode: "manual",
      relay_state: 0,
      sensor_valid: true,
    });
    res = await fetch(`${ctx.baseUrl}/api/control/pump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(res.status, 200);
    assert.equal(ctx.published.at(-1).payload.command, "manual_pump");
    assert.equal(ctx.published.at(-1).payload.value, true);

    // Engage E-stop -> blocks manual start
    res = await fetch(`${ctx.baseUrl}/api/control/estop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "trigger" }),
    });
    assert.equal(res.status, 200);

    res = await fetch(`${ctx.baseUrl}/api/control/pump`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "ESTOP_LATCHED");
  } finally {
    await ctx.close();
  }
});

test("watering_events tracks lifecycle and watchdog closes open event offline", async () => {
  const ctx = await startTestServer();
  try {
    const t0 = new Date(Date.now() - 20000).toISOString();
    const t1 = new Date(Date.now() - 15000).toISOString();

    ctx.store.recordTelemetry(
      {
        device_id: "agriedge-01",
        moisture: 28,
        water_level: 75,
        state: "WATERING",
        mode: "auto",
        relay_state: 1,
        trigger_type: "auto",
        sensor_valid: true,
      },
      t0
    );

    ctx.store.recordTelemetry(
      {
        device_id: "agriedge-01",
        moisture: 56,
        water_level: 70,
        state: "COOLDOWN",
        mode: "auto",
        relay_state: 0,
        stop_reason: "threshold_met",
        cooldown_remaining: 120,
        sensor_valid: true,
      },
      t1
    );

    let res = await fetch(`${ctx.baseUrl}/api/history/watering`);
    assert.equal(res.status, 200);
    let events = await res.json();
    assert.equal(events.length, 1);
    assert.equal(events[0].trigger_type, "auto");
    assert.equal(events[0].stop_reason, "threshold_met");
    assert.equal(events[0].duration_seconds, 5);

    // Open a new watering event then trigger backend watchdog timeout (>10s)
    const staleStart = new Date(Date.now() - 15000).toISOString();
    ctx.store.recordTelemetry(
      {
        device_id: "agriedge-01",
        moisture: 30,
        water_level: 65,
        state: "WATERING",
        mode: "manual",
        relay_state: 1,
        trigger_type: "manual",
        sensor_valid: true,
      },
      staleStart
    );

    const tripped = runWatchdogCheck(ctx.store, "agriedge-01", 10000, Date.now());
    assert.equal(tripped, true);

    const status = await (await fetch(`${ctx.baseUrl}/api/status`)).json();
    assert.equal(status.online, false);
    assert.equal(status.relay_state, false);

    events = await (await fetch(`${ctx.baseUrl}/api/history/watering`)).json();
    assert.equal(events[0].trigger_type, "manual");
    assert.equal(events[0].stop_reason, "offline_watchdog");
  } finally {
    await ctx.close();
  }
});

test("POST /api/config validates ranges before publishing", async () => {
  const ctx = await startTestServer();
  try {
    ctx.store.recordTelemetry({
      device_id: "agriedge-01",
      moisture: 42,
      water_level: 80,
      state: "IDLE",
      mode: "auto",
      relay_state: 0,
      sensor_valid: true,
    });

    // Invalid: low >= high
    let res = await fetch(`${ctx.baseUrl}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threshold_low: 60, threshold_high: 50 }),
    });
    assert.equal(res.status, 400);

    // Valid update
    res = await fetch(`${ctx.baseUrl}/api/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threshold_low: 32,
        threshold_high: 58,
        max_duration: 45,
        cooldown_duration: 90,
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(ctx.published.at(-1).payload, {
      command: "thresholds",
      low: 32,
      high: 58,
      max_duration: 45,
      cooldown: 90,
    });
  } finally {
    await ctx.close();
  }
});
