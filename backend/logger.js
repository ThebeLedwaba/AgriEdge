const pino = require("pino");

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  timestamp: () => `,"time":"${new Date().toISOString()}"`,
  base: {
    service: "agriedge-backend",
  },
  formatters: {
    level(label) {
      return { level: label };
    },
  },
});

/**
 * Create a structured child logger carrying consistent operational fields.
 */
function eventLogger({ deviceId = null, event = null, requestId = null } = {}) {
  const bindings = {};
  if (deviceId) bindings.deviceId = deviceId;
  if (event) bindings.event = event;
  if (requestId) bindings.requestId = requestId;
  return logger.child(bindings);
}

module.exports = {
  logger,
  eventLogger,
};
