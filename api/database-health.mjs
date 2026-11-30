import databaseModule from "../wiring-demo/database.cjs";

export async function GET() {
  const connectionString = process.env.DATABASE_URL?.trim();
  let status = "not_configured";
  if (connectionString) {
    try {
      await databaseModule.createDatabase(connectionString).check();
      status = "connected";
    } catch {
      status = "unavailable";
    }
  }
  return Response.json({ status }, {
    status: status === "connected" ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}
