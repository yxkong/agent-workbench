import {themeFor, textWidth as width} from '../../shared/theme.mjs';

const formats = {
  number: '#,##0.00;[Red](#,##0.00);0.00',
  integer: '#,##0;[Red](#,##0);0',
  money: '"¥"#,##0.00;[Red]("¥"#,##0.00);"¥"0.00',
  percent: '0.0%;[Red](0.0%);0.0%',
  date: 'yyyy-mm-dd',
  text: '@',
};
const color = (hex) => ({ argb: 'FF' + hex });
const fill = (hex) => ({ type: 'pattern', pattern: 'solid', fgColor: color(hex) });
export const isScalar = (value) =>
  typeof value === 'boolean' ||
  Number.isFinite(value) ||
  (typeof value === 'string' && value.length <= 32767 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value));

function cellValue(v, kind) {
  if (v == null) return null;
  if (typeof v === 'object' && typeof v.formula === 'string') {
    const formula = v.formula.trim().replace(/^=/, '');
    // A formula has to be explicit. Keep all user-provided strings literal.
    if (
      !formula ||
      formula.length > 8192 ||
      /[\[\]|\\\x00-\x1f]|:\/\//.test(formula) ||
      /(?:WEBSERVICE|HYPERLINK|DDE|RTD|CALL|REGISTER|IMPORTXML|IMAGE|INDIRECT)\s*\(/i.test(formula)
    )
      throw Error('Use a local spreadsheet formula without external resources');
    if (v.result != null && !isScalar(v.result)) throw Error('Invalid cached formula result');
    return { formula, ...(v.result == null ? {} : { result: v.result }) };
  }
  if (!isScalar(v)) throw Error('Invalid spreadsheet cell');
  if (kind === 'date') {
    const date = new Date(v + 'T00:00:00Z');
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== v
    )
      throw Error('Use YYYY-MM-DD dates');
    return date;
  }
  if (['integer', 'number', 'percent', 'money'].includes(kind) && !Number.isFinite(v))
    throw Error('Numeric columns require numbers, formulas or null');
  return v;
}

export function buildWorkbook(args, Excel, author) {
  const { sheets } = args;
  if (!Array.isArray(sheets) || !sheets.length || sheets.length > 32)
    throw Error('Provide 1–32 worksheets');
  const book = new Excel.Workbook();
  const theme = themeFor(args);
  book.creator = author;
  book.title = args.title;
  book.calcProperties.fullCalcOnLoad = true;
  let remaining = 200000;
  for (const item of sheets) {
    const { name, columns, rows } = item;
    if (
      typeof name !== 'string' ||
      !isScalar(name) ||
      !name.trim() ||
      name.length > 31 ||
      /[\\/*?:\[\]]/.test(name)
    )
      throw Error('Invalid worksheet name');
    if (
      !Array.isArray(columns) ||
      columns.length < 1 ||
      columns.length > 128 ||
      !Array.isArray(rows) ||
      !rows.length
    )
      throw Error('Provide columns and rows for ' + name);
    if ((remaining -= columns.length * rows.length) < 0) throw Error('Workbook exceeds 200000 cells');
    if (item.total && rows.length < 2) throw Error('A total needs at least one data row');
    const fields = columns.map((c) => (typeof c === 'string' ? { header: c } : c));
    if (
      fields.some(
        (c) =>
          !c ||
          typeof c.header !== 'string' ||
          !isScalar(c.header) ||
          !c.header.trim() ||
          (c.format != null && !Object.hasOwn(formats, c.format)),
      )
    )
      throw Error('Invalid column header or format');
    const sheet = book.addWorksheet(name, {
      properties: { defaultRowHeight: 23, tabColor: color(theme.accent) },
      pageSetup: {
        paperSize: 9,
        orientation: fields.length > 6 ? 'landscape' : 'portrait',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        horizontalCentered: true,
        margins: { left: 0.35, right: 0.35, top: 0.55, bottom: 0.6, header: 0.2, footer: 0.25 },
      },
      views: [{ state: 'frozen', ySplit: 1, xSplit: fields.length > 3 ? 1 : 0, showGridLines: false }],
      headerFooter: { oddFooter: '&L&A&R&P / &N' },
    });
    sheet.pageSetup.printTitlesRow = '1:1';
    const font = (hex, bold = false) => ({ name: theme.body, size: 11, bold, color: color(hex) });
    const head = sheet.addRow(fields.map((c) => c.header));
    head.height = 31;
    head.eachCell((c) => {
      c.fill = fill(theme.dark);
      c.font = font('FFFFFF', true);
      c.alignment = { vertical: 'middle', horizontal: 'left', indent: 1, wrapText: true };
    });
    const sizes = fields.map((c) => Math.max(16, width(c.header) + 6));
    for (const [i, values] of rows.entries()) {
      if (!Array.isArray(values) || values.length !== fields.length)
        throw Error(name + ' row ' + (i + 2) + ' has wrong column count');
      const row = sheet.addRow(values.map((v, j) => cellValue(v, fields[j].format)));
      let lines = 1;
      for (const [j, input] of values.entries()) {
        const c = row.getCell(j + 1),
          spec = fields[j];
        const total = item.total === true && i === rows.length - 1;
        c.font = font(
          total ? theme.dark : c.type === Excel.ValueType.Formula ? theme.accent : theme.text,
          total,
        );
        c.fill = fill(total ? theme.soft : i % 2 ? theme.paper : 'FFFFFF');
        if (spec.format) c.numFmt = formats[spec.format];
        const numeric =
          ['number', 'money', 'percent', 'integer'].includes(spec.format) ||
          typeof input === 'number' ||
          typeof input?.result === 'number';
        c.alignment = {
          vertical: 'middle',
          horizontal: numeric ? 'right' : 'left',
          indent: 1,
          wrapText: !numeric,
        };
        const text = String(input?.result ?? (input?.formula ? '' : (input ?? '')));
        const need = Math.max(...text.split('\n').map(width)) + 6;
        sizes[j] = Math.max(sizes[j], need);
        if (!numeric)
          lines = Math.max(
            lines,
            text
              .split('\n')
              .reduce(
                (sum, line) =>
                  sum + Math.max(1, Math.ceil(width(line) / Math.max(4, (spec.width || 44) - 5))),
                0,
              ),
          );
      }
      if (lines > 20) throw Error('Cell text exceeds row height, split it into shorter rows');
      row.height = Math.max(25, lines * 18 + 6);
    }
    fields.forEach((spec, j) => {
      if (spec.width != null && (!Number.isFinite(spec.width) || spec.width < 10 || spec.width > 80))
        throw Error('Column width must be between 10 and 80');
      const col = sheet.getColumn(j + 1);
      col.width = spec.width ?? Math.min(44, sizes[j]);
      if (spec.dataBar)
        sheet.addConditionalFormatting({
          ref: col.letter + '2:' + col.letter + (rows.length + Number(!item.total)),
          rules: [
            {
              type: 'dataBar',
              cfvo: [{ type: 'min' }, { type: 'max' }],
              color: color(theme.accent),
              gradient: true,
              showValue: true,
            },
          ],
        });
    });
    // Avoid shrinking very wide sheets to illegible text.
    if (sheet.columns.reduce((sum, column) => sum + column.width, 0) > 120)
      sheet.pageSetup.fitToPage = false;
    if (item.filter !== false)
      sheet.autoFilter = {
        from: 'A1',
        to: { row: rows.length + Number(!item.total), column: fields.length },
      };
  }
  return book;
}

