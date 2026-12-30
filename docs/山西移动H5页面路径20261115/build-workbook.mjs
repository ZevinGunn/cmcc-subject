import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool';

const [dataFile, outputDir] = process.argv.slice(2);
if (!dataFile || !outputDir) throw new Error('用法：node build-workbook.mjs routes.json 输出目录');
const data = JSON.parse(await fs.readFile(dataFile, 'utf8'));
const wb = Workbook.create();
const primary = wb.worksheets.add('页面汇总');
const supplements = wb.worksheets.add('补充入口');
const guide = wb.worksheets.add('解析说明');
const C = { blue: '#006DB8', dark: '#16344A', muted: '#597084', light: '#EEF5FB', amber: '#FFF3D8' };
const columns = ['序号', '页面名称', '代码 name', '所属应用', '配置类型', '页面路径', '完整访问地址', '名称来源', '参数与说明', '来源文件', '路由配置位置', '中文名称配置位置', 'link_type'];
const widths = [7, 32, 39, 17, 23, 62, 100, 24, 85, 32, 22, 23, 26];
const sorted = data.rows.toSorted((a, b) => a.source === b.source ? 0 : a.source.includes('新版') ? -1 : 1);

function makeTable(sheet, title, context, records, tableName) {
  const end = records.length + 7;
  sheet.showGridLines = false;
  sheet.tabColor = C.blue;
  sheet.getRange(`A1:M${end}`).format.font = { name: 'Arial', size: 11, color: C.dark };
  sheet.getRange(`A1:M${end}`).format.verticalAlignment = 'center';
  sheet.getRange('A2').values = [[title]];
  sheet.getRange('A2').format.font = { name: 'Arial', size: 16, bold: true, color: C.dark };
  sheet.getRange('A2:M2').format.rowHeight = 29;
  sheet.getRange('A3:M3').format.borders = { bottom: { style: 'thin', color: '#91BDE0' } };
  sheet.getRange('A4').values = [[context]];
  sheet.getRange('A5').values = [['完整链接在 G 列。可按页面名称、name、应用或配置类型筛选；动态参数需先填入实际值。']];
  sheet.getRange('A4:M5').format.font = { name: 'Arial', size: 11, color: C.muted };
  sheet.getRange('A4:M5').format.rowHeight = 23;
  sheet.getRange('A7:M7').values = [columns];
  const matrix = records.map((r, i) => [i + 1, r.title || '未配置中文名称', r.technicalName || '未配置', r.app, r.type, r.path, r.url || '不适用（通配匹配规则）', r.titleSource + (r.nameSource && r.nameSource !== '未配置' ? ` / ${r.nameSource}` : ''), r.notes || '', r.source, r.location, r.nameLocation || '', r.linkType || '']);
  sheet.getRange(`A8:M${end}`).values = matrix;
  const table = sheet.tables.add(`A7:M${end}`, true, tableName);
  table.showFilterButton = true;
  table.style = 'TableStyleMedium2';
  sheet.getRange('A7:M7').format = { fill: C.blue, font: { name: 'Arial', size: 11, bold: true, color: '#FFFFFF' }, horizontalAlignment: 'center', verticalAlignment: 'center', rowHeight: 30 };
  sheet.getRange(`A8:M${end}`).format.rowHeight = 43;
  sheet.getRange(`A8:A${end}`).setNumberFormat('0');
  sheet.getRange(`B8:B${end}`).format.wrapText = true;
  sheet.getRange(`I8:I${end}`).format.wrapText = true;
  sheet.getRange(`A8:A${end}`).format.horizontalAlignment = 'right';
  sheet.getRange(`C8:H${end}`).format.horizontalAlignment = 'left';
  for (let i = 0; i < widths.length; i++) sheet.getRangeByIndexes(0, i, end, 1).format.columnWidth = widths[i];
  sheet.freezePanes.freezeRows(7);
  for (let i = 0; i < records.length; i++) {
    const r = records[i], row = i + 8;
    if (r.url && !['动态参数页', '待补查询参数的链接', '仅引用未注册'].includes(r.type)) {
      const text = r.url.replaceAll('"', '""');
      sheet.getRange(`G${row}`).formulas = [[`=HYPERLINK("${text}","${text}")`]];
      sheet.getRange(`G${row}`).format.font = { name: 'Arial', size: 11, color: C.blue, underline: 'single' };
    }
    if (['动态参数页', '通配兜底', '待补查询参数的链接', '仅引用未注册'].includes(r.type)) sheet.getRange(`E${row}`).format.fill = C.amber;
  }
  return { end, matrix };
}

