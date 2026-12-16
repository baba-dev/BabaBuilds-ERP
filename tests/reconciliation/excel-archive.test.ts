import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { excelBufferToGrid } from "@/lib/reconciliation/bank-excel";
import { buildReportWorkbook } from "@/lib/reporting/export-xlsx";

it("round-trips a report through the bank importer and ExcelJS streaming archive reader", async () => {
  const buffer = await buildReportWorkbook({
    reportTitle: "Transactions",
    workspaceName: "Test workspace",
    generatedAt: new Date("2026-11-01T00:00:00Z"),
    columns: [{ key: "reference", label: "Reference" }, { key: "amount", label: "Amount" }],
    rows: [{ reference: "INV-001", amount: -42.25 }],
  });
  expect((await excelBufferToGrid(buffer)).at(-1)).toEqual(["INV-001", "-42.25"]);

  // The streaming reader exercises unzipper, while Workbook.xlsx.load uses JSZip.
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buffer]), {});
  const amounts: number[] = [];
  for await (const sheet of reader) {
    for await (const row of sheet) {
      if (row.getCell(1).value === "INV-001") amounts.push(Number(row.getCell(2).value));
    }
  }
  expect(amounts).toEqual([-42.25]);
});
