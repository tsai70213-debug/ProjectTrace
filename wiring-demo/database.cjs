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
  let sharedTablesReady;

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

  function workbookUpsert(query, { filename, sha256, bytes, employeeId }) {
    return query(`INSERT INTO public.projecttrace_workbooks
      (filename, sha256, byte_size, contents, employee_id)
      VALUES ($1, $2, $3, decode($4, 'base64'), $5)
      ON CONFLICT (filename, sha256) DO UPDATE
      SET employee_id = EXCLUDED.employee_id, imported_at = now()`,
    [filename, sha256, bytes.length, bytes.toString("base64"), employeeId]);
  }

  function prepareShared() {
    sharedTablesReady ??= prepareWorkbooks().then(() => sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(hashtext('public.projecttrace_shared_workbooks'))`,
      tx`CREATE TABLE IF NOT EXISTS public.projecttrace_shared_workbooks (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        filename text NOT NULL,
        sha256 text NOT NULL,
        published_at timestamptz NOT NULL DEFAULT now(),
        withdrawn_at timestamptz,
        UNIQUE (filename, sha256),
        FOREIGN KEY (filename, sha256) REFERENCES public.projecttrace_workbooks (filename, sha256)
      )`,
      tx`CREATE TABLE IF NOT EXISTS public.projecttrace_shared_reviews (
        workbook_id uuid NOT NULL REFERENCES public.projecttrace_shared_workbooks (id),
        worksheet text NOT NULL,
        row_number integer NOT NULL,
        review_data jsonb NOT NULL,
        history jsonb NOT NULL DEFAULT '[]'::jsonb,
        employee_id text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        revision integer NOT NULL DEFAULT 1,
        PRIMARY KEY (workbook_id, worksheet, row_number)
      )`,
      tx`CREATE TABLE IF NOT EXISTS public.projecttrace_photos (
        id uuid PRIMARY KEY, workbook_id uuid NOT NULL REFERENCES public.projecttrace_shared_workbooks(id),
        worksheet text NOT NULL, line integer NOT NULL, category text NOT NULL,
        owner text NOT NULL, bytes integer NOT NULL, created timestamptz DEFAULT now(),
        ready boolean NOT NULL DEFAULT false
      )`,
      tx`ALTER TABLE public.projecttrace_photos ADD COLUMN IF NOT EXISTS blob_prefix text`,
      tx`CREATE INDEX IF NOT EXISTS projecttrace_photo_line ON public.projecttrace_photos(workbook_id,worksheet,line)`,
      tx`ALTER TABLE public.projecttrace_shared_reviews ADD COLUMN IF NOT EXISTS modification_confirmation jsonb`,
    ], queryOptions())).catch((error) => {
      sharedTablesReady = undefined;
      throw error;
    });
    return sharedTablesReady;
  }

  return {
    async photos(statement, params = [], lock = false) {
      await prepareShared();
      if (!lock) return sql.query(statement, params, queryOptions());
      const queries = [
        sql.query("SELECT pg_advisory_xact_lock(hashtext('projecttrace_photos'))", []),
        sql.query(statement, params)
      ];
      return (await sql.transaction(queries, queryOptions()))[1];
    },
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
      await workbookUpsert((query, params) => sql.query(query, params, queryOptions()), { filename, sha256, bytes, employeeId });
    },
    async publishWorkbook(file) {
      await prepareShared();
      await sql.transaction((tx) => [
        workbookUpsert(tx.query, file),
        tx`INSERT INTO public.projecttrace_shared_workbooks (filename, sha256)
          VALUES (${file.filename}, ${file.sha256}) ON CONFLICT (filename, sha256)
          DO UPDATE SET withdrawn_at = NULL`,
      ], queryOptions());
    },
    async listSharedWorkbooks() {
      await prepareShared();
      return sql.query(`SELECT id, filename, sha256 FROM public.projecttrace_shared_workbooks
        WHERE withdrawn_at IS NULL ORDER BY published_at, id`, [], queryOptions());
    },
    async getSharedWorkbook(id) {
      await prepareShared();
      const [file] = await sql.query(`SELECT encode(archive.contents, 'base64') AS contents
        FROM public.projecttrace_shared_workbooks AS shared
        JOIN public.projecttrace_workbooks AS archive USING (filename, sha256)
        WHERE shared.id = $1 AND shared.withdrawn_at IS NULL`, [id], queryOptions());
      return file && Buffer.from(file.contents, "base64");
    },
    async withdrawWorkbook(id) {
      await prepareShared();
      await sql.query(`UPDATE public.projecttrace_shared_workbooks SET withdrawn_at=now()
        WHERE id=$1 AND withdrawn_at IS NULL`, [id], queryOptions());
    },
    async listSharedReviews(id) {
      await prepareShared();
      const [book] = await sql.query(`SELECT (
          SELECT coalesce(json_agg(row_to_json(review)), '[]'::json)
          FROM (SELECT worksheet, row_number, review_data, history, employee_id, updated_at, revision
                FROM public.projecttrace_shared_reviews WHERE workbook_id=$1) AS review
        ) AS reviews FROM public.projecttrace_shared_workbooks WHERE id=$1 AND withdrawn_at IS NULL`,
      [id], queryOptions());
      return book?.reviews ?? null;
    },
    async listStatisticsPhotos() {
      await prepareShared();
      return sql.query(`SELECT p.workbook_id, p.worksheet, p.line, p.owner, p.category, p.created
        FROM public.projecttrace_photos AS p
        JOIN public.projecttrace_shared_workbooks AS w ON w.id=p.workbook_id
        WHERE p.ready AND w.withdrawn_at IS NULL`, [], queryOptions());
    },
    async listStatisticsReviews() {
      await prepareShared();
      return sql.query(`SELECT review.workbook_id, review.worksheet, review.row_number, review.review_data, review.history,
        review.revision, review.modification_confirmation
        FROM public.projecttrace_shared_reviews AS review
        JOIN public.projecttrace_shared_workbooks AS workbook ON workbook.id = review.workbook_id
        WHERE workbook.withdrawn_at IS NULL`, [], queryOptions());
    },
    async confirmModification({ id, worksheet, row, revision, checked }, employeeId) {
      await prepareShared();
      const [saved] = await sql.query(`UPDATE public.projecttrace_shared_reviews AS r
        SET modification_confirmation = CASE WHEN $5::boolean THEN
          jsonb_build_object('employeeId', $6::text, 'at', now()) ELSE NULL END, revision = revision + 1
        FROM public.projecttrace_shared_workbooks AS w
        WHERE w.id=r.workbook_id AND w.withdrawn_at IS NULL AND r.workbook_id=$1 AND r.worksheet=$2
          AND r.row_number=$3 AND r.revision=$4 AND (r.modification_confirmation IS NULL)=$5
          AND (r.review_data->>'revise'='true' OR r.review_data->>'content'='wrong'
            OR EXISTS (SELECT 1 FROM jsonb_each_text(r.review_data)
              WHERE key ~ '^lengthMode(@[0-9]+)?$' AND value IN ('increase','decrease')))
        RETURNING r.revision`, [id, worksheet, row, revision, checked, employeeId], queryOptions());
      return Boolean(saved);
    },
    async patchSharedReview({ id, worksheet, row, changes, employeeId, onlyWhenPending = [] }) {
      await Promise.all([prepareShared(), prepareTracking()]);
      // Check guarded fields against the row locked by ON CONFLICT.
      const canApply = `value IS DISTINCT FROM existing.review_data->key AND CASE
        WHEN key = 'content' AND $7::jsonb ? key
          THEN coalesce(existing.review_data->>key, 'pending') = 'pending'
        WHEN $7::jsonb ? replace(key, 'adjustment', 'lengthMode')
          THEN coalesce(existing.review_data->>replace(key, 'adjustment', 'lengthMode'), '') = ''
           AND coalesce(existing.review_data->>replace(key, 'lengthMode', 'adjustment'), '') = ''
        ELSE true END`;
      const [saved] = await sql.query(`WITH active AS (
          SELECT id, filename, sha256 FROM public.projecttrace_shared_workbooks
          WHERE id=$1 AND withdrawn_at IS NULL FOR SHARE
        ), stored AS (
          INSERT INTO public.projecttrace_shared_reviews AS existing
            (workbook_id, worksheet, row_number, review_data, employee_id, history)
          SELECT id, $2, $3, $6::jsonb || $4::jsonb, $5, jsonb_build_array(jsonb_build_object(
            'employeeId', $5::text, 'at', now(), 'changes',
            (SELECT coalesce(jsonb_agg(jsonb_build_object('field', key, 'before', $6::jsonb->key, 'after', value)), '[]'::jsonb)
             FROM jsonb_each($4::jsonb) WHERE value IS DISTINCT FROM $6::jsonb->key)
          )) FROM active WHERE true
          ON CONFLICT (workbook_id, worksheet, row_number) DO UPDATE
          SET modification_confirmation = CASE WHEN EXISTS (
            SELECT 1 FROM jsonb_each($4::jsonb) WHERE ${canApply} AND
              (key IN ('note','revise') OR (key LIKE 'adjustment%' AND
                 coalesce(existing.review_data->>key, '') IS DISTINCT FROM ($4::jsonb->>key)) OR
               (key='content' AND (value='"wrong"'::jsonb OR existing.review_data->>key='wrong')) OR
               (key LIKE 'lengthMode%' AND (value IN ('"increase"'::jsonb,'"decrease"'::jsonb)
                 OR existing.review_data->>key IN ('increase','decrease'))))
          ) THEN NULL ELSE existing.modification_confirmation END,
          (review_data, employee_id, updated_at, revision, history) = (
            SELECT existing.review_data || jsonb_object_agg(key, value), EXCLUDED.employee_id, now(),
              existing.revision + 1, existing.history || jsonb_build_array(jsonb_build_object(
                'employeeId', $5::text, 'at', now(), 'changes',
                jsonb_agg(jsonb_build_object('field', key, 'before', existing.review_data->key, 'after', value))
              )) FROM jsonb_each($4::jsonb) WHERE ${canApply}
          )
          WHERE EXISTS (SELECT 1 FROM jsonb_each($4::jsonb) WHERE ${canApply})
          RETURNING worksheet, row_number, review_data, history, employee_id, updated_at, revision
        ), tracked AS (
          INSERT INTO public.projecttrace_tracking_events (id, occurred_at, action, employee_id, details)
          SELECT gen_random_uuid(), stored.updated_at, 'review_changed', stored.employee_id,
            jsonb_build_object('workbook', active.filename, 'sha256', active.sha256, 'workbookId', active.id,
              'worksheet', stored.worksheet, 'row', stored.row_number, 'changes', stored.history -> -1 -> 'changes')
          FROM stored CROSS JOIN active
          WHERE jsonb_array_length(stored.history -> -1 -> 'changes') > 0
        ) SELECT * FROM stored`,
      [id, worksheet, row, JSON.stringify(changes), employeeId,
        JSON.stringify({ lengthMode: "", adjustment: "", content: "pending", revise: false, note: "" }),
        JSON.stringify(onlyWhenPending)], queryOptions());
      if (saved) return saved;
      const [unchanged] = await sql.query(`SELECT review.worksheet, review.row_number, review.review_data,
        review.history, review.employee_id, review.updated_at, review.revision
        FROM public.projecttrace_shared_reviews AS review
        JOIN public.projecttrace_shared_workbooks AS workbook ON workbook.id=review.workbook_id
        WHERE review.workbook_id=$1 AND review.worksheet=$2 AND review.row_number=$3 AND workbook.withdrawn_at IS NULL`,
      [id, worksheet, row], queryOptions());
      return unchanged;
    },
  };
}

module.exports = { createDatabase, loadDatabaseUrl };
