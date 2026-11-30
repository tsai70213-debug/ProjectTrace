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
  let workbookTableReady;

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

  function prepareWorkbooks() {
    workbookTableReady ??= sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(hashtext('public.projecttrace_workbooks'))`,
      tx`CREATE TABLE IF NOT EXISTS public.projecttrace_workbooks (
        filename text NOT NULL,
        sha256 text NOT NULL,
        byte_size integer NOT NULL,
        contents bytea NOT NULL,
        employee_id text NOT NULL,
        imported_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (filename, sha256)
      )`,
    ], queryOptions()).catch((error) => {
      workbookTableReady = undefined;
      throw error;
    });
    return workbookTableReady;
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
    async saveWorkbook({ filename, sha256, bytes, employeeId }) {
      await prepareWorkbooks();
      await sql.query(`INSERT INTO public.projecttrace_workbooks
        (filename, sha256, byte_size, contents, employee_id)
        VALUES ($1, $2, $3, decode($4, 'base64'), $5)
        ON CONFLICT (filename, sha256) DO UPDATE
        SET employee_id = EXCLUDED.employee_id, imported_at = now()`,
      [filename, sha256, bytes.length, bytes.toString("base64"), employeeId], queryOptions());
    },
  };
}

module.exports = { createDatabase, loadDatabaseUrl };
