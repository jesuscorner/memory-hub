// test/setup.ts — preloaded by bunfig.toml. Gives config.ts the required
// variables so modules that import it can be loaded without a database.
// postgres.js connects lazily, so no connection is ever opened by unit tests.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unit:unit@127.0.0.1:1/unit";
process.env.BOOTSTRAP_ADMIN_TOKEN ??= "unit-test-bootstrap-token-0123456789abcdef";
process.env.METRICS_TOKEN ??= "unit-test-metrics-token-0123456789abcdef";
process.env.OTEL_ENABLED = "false";
process.env.BLOBS_DIR ??= mkdtempSync(join(tmpdir(), "memhub-blobs-"));
