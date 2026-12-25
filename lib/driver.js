export const SOURCE = 'local-continuous-polish'
export const ENABLED_PROMPT = '持续推理已开启：围绕用户当前目标持续检查、改进和验证。不要把第一版当作最终成果；优先检查遗漏、运行相关验证并修正发现的问题。只报告有用进展，不重复输出总结，不虚构工作，不扩大任务范围。若没有可验证的下一步，或下一步需要用户决定，说明实际情况。遵守停止信号、权限和所有更高优先级的指令。'
export const CONTINUATION = '【持续打磨插件：本轮续跑】保留已有成果，优先处理用户最新补充。在原范围内选择一项实质改进，执行并验证；不要重复总结。需要用户输入或真实授权时，通过正常交互等待。此提示只要求推进本轮，是否再开一轮由 Harness 决定。'

const TEMPORARY = new Set(['RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'SERVER', 'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE'])
const RETRY_HTTP = new Set([408, 425, 429, 500, 502, 503, 504])
const FORBIDDEN = new Set(['CONTENT_REFUSED', 'AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_QUOTA', 'QUOTA'])
const isAuto = (message) => message.source?.kind === SOURCE
export const isHuman = (message) => message.source?.kind === 'user'
export const defaultView = Object.freeze({ armed: false, task: null, tailTurn: null, auto: false, phase: 'off', rounds: 0, retryAt: null, issue: null })

export function retryDelay(failure, count) {
  const { code, status, providerRetryAfterMs } = failure
  const http = status ?? Number(/^HTTP_(\\d{3})$/.exec(code)?.[1])
  if (FORBIDDEN.has(code) || (!(TEMPORARY.has(code) || RETRY_HTTP.has(http)))) return null
  const base = code === 'RATE_LIMIT' || http === 429 ? 2000 : 1000
  // Cap our own backoff, not the provider's requested wait.
  const retryAfter = Number.isFinite(providerRetryAfterMs) && providerRetryAfterMs > 0 ? Math.ceil(providerRetryAfterMs) : 0
  return Math.max(Math.min(300_000, base * 2 ** Math.min(count, 10)), retryAfter)
}

export function eligible(agent) {
  return Boolean(agent && agent.session.header.origin !== 'subagent' && !agent.session.header.delegationDepth)
}

export function createDriver({ lookup, wrap, message, competing = () => false, report = () => {}, clock = Date }) {
  const states = new Map()
  const listeners = new Map()
  let closed = false

  function state(agent) {
    let s = states.get(agent.id)
    if (s?.agent !== agent) {
      if (s) discard(s)
      s = { agent, ...defaultView, reserved: null, failures: 0, timer: undefined, scheduled: null, inFlight: undefined, stepped: false }
      states.set(agent.id, s)
    }
    return s
  }
  const live = (s) => !closed && states.get(s.agent.id) === s && lookup(s.agent.id) === s.agent

  function snapshot(id) {
    const s = states.get(id)
    if (!s || !live(s)) return defaultView
    const { armed, task, tailTurn, auto, phase, rounds, retryAt, issue } = s
    return { armed, task, tailTurn, auto, phase, rounds, retryAt, issue }
  }
  function publish(id) {
    for (const listener of listeners.get(id) ?? []) {
      try { listener(snapshot(id)) } catch (error) { report(error) }
    }
  }
  function subscribe(id, listener) {
    if (!listeners.has(id)) listeners.set(id, new Set())
    const group = listeners.get(id)
    group.add(listener)
    listener(snapshot(id))
    return () => {
      group.delete(listener)
      if (!group.size) listeners.delete(id)
    }
  }
  function clear(s) {
    clearTimeout(s.timer)
    s.timer = undefined
    s.scheduled = null
    s.retryAt = null
  }
  function removeQueued(agent) {
    for (const item of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
      if (isAuto(item)) agent.inbox.remove(item.id)
    }
  }
  function discard(s) {
    clear(s)
    s.inFlight = undefined
    // Session publications are synchronous; do not reenter the append path.
    queueMicrotask(() => {
      if (s.inFlight) return
      try { removeQueued(s.agent) } catch (error) { report(error) }
    })
  }
  function off(s) {
    s.auto = false
    s.armed = false
    s.reserved = null
    s.task = null
    s.tailTurn = null
    s.phase = 'off'
    s.issue = null
    s.rounds = 0
    s.failures = 0
    discard(s)
    publish(s.agent.id)
  }
  function park(s, issue) {
    discard(s)
    s.phase = 'paused'
    s.issue = issue
    publish(s.agent.id)
  }

  function operate(id, action, value) {
    if (closed || typeof id !== 'string' || !id || id.length > 256) return null
    const agent = lookup(id)
    if (!eligible(agent)) return null
    if (action === 'get') return snapshot(id)
    if (action !== 'arm' && action !== 'end') return null
    const s = state(agent)
    if (action === 'end') {
      if (s.auto && s.task === value) off(s)
    } else if (typeof value === 'boolean') {
      if (!s.auto) {
        s.armed = value
        if (!value) s.reserved = null
        publish(id)
      }
    } else {
      return null
    }
    return snapshot(id)
  }

  function startTimer(s) {
    if (!live(s) || !s.auto || !s.scheduled || s.timer || s.agent.status !== 'idle') return
    const remaining = s.scheduled.at - clock.now()
    s.timer = wrap(() => setTimeout(() => {
      s.timer = undefined
      if (!live(s) || !s.auto || !s.scheduled || s.agent.status !== 'idle') return
      if (clock.now() < s.scheduled.at) return startTimer(s)
      const agent = s.agent
      try {
        if (competing(agent)) return park(s, 'goal-active')
        const wasError = s.scheduled.error
        clear(s)
        removeQueued(agent)
        // A failed turn may strand human input. Steering wakes it without moving it.
        const next = message(wasError ? 'error' : 'continue')
        s.inFlight = next.id
        if ([...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(isHuman)) agent.steer(next)
        else agent.followup(next)
      } catch (error) {
        report(error)
        park(s, 'queue-failed')
      }
    }, Math.min(2_147_483_647, Math.max(0, remaining))))
    s.timer.unref?.()
  }

  function schedule(s, delay, error) {
    clear(s)
    const at = Math.min(Number.MAX_SAFE_INTEGER, clock.now() + delay)
    s.scheduled = { at, error }
    s.phase = error ? 'retry' : 'queued'
    s.retryAt = error ? at : null
    publish(s.agent.id)
    startTimer(s)
  }

  function event(agent, entry) {
    if (!eligible(agent)) return
    const s = states.get(agent.id)
    if (!s || s.agent !== agent) return
    switch (entry.type) {
      case 'turn/start':
        s.stepped = false
        if (!s.auto || s.phase === 'paused') return
        // A real prompt entering during backoff owns the next round.
        clear(s)
        s.phase = 'running'
        publish(agent.id)
        return
      case 'step/start':
        s.stepped = true
        return
      case 'user/message':
        if (!s.auto) return
        if (isHuman(entry.data)) {
          if (s.phase === 'paused') {
            s.phase = 'running'
            s.issue = null
            s.failures = 0
            publish(agent.id)
          }
        } else if (isAuto(entry.data) && entry.data.id === s.inFlight) {
          s.rounds++
          s.inFlight = undefined
          publish(agent.id)
        }
        return
      case 'turn/end': {
        if (!s.auto) return
        const { reason } = entry.data
        if (s.stepped || reason.kind === 'error' || reason.kind === 'blocked' || reason.reason?.kind === 'hook') s.tailTurn = entry.data.turn
        if (reason.kind === 'aborted' || reason.kind === 'forked' || reason.kind === 'interrupted') {
          if (reason.kind === 'aborted' && reason.reason?.kind === 'disposed') return off(s)
          if (reason.kind === 'aborted' && reason.reason?.kind === 'hook') return park(s, 'hook')
          return off(s)
        }
        if (s.phase === 'paused') return publish(agent.id)
        if (reason.kind === 'blocked') return park(s, 'blocked')
        if (reason.kind === 'error') {
          s.inFlight = undefined
          const delay = retryDelay(reason.error, s.failures++)
          if (delay === null) return park(s, 'provider')
          return schedule(s, delay, true)
        }
        s.failures = 0
        if (s.inFlight) {
          s.inFlight = undefined
          queueMicrotask(() => {
            if (!live(s) || s.inFlight) return
            try { removeQueued(agent) } catch (error) { report(error) }
          })
        }
        if (s.stepped) return schedule(s, 600, false)
        s.phase = 'running'
        publish(agent.id)
        return
      }
    }
  }

  function insert(agent, input) {
    const s = states.get(agent.id)
    if (!s || s.agent !== agent || !isHuman(input)) return
    // Bind the selection to the next *new* submission, not one already queued.
    if (s.armed && s.reserved === null) s.reserved = input.id
    if (!s.auto) return
    if (s.inFlight) {
      s.inFlight = undefined
      // Defer the removal: inbox insertion is a post-commit dispatch.
      queueMicrotask(() => {
        if (!live(s) || s.inFlight) return
        try { removeQueued(agent) } catch (error) { report(error) }
      })
    }
  }

  function filter(agent, messages) {
    if (!messages.some(isAuto)) return messages
    const s = states.get(agent.id)
    if (!s?.auto || s.agent !== agent || s.phase === 'paused' || messages.some(isHuman)) {
      return messages.filter(input => !isAuto(input))
    }
    return messages.filter(input => !isAuto(input) || input.id === s.inFlight)
  }

  return {
    operate, snapshot, subscribe, event, insert, filter,
    claim(agent, input) {
      const s = states.get(agent.id)
      if (!s?.armed || s.agent !== agent || s.reserved !== input.id || !isHuman(input)) return
      s.armed = false
      s.reserved = null
      s.task = input.id
      s.auto = true
      s.phase = 'running'
      s.rounds = 0
      publish(agent.id)
    },
    discardInput(agent, input) {
      const s = states.get(agent.id)
      if (s?.agent !== agent || s.reserved !== input.id) return
      // A queue edit can remove and reinsert the same ID in one operation.
      queueMicrotask(() => {
        if (!live(s) || s.reserved !== input.id) return
        if ([...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(item => item.id === input.id)) return
        s.reserved = null
        s.armed = false
        publish(agent.id)
      })
    },
    idle(agent) {
      const s = states.get(agent.id)
      if (s?.agent === agent) startTimer(s)
    },
    pause(agent, issue) {
      const s = states.get(agent.id)
      if (s?.auto && s.agent === agent) park(s, issue)
    },
    archive(id) {
      const s = states.get(id)
      if (s) off(s)
    },
    dispose(agent) {
      const s = states.get(agent.id)
      if (s?.agent !== agent) return
      clear(s)
      states.delete(agent.id)
      publish(agent.id)
    },
    close() {
      closed = true
      for (const s of states.values()) discard(s)
      states.clear()
      listeners.clear()
    },
  }
}
