// test/setup.ts — preloaded by bunfig.toml. db.ts requires DATABASE_URL;
// postgres.js connects lazily, so unit tests never open a connection.
process.env.DATABASE_URL ??= "postgres://unit:unit@127.0.0.1:1/unit";
process.env.OTEL_ENABLED = "false";
