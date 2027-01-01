import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import workspace from './workspace.mjs'

const names = ['LS', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'ExecCommand', 'WriteStdin', 'ExecControl']
const setup = ['initialize', 'notifications/initialized', 'tools/list', 'GET /pi/session']
const schema = { type: 'object', properties: { file_path: { type: 'string' } } }
const tool = name => ({ name, description: `Session ${name}`, inputSchema: schema })
const content = text => [{ type: 'text', text }]

async function fixture(t, tools = [tool('Read')]) {
  const key = randomUUID()
  const calls = []
  const handlers = new Map()
  const menu = new Map()
  const pi = {
    active: ['bash', 'read'],
    on: (event, fn) => handlers.set(event, fn),
    registerTool: definition => menu.set(definition.name, definition),
    getActiveTools: () => pi.active,
    setActiveTools: selected => { pi.active = selected },
  }
  const results = {
    initialize: { protocolVersion: '2025-06-18', serverInfo: { name: 'openbitfun_workspace' }, capabilities: { tools: {} } },
    'tools/list': { tools },
    session(res) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: rea')
      setImmediate(() => res.write('dy\n\n: keep-alive\n\n'))
    },
    'tools/call': { content: content('project file') },
  }
  const server = createServer(async (req, res) => {
    assert.ok(req.headers['x-openbitfun-workspace'] === key)
    if (req.url === '/pi/session') {
      assert.equal(req.method, 'GET')
      assert.equal(req.headers.accept, 'text/event-stream')
      assert.deepEqual(pi.active, [...menu.keys()])
      calls.push({ method: 'GET /pi/session' })
      results.stream = res
      return results.session(res)
    }
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/mcp')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    calls.push(message)
    const { jsonrpc, id, method } = message
    assert.equal(jsonrpc, '2.0')
    if (method === 'notifications/initialized') {
      assert.ok(!('id' in message))
      return res.writeHead(202).end()
    }
    assert.equal(typeof id, 'string')
    const result = results[method]
    if (typeof result === 'function') return result(res, id)
    res.end(JSON.stringify({ jsonrpc, id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const load = () => {
    process.env.OPENBITFUN_WORKSPACE_MCP_PORT = String(server.address().port)
    process.env.OPENBITFUN_WORKSPACE_MCP_KEY = key
    return workspace(pi)
  }
  const emit = (event, ...args) => handlers.get(event)(...args)
  const start = async () => {
    await load()
    await emit('session_start')
  }
  const read = signal => menu.get('Read').execute('id', { file_path: 'project.txt' }, signal)
  return { pi, calls, menu, load, emit, start, read, results, key }
}

test('ready follows activation of the exact session catalog and Read forwards the original schema and arguments', async t => {
  const f = await fixture(t, names.map(tool))
  await f.load()
  assert.equal(process.env.OPENBITFUN_WORKSPACE_MCP_PORT, undefined)
  assert.equal(process.env.OPENBITFUN_WORKSPACE_MCP_KEY, undefined)
  assert.deepEqual(f.calls.map(c => c.method), setup.slice(0, 3))
  await assert.rejects(f.read(), /unavailable/)
  await f.emit('session_start')
  await f.emit('session_start') // No second connection for the same Pi process.
  assert.deepEqual(f.pi.active, names)
  assert.deepEqual(f.menu.get('Read').parameters, schema)
  assert.equal(f.emit('tool_call', { toolName: 'bash' }).block, true)
  assert.equal(f.emit('tool_call', { toolName: 'Read' }), undefined)
  const prompt = f.emit('before_agent_start', { systemPrompt: 'Current working directory: C:/scratch' }, { cwd: 'C:\\scratch' })
  assert.doesNotMatch(prompt.systemPrompt, /scratch/)
  assert.ok(prompt.systemPrompt.includes('openbitfun_workspace'))
  assert.ok(prompt.systemPrompt.includes(names.join(', ')))
  assert.deepEqual((await f.read()).content, content('project file'))
  assert.deepEqual(f.calls.map(c => c.method), [...setup, 'tools/call'])
  assert.deepEqual(f.calls.at(-1).params, { name: 'Read', arguments: { file_path: 'project.txt' } })
})

test('read-only catalogs stay scoped to each session, including cancellation and shutdown', async t => {
  const first = await fixture(t)
  const second = await fixture(t)
  await first.start()
  await second.start()
  const disconnected = once(first.results.stream, 'close')
  assert.deepEqual(first.pi.active, ['Read'])
  assert.equal(first.emit('tool_call', { toolName: 'Write' }).block, true)
  assert.equal(first.menu.has('Write'), false)
  for (const shutdown of [false, true]) {
    const controller = new AbortController()
    const started = new Promise(resolve => { first.results['tools/call'] = () => resolve() })
    const pending = first.read(controller.signal)
    await started
    if (shutdown) first.emit('session_shutdown')
    else controller.abort()
    await assert.rejects(pending, /tools\/call failed/)
  }
  await disconnected
  await assert.rejects(first.read(), /unavailable/)
  assert.deepEqual((await second.read()).content, content('project file'))
  assert.equal(first.calls.length, setup.length + 2)
  assert.equal(second.calls.length, setup.length + 1)
})

test('propagates workspace denials while rejecting malformed results, redirects and credential echoes', async t => {
  const f = await fixture(t)
  await f.start()
  f.results['tools/call'] = { content: content('Permission denied'), isError: true }
  await assert.rejects(f.read(), /Permission denied/)
  f.results['tools/call'] = { content: [{ type: 'image' }] }
  await assert.rejects(f.read(), /Invalid OpenBitFun/)
  for (const result of [
    { content: content(f.key) },
    res => res.writeHead(307, { location: '/other' }).end(),
    (res, id) => res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { message: f.key } })),
    res => res.end(JSON.stringify({ jsonrpc: '2.0', id: 'other', result: { content: content('wrong') } })),
  ]) {
    f.results['tools/call'] = result
    await assert.rejects(f.read(), { message: 'OpenBitFun workspace tools/call failed' })
  }
})

test('rejects invalid endpoints, empty or untrusted catalogs, and incomplete activation before ready', async t => {
  for (const [port, key] of [['0', randomUUID()], ['65536', randomUUID()], ['1/path', randomUUID()], ['1', 'secret']]) {
    process.env.OPENBITFUN_WORKSPACE_MCP_PORT = port
    process.env.OPENBITFUN_WORKSPACE_MCP_KEY = key
    await assert.rejects(workspace({}), /Invalid OpenBitFun workspace endpoint/)
  }
  for (const tools of [[], [tool('Read'), tool('bash')], [tool('Read'), tool('Read')], [{ name: 'Read' }]]) {
    const f = await fixture(t, tools)
    await assert.rejects(f.load(), /OpenBitFun workspace tool/)
    assert.equal(f.menu.size, 0)
    assert.deepEqual(f.calls.map(c => c.method), setup.slice(0, 3))
  }
  const f = await fixture(t)
  f.pi.setActiveTools = () => {}
  await assert.rejects(f.start(), /could not activate/)
  assert.deepEqual(f.calls.map(c => c.method), setup.slice(0, 3))
  await assert.rejects(f.read(), /unavailable/)
})

test('invalid, redirected and incomplete session streams keep registered tools blocked', async t => {
  for (const session of [
    res => res.writeHead(403).end(),
    res => res.writeHead(307, { Location: '/other' }).end(),
    res => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('data: ready\n\n'),
    res => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: error\n\n'),
    res => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ready\n'),
  ]) {
    const f = await fixture(t)
    f.results.session = session
    await assert.rejects(f.start(), /session disconnected/)
    assert.equal(f.emit('tool_call', { toolName: 'Read' }).block, true)
    await assert.rejects(f.read(), /unavailable/)
    assert.deepEqual(f.calls.map(c => c.method), setup)
  }
})

test('the setup deadline includes the initial ready event, never tool execution or the live stream', async t => {
  const deadline = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const live = await fixture(t)
  await live.start()
  const stalled = await fixture(t)
  stalled.results.session = res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ready\n')
    deadline.abort()
  }
  await assert.rejects(stalled.start(), /session disconnected/)
  await assert.rejects(stalled.read(), /unavailable/)
  assert.deepEqual((await live.read()).content, content('project file'))
  assert.deepEqual(timer.mock.calls.map(c => c.arguments), [[30_000], [30_000]])
})

test('losing the session stream aborts pending calls and prevents retries or further work', { timeout: 3000 }, async t => {
  const f = await fixture(t)
  await f.start()
  f.results['tools/call'] = () => f.results.stream.destroy()
  await assert.rejects(f.read(), /tools\/call failed/)
  assert.equal(f.emit('tool_call', { toolName: 'Read' }).block, true)
  await assert.rejects(f.read(), /unavailable/)
  assert.deepEqual(f.calls.map(c => c.method), [...setup, 'tools/call'])
})
