import pino from "pino";

const dest =
  process.env.CONFLUX_LOG_FILE && process.env.CONFLUX_LOG_FILE.length > 0
    ? pino.destination(process.env.CONFLUX_LOG_FILE)
    : pino.destination(2);

export const logger = pino(
  {
    name: "conflux",
    level: process.env.CONFLUX_LOG_LEVEL || "info",
    base: undefined,
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  dest,
);

// Reconfigure level at runtime (used by CLI flags).
export function setLogLevel(level: string): void {
  logger.level = level;
}
