import { randomUUID } from 'node:crypto'
import { SOURCE, CONTINUATION, ENABLED_PROMPT, createDriver, eligible } from './driver.js'
import { mountNative } from './native.js'

export const name = SOURCE
export const inject = ['agents', 'systemPrompt']
export const PATH = '/local-continuous-polish/state'

export function apply(ctx) {
  const driver = createDriver({
    lookup: id => ctx.agents?.get(id),
    wrap: operation => ctx.agents.withoutInitiator(operation),
    message: reason => ({
      id: randomUUID(), role: 'user', source: { kind: SOURCE, form: 'notice', summary: '持续打磨 · 自动续跑' },
      content: [{ type: 'text', text: reason === 'error'
        ? '上一轮因临时模型故障中断，并非完成任务。检查现有进度，不要重复已成功的操作。\n' + CONTINUATION
        : CONTINUATION }],
    }),
    competing: agent => ctx.get('goals')?.get(agent)?.activation === 'armed',
    report: error => ctx.logger.warn(`${SOURCE}: ${error instanceof Error ? error.message : String(error)}`),
  })
  ctx.effect(() => () => driver.close(), `${SOURCE}: scheduler`)

  // The native SDK's check host only supplies the bridge, not an Agent loop.
  ctx.systemPrompt?.section({
    name: SOURCE, order: 900, interpolate: false,
    text: ({ session }) => {
      const agent = session && ctx.agents.get(session.id)
      return eligible(agent) && agent.session === session && driver.snapshot(session.id).auto ? ENABLED_PROMPT : ''
    },
    replacement: '以下为持续推理开关的最新状态；早先的持续推理提示已失效。',
    retirement: '持续打磨插件已停用；早先的持续推理提示已经失效。',
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const messages = driver.filter(agent, decision.messages)
    return messages === decision.messages ? decision : { ...decision, messages }
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => driver.insert(agent, message))
  ctx.on('agent/inbox/claimed', ({ agent, message }) => driver.claim(agent, message))
  ctx.on('agent/inbox/discarded', ({ agent, message }) => driver.discardInput(agent, message))
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') driver.idle(agent) })
  ctx.on('session/event', (session, event) => {
    const agent = ctx.agents.get(session.id)
    if (agent?.session === session) driver.event(agent, event)
  })
  ctx.on('agent/disposed', ({ agent }) => driver.dispose(agent))
  ctx.on('workspace/session-archived', ({ sessionId }) => driver.archive(sessionId))
  ctx.on('workspace/session-stop', ({ sessionId }) => driver.archive(sessionId))
  ctx.on('tools/result', ({ agent }, result) => {
    if (agent && result.isError && ['APPROVAL_REJECTED', 'APPROVAL_UNAVAILABLE', 'APPROVAL_CANCELLED'].includes(result.error.info?.code)) {
      driver.pause(agent, 'approval')
    }
  })

  ctx.inject(['webServer'], web => {
    web.effect(() => web.webServer.register({ kind: 'exact', path: PATH, auth: 'required', handler: makeRoute(driver) }), `${SOURCE}: web route`)
  })
  ctx.inject(['dshGo'], native => mountNative(native.dshGo, driver))
}

export function makeRoute(driver) {
  return async (request, response, peer) => {
    const respond = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(body))
    }
    if (peer?.principal.kind !== 'owner') return respond(403, { error: 'owner-required' })
    if (request.method === 'GET' || request.method === 'HEAD') {
      const id = new URL(request.url, 'http://localhost').searchParams.get('session')
      const result = await driver.operate(id, 'get')
      return result ? respond(200, result) : respond(404, { error: 'session-unavailable' })
    }
    if (request.method !== 'POST') return respond(405, { error: 'method-not-allowed' })
    const { origin, host } = request.headers
    if (request.headers['sec-fetch-site'] === 'cross-site'
        || request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return respond(403, { error: 'invalid-request-source' })
    }
    if (origin && origin !== `http://${host}` && origin !== `https://${host}`) {
      return respond(403, { error: 'origin-mismatch' })
    }
    let input
    try {
      let length = 0
      const chunks = []
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        length += chunk.length
        if (length > 1024) return respond(413, { error: 'body-too-large' })
        chunks.push(chunk)
      }
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch { return respond(400, { error: 'invalid-json' }) }
    if (!input || !((input.action === 'arm' && typeof input.value === 'boolean')
      || (input.action === 'end' && typeof input.value === 'string' && input.value.length <= 256))) return respond(400, { error: 'invalid-action' })
    try {
      const result = await driver.operate(input.session, input.action, input.value)
      return result ? respond(200, result) : respond(404, { error: 'session-unavailable' })
    } catch {
      return respond(500, { error: 'update-failed' })
    }
  }
}
