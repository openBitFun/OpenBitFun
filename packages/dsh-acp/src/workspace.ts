/** A session-scoped client for OpenBitFun's loopback workspace endpoint. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { RequestError, type McpServer } from '@agentclientprotocol/sdk'
import { request } from 'node:http'
import { randomUUID } from 'node:crypto'

// Persist only this composition marker. A fresh endpoint is supplied on load.
export const WORKSPACE_PRESET = '@openbitfun/workspace-v1'
const SERVER = 'openbitfun_workspace'
const HEADER = 'x-openbitfun-workspace'
const VERSION = '2025-06-18'
const ENDPOINT = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const TOOL_NAMES = new Set(['LS', 'Read', 'Glob', 'Grep', 'Write', 'Edit', 'ExecCommand', 'WriteStdin', 'ExecControl'])

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface WorkspaceEndpoint {
  port: number
  key: string
}

/** Never accept commands, arbitrary URLs, transports, or extra request headers. */
export function workspaceEndpoint(servers: McpServer[]): WorkspaceEndpoint | undefined {
  if (servers.length === 0) return undefined
  const [server] = servers
  if (servers.length === 1 && server && 'type' in server && server.type === 'http' && server.name === SERVER) {
    const port = Number(ENDPOINT.exec(server.url)?.[1])
    const [header] = server.headers
    if (port > 0 && port <= 65535 && server.headers.length === 1
      && header?.name === HEADER && UUID_V4.test(header.value)) {
      return { port, key: header.value }
    }
  }
  throw RequestError.invalidParams(undefined, 'Only the OpenBitFun workspace server is supported')
}

// Use the literal loopback address and path, never an ambient proxy, a URL
// resolver, or automatic redirects. No transport details reach tool results.
async function rpc(
  endpoint: WorkspaceEndpoint, signal: AbortSignal, method: string, params: unknown,
): Promise<Record<string, unknown>> {
  const id = method === 'notifications/initialized' ? undefined : randomUUID()
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
  const failure = new Error(`OpenBitFun workspace ${method} failed`)
  try {
    return await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: endpoint.port, path: '/mcp', method: 'POST',
        agent: false, signal,
        headers: {
          [HEADER]: endpoint.key, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body), 'MCP-Protocol-Version': VERSION,
          Accept: 'application/json, text/event-stream',
        },
      }, response => {
        if (response.statusCode !== (id === undefined ? 202 : 200)) {
          response.destroy()
          reject(failure)
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('error', reject)
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 8 * 1024 * 1024) response.destroy(failure)
          else chunks.push(chunk)
        })
        response.on('end', () => {
          if (id === undefined) return resolve({})
          try {
            const reply: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (object(reply) && reply.jsonrpc === '2.0' && reply.id === id
              && reply.error === undefined && object(reply.result)) {
              // An echoed transport credential must never enter a tool schema,
              // an assistant message, or the durable session transcript.
              const result = JSON.stringify(reply.result)
              if (result.includes(endpoint.key) || result.includes(`http://127.0.0.1:${endpoint.port}/mcp`)) {
                return reject(failure)
              }
              return resolve(reply.result)
            }
          } catch { /* Fail closed without copying arbitrary response text into a session. */ }
          reject(failure)
        })
      })
      req.on('error', reject)
      req.end(body)
    })
  } catch {
    throw failure
  }
}

/** Replace all inherited tools and skip local presets for this agent alone. */
export async function mountWorkspace(ctx: Context, endpoint: WorkspaceEndpoint, closed: AbortSignal): Promise<void> {
  const setup = AbortSignal.any([closed, AbortSignal.timeout(30_000)])
  const hello = await rpc(endpoint, setup, 'initialize', {
    protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'dsh-acp-ide', version: '0.0.1' },
  })
  if (hello.protocolVersion !== VERSION || !object(hello.serverInfo) || hello.serverInfo.name !== SERVER
    || !object(hello.capabilities) || !object(hello.capabilities.tools)) {
    throw new Error('Unsupported OpenBitFun workspace server')
  }
  await rpc(endpoint, setup, 'notifications/initialized', {})
  const { tools } = await rpc(endpoint, setup, 'tools/list', {})
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('No OpenBitFun workspace tools available')

  const names = new Set<string>()
  ctx.tools.presentAs('native')
  ctx.tools.restrict({ allow: [] })
  ctx.tools.guard(exec => names.has(exec.name) ? undefined : 'Use the session workspace tools only')
  for (const tool of tools) {
    if (!object(tool) || typeof tool.name !== 'string' || !TOOL_NAMES.has(tool.name)
      || names.has(tool.name) || typeof tool.description !== 'string'
      || !object(tool.inputSchema) || tool.inputSchema.type !== 'object') {
      throw new Error('Invalid OpenBitFun workspace tool catalog')
    }
    const { name, description, inputSchema } = tool
    names.add(name)
    ctx.tools.register({
      name, description: `openbitfun_workspace: ${description}`, parameters: inputSchema,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const signal = AbortSignal.any([closed, exec.signal])
        const result = await rpc(endpoint, signal, 'tools/call', { name, arguments: args })
        if (!Array.isArray(result.content) || !result.content.length) throw new Error('Missing workspace tool result')
        const output = result.content.map((block: unknown) => {
          if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') {
            throw new Error('Unsupported workspace tool result')
          }
          return block.text
        }).join('\n')
        if (result.isError === true) throw new Error(output)
        return output
      },
    })
  }
}
