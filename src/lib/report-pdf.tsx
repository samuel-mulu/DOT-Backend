import { fileURLToPath } from 'node:url';
import { Document, Font, Page, StyleSheet, Text, View, renderToBuffer } from '@react-pdf/renderer';
import { formatEth, type Column, type Report } from '../shared';
import { timeOf, type FileInfo } from './files';

const font = (name: string) => fileURLToPath(new URL(`../../assets/${name}.ttf`, import.meta.url));
for (const family of ['NotoSans', 'NotoSansEthiopic']) {
  Font.register({ family, fonts: [{ src: font(`${family}-400`), fontWeight: 400 }, { src: font(`${family}-600`), fontWeight: 600 }] });
}
Font.registerHyphenationCallback((word) => [word]);

const s = StyleSheet.create({
  page: { padding: 28, paddingBottom: 42, fontFamily: ['NotoSans', 'NotoSansEthiopic'], fontSize: 8.5, color: '#1b1f24' },
  brand: { color: '#1f6b4f', fontWeight: 600, fontSize: 11 },
  title: { fontWeight: 600, fontSize: 16, marginTop: 2 },
  filters: { color: '#59636e', marginTop: 2, marginBottom: 10 },
  row: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: '#dfe3e8' },
  head: { backgroundColor: '#e6f1ec', fontWeight: 600 },
  cell: { paddingVertical: 4, paddingHorizontal: 4 },
  facts: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 8, marginBottom: 12 },
  fact: { width: '50%', flexDirection: 'row', paddingVertical: 2, paddingRight: 12 },
  factName: { width: 90, color: '#59636e' },
  signatures: { flexDirection: 'row', marginTop: 40, gap: 40 },
  signature: { flexGrow: 1, flexBasis: 0, borderTopWidth: 0.7, borderColor: '#59636e', paddingTop: 4, color: '#59636e' },
  footer: { position: 'absolute', left: 28, right: 28, bottom: 20, flexDirection: 'row', justifyContent: 'space-between', color: '#59636e', fontSize: 8 },
});

const decimals = { quantity: [0, 3], money: [2, 2], percent: [1, 1] } as const;
function show(column: Column, value: string | number | null | undefined) {
  if (value === null || value === undefined) return '';
  if (column.type === 'text') return String(value);
  if (column.type === 'date') return formatEth(String(value));
  if (column.type === 'time') return timeOf(String(value));
  const [min, max] = decimals[column.type];
  return Number(value).toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: max }) + (column.type === 'percent' ? '%' : '');
}

const isNumber = (c: Column) => !['text', 'date', 'time'].includes(c.type);
const grow = (c: Column) => (c.key === 'product' ? 2.4 : c.type === 'money' ? 1.3 : c.key === 'branch' || c.key === 'category' || ['by', 'giver', 'customer'].includes(c.key) ? 1.4 : 1);

export function reportPdf(report: Report, info: FileInfo) {
  const cell = (c: Column, value: string) => (
    <Text key={c.key} style={[s.cell, { flexGrow: grow(c), flexShrink: 1, flexBasis: 0, textAlign: isNumber(c) ? 'right' : 'left' }]}>{value}</Text>
  );
  return renderToBuffer(
    <Document title={`Dot Bakery - ${report.title}`}>
      <Page size="A4" orientation={report.columns.length > 7 ? 'landscape' : 'portrait'} style={s.page}>
        <Text style={s.brand}>Dot Bakery</Text>
        <Text style={s.title}>{report.title}</Text>
        {report.filters.length > 0 && <Text style={s.filters}>{report.filters.join(' · ')}</Text>}
        {report.facts && (
          <View style={s.facts}>
            {report.facts.map(([name, value], i) => <View key={i} style={s.fact}><Text style={s.factName}>{name}</Text><Text style={{ flex: 1, fontWeight: 600 }}>{value}</Text></View>)}
          </View>
        )}
        <View style={[s.row, s.head]} fixed>{report.columns.map((c) => cell(c, c.label))}</View>
        {report.rows.map((row, i) => <View key={i} style={s.row} wrap={false}>{report.columns.map((c) => cell(c, show(c, row[c.key])))}</View>)}
        {report.rows.length === 0 && <Text style={{ marginTop: 12 }}>{info.t('Nothing matches these filters.')}</Text>}
        {Object.keys(report.totals).length > 0 && <View style={[s.row, { fontWeight: 600 }]} wrap={false}>{report.columns.map((c, i) => cell(c, i === 0 ? info.t('Total') : show(c, report.totals[c.key])))}</View>}
        {report.signatures && <View style={s.signatures} wrap={false}>{report.signatures.map((name) => <Text key={name} style={s.signature}>{name}</Text>)}</View>}
        <View style={s.footer} fixed>
          <Text>{info.t('Created {when} by {who}', { when: info.printed, who: info.by })}</Text>
          <Text render={({ pageNumber, totalPages }) => info.t('Page {page} of {pages}', { page: pageNumber, pages: totalPages })} />
        </View>
      </Page>
    </Document>,
  );
}
