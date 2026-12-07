import databaseModule from "../wiring-demo/database.cjs";
import trackingModule from "../wiring-demo/tracking-event.cjs";
import { session } from "../wiring-demo/cloud-session.mjs";

const { createDatabase } = databaseModule;
const { maxEventBytes, validateTrackingEvent } = trackingModule;
const headers = { "Cache-Control": "no-store" };
let database;

export async function POST(request) {
  if (request.headers.get("origin") !== new URL(request.url).origin) {
    return new Response(null, { status: 403, headers });
  }
  const actor = session(request);
  if (!actor) return new Response(null, { status: 401, headers });
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return new Response(null, { status: 415, headers });
  }
  if (Number(request.headers.get("content-length")) > maxEventBytes) {
    return new Response(null, { status: 413, headers });
  }
  let entry;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > maxEventBytes) return new Response(null, { status: 413, headers });
    entry = validateTrackingEvent(JSON.parse(body));
  } catch {
    return new Response(null, { status: 400, headers });
  }
  if (!entry) return new Response(null, { status: 400, headers });
  if (entry.employeeId !== actor.employeeId) return new Response(null, { status: 403, headers });
  if (entry.action === "report_export" && entry.details.revised === true && actor.role !== "admin") {
    return new Response(null, { status: 403, headers });
  }

  try {
    database ??= createDatabase(process.env.DATABASE_URL?.trim());
    if (!database) return new Response(null, { status: 503, headers });
    await database.appendTracking(entry);
    return new Response(null, { status: 204, headers });
  } catch {
    console.error("Could not save tracking event to Neon.");
    return new Response(null, { status: 503, headers });
  }
}
