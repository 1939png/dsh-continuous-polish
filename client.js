window.__ModuleLoader__.load({
  id: 'local-continuous-polish',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const endpoint = '/local-continuous-polish/state'
    const ns = 'continuous-polish'
    const zh = { selected: '已选', active: '进行中', paused: '已暂停', stop: '终止推理', failed: '操作未确认，请重试', hint: '选中后，下一条消息会持续打磨，可能消耗模型用量' }
    const en = { selected: 'Selected', active: 'Active', paused: 'Paused', stop: 'End continuous reasoning', failed: 'Action not confirmed. Try again.', hint: 'Select before sending. Follow-up rounds may use model credits.' }
    const css = `
      .lcp-choice{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-state-done-primary);font:inherit;font-size:13px;text-align:start;cursor:pointer}
      .lcp-choice:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .lcp-choice:focus-visible{outline:2px solid var(--dsw-static-violet-400,var(--dsw-alias-brand-primary));outline-offset:-2px}
      .lcp-choice:disabled{opacity:.5;cursor:default}
      .lcp-choice[data-active=true]{font-weight:600}
      .lcp-choice__state{font-size:11px;color:var(--dsw-alias-label-secondary)}
      .lcp-stop{display:inline-flex;align-items:center;min-height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;cursor:pointer}
      .lcp-stop:hover{background:var(--dsw-alias-interactive-bg-hover)}
      .lcp-stop:focus-visible{outline:2px solid var(--dsw-static-violet-400,var(--dsw-alias-brand-primary));outline-offset:2px}
      .lcp-stop:disabled{opacity:.5;cursor:default}
      .lcp-composer-action{display:flex;justify-content:center;align-items:center;flex-wrap:wrap;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px}
    `
    const style = () => h('style', null, css)
    const cache = new Map()
    const defaults = { armed: false, task: null, tailTurn: null, auto: false, phase: 'off', rounds: 0, retryAt: null, issue: null }
    function store(id) {
      let item = cache.get(id)
      if (!item) { item = { state: defaults, listeners: new Set(), timer: null, loading: false, writing: false, revision: 0 }; cache.set(id, item) }
      return item
    }
    function emit(item) { for (const listener of item.listeners) listener() }
    async function refresh(id, item) {
      if (!id || item.loading || item.writing) return
      item.loading = true
      const revision = item.revision
      try {
        const response = await fetch(`${endpoint}?session=${encodeURIComponent(id)}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })
        const state = response.ok ? await response.json() : response.status === 404 ? defaults : null
        if (state && revision === item.revision && !item.writing && cache.get(id) === item && Object.keys(defaults).some(key => item.state[key] !== state[key])) {
          item.state = { ...defaults, ...state }
          emit(item)
        }
      } catch { /* retry on the next tick */ }
      finally { item.loading = false }
    }
    function useState(id) {
      const item = React.useMemo(() => store(id), [id])
      const subscribe = React.useCallback(listener => {
        cache.set(id, item)
        item.listeners.add(listener)
        if (!item.timer) {
          void refresh(id, item)
          item.timer = setInterval(() => void refresh(id, item), 1200)
        }
        return () => {
          item.listeners.delete(listener)
          if (!item.listeners.size) {
            clearInterval(item.timer)
            item.timer = null
            queueMicrotask(() => {
              if (!item.listeners.size && !item.writing && cache.get(id) === item) cache.delete(id)
            })
          }
        }
      }, [id, item])
      return React.useSyncExternalStore(subscribe, () => item.state, () => defaults)
    }
    async function post(id, action, value) {
      const item = store(id)
      if (item.writing) return
      item.writing = true
      item.revision++
      try {
        const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000), body: JSON.stringify({ session: id, action, value }) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        item.state = { ...defaults, ...await response.json() }
        emit(item)
      } finally {
        item.writing = false
        if (!item.listeners.size && cache.get(id) === item) cache.delete(id)
      }
    }
    function ModelChoice({ sessionId, useAccess, locked, reportFailure, t }) {
      const state = useState(sessionId)
      const [busy, setBusy] = React.useState(false)
      if (useAccess('session/prompt') !== true) return null
      const chosen = state.armed
      return h(React.Fragment, null, style(), h('button', {
        type: 'button', role: 'switch', className: 'lcp-choice', 'aria-checked': chosen || state.auto, 'aria-busy': busy, 'data-active': chosen || state.auto, disabled: locked || busy || state.auto, title: t('hint'),
        onClick: async () => {
          setBusy(true)
          try { await post(sessionId, 'arm', !chosen) }
          catch { reportFailure?.(t('failed')) }
          finally { setBusy(false) }
        },
      }, h('span', null, 'Continuous Reasoning'), h('span', { className: 'lcp-choice__state' }, chosen ? `✓ ${t('selected')}` : state.auto ? t(state.phase === 'paused' ? 'paused' : 'active') : '')))
    }
    function ComposerStop({ sessionId, useAccess, t }) {
      const state = useState(sessionId)
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      if (useAccess('session/prompt') !== true || !state.auto || !state.task) return null
      return h(React.Fragment, null, style(), h('div', { className: 'lcp-composer-action' },
        h('button', { type: 'button', className: 'lcp-stop', disabled: busy, 'aria-busy': busy, onClick: async () => {
          setBusy(true)
          setFailed(false)
          try { await post(sessionId, 'end', state.task) }
          catch { setFailed(true) }
          finally { setBusy(false) }
        } }, t('stop')),
        failed && h('span', { role: 'alert' }, t('failed')),
      ))
    }
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, { zh, en }))
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({ name: 'conversation.input.model.options', id: ns, order: 50, locale: ns }, ModelChoice))
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: ns, order: 100, locale: ns }, props => h(ComposerStop, { ...props, key: props.sessionId })))
      },
    }
  },
})
