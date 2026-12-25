import { ppt } from './ppt/index.ts'
import { word } from './word/index.ts'
import { excel } from './excel/index.ts'
import { html } from './html/index.ts'

// Only reviewed modules are bundled. Chat messages cannot supply executable code.
export const installed = { ppt, word, excel, html }
