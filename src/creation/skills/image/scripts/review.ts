import type { Check } from '../../../../core/assessment.ts'
import { dimensions } from '../../../../imaging/engine.ts'
import type { MediaInput } from '../../../media.ts'
import blueprintCatalog from '../assets/prompt-blueprints.json' with { type: 'json' }
const { blueprints } = blueprintCatalog
export async function review(input: MediaInput, blob: Blob, signal: AbortSignal): Promise<Check[]> {
  const { width, height } = await dimensions(blob)
  signal.throwIfAborted()
  const [x, y] = input.aspect.split(':').map(Number)
  return [
    {
      id: 'image.aspect', name: '画幅',
      status: width * y === height * x ? 'passed' : 'failed',
      evidence: width + ' × ' + height + '，要求 ' + input.aspect,
    },
    {
      name: '构图',
      status: 'unverified',
      evidence: blueprints.find((b) => b.id === input.blueprint)?.check ?? '核对主体、文字和留白。',
    },
  ]
}
