import {themeFor, titleOf, SANS_FONT} from '../../shared/theme.mjs';

export async function buildDocument(args, docx, author, readImage) {
  const {
    Document, Paragraph, TextRun, Table, TableRow, TableCell, HeadingLevel,
    ImageRun, Header, Footer, PageNumber, AlignmentType, WidthType, ShadingType,
    TableOfContents, PageBreak, BorderStyle, VerticalAlign, LineRuleType,
  } = docx;
  const FONT_KEYS = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: SANS_FONT };
  function run(text, options = {}) { return new TextRun({ ...options, text, font: { ...FONT_KEYS, ...(options.font ?? {}) } }); }
  function tableBorders(color) {
    const edge = { style: BorderStyle.SINGLE, size: 4, color };
    return { top: edge, bottom: edge, left: edge, right: edge, insideHorizontal: edge, insideVertical: edge };
  }
  function cell(text, width, fill, options = {}) {
    return new TableCell({ width: { size: width, type: WidthType.DXA }, shading: { type: ShadingType.CLEAR, fill }, verticalAlign: VerticalAlign.CENTER,
      margins: { top: 100, bottom: 100, left: 140, right: 140 }, children: [new Paragraph({ children: [run(String(text), { bold: options.bold, color: options.color, font: options.font, size: options.size ?? 22 })], spacing: { after: 0, line: 320, lineRule: LineRuleType.AT_LEAST }, keepNext: options.keepNext })] });
  }
  function makeTable(rows, theme, widths) {
    if (!rows?.length || rows.some(row => row.length !== rows[0].length)) throw new Error('Table rows must have equal columns');
    const total = 9306;
    widths ??= Array.from({ length: rows[0].length }, (_, i) => Math.floor(total / rows[0].length) + (i === rows[0].length - 1 ? total % rows[0].length : 0));
    if (widths.length !== rows[0].length || widths.some(w => w <= 0)) throw new Error('Table column widths are invalid');
    return new Table({ borders: tableBorders(theme.soft), width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA }, columnWidths: widths,
      rows: rows.map((row, i) => new TableRow({ tableHeader: i === 0, cantSplit: true, children: row.map((text, n) => cell(text, widths[n], i === 0 ? theme.dark : i % 2 ? theme.paper : 'FFFFFF', { bold: i === 0, color: i === 0 ? 'FFFFFF' : theme.text, font: { ...FONT_KEYS, eastAsia: theme.body }, size: i === 0 ? 21 : 20 })) })) });
  }

  const theme = themeFor(args);
  const font = { ...FONT_KEYS, eastAsia: theme.body };
  const titleFont = { ...FONT_KEYS, eastAsia: theme.title };
  const themedRun = (text, options = {}) => run(text, { ...options, font: options.font ?? font });
  const compact = args.cover === false && args.toc === false;
  const themedParagraph = (text, options = {}) => {
    const paragraph = { ...options.paragraph };
    if (compact) {
      const { before, after } = paragraph.spacing ?? {};
      // Use a minimum line height so CJK fonts do not double the line spacing in a brief.
      paragraph.spacing = { before: before ? 220 : 0, after: Math.min(after ?? 80, 110),
        line: Math.max(360, (options.run?.size ?? 23) * 13), lineRule: LineRuleType.AT_LEAST };
    }
    return new Paragraph({ children: [themedRun(text, options.run)], ...paragraph });
  };
  const children = [];
  if (args.cover !== false) {
    children.push(new Paragraph({ children: [themedRun(args.kicker ?? author, { bold: true, color: theme.accent, size: 20, characterSpacing: 40 })], spacing: { before: 1500, after: 650 } }));
    children.push(new Paragraph({ children: [themedRun(args.title, { font: titleFont, bold: true, color: theme.dark, size: 52 })], spacing: { after: 420 } }));
    children.push(new Paragraph({ border: { bottom: { color: theme.accent, size: 12, style: BorderStyle.SINGLE } }, spacing: { after: 320 } }));
    if (args.subtitle) children.push(themedParagraph(args.subtitle, { run: { color: theme.muted, size: 30 }, paragraph: { spacing: { after: 500 } } }));
    for (const [key, value] of Object.entries(args.meta ?? {})) children.push(themedParagraph(`${key}  ${value}`, { run: { color: theme.muted, size: 21 }, paragraph: { spacing: { after: 140 } } }));
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }
  if (args.cover === false) {
    children.push(themedParagraph(args.title, { run: { font: titleFont, bold: true, size: 40, color: theme.dark }, paragraph: { keepNext: true, spacing: { after: 240 } } }));
    if (args.subtitle) children.push(themedParagraph(args.subtitle, { run: { color: theme.muted, size: 24 }, paragraph: { spacing: { after: 240 } } }));
    for (const [key, value] of Object.entries(args.meta ?? {})) children.push(themedParagraph(`${key}  ${value}`, { run: { color: theme.muted, size: 20 }, paragraph: { spacing: { after: 100 } } }));
  }
  if (args.summary) {
    children.push(themedParagraph('摘要', { run: { font: titleFont, bold: true, color: theme.dark, size: 32 }, paragraph: { heading: HeadingLevel.HEADING_1 } }));
    for (const text of Array.isArray(args.summary) ? args.summary : [args.summary]) children.push(themedParagraph(text, { run: { size: 24 }, paragraph: { spacing: { after: 180, line: 390 } } }));
    if (args.cover !== false || args.toc !== false) children.push(new Paragraph({ children: [new PageBreak()] }));
  }
  if (args.toc !== false) {
    children.push(themedParagraph('目录', { run: { font: titleFont, bold: true, color: theme.dark, size: 32 }, paragraph: { spacing: { before: 260, after: 170 } } }));
    children.push(new TableOfContents('目录', { hyperlink: true, headingStyleRange: '1-3' }));
    children.push(new Paragraph({ children: [new PageBreak()] }));
  }
  for (const section of args.sections ?? []) {
    if (section.page_break) children.push(new Paragraph({ children: [new PageBreak()] }));
    if (section.heading) {
      const level = section.level === 2 ? HeadingLevel.HEADING_2 : section.level === 3 ? HeadingLevel.HEADING_3 : HeadingLevel.HEADING_1;
      children.push(themedParagraph(section.heading, { run: { font: titleFont, bold: true, color: section.level ? theme.text : theme.dark, size: section.level === 2 ? 28 : section.level === 3 ? 25 : 32 }, paragraph: { heading: level, keepNext: true, spacing: { before: 320, after: 180 } } }));
    }
    for (const text of section.paragraphs ?? []) for (const p of String(text).split(/\n+/)) children.push(themedParagraph(p, { run: { size: 23, color: theme.text }, paragraph: { spacing: { after: 160, line: 380 }, widowControl: true } }));
    for (const text of section.bullets ?? []) children.push(themedParagraph(typeof text === 'string' ? text : `${titleOf(text)}：${text.text ?? ''}`, { run: { size: 23 }, paragraph: { bullet: { level: 0 }, spacing: { after: 100, line: 350 } } }));
    if (section.callout) {
      children.push(new Table({ borders: tableBorders(theme.soft), width: { size: 9306, type: WidthType.DXA }, rows: [new TableRow({ children: [new TableCell({ shading: { fill: theme.soft }, margins: { top: 200, bottom: 200, left: 240, right: 240 }, children: [themedParagraph(section.callout, { run: { font: titleFont, bold: true, color: theme.dark, size: 24 }, paragraph: { spacing: { line: 360 } } })] })] })] }));
      if (!compact) children.push(themedParagraph('', { paragraph: { spacing: { after: 120 } } }));
    }
    if (section.table) children.push(makeTable(section.table, theme, section.column_widths));
    if (section.quote) children.push(themedParagraph(`“${section.quote}”`, { run: { italics: true, color: theme.accent, size: 28 }, paragraph: { indent: { left: 360, right: 360 }, spacing: { before: 220, after: 220 } } }));
    if (section.image) {
      const {data, png, width, height} = await readImage(section.image);
      const scale = Math.min(590 / width, 350 / height);
      children.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({ data, type: png ? 'png' : 'jpg', transformation: { width: Math.round(width * scale), height: Math.round(height * scale) } })], spacing: { before: 160, after: 100 }, keepNext: true }));
      if (section.caption) children.push(themedParagraph(section.caption, { run: { color: theme.muted, size: 19 }, paragraph: { alignment: AlignmentType.CENTER, spacing: { after: 200 } } }));
    }
  }
  const heading = (size, color) => ({ run: { font: titleFont, size, bold: true, color }, paragraph: { keepNext: true, spacing: { before: 260, after: 170 } } });
  const doc = new Document({ title: args.title, creator: author, description: args.subtitle, features: { updateFields: true }, styles: { default: {
    document: { run: { font, size: 23, color: theme.text }, paragraph: { spacing: { line: 380, after: 140 } } },
    title: heading(52, theme.dark), heading1: heading(32, theme.dark), heading2: heading(28, theme.text), heading3: heading(25, theme.text),
  } }, sections: [{ properties: { titlePage: args.cover !== false, page: { size: { width: 11906, height: 16838 }, margin: { top: 1250, bottom: 1250, left: 1300, right: 1300 } } },
    headers: { default: new Header({ children: [themedParagraph(args.title, { run: { color: theme.muted, size: 18 }, paragraph: { border: { bottom: { color: theme.soft, size: 6, style: BorderStyle.SINGLE } }, spacing: { after: 100 } } })] }) },
    footers: { default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [themedRun('第 ', { size: 18, color: theme.muted }), new TextRun({ children: [PageNumber.CURRENT], size: 18, color: theme.muted }), themedRun(' / ', { size: 18, color: theme.muted }), new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 18, color: theme.muted }), themedRun(' 页', { size: 18, color: theme.muted })] })] }) },
    children }] });
  return doc;
}
