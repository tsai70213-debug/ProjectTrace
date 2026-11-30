import databaseModule from "../wiring-demo/database.cjs";
import workbookModule from "../wiring-demo/workbook-upload.cjs";

let database;

export function POST(request) {
  return workbookModule.storeWorkbookUpload(request, () => {
    database ??= databaseModule.createDatabase(process.env.DATABASE_URL?.trim());
    return database;
  });
}
