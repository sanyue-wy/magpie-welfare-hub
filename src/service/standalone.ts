import { createApp } from "./app.ts";

const port = Number(process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
const app = await createApp({ port });
console.log(`[welfare-hub] http://127.0.0.1:${app.port}/`);
console.log(`[welfare-hub] data: ${app.paths.dataDir}`);

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
