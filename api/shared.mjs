import databaseModule from "../wiring-demo/database.cjs";
import { noStore, reply, sameOrigin, session } from "../wiring-demo/cloud-session.mjs";

const validId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const editable = new Set(["content", "revise", "note"]);
const lengthField = /^(?:lengthMode|adjustment)(@([1-9]\d{0,6}))?$/;
let database;

async function handle(request, operation, { administrator = false } = {}) {
  const actor = session(request);
  if (!actor) return reply(401, { error: "sign_in_required" });
  const expectedOperator = request.headers.get("x-projecttrace-operator");
  if (expectedOperator && expectedOperator !== encodeURIComponent(actor.employeeId)) {
    return reply(409, { error: "operator_changed" });
  }
  if (request.method !== "GET" && !sameOrigin(request)) return reply(403, { error: "origin" });
  if (administrator && actor.role !== "admin") return reply(403, { error: "admin_required" });
  try {
    database ??= databaseModule.createDatabase(process.env.DATABASE_URL?.trim());
    if (!database) return reply(503, { error: "unavailable" });
    return await operation(database, new URL(request.url).searchParams, actor);
  } catch {
    console.error("ProjectTrace shared data operation failed.");
    return reply(503, { error: "unavailable" });
  }
}

export function GET(request) {
  const statistic = new URL(request.url).searchParams.get("view") === "statistics";
  return handle(request, async (db, params) => {
    if (statistic && params.get("photos") === "1") {
      const [reviews, photos] = await Promise.all([db.listStatisticsReviews(), db.listStatisticsPhotos()]);
      return reply(200, { reviews, photos });
    }
    if (statistic) return reply(200, await db.listStatisticsReviews());
    const view = params.get("view");
    if (view === "workbooks") return reply(200, await db.listSharedWorkbooks());
    const id = params.get("id");
    if (!validId.test(id ?? "")) return reply(400, { error: "workbook_id" });
    if (view === "reviews") {
      const reviews = await db.listSharedReviews(id);
      return reviews ? reply(200, reviews) : reply(404, { error: "not_found" });
    }
    if (view === "file") {
      const contents = await db.getSharedWorkbook(id);
      return contents
        ? new Response(contents, { headers: { ...noStore, "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff" } })
        : reply(404, { error: "not_found" });
    }
    return reply(400, { error: "view" });
  }, { administrator: statistic });
}

function validChanges(changes) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return false;
  const keys = Object.keys(changes);
  if (!keys.length) return false;
  const lengthSuffixes = new Set();
  for (const key of keys) {
    if (editable.has(key)) continue;
    const match = key.match(lengthField);
    if (!match || Number(match[2]) > 1048576) return false;
    lengthSuffixes.add(match[1] ?? "");
  }
  if ("content" in changes && !["pending", "correct", "wrong"].includes(changes.content)) return false;
  if ("revise" in changes && typeof changes.revise !== "boolean") return false;
  if ("note" in changes && (typeof changes.note !== "string" || changes.note.length > 4000)) return false;
  for (const suffix of lengthSuffixes) {
    const lengthMode = changes["lengthMode" + suffix];
    const adjustment = changes["adjustment" + suffix];
    if (!["", "same", "increase", "decrease"].includes(lengthMode)
      || typeof adjustment !== "string" || adjustment.length > 32) return false;
    if (adjustment && (!["increase", "decrease"].includes(lengthMode) || !Number.isFinite(Number(adjustment))
      || Number(adjustment) <= 0)) return false;
  }
  return true;
}

export function PATCH(request) {
  return handle(request, async (db, _params, { employeeId }) => {
    let patch;
    try {
      const body = await request.text();
      if (body.length > 8500) return reply(413, { error: "too_large" });
      patch = JSON.parse(body);
    } catch {
      return reply(400, { error: "body" });
    }
    const { id, worksheet, row, changes, onlyWhenPending = [] } = patch ?? {};
    if (typeof id !== "string" || !validId.test(id) || typeof worksheet !== "string"
      || !worksheet || worksheet.length > 31 || !Number.isInteger(row) || row < 1 || row > 1048576
      || !validChanges(changes)) return reply(400, { error: "review" });
    if (!Array.isArray(onlyWhenPending) || onlyWhenPending.some((field) =>
      typeof field !== "string" || !Object.hasOwn(changes, field) ||
      (field === "content" ? changes.content !== "correct" : !field.startsWith("lengthMode") || changes[field] !== "same"))) {
      return reply(400, { error: "review" });
    }
    const saved = await db.patchSharedReview({ id, worksheet, row, changes, employeeId, onlyWhenPending });
    return saved ? reply(200, saved) : reply(404, { error: "not_found" });
  });
}

export function POST(request) {
  return handle(request, async (db, params, actor) => {
    if (params.get("view") !== "confirmation") return reply(400, { error: "view" });
    const data = await request.json().catch(() => null);
    if (!data || !validId.test(data.id ?? "") || typeof data.worksheet !== "string" ||
      !data.worksheet.length || data.worksheet.length > 31 || !Number.isInteger(data.row) ||
      data.row < 1 || data.row > 1048576 || !Number.isSafeInteger(data.revision) ||
      data.revision < 1 || typeof data.checked !== "boolean") return reply(400, { error: "confirmation" });
    return await db.confirmModification(data, actor.employeeId)
      ? reply(200, { saved: true }) : reply(412, { error: "review_changed" });
  }, { administrator: true });
}

export function DELETE(request) {
  return handle(request, async (db, params) => {
    const id = params.get("id");
    if (!validId.test(id ?? "")) return reply(400, { error: "workbook_id" });
    await db.withdrawWorkbook(id);
    return new Response(null, { status: 204, headers: noStore });
  }, { administrator: true });
}
