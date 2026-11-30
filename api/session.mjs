import { login, noStore, reply, sameOrigin, session, sessionCookie } from "../wiring-demo/cloud-session.mjs";

export function GET(request) {
  const actor = session(request);
  return actor ? reply(200, actor) : reply(401, { error: "sign_in_required" });
}

export async function POST(request) {
  if (!sameOrigin(request)) return reply(403, { error: "origin" });
  let credentials;
  try {
    const body = await request.text();
    if (body.length > 4096) return reply(400, { error: "credentials" });
    credentials = JSON.parse(body);
  } catch {
    return reply(400, { error: "credentials" });
  }
  const employeeId = typeof credentials?.employeeId === "string" ? credentials.employeeId.trim() : "";
  const code = credentials?.code;
  if (!employeeId || employeeId.length > 40 || /[\x00-\x1f\x7f]/.test(employeeId)
    || typeof code !== "string" || !code || code.length > 128) return reply(400, { error: "credentials" });
  const result = login(employeeId, code);
  if (!result.actor) return reply(result.status, { error: "credentials" });
  return Response.json(result.actor, { headers: { ...noStore, "Set-Cookie": result.cookie } });
}

export function DELETE(request) {
  if (!sameOrigin(request)) return reply(403, { error: "origin" });
  const actor = session(request);
  const expectedOperator = request.headers.get("x-projecttrace-operator");
  if (actor && expectedOperator && expectedOperator !== encodeURIComponent(actor.employeeId)) {
    return reply(409, { error: "operator_changed" });
  }
  return new Response(null, { status: 204, headers: { ...noStore, "Set-Cookie": sessionCookie() } });
}
