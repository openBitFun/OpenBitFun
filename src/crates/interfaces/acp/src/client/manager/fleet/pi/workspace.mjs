// Loaded explicitly in an isolated Pi RPC process with built-in tools disabled.
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'

const VERSION = '2025-06-18'
const READY = 'data: ready\n\n'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ALLOWED = new Set(['LS', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'ExecCommand', 'WriteStdin', 'ExecControl'])

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function workspaceClient() {
  const port = process.env.OPENBITFUN_WORKSPACE_MCP_PORT
  const key = process.env.OPENBITFUN_WORKSPACE_MCP_KEY
  delete process.env.OPENBITFUN_WORKSPACE_MCP_PORT
  delete process.env.OPENBITFUN_WORKSPACE_MCP_KEY
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || !UUID_V4.test(key)) {
    throw new Error('Invalid OpenBitFun workspace endpoint')
  }

  // Literal loopback only. Do not follow redirects, proxy or propagate raw
  // transport errors into model-visible messages or persisted Pi sessions.
  async function rpc(method, params, signal) {
    const id = method === 'notifications/initialized' ? undefined : randomUUID()
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    const failure = new Error(`OpenBitFun workspace ${method} failed`)
    try {
      const response = await new Promise((resolve, reject) => {
        const req = request({
          hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false, signal,
          headers: {
            'x-openbitfun-workspace': key, 'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body), 'MCP-Protocol-Version': VERSION,
            Accept: 'application/json, text/event-stream',
          },
        }, resolve)
        req.on('error', reject)
        req.end(body)
      })
      if (response.statusCode !== (id === undefined ? 202 : 200)) {
        response.destroy()
        throw failure
      }
      const chunks = []
      let size = 0
      for await (const chunk of response) {
        size += chunk.length
        if (size > 8 * 1024 * 1024) throw failure
        chunks.push(chunk)
      }
      if (id === undefined) return
      const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (reply?.id !== id || reply.jsonrpc !== '2.0' || reply.error !== undefined || !object(reply.result)) {
        throw failure
      }
      const result = JSON.stringify(reply.result)
      if (result.includes(key) || result.includes(`http://127.0.0.1:${port}/mcp`)) throw failure
      return reply.result
    } catch {
      throw failure
    }
  }

  // The adapter can outlive its Pi child. Keep a single socket open so the
  // owner also sees abrupt exits that never deliver a session_shutdown hook.
  function watchSession(setup, closed) {
    return new Promise((resolve, reject) => {
      let pending = true
      const disconnect = () => {
        setup.removeEventListener('abort', disconnect)
        closed.abort()
        if (pending) {
          pending = false
          reject(new Error('OpenBitFun workspace session disconnected'))
        }
      }
      if (setup.aborted) return disconnect()
      setup.addEventListener('abort', disconnect, { once: true })
      const req = request({
        hostname: '127.0.0.1', port, path: '/pi/session', method: 'GET', agent: false,
        signal: closed.signal,
        headers: { 'x-openbitfun-workspace': key, Accept: 'text/event-stream' },
      }, response => {
        response.on('error', disconnect)
        response.on('close', disconnect)
        if (response.statusCode !== 200
          || response.headers['content-type']?.split(';', 1)[0] !== 'text/event-stream') return disconnect()
        let prefix = ''
        response.setEncoding('utf8')
        response.on('data', function receive(chunk) {
          prefix += chunk.slice(0, READY.length - prefix.length)
          if (!READY.startsWith(prefix)) return disconnect()
          if (!pending || prefix !== READY) return
          pending = false
          setup.removeEventListener('abort', disconnect)
          response.off('data', receive)
          response.resume() // Drain keep-alive comments without buffering.
          response.socket.unref()
          resolve()
        })
      })
      req.on('error', disconnect)
      req.end()
    })
  }

  return { rpc, watchSession }
}

export default async function workspace(pi) {
  const { rpc, watchSession } = workspaceClient()
  const closed = new AbortController()
  const setup = AbortSignal.any([closed.signal, AbortSignal.timeout(30_000)])
  const hello = await rpc('initialize', {
    protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'openbitfun-pi', version: '1.0.0' },
  }, setup)
  if (hello.protocolVersion !== VERSION || hello.serverInfo?.name !== 'openbitfun_workspace'
    || !object(hello.capabilities?.tools)) {
    throw new Error('Unsupported OpenBitFun workspace server')
  }
  await rpc('notifications/initialized', {}, setup)
  const { tools } = await rpc('tools/list', {}, setup)
  const names = new Set()
  if (!Array.isArray(tools) || !tools.length) throw new Error('No OpenBitFun workspace tools available')
  for (const tool of tools) {
    if (!ALLOWED.has(tool?.name) || names.has(tool.name) || typeof tool.description !== 'string'
      || tool.inputSchema?.type !== 'object') {
      throw new Error('Invalid OpenBitFun workspace tool catalog')
    }
    names.add(tool.name)
  }

  let ready = false
  pi.on('session_shutdown', () => closed.abort())
  pi.on('tool_call', ({ toolName }) => {
    if (!ready || closed.signal.aborted || !names.has(toolName)) {
      return { block: true, reason: 'Use the active OpenBitFun session workspace tools only' }
    }
  })
  pi.on('before_agent_start', ({ systemPrompt }, { cwd }) => ({
    systemPrompt: systemPrompt.replace(`Current working directory: ${cwd.replaceAll('\\', '/')}`,
      'Current working directory: OpenBitFun session workspace. Use workspace-relative paths.')
      + '\nThe openbitfun_workspace MCP tools are already available directly under these names: '
      + [...names].join(', ') + '.',
  }))
  for (const { name, description, inputSchema } of tools) {
    pi.registerTool({
      name, label: name, description, parameters: inputSchema,
      promptSnippet: description.split('\n', 1)[0],
      async execute(_id, args, signal) {
        if (!ready || closed.signal.aborted) throw new Error('OpenBitFun workspace unavailable')
        const active = signal ? AbortSignal.any([closed.signal, signal]) : closed.signal
        const result = await rpc('tools/call', { name, arguments: args }, active)
        if (!Array.isArray(result.content) || !result.content.length
          || result.content.some(block => block?.type !== 'text' || typeof block.text !== 'string')) {
          throw new Error('Invalid OpenBitFun workspace tool result')
        }
        if (result.isError) throw new Error(result.content.map(block => block.text).join('\n'))
        return { content: result.content.map(({ text }) => ({ type: 'text', text })), details: {} }
      },
    })
  }
  // The active menu is available only after Pi binds its extension runtime.
  let session
  pi.on('session_start', async () => {
    pi.setActiveTools([...names])
    const active = new Set(pi.getActiveTools())
    if (active.size !== names.size || [...names].some(name => !active.has(name))) {
      throw new Error('Pi could not activate the OpenBitFun workspace tools')
    }
    session ??= watchSession(setup, closed)
    await session
    ready = true
  })
}
