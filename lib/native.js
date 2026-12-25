const labels = {
  zh: {
    choose: 'Continuous Reasoning', unselect: '取消选择', end: '终止推理',
    off: '持续推理', armed: '下一条：持续推理', running: '持续推理中', queued: '即将续跑', retry: '等待重试', paused: '持续推理已暂停',
    hint: '选中后，下一条消息会自动续跑。终止推理只取消后续轮次。',
    unavailable: '请先打开 DSH 会话', armedToast: '已选中，发送下一条消息后生效', endedToast: '已取消后续轮次，当前回复继续',
    issues: { approval: '工具审批未通过', provider: '请处理模型故障', blocked: '步骤被拦截', hook: '被宿主钩子中断', 'goal-active': '已有 Goal 在运行', 'queue-failed': '续跑入队失败' },
  },
  en: {
    choose: 'Continuous Reasoning', unselect: 'Clear selection', end: 'End reasoning',
    off: 'Continuous reasoning', armed: 'Selected for next prompt', running: 'Continuous reasoning', queued: 'Continuing soon', retry: 'Waiting to retry', paused: 'Continuous reasoning paused',
    hint: 'Select before sending. Ending only stops future rounds.',
    unavailable: 'Open a DSH session first', armedToast: 'Selected for your next prompt', endedToast: 'Future rounds stopped; current one continues',
    issues: { approval: 'Tool approval did not pass', provider: 'Model error needs attention', blocked: 'Step blocked', hook: 'Stopped by a host hook', 'goal-active': 'A Goal is running', 'queue-failed': 'Could not queue continuation' },
  },
}
const words = locale => locale?.startsWith('zh') ? labels.zh : labels.en
const binding = key => ({ $: `data.${key}` })
const status = (state, w) => !state ? w.unavailable : state.armed ? w.armed : w[state.phase]

export function mountNative(api, driver) {
  const get = sessionId => sessionId ? driver.operate(sessionId, 'get') : null
  function end(sessionId, task, locale) {
    if (typeof task !== 'string' || get(sessionId)?.task !== task) return {}
    driver.operate(sessionId, 'end', task)
    return { toast: words(locale).endedToast }
  }
  api.strip('polish-status', ({ sessionId }, emit, caps) => driver.subscribe(sessionId, () => {
    const state = get(sessionId)
    const w = words(caps?.locale)
    emit({ text: state?.auto ? w.end : status(state, w).slice(0, 24), icon: state?.auto ? 'stop' : 'sparkle', tone: state?.issue || state?.retryAt ? 'warn' : state?.armed || state?.auto ? 'good' : 'info' })
  }))
  api.on('polish-status', ({ sessionId }, { locale }) => {
    const state = get(sessionId)
    if (!state) return { toast: words(locale).unavailable }
    return state.auto ? end(sessionId, state.task, locale) : { open: 'panel:polish-controls' }
  })
  api.panel('polish-controls', {
    view: (_scope, caps) => ({ type: 'stack', children: [
      { type: 'text', text: binding('status') },
      { type: 'text', tone: 'muted', text: words(caps?.locale).hint },
      { type: 'actions', items: binding('controls') },
    ] }),
    data: ({ sessionId }, emit, caps) => driver.subscribe(sessionId, () => {
      const state = get(sessionId), w = words(caps?.locale)
      const issue = w.issues[state?.issue]
      emit({
        status: [status(state, w), issue].filter(Boolean).join(' · '),
        controls: !state ? [] : state.auto
          ? [{ label: w.end, action: { id: 'end', args: { task: state.task } }, icon: 'stop' }]
          : [{ label: state.armed ? w.unselect : w.choose, action: { id: 'arm', args: { selected: !state.armed } }, icon: 'sparkle', style: 'primary' }],
      })
    }),
    actions: {
      arm: ({ sessionId }, { locale, value }) => {
        const w = words(locale)
        if (typeof value?.selected !== 'boolean') return {}
        const result = driver.operate(sessionId, 'arm', value.selected)
        return !result ? { toast: w.unavailable } : result.armed ? { toast: w.armedToast } : {}
      },
      end: ({ sessionId }, { locale, value }) => end(sessionId, value?.task, locale),
    },
  })
}
