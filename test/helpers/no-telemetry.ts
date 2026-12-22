// Imported first by tests that reach sendTelemetry: config is read once at startup, so set it before.
process.env.TELEMETRY_ENABLED = 'false';
