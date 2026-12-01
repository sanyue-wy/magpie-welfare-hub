import { createApp } from "./app.ts";

const port = Number(process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
// E2E and debugging instances must not fire the startup catch-up sweep 50ms
// after boot: it would touch check-ins in a throwaway data directory.
const startCatchup = process.env.MAGPIE_WELFARE_HUB_NO_CATCHUP !== "1";
const app = await createApp({ port, startCatchup });
console.log(`[welfare-hub] http://127.0.0.1:${app.port}/`);
console.log(`[welfare-hub] data: ${app.paths.dataDir}`);
console.log(`[welfare-hub] startup catch-up: ${startCatchup ? "on" : "off"}`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
