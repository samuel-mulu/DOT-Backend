import ExcelJS from 'exceljs';
import { formatEth, type Column, type Report } from '../shared';
import type { ledgerDays } from './report-data';
import { timeOf, type FileInfo } from './files';
import { HttpError } from './http';
import { iso } from './stock';

const FORMAT: Record<Column['type'], string | undefined> = { text: undefined, date: undefined, time: undefined, quantity: '#,##0.###', money: '#,##0.00', percent: '0.0"%"' };
const thin = { style: 'thin', color: { argb: 'FFBFC5CC' } } as const;
const BORDER = { top: thin, left: thin, bottom: thin, right: thin };
const HEAD: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE6F1EC' } };

export async function reportExcel(report: Report, info: FileInfo) {
  const book = new ExcelJS.Workbook();
  const facts = report.facts ?? [];
  const top = 6 + facts.length; // first row of data
  const sheet = book.addWorksheet(report.title.replace(/[\\/*?:[\]]/g, ' ').slice(0, 31), { views: [{ state: 'frozen', ySplit: top - 1 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToHeight: 0 } });
  sheet.addRow(['Dot Bakery']).font = { bold: true, size: 14 };
  sheet.addRow([report.title]).font = { bold: true, size: 12 };
  sheet.addRow([report.filters.join(' · ')]);
  sheet.addRow([info.t('Created {when} by {who}', { when: info.printed, who: info.by })]);
  for (const [name, value] of facts) sheet.addRow([name, value]).getCell(1).font = { bold: true };
  const head = sheet.addRow(report.columns.map((c) => c.label));
  head.eachCell((cell) => Object.assign(cell, { font: { bold: true }, fill: HEAD, border: BORDER }));
  const value = (c: Column, v: string | number | null | undefined) => (c.type === 'date' && v ? formatEth(String(v)) : c.type === 'time' && v ? timeOf(String(v)) : (v ?? null));
  for (const row of report.rows) sheet.addRow(report.columns.map((c) => value(c, row[c.key]))).eachCell((cell) => { cell.border = BORDER; });
  const last = sheet.rowCount;
  const total = sheet.addRow(report.columns.map((c, i) => {
    if (i === 0) return Object.keys(report.totals).length ? info.t('Total') : null;
    const letter = sheet.getColumn(i + 1).letter;
    return c.key in report.totals && report.rows.length ? { formula: `SUM(${letter}${top}:${letter}${last})`, result: Number(report.totals[c.key]) } : null;
  }));
  total.font = { bold: true };
  report.columns.forEach((c, i) => {
    const column = sheet.getColumn(i + 1);
    if (FORMAT[c.type]) for (let r = top; r <= sheet.rowCount; r++) sheet.getCell(r, i + 1).numFmt = FORMAT[c.type]!;
    column.width = c.key === 'product' ? 34 : c.key === 'by' || c.key === 'giver' || c.key === 'customer' ? 22 : Math.max(12, c.label.length + 3);
  });
  if (report.signatures) {
    sheet.addRow([]);
    for (const name of report.signatures) sheet.addRow([`${name}: ____________________`]);
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

// The same sheet the bakery knows: one tab per branch, day and product group, with working formulas.
export async function ledgerExcel(days: Awaited<ReturnType<typeof ledgerDays>>, info: FileInfo) {
  const book = new ExcelJS.Workbook();
  const groups = days.flatMap((day) => [...Map.groupBy(day.lines, (l) => l.product.category.name)].map(([category, lines]) => ({ day, category, lines })));
  if (!groups.length) throw new HttpError(404, 'There is nothing to download for these filters');
  if (groups.length > 120) throw new HttpError(400, 'This would make more than 120 sheets. Choose fewer days or one branch.');

  for (const { day, category, lines } of groups) {
    const ethDate = formatEth(iso(day.businessDate));
    const name = `${day.location.name.slice(0, 9)} ${ethDate.replaceAll('/', '-')} ${category}`.replace(/[\\/*?:[\]]/g, ' ').slice(0, 27);
    const sheet = book.addWorksheet(book.getWorksheet(name) ? `${name} ${book.worksheets.length}` : name, {
      views: [{ state: 'frozen', xSplit: 2, ySplit: 7 }],
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToHeight: 0 },
    });
    const pairs = Math.max(4, ...lines.map((l) => l.receipts.length));
    const col = (n: number) => sheet.getColumn(n).letter;
    const sum = 5 + pairs * 2; // column of ድምር
    const heads = ['ድምር', 'አፈላላይ', 'ተወሳኪ', 'ተቀናሲ', 'Opening', 'Moved in', 'ዝተመለሰ', 'Waste', 'ዝሓደረ', 'ዝተሸጠ', 'Price', 'ብጅምላ', 'ገንዘብ ጅምላ', 'Money'];
    const width = sum + heads.length - 1;

    sheet.getCell('A1').value = 'Dot Bakery';
    sheet.getCell('A2').value = category;
    sheet.getCell('A3').value = `ቦታ: ${day.location.name}`;
    sheet.getCell('A4').value = `ዕለት: ${ethDate}`;
    sheet.getCell('A1').font = { bold: true, size: 14 };
    for (const a of ['A2', 'A3', 'A4']) sheet.getCell(a).font = { bold: true };

    ['ተ.ቁ', 'ዓይነት ምህርቲ', 'መለክዒ', 'መደበኛ'].forEach((h, i) => { sheet.mergeCells(6, i + 1, 7, i + 1); sheet.getCell(6, i + 1).value = h; });
    sheet.mergeCells(6, 5, 6, sum - 1);
    sheet.getCell(6, 5).value = 'ዕለታዊ ምህርቲ መረከቢ ደረሰይ';
    for (let i = 0; i < pairs; i++) { sheet.getCell(7, 5 + i * 2).value = 'ደ.ቁ'; sheet.getCell(7, 6 + i * 2).value = 'በዝሒ'; }
    heads.forEach((h, i) => { sheet.mergeCells(6, sum + i, 7, sum + i); sheet.getCell(6, sum + i).value = h; });

    lines.forEach((l, index) => {
      const r = 8 + index;
      const at = (offset: number) => `${col(sum + offset)}${r}`;
      const received = Number(l.received);
      const diff = received - Number(l.standard);
      const row: ExcelJS.CellValue[] = [index + 1, l.product.name, l.product.unit === 'KG' ? 'ኪሎ' : 'ቁፅሪ', Number(l.standard)];
      for (let i = 0; i < pairs; i++) row.push(l.receipts[i]?.no ?? null, l.receipts[i]?.quantity ?? null);
      const quantities = Array.from({ length: pairs }, (_, i) => `${col(6 + i * 2)}${r}`).join('+');
      row.push(
        { formula: quantities, result: received },
        { formula: `${at(0)}-D${r}`, result: diff },
        { formula: `MAX(${at(1)},0)`, result: Math.max(diff, 0) },
        { formula: `MAX(-${at(1)},0)`, result: Math.max(-diff, 0) },
        Number(l.opening), Number(l.transferIn), Number(l.transferOut), Number(l.waste), Number(l.closing),
        { formula: `${at(4)}+${at(0)}+${at(5)}-${at(6)}-${at(7)}-${at(8)}`, result: Number(l.sold) },
        Number(l.unitPrice),
        Number(l.saleQuantity), Number(l.saleAmount), // sold with a receipt, at its own price
        { formula: `ROUND((${at(9)}-${at(11)})*${at(10)},2)+${at(12)}`, result: Number(l.amount) },
      );
      sheet.getRow(r).values = row;
    });

    const end = 7 + lines.length;
    const total = sheet.getRow(end + 1);
    total.getCell(2).value = 'Grand Total';
    const mixed = new Set(lines.map((l) => l.product.unit)).size > 1;
    const totals: Record<number, number> = { 12: lines.reduce((t, l) => t + Number(l.saleAmount), 0), 13: lines.reduce((t, l) => t + Number(l.amount), 0) };
    if (!mixed) {
      const diffs = lines.map((l) => Number(l.received) - Number(l.standard));
      Object.assign(totals, {
        0: lines.reduce((t, l) => t + Number(l.received), 0), 2: diffs.reduce((t, d) => t + Math.max(d, 0), 0), 3: diffs.reduce((t, d) => t + Math.max(-d, 0), 0),
        4: lines.reduce((t, l) => t + Number(l.opening), 0), 5: lines.reduce((t, l) => t + Number(l.transferIn), 0), 6: lines.reduce((t, l) => t + Number(l.transferOut), 0),
        7: lines.reduce((t, l) => t + Number(l.waste), 0), 8: lines.reduce((t, l) => t + Number(l.closing), 0), 9: lines.reduce((t, l) => t + Number(l.sold), 0),
        11: lines.reduce((t, l) => t + Number(l.saleQuantity), 0),
      });
    }
    for (const [offset, result] of Object.entries(totals)) {
      const c = sum + Number(offset);
      total.getCell(c).value = { formula: `SUM(${col(c)}8:${col(c)}${end})`, result };
    }
    for (let r = 6; r <= end + 1; r++) {
      for (let c = 1; c <= width; c++) {
        const cell = sheet.getCell(r, c);
        cell.border = BORDER;
        cell.alignment = { vertical: 'middle', horizontal: c === 2 && r > 7 ? 'left' : 'center', wrapText: r < 8 };
        if (r < 8) { cell.fill = HEAD; cell.font = { bold: true }; } else if (c >= sum || c === 4) cell.numFmt = c >= width - 1 || c === sum + 10 ? '#,##0.00' : '#,##0.###';
      }
    }
    total.font = { bold: true };
    for (let c = 1; c <= width; c++) sheet.getColumn(c).width = c === 1 ? 7 : c === 2 ? 26 : c >= width - 1 ? 12 : 9;
    sheet.getCell(end + 3, 2).value = `መዳለዊ: ${day.preparedBy?.fullName ?? ''}`;
    sheet.getCell(end + 4, 2).value = `መረጋገፂ: ${day.verifiedBy?.fullName ?? ''}`;
    sheet.getCell(end + 5, 2).value = `Created ${info.printed} by ${info.by}`;
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
