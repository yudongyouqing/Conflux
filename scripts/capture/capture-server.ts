/** Isolated HTTP server for the screenshot capture rig (discovery & federation disabled). */
import { startHttpServer } from "../../apps/server/src/http/server.js";

async function main(): Promise<void> {
  const port = Number(process.env.CONFLUX_PORT || "19627");
  const overrideDataDir = process.env.CONFLUX_HOME;

  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir,
    discoveryOptions: { enabled: false, enableMicaAutoMatch: false },
    federationOptions: { enabled: false, useTailscaleDetector: false },
  });

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
