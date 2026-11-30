"use strict";

const { join } = require("node:path");
const { loadEnvFile } = require("node:process");

function loadDatabaseUrl() {
  for (const filename of [".env.local", ".env"]) {
    try {
      loadEnvFile(join(__dirname, "..", filename));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return process.env.DATABASE_URL?.trim();
}

function createDatabase(connectionString) {
  if (!connectionString) return null;
  const { neon } = require("@neondatabase/serverless");
  const sql = neon(connectionString);
  const queryOptions = () => ({ fetchOptions: { signal: AbortSignal.timeout(15_000) } });
  let ready;

  function prepareTracking() {
    ready ??= sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(hashtext('public.projecttrace_tracking_events'))`,
      tx`CREATE TABLE IF NOT EXISTS public.projecttrace_tracking_events (
        id uuid PRIMARY KEY,
        occurred_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        action text NOT NULL,
        employee_id text NOT NULL,
        details jsonb NOT NULL
      )`,
    ], queryOptions()).catch((error) => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  return {
    async check() {
      await sql.query("SELECT 1", [], queryOptions());
    },
    async appendTracking({ id, time, action, employeeId, details }) {
      await prepareTracking();
      await sql.query(`INSERT INTO public.projecttrace_tracking_events
        (id, occurred_at, action, employee_id, details)
        VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT (id) DO NOTHING`,
      [id, time, action, employeeId, JSON.stringify(details)], queryOptions());
    },
  };
}

module.exports = { createDatabase, loadDatabaseUrl };