makeTable(primary, '山西移动 H5 页面访问路径汇总', '252 条路由配置：主站业务 H5 229 条，活动任务 H5 23 条。解析日期：2026-11-15。', sorted, 'ConfiguredRoutes');
makeTable(supplements, '补充入口与路径引用', `${data.supplemental.length} 条补充记录：别名、显式跨应用链接及当前路由表未注册的路径。`, data.supplemental, 'SupplementalEntries');
guide.showGridLines = false;
guide.tabColor = '#8198AA';
guide.getRange('A1:H36').format.font = { name: 'Arial', size: 11, color: C.dark };
guide.getRange('A1:H36').format.verticalAlignment = 'center';
guide.getRange('A2').values = [['解析范围与使用说明']];
guide.getRange('A2').format.font = { name: 'Arial', size: 16, color: C.dark, bold: true };
guide.getRange('A3:H3').format.borders = { bottom: { style: 'thin', color: '#91BDE0' } };
guide.getRange('A5:D8').values = [
  ['来源脚本', '应用', '路由配置数', '有明确中文名称'],
  ...data.manifest.map(m => [m.file, m.app, m.routeCount, m.explicitChineseNames]),
  ['合计', '', data.rows.length, data.rows.filter(r => r.title).length],
];
guide.getRange('A5:D5').format = { fill: C.blue, font: { name: 'Arial', size: 11, bold: true, color: '#FFFFFF' }, horizontalAlignment: 'center', rowHeight: 28 };
guide.getRange('A6:D8').format.rowHeight = 26;
guide.getRange('C6:D8').setNumberFormat('0');
const instructions = [
  ['统计口径', '252 条配置包含 245 条普通页面、3 条动态参数页面、2 条框架系统页、1 条重定向和 1 条通配兜底。补充入口另计。'],
  ['文件关系', '两份文件的应用入口不同，不能据此判定某页面新增、删减或下线；文件名“存档”“新版”仅作为来源标识。'],
  ['主站链接', 'https://wap.sx.10086.cn/h/index.html# + 页面路径'],
  ['活动链接', 'https://wap.sx.10086.cn/h/actask/index.html# + 页面路径；代码 router.base 与 publicPath 均为 /h/actask/。'],
  ['名称解释', '“页面名称”优先使用 meta.title，其次使用业务入口配置的中文 name。“代码 name”保留路由 name 或 meta.name 原值，不翻译技术标识。'],
  ['名称缺失', '6 条配置没有明确中文名称，已标注“未配置中文名称”。重定向根路由没有代码 name，已标注“未配置”。'],
  ['参数与登录', '动态路径中的 :id、:flag 必须替换为真实值。详情、订单、认证等页面还可能依赖登录、前置流程或运行时查询参数，路由声明未列出全部前提。'],
  ['补充链接', '“仅引用未注册”表示字符串存在但当前路由表未注册，不等于可用页面。“待补查询参数”是动态拼接前缀，不作为完整入口超链接。'],
  ['活动名称', '用户示例“流量翻翻超市”对应路径 /pages/communication/flowBag/shop，代码中业务 name 为“流量加速超市”。'],
  ['示例参数', '高校迎新示例中的 WT.ac_id 未推广到其他页面。主表使用基础入口拼接，未逐项验证营销渠道参数的必要性。'],
  ['完整性核对', '从路由根数组递归提取全部配置，并与全文件路由对象扫描计数交叉核对。REA 保留的 254 种静态路径模式均被主表或补充表覆盖。'],
  ['分析边界', '本表只覆盖所提供的两个 JS 文件。懒加载分包、接口下发和动态计算的其他页面无法由这两个文件穷尽。8 处动态或按 name 导航调用未扩展为猜测链接。'],
  ['在线状态', '静态解析未执行原脚本、未调用业务办理接口，也未逐页验证当前线上开放状态。代码存在不能证明活动仍开放或有参与资格。'],
];
guide.getRange('A10:B22').values = instructions;
guide.getRange('A10:A22').format.font = { name: 'Arial', size: 11, bold: true, color: C.dark };
guide.getRange('B10:B22').format.wrapText = true;
guide.getRange('A10:B22').format.rowHeight = 49;
guide.getRange('A24:D26').values = [
  ['来源脚本', 'SHA-256', '文件字节数', '应用入口'],
  ...data.manifest.map(m => [m.file, m.sha256, m.size, m.base]),
];
guide.getRange('A24:D24').format = { fill: C.blue, font: { name: 'Arial', size: 11, bold: true, color: '#FFFFFF' }, horizontalAlignment: 'center', rowHeight: 28 };
guide.getRange('A25:D26').format.rowHeight = 25;
guide.getRange('C25:C26').setNumberFormat('#,##0');
guide.getRange('A:A').format.columnWidth = 34;
guide.getRange('B:B').format.columnWidth = 116;
guide.getRange('C:C').format.columnWidth = 18;
guide.getRange('D:D').format.columnWidth = 72;

wb.recalculate();
console.log((await wb.inspect({ kind: 'table', range: '页面汇总!A7:F11', tableMaxRows: 5, tableMaxCols: 6, maxChars: 2200 })).ndjson);
const errors = await wb.inspect({ kind: 'match', searchTerm: '#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!', options: { useRegex: true, maxResults: 30 }, maxChars: 2000 });
console.log('FORMULA_SCAN', errors.ndjson);
assert.equal(primary.getRange('F8:F259').values.length, 252);
await fs.mkdir(outputDir, { recursive: true });
for (const [sheetName, range, file] of [['页面汇总', 'A1:F13', 'main-preview.png'], ['补充入口', 'A1:F13', 'supplement-preview.png'], ['解析说明', 'A1:B16', 'guide-preview.png']]) {
  const preview = await wb.render({ sheetName, range, scale: 1.5, format: 'png' });
  await fs.writeFile(path.join(outputDir, file), new Uint8Array(await preview.arrayBuffer()));
}
const output = await SpreadsheetFile.exportXlsx(wb);
const file = path.join(outputDir, '山西移动H5页面访问路径汇总.xlsx');
await output.save(file);
console.log(JSON.stringify({ output: file, routes: data.rows.length, supplemental: data.supplemental.length }));
