import pino from "pino";
import { loadConfig } from "./config.js";
import { createPool } from "./lib/pool.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";

const name = process.argv[2];
if (!name) {
  console.error("usage: keys:create <name>");
  process.exit(1);
}
const config = loadConfig();
const pool = createPool(config, pino({ level: config.LOG_LEVEL }), "session-to-ticket-keys");
try {
  // Printed once; only the SHA-256 hash is stored.
  console.log(await new ApiKeyRepository(pool).create(name));
} finally {
  await pool.end();
}
