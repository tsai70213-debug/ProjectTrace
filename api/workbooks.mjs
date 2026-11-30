import databaseModule from "../wiring-demo/database.cjs";
import workbookModule from "../wiring-demo/workbook-upload.cjs";
import { reply, session } from "../wiring-demo/cloud-session.mjs";

let database;

export function POST(request) {
  const actor = session(request);
  if (!actor) return reply(401, { error: "sign_in_required" });
  if (actor.role !== "admin") return reply(403, { error: "admin_required" });
  if (request.headers.get("x-employee-id") !== encodeURIComponent(actor.employeeId)) {
    return reply(409, { error: "operator_changed" });
  }
  return workbookModule.storeWorkbookUpload(request, () => {
    database ??= databaseModule.createDatabase(process.env.DATABASE_URL?.trim());
    return database && { saveWorkbook: (file) => database.publishWorkbook({ ...file, employeeId: actor.employeeId }) };
  });
}
