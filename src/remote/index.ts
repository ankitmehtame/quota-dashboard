import { runRemotePublisher } from "./publisher.js";
import { formatLocalTimestamp } from "../lib/daily-logger.js";

let publisher: Awaited<ReturnType<typeof runRemotePublisher>>;
try {
  publisher = await runRemotePublisher();
} catch (error) {
  // Configuration mistakes stop the agent at startup. Messages name settings, never their values.
  console.error(`[${formatLocalTimestamp(new Date())}] remote agent failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
let shuttingDown = false;

const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[${formatLocalTimestamp(new Date())}] remote agent stopping on ${signal}`);
  try {
    await publisher.stop();
  } finally {
    await publisher.closeLog(2_000);
    process.exit(0);
  }
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
