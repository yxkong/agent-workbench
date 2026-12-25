import { XMLSerializer } from '@xmldom/xmldom';
import {isScalar} from './generate.mjs';
import {replacePart} from '../../shared/template.mjs';

// Existing sheets are patched in place in the package, preserving charts, formats,
// unsupported drawing parts and unrelated formulas. Never evaluate imported formulas.
const children = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
export async function workbookParts(zip, parse) {
  const read = async (path) => parse((await zip.file(path)?.async('string')) ?? '');
  const catalog = await read('xl/workbook.xml');
  const targets = new Map(
    children(await read('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [
      r.getAttribute('Id'),
      r.getAttribute('Target'),
    ]),
  );
  const strings = zip.file('xl/sharedStrings.xml')
    ? children(await read('xl/sharedStrings.xml'), 'si').map((v) => v.textContent)
    : [];
  const parsed = new Map(),
    slots = [];
  for (const ref of children(catalog, 'sheet')) {
    const path = targets.get(ref.getAttribute('r:id'))?.replace(/^\/?xl\//, '');
    if (!/^worksheets\/[^/]+\.xml$/.test(path)) throw Error('Unsupported worksheet relationship');
    const part = 'xl/' + path,
      doc = await read(part),
      sheet = ref.getAttribute('name');
    parsed.set(part, { doc, sheet });
    for (const node of children(doc, 'c')) {
      if (slots.length >= 200000) throw Error('Workbook exceeds 200000 cells');
      const address = node.getAttribute('r'),
        f = children(node, 'f')[0];
      const raw = children(node, 'v')[0]?.textContent ?? '';
      const text =
        node.getAttribute('t') === 's'
          ? strings[Number(raw)]
          : node.getAttribute('t') === 'inlineStr'
            ? children(node, 't')
                .map((t) => t.textContent)
                .join('')
            : raw;
      slots.push({
        id: sheet + '!' + address,
        part,
        sheet,
        address,
        text,
        formula: f?.textContent,
        node,
      });
    }
  }
  return { parsed, slots, catalog };
}

export async function editWorkbook(file, updates, type='nodebuffer') {
  if (!Array.isArray(updates) || !updates.length)
    throw Error('Inspect the workbook and provide cell_updates');
  const byId = new Map(file.slots.map((s) => [s.id, s]));
  const changed = new Set();
  for (const { id, value } of updates) {
    const slot = byId.get(id);
    if (!slot || !isScalar(value) || slot.formula != null)
      throw Error('Use an existing non-formula cell and a literal value');
    const { node, part } = slot;
    const doc = node.ownerDocument,
      ns = node.namespaceURI;
    const child = (tag) => doc.createElementNS(ns, tag);
    while (node.firstChild) node.removeChild(node.firstChild);
    if (typeof value === 'string') {
      node.setAttribute('t', 'inlineStr');
      const t = child('t');
      t.setAttribute('xml:space', 'preserve');
      t.textContent = value;
      const inline = child('is');
      inline.appendChild(t);
      node.appendChild(inline);
    } else {
      node.setAttribute('t', typeof value === 'boolean' ? 'b' : 'n');
      const v = child('v');
      v.textContent = String(Number(value));
      node.appendChild(v);
    }
    changed.add(part);
  }
  for (const slot of file.slots)
    if (slot.formula != null) {
      for (const v of children(slot.node, 'v')) slot.node.removeChild(v);
      changed.add(slot.part);
    }
  const serializer = new XMLSerializer();
  for (const part of changed)
    replacePart(file.zip, part, serializer.serializeToString(file.parsed.get(part).doc));
  let props = children(file.catalog, 'calcPr')[0];
  if (!props) {
    const root = file.catalog.documentElement;
    props = file.catalog.createElementNS(root.namespaceURI, 'calcPr');
    const next = Array.from(root.childNodes).find((n) =>
      [
        'oleSize',
        'customWorkbookViews',
        'pivotCaches',
        'smartTagPr',
        'smartTagTypes',
        'webPublishing',
        'fileRecoveryPr',
        'webPublishObjects',
        'extLst',
      ].includes(n.localName),
    );
    root.insertBefore(props, next ?? null);
  }

  props.setAttribute('fullCalcOnLoad', '1');
  props.setAttribute('calcMode', 'auto');
  replacePart(file.zip, 'xl/workbook.xml', serializer.serializeToString(file.catalog));
  return file.zip.generateAsync({ type, compression: 'DEFLATE' });
}
