import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const data = JSON.parse(await readFile(path.join(root, "data", "beijing-telecom.json"), "utf8"));
const outputDir = path.join(root, "docs", "北京电信业务路径20261121");
const outputPath = path.join(outputDir, "北京电信业务路径汇总.xlsx");
const tempDir = await fsMkdtemp(path.join(os.tmpdir(), "beijing-telecom-xlsx-"));

function fsMkdtemp(prefix) { return import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(prefix)); }
function xml(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function colName(index) {
  let value = index + 1;
  let result = "";
  while (value) { const remainder = (value - 1) % 26; result = String.fromCharCode(65 + remainder) + result; value = Math.floor((value - 1) / 26); }
  return result;
}
function sheetXml(rows, autoFilterEnd) {
  const body = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
    const ref = `${colName(columnIndex)}${rowIndex + 1}`;
    const style = rowIndex === 0 ? ' s="1"' : "";
    return `<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
  }).join("")}</row>`).join("");
  const cols = rows[0].map((_, index) => `<col min="${index + 1}" max="${index + 1}" width="${index === 4 ? 54 : index === 3 ? 29 : 22}" customWidth="1"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${body}</sheetData><autoFilter ref="A1:${autoFilterEnd}${rows.length}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews></worksheet>`;
}

const detailRows = [["序号", "systemName", "name", "页面路径", "完整访问地址", "来源", "重复配置数"], ...data.routes.map((item) => [item.row, item.systemName, item.name, item.path, item.url, item.sourceType || "业务链接配置", item.duplicateCount])];
const summaryRows = [["组序号", "systemName", "配置条数"], ...data.systems.map((item) => [item.systemIndex, item.systemName, item.count])];
const duplicateUrls = [...new Set(data.routes.filter((item) => item.duplicateCount > 1).map((item) => item.url))];
const duplicateRows = [["页面地址", "配置次数", "配置记录序号", "systemName", "name", "来源"], ...duplicateUrls.flatMap((url) => data.routes.filter((item) => item.url === url).map((item) => [url, item.duplicateCount, item.row, item.systemName, item.name, item.sourceType || "业务链接配置"]))];

const files = {
  "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
  "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
  "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="系统汇总" sheetId="1" r:id="rId1"/><sheet name="全部路径" sheetId="2" r:id="rId2"/><sheet name="重复路径" sheetId="3" r:id="rId3"/></sheets></workbook>`,
  "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="Aptos"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Aptos"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B6E62"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0"/></cellXfs></styleSheet>`,
  "xl/worksheets/sheet1.xml": sheetXml(summaryRows, "C"),
  "xl/worksheets/sheet2.xml": sheetXml(detailRows, "G"),
  "xl/worksheets/sheet3.xml": sheetXml(duplicateRows, "F"),
};
for (const [relative, content] of Object.entries(files)) {
  const destination = path.join(tempDir, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, content);
}
await mkdir(outputDir, { recursive: true });
await rm(outputPath, { force: true });
await execFileAsync("zip", ["-q", "-r", outputPath, "."], { cwd: tempDir });
await rm(tempDir, { recursive: true, force: true });
console.log(JSON.stringify({ outputPath, sheets: 3, detailRows: detailRows.length - 1, duplicateRows: duplicateRows.length - 1 }, null, 2));
