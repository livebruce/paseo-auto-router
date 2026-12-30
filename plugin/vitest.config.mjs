import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The plugin reads and clears files under the daemon's home when it starts, so tests get one of their own.
export default defineConfig({ test: { env: { PASEO_HOME: join(tmpdir(), `auto-router-unit-${process.pid}`) } } });
