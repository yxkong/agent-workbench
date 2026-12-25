import { Presentation, FileSpreadsheet, FileText, PanelsTopLeft } from 'lucide-react'
import { documents, fileKinds, type FileKind } from './office.ts'
const icons = { Presentation, FileText, FileSpreadsheet, PanelsTopLeft }
export const documentIcon = (kind: FileKind) => icons[documents[kind].icon]
export const officeIcons = Object.fromEntries(fileKinds.map((k) => ['office-' + k, documentIcon(k)]))
