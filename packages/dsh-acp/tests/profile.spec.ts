import { readFileSync } from 'node:fs'
import { DeepSeekAdapter, resolveAdapterOptions, type Config } from '@deepseek-ai/dsh-llm-deepseek'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

// Use the composition that is packaged into both local and remote profiles.
const entries: { id: string; config?: Config }[] = parse(
  readFileSync(new URL('../cordis.yml', import.meta.url), 'utf8'),
  // Treat Cordis expressions in unrelated entries as inert strings.
  { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (text: string) => text }] },
)
const provider = entries.find(entry => entry.id === 'llm-deepseek')

async function defaultEffort(settings: Config = {}) {
  const adapter = new DeepSeekAdapter({
    options: () => resolveAdapterOptions({ ...provider?.config, ...settings }),
    resolveApiKey: async () => { throw new Error('Unexpected credential lookup') },
    resolveUserId: () => { throw new Error('Unexpected identity lookup') },
  })
  const model = await adapter.resolveModel('deepseek-official', 'deepseek-v4-flash')
  return model.reasoning?.defaultEffort
}

describe('DeepSeek profile reasoning policy', () => {
  it('keeps thinking enabled and lets the adapter choose the default effort', async () => {
    expect(provider?.config?.thinking).toBe('enabled')
    expect(provider?.config?.reasoningEffort).toBeUndefined()
    expect(await defaultEffort()).toBe('high')
  })

  it('respects explicit effort and allows disabling thinking independently', async () => {
    expect(await defaultEffort({ reasoningEffort: 'max' })).toBe('max')
    expect(await defaultEffort({ reasoningEffort: 'off' })).toBe('off')
    expect(await defaultEffort({ thinking: 'disabled' })).toBe('off')
  })
})
