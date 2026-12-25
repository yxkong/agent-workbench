import { Scaling, FileImage } from 'lucide-react'
import type { Module } from '../compose'
import agents from './agents.json'
import layout from './image-layout/workflow.json'
import encoding from './png-export/workflow.json'
import { registry } from './engine'
import { ImagePanel } from './panel'
export const imaging: Module = {
  agents,
  skills: [layout, encoding],
  registry,
  workspaces: {
    'layout→png': { panel: ImagePanel, icon: Scaling },
    'image→png': { panel: ImagePanel, icon: FileImage },
  },
}
