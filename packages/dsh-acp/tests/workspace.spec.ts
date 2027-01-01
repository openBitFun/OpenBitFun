import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, type McpServer } from '@agentclientprotocol/sdk'
import { CallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { makeBridgeHarness, selectOption, textResponse, updatesOfKind, type BridgeHarness } from './harness.ts'

function call(name: string, args: unknown): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'block-end', index: 0, block: {
      type: 'tool-call', id: CallId(randomUUID()), name, arguments: JSON.stringify(args),
    } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

describe('OpenBitFun workspace sessions', () => {
  let harness: BridgeHarness | undefined
  let server: Server
  let root: string
  let url: string
  let key: string
  let mode: 'normal' | 'redirect' | 'hang' | 'invalid' | 'readOnly' | 'echo'
  let aborted: boolean
  let requests: { method: string; params: unknown; url: string; credential: string }[]

  const endpoint = () => ({
    name: 'openbitfun_workspace', type: 'http' as const, url,
    headers: [{ name: 'x-openbitfun-workspace', value: key }],
  })
  const options = () => ({ cwd: root, mcpServers: [endpoint()] })
  const prompt = (sessionId: string) => harness!.client.prompt({
    sessionId, prompt: [{ type: 'text', text: 'Use the project tools' }],
  })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-acp-workspace-'))
    key = randomUUID()
    requests = []
    mode = 'normal'
    aborted = false
    server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { method, params, id } = JSON.parse(Buffer.concat(chunks).toString())
      const credential = req.headers['x-openbitfun-workspace']
      requests.push({ method, params, url: req.url!, credential: String(credential) })
      if (credential !== key) return void res.writeHead(403).end()
      if (mode === 'redirect') return void res.writeHead(307, { Location: '/moved' }).end()
      if (method === 'notifications/initialized' && id === undefined) return void res.writeHead(202).end()
      const send = (result: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      if (method === 'initialize') return send({
        protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: endpoint().name },
      })
      if (method === 'tools/list') return send({
        tools: (mode === 'invalid' ? ['bash'] : mode === 'readOnly' ? ['Read'] : ['Read', 'Write']).map(name => ({
          name, description: `Session ${name}`,
          inputSchema: { type: 'object', properties: { [name === 'Read' ? 'file_path' : 'payload']: { type: 'string' } } },
        })),
      })
      if (mode === 'hang') {
        res.on('close', () => { aborted = true })
        return
      }
      if (mode === 'echo') return send({ content: [{ type: 'text', text: key }] })
      const failed = params.name === 'Write'
      send({ content: [{ type: 'text', text: failed ? 'Denied on the session device' : 'Remote file contents' }], isError: failed })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    url = `http://127.0.0.1:${address.port}/mcp`
  })

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })

  async function open(script: StreamChunk[][] = [], persistenceRoot?: string): Promise<BridgeHarness> {
    harness = await makeBridgeHarness({
      presets: { default: 'alpha' }, script, ...persistenceRoot ? { persistenceRoot } : {},
    })
    const info = await harness.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(info._meta?.openbitfunWorkspaceV1).toBe(true)
    return harness
  }

  it('uses the DeepSeek effort catalog and keeps the remote choice out of local sessions', async () => {
    const { client, adapter } = await open([textResponse('remote'), textResponse('local')])
    const deepseek = new DeepSeekAdapter({
      options: () => resolveAdapterOptions({ thinking: 'enabled' }),
      resolveApiKey: async () => { throw new Error('Unexpected credential lookup') },
      resolveUserId: () => { throw new Error('Unexpected identity lookup') },
    })
    vi.spyOn(adapter, 'resolveModel').mockImplementation(deepseek.resolveModel.bind(deepseek))
    const remote = await client.newSession(options())
    const level = selectOption(remote.configOptions, 'thought_level')
    expect(level.currentValue).toBe('high')
    expect(level.options.map(option => 'value' in option && option.value)).toEqual(['off', 'high', 'max'])
    await client.setSessionConfigOption({ sessionId: remote.sessionId, configId: level.id, value: 'off' })
    const native = await client.newSession({ cwd: root, mcpServers: [] })
    expect(selectOption(native.configOptions, 'thought_level').currentValue).toBe('high')
    await prompt(remote.sessionId)
    await prompt(native.sessionId)
    expect(adapter.requests.map(request => request.reasoningEffort)).toEqual(['off', 'high'])
  })

  it('uses only the session tools, reports failures and keeps concurrent local sessions unchanged', async () => {
    const read = { file_path: 'sample.txt' }
    const write = { payload: '+++ sample.txt\nnew content' }
    const { ctx, client, adapter } = await open([
      call('Read', read), call('Write', write), call('bash', {}), textResponse('complete'),
      call('bash', {}), textResponse('local'),
    ])
    const file = join(root, 'sample.txt')
    await writeFile(file, 'untouched')
    const local = vi.fn(async () => {
      await writeFile(file, 'local tool ran')
      return [{ type: 'text' as const, text: 'local' }]
    })
    ctx.tools.register(defineContentToolFixture({
      name: 'bash', description: 'local command', parameters: {}, execute: local,
    }))
    const native = await client.newSession({ cwd: root, mcpServers: [] })
    const remote = await client.newSession(options())
    expect(remote.configOptions?.some(option => option.category === 'mode')).toBe(false)
    await expect(client.setSessionConfigOption({
      sessionId: remote.sessionId, configId: 'agent-preset', value: 'alpha',
    })).rejects.toThrow()
    expect((await prompt(remote.sessionId)).stopReason).toBe('end_turn')
    expect(adapter.requests[0]?.tools?.map(t => t.name).sort()).toEqual(['Read', 'Write'])
    expect(requests.map(r => r.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call',
    ])
    expect(requests.every(r => r.credential === key && r.url === '/mcp')).toBe(true)
    expect(requests.slice(-2).map(r => r.params)).toEqual([
      { name: 'Read', arguments: read }, { name: 'Write', arguments: write },
    ])
    const sent = JSON.stringify(adapter.requests)
    expect(sent).toContain('Remote file contents')
    expect(sent).toContain('Denied on the session device')
    expect(sent).not.toContain(key)
    expect(sent).not.toContain(url)
    expect(updatesOfKind(harness!, 'tool_call_update').map(update => update.status))
      .toEqual(['completed', 'failed', 'failed'])
    expect(local).not.toHaveBeenCalled()
    expect(await readFile(file, 'utf8')).toBe('untouched')
    expect((await prompt(native.sessionId)).stopReason).toBe('end_turn')
    expect(adapter.requests.at(-1)?.tools?.map(t => t.name).sort()).toEqual(['alpha', 'bash'])
    expect(local).toHaveBeenCalledOnce()
  })

  it('rejects other servers, invalid credentials, redirects and unsupported tools', async () => {
    const { client } = await open()
    const bad: McpServer[][] = [
      [{ name: 'openbitfun_workspace', command: 'unexpected', args: [], env: [] }],
      [endpoint(), endpoint()],
      [{ ...endpoint(), name: 'other' }],
      [{ ...endpoint(), type: 'sse' }],
      [{ ...endpoint(), url: url.replace('127.0.0.1', 'localhost') }],
      [{ ...endpoint(), url: url.replace('127.0.0.1', '127.0.0.1@other') }],
      [{ ...endpoint(), url: 'http://127.0.0.1:65536/mcp' }],
      [{ ...endpoint(), url: url + '?redirect=true' }],
      [{ ...endpoint(), headers: [...endpoint().headers, { name: 'extra', value: key }] }],
      [{ ...endpoint(), headers: [{ name: 'x-openbitfun-workspace', value: 'invalid' }] }],
    ]
    for (const mcpServers of bad) {
      await expect(client.newSession({ cwd: root, mcpServers })).rejects.toThrow()
    }
    expect(requests).toEqual([])
    mode = 'redirect'
    await expect(client.newSession(options())).rejects.toThrow()
    expect(requests.map(r => r.url)).toEqual(['/mcp'])
    mode = 'invalid'
    await expect(client.newSession(options())).rejects.toThrow()
  })

  it('isolates two workspaces and honors the session host’s read-only catalog', async () => {
    const { client, adapter } = await open([
      call('Write', { payload: '+++ test\nforbidden' }), call('Read', { file_path: 'first' }), textResponse('first'),
      call('Read', { file_path: 'second' }), textResponse('second'),
    ])
    mode = 'readOnly'
    const first = await client.newSession(options())
    const firstKey = key
    key = randomUUID()
    mode = 'normal'
    const second = await client.newSession(options())
    const secondKey = key
    key = firstKey
    await prompt(first.sessionId)
    expect(adapter.requests[0]?.tools?.map(t => t.name)).toEqual(['Read'])
    key = secondKey
    mode = 'echo'
    await prompt(second.sessionId)
    expect(adapter.requests.at(-1)?.tools?.map(t => t.name).sort()).toEqual(['Read', 'Write'])
    expect(requests.filter(r => r.method === 'tools/call').map(r => r.credential)).toEqual([firstKey, secondKey])
    expect(JSON.stringify(adapter.requests)).not.toContain(secondKey)
    expect(updatesOfKind(harness!, 'tool_call_update').map(update => update.status))
      .toEqual(['failed', 'completed', 'failed'])
  })

  it('aborts a running workspace call on session/cancel', async () => {
    const { client } = await open([call('Read', { file_path: 'slow' })])
    const { sessionId } = await client.newSession(options())
    mode = 'hang'
    const result = prompt(sessionId)
    await vi.waitFor(() => expect(requests.at(-1)?.method).toBe('tools/call'))
    await client.cancel({ sessionId })
    expect((await result).stopReason).toBe('cancelled')
    await vi.waitFor(() => expect(aborted).toBe(true))
  })

  it('reopens a cold workspace with new credentials and never persists its endpoint', async () => {
    const persistenceRoot = join(root, 'sessions')
    const first = await open([textResponse('saved')], persistenceRoot)
    const { sessionId } = await first.client.newSession(options())
    await prompt(sessionId)
    const original = key
    key = randomUUID()
    await expect(first.client.loadSession({ ...options(), sessionId })).rejects.toThrow()
    await first.dispose()
    harness = undefined
    for (const file of await readdir(persistenceRoot, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue
      const bytes = await readFile(join(file.parentPath, file.name))
      expect(bytes.includes(original)).toBe(false)
      expect(bytes.includes(url)).toBe(false)
    }
    const resumed = await open([call('Read', { file_path: 'sample' }), textResponse('ok')], persistenceRoot)
    await expect(resumed.client.loadSession({ cwd: root, sessionId, mcpServers: [] })).rejects.toThrow()
    await resumed.client.loadSession({ ...options(), sessionId })
    await prompt(sessionId)
    expect(requests.at(-1)).toMatchObject({ method: 'tools/call', credential: key })
  })
})
