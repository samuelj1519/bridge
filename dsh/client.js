window.__ModuleLoader__.load({
  id: 'bridge-single',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const disconnected = 'Disconnected. Status unknown.'
    const expired = 'Pairing expired'
    const orderQuestion = 'The online and store totals differ. Show both amounts?'
    const controls = new Map()

    // Keep only pending dispatch and control IDs and their origin in this tab. Never store credentials or work content.
    function pendingControl(session) {
      if (controls.has(session)) return controls.get(session)
      try {
        const saved = JSON.parse(window.sessionStorage?.getItem('bridge-single/' + session) ?? 'null')
        if (['start', 'pause', 'resume'].includes(saved?.op)) return saved
      } catch {
        // When storage is disabled, the in-memory map survives view changes until the plugin unloads.
      }
    }

    function remember(session, pending) {
      if (pending) controls.set(session, pending)
      else controls.delete(session)
      try {
        const key = 'bridge-single/' + session
        if (pending) window.sessionStorage?.setItem(key, JSON.stringify(pending))
        else window.sessionStorage?.removeItem(key)
      } catch {
        // The original ID remains in memory.
      }
    }

    function pendingLabel(pending) {
      const label = pending.op === 'start' ? 'First dispatch unconfirmed'
        : pending.op === 'pause' ? 'Pause unconfirmed' : pending.firstUse ? 'Activation unconfirmed' : 'Resume unconfirmed'
      return label + ' · ' + pending.id
    }

    function fresh(view) {
      return view.prompt === true && view.firstUse && view.paused && !view.task && !view.resumeBlocked
    }

    function canSupplement(view) {
      return view.canSupplement === true && !view.resumeBlocked && !view.supplement
        && view.task?.received && view.answer?.received && view.answer.choice === 'code'
        && view.question?.version === 1 && view.result?.code === view.question.code
    }

    function canAdvance(view) {
      return !view.resumeBlocked && view.result && view.round < view.limit
        && (!view.supplement || (view.supplement.received && !!view.supplementResult))
    }

    function observe(ctx, session, generation, publish) {
      const binding = ctx.sessions.binding(session)
      const lifetime = new AbortController()
      let pending = pendingControl(session)
      let timer, deadline, snapshot, busy, reading, lastClick, selected = !!pending, serial = 0, lastSeq = -1
      const current = () => !lifetime.signal.aborted && binding
        && ctx.connection.generation.getSnapshot() === generation
        && ctx.sessions.binding(session) === binding
        && ctx.sessions.retainInfo(session).getSnapshot().retainedBy.mainView > 0

      function dispose() {
        clearTimeout(timer)
        clearTimeout(deadline)
        lifetime.abort()
      }

      function expire() {
        if (current()) {
          if (pending) remember(session, null)
          publish({ error: expired })
        }
        dispose()
      }

      async function run(op, payload, ticket) {
        const query = op === 'view'
        const timeout = query ? 3000 : op === 'pause' ? 2000 : 5500
        const signals = [lifetime.signal, AbortSignal.timeout(timeout)]
        if (query) {
          reading = new AbortController()
          signals.push(reading.signal)
        }
        const signal = AbortSignal.any(signals)
        let response
        try {
          response = await ctx.connection.rpc.call('/bridge-single', op, { session, ...payload }, signal)
        } catch {
          // The request may have gone through. Read the snapshot without resending.
        }
        if (!current() || ticket !== serial) return
        if (query) reading = undefined
        busy = undefined
        if (response?.ok && response.value?.inactive === true) {
          publish(null)
          dispose()
          return
        }
        if (response?.ok && response.value === null) {
          selected = false
          snapshot = undefined
          clearTimeout(deadline)
          publish(null)
          return
        }
        if (response?.ok) selected = true
        if (!selected) return
        const { scope, view, error, control } = response?.value ?? {}
        if (error === expired || view?.expires <= Date.now()) return expire()
        if (!view || !scope || !Number.isSafeInteger(view.seq) || view.seq < lastSeq) {
          snapshot = undefined
          const recovery = pending && error === 'Records unavailable. Restart and check the original request.' ? error : undefined
          publish({ error: pending ? pendingLabel(pending) : error || disconnected, pending, recovery })
          return
        }
        if (pending?.op === 'start') {
          // First dispatch and task share a record. An empty snapshot is inconclusive until the original binding expires.
          const sealed = view.epoch > pending.epoch || view.generation > pending.generation
          const registered = view.task?.id === pending.id
          if (sealed || registered || (view.task && !view.firstUse)) {
            pending = null
            remember(session, null)
          }
        } else if (pending) {
          const confirmed = control && control.id === pending.id && control.op === pending.op
            && control.epoch === pending.epoch && control.generation === pending.generation
            && view.epoch > pending.epoch
          const sealed = query && payload.id === pending.id && !control
            && (view.epoch > pending.epoch || view.generation > pending.generation)
          if (!confirmed && !sealed) {
            snapshot = undefined
            publish({ error: pendingLabel(pending), pending })
            return
          }
          pending = null
          remember(session, null)
        }
        if (query && snapshot?.scope === scope && snapshot.view.seq === view.seq && snapshot.pending === pending) return
        lastSeq = view.seq
        clearTimeout(deadline)
        deadline = setTimeout(expire, view.expires - Date.now())
        snapshot = { scope, view, pending }
        publish(snapshot)
      }

      async function update(op, payload, ticket) {
        await run(op, payload, ticket)
        if (ticket !== serial || !current()) return
        timer = setTimeout(poll, snapshot && !pending ? 10 : selected ? 300 : 800)
      }

      function poll() {
        if (busy || reading || !current()) return
        if (pending?.op === 'start') return update('view', {}, serial)
        if (pending) {
          const { scope, id, epoch, op, generation } = pending
          return update('view', { scope, id, epoch, op, generation }, serial)
        }
        const cursor = snapshot && { scope: snapshot.scope, afterSeq: snapshot.view.seq }
        return update('view', cursor || {}, serial)
      }

      function send(seen, op, choice, event) {
        if (!current() || !snapshot) return
        if ((pending || busy) && !(op === 'pause' && (!pending || pending.op === 'start'))) return
        if (snapshot.view.resumeBlocked) return
        const { scope, view } = seen
        if (scope !== snapshot.scope || view.epoch !== snapshot.view.epoch) return
        if (op !== 'pause' && view.seq !== snapshot.view.seq) return
        if (view.expires <= Date.now()) return expire()
        if (op === 'start' && !fresh(view)) return
        if (op !== 'pause' && !view.online) return
        if (op !== 'start' && op !== 'pause' && (fresh(view) || !!view.paused !== (op === 'resume'))) return
        // The prompt grows above the composer. A double click must not select the next answer.
        if (event?.detail > 0) {
          const { clientX: x, clientY: y } = event
          const now = Date.now()
          if (op !== 'pause' && lastClick && now - lastClick.at < 1200
            && Math.hypot(x - lastClick.x, y - lastClick.y) <= 12) return
          lastClick = { x, y, at: now }
        }
        const payload = { scope, id: crypto.randomUUID(), epoch: view.epoch }
        if (op === 'task' && view.task) {
          if (!canAdvance(view)) return
          payload.task = view.task.id
          if (view.supplement) payload.afterSupplement = view.supplement.id
        }
        if (op === 'start' || op === 'pause' || op === 'resume') {
          pending = { ...payload, op, generation: view.generation }
          if (view.firstUse) pending.firstUse = true
          remember(session, pending)
        }
        if (op === 'answer' || op === 'supplement') {
          if (op === 'supplement' && !canSupplement(view)) return
          Object.assign(payload, { task: view.task.id, question: view.question.id, version: view.question.version })
          if (op === 'answer') payload.choice = choice
          else payload.answer = view.answer.id
        }
        busy = op
        clearTimeout(timer)
        reading?.abort()
        reading = undefined
        publish(pending && op !== 'start' ? { error: pendingLabel(pending), pending } : { ...snapshot, busy, pending })
        void update(op, payload, ++serial)
      }

      // The expiry timer may still be pending when the page becomes active.
      function checkExpiry() {
        if (snapshot?.view.expires <= Date.now()) expire()
      }
      const options = { signal: lifetime.signal }
      window.addEventListener('focus', checkExpiry, options)
      window.addEventListener('pageshow', checkExpiry, options)
      document.addEventListener('visibilitychange', checkExpiry, options)
      void poll()
      return { send, dispose, current }
    }

    const panel = {
      display: 'flow-root', position: 'relative', width: 'calc(100% - 32px)', maxWidth: 'var(--dsh-composer-card-max-width,680px)',
      boxSizing: 'border-box', margin: '0 auto 10px', borderRadius: 14, padding: '10px 14px',
      border: '1px solid var(--dsw-alias-border-l1,#d4d8db)', color: 'var(--dsw-alias-label-primary)',
      lineHeight: 1.5, fontSize: 14, overflowWrap: 'anywhere',
    }
    const row = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }
    const money = cents => (cents / 100).toFixed(2) + ' CNY'
    const localTime = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    })
    const eventLabels = {
      task_registered: 'Service registered task',
      task_received: 'Original worker received task',
      question: 'Original worker asked a question',
      answer_registered: 'Service registered answer',
      answer_received: 'Original worker received answer',
      result: 'Original worker returned result',
      supplement_registered: 'Service registered follow-up',
      supplement_received: 'Original worker received follow-up',
      supplement_result: 'Original worker returned follow-up',
      interrupted: 'Original worker reported an interruption',
    }

    function recordedAt(at, props) {
      if (!at) return h('span', props, 'Time unknown')
      return h('time', { ...props, dateTime: new Date(at).toISOString() }, localTime.format(at).replace(',', ''))
    }

    const secondary = { fontSize: 13, color: 'var(--dsw-alias-label-secondary, #626873)' }
    const border = '1px solid var(--dsw-alias-border-l1, #d4d8db)'
    const answers = { sources: 'Both amounts and the difference', code: 'Order number only' }
    const styles = `
      .bridge-prompt button, .bridge-order {
        font: inherit; color: inherit; background: transparent; cursor: pointer;
        border: 1px solid var(--dsw-alias-border-l1, #d4d8db); border-radius: 9px;
        padding: 4px 10px; min-height: 30px; outline-offset: 2px
      }
      .bridge-prompt button:hover, .bridge-order:hover {
        background: color-mix(in srgb, currentColor 5%, transparent);
        border-color: color-mix(in srgb, currentColor 30%, transparent)
      }
      .bridge-prompt button:focus-visible, .bridge-order:focus-visible, .bridge-prompt summary:focus-visible {
        outline: 2px solid var(--dsw-alias-brand-primary, #3978dc); outline-offset: 2px
      }
      .bridge-prompt button:disabled { opacity: .55; cursor: default }
      .bridge-prompt .bridge-choice {
        width: 100%; display: flex; align-items: center; gap: 12px;
        min-height: 46px; border-radius: 11px; text-align: start; padding: 9px 13px;
        margin-top: 8px; font-weight: 500
      }
      .bridge-prompt .bridge-advance { font-weight: 400; color: var(--dsw-alias-label-secondary, #626873) }
      .bridge-prompt .bridge-index {
        font-size: 13px; font-variant-numeric: tabular-nums; border-radius: 6px;
        background: color-mix(in srgb, currentColor 7%, transparent);
        display: grid; place-items: center; width: 23px; height: 23px; flex-shrink: 0
      }
      .bridge-order { white-space: nowrap; font-size: 13px; padding: 3px 8px }
    `

    function details(key, body, besideTitle = false) {
      const position = besideTitle ? { position: 'absolute', right: 78, top: 14 } : {}
      return h('details', { key, style: { ...secondary, fontSize: 12, marginTop: besideTitle ? 0 : 5 }, onKeyDown(event) {
        if (event.key !== 'Escape' || !event.currentTarget.open) return
        event.stopPropagation()
        event.currentTarget.open = false
        event.currentTarget.querySelector('summary').focus({ preventScroll: true })
      } },
      h('summary', { style: { ...position, cursor: 'pointer', lineHeight: '24px', width: 'fit-content' } }, 'Details'),
      h('div', { tabIndex: 0, style: { clear: 'both', maxHeight: 'min(28vh, 220px)', overflowY: 'auto', padding: '5px 2px',
        lineHeight: 1.6, fontVariantNumeric: 'tabular-nums', borderTop: border } }, body))
    }

    function evidence(view) {
      const { task, question, answer, result, supplement, events = [] } = view
      return details(task?.id, h(React.Fragment, null,
        h('div', null, 'Reviewer 01 · ', view.real ? 'DSH Agent · Local model' : 'Controlled process · No model',
          view.limit > 1 && ' · Order ' + view.round + ' / ' + view.limit),
        h('div', { style: { ...row, gap: '0 12px' } },
          h('span', null, view.online ? 'Original worker reachable at last check' : 'Original worker connection unverified'),
          view.limit > 0 && h('span', null, 'Returned ', view.round - (result ? 0 : 1), ' · Batch limit ', view.limit),
          h('span', null, 'Recorded at ', recordedAt(view.updatedAt, { 'data-updated-at': view.updatedAt }))),
        view.reason && !view.resumeBlocked && h('div', null, view.paused && 'Reason for pause · ', view.reason),
        task && h('div', null, task.received ? 'Task received' : 'Task registered, receipt pending'),
        question && h('div', null, 'Original question · ' + question.code, ' ', orderQuestion),
        answer && h('div', null, answer.received ? 'Answer received' : 'Answer registered, receipt pending', ' · ', answers[answer.choice]),
        result && h('div', null, 'Result received. Original unverified, acceptance pending'),
        supplement && h('div', null, supplement.received ? 'Follow-up received' : 'Follow-up registered, receipt pending'),
        task && h('ol', { style: { margin: '6px 0', padding: 0 } },
          events.map(({ kind, at }) => Object.hasOwn(eventLabels, kind) && h('li', {
            key: kind, 'data-event': kind, 'data-at': at, style: { ...row, justifyContent: 'space-between' },
          }, h('span', null, eventLabels[kind]), recordedAt(at)))),
        task && h('div', null, 'Task ', h('code', null, task.id)),
        question && h('div', null, 'Question ', h('code', null, question.id), ' · v', question.version),
        answer && h('div', null, 'Answer ', h('code', null, answer.id)),
        supplement && h('div', null, 'Follow-up ', h('code', null, supplement.id)),
        h('div', { style: { marginTop: 6 } },
          task && 'Events appear in workflow order with the local time the service first recorded each event. ',
          'hc verifies the original instance. Start, stop and replacement controls are unavailable.'),
        h('div', null, 'Tool events unavailable. There is no independent proof of dispatch, model input, user reads or personal approval.')),
      !!question && !answer && !view.resumeBlocked)
    }

    function button(label, onClick, { disabled = false, number, minor, ...props } = {}) {
      return h('button', {
        type: 'button', 'aria-label': label, onClick, disabled,
        onKeyDown(event) {
          if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation()
            if (event.repeat) event.preventDefault()
          }
        },
        onMouseDown(event) {
          if (event.target.ownerDocument.activeElement?.isContentEditable) event.preventDefault()
        },
        className: number ? 'bridge-choice' + (minor ? ' bridge-advance' : '') : undefined,
        ...props,
      }, number && h('span', { className: 'bridge-index', 'aria-hidden': true }, number),
      label,
      number && h('span', { style: { marginLeft: 'auto', fontSize: 19, lineHeight: 1 }, 'aria-hidden': true }, '›'))
    }

    function amounts(result) {
      return h('div', { style: { ...row, gap: '4px 18px', margin: '4px 0', fontVariantNumeric: 'tabular-nums' } },
        h('strong', null, 'Difference ' + money(result.difference)),
        h('span', null, 'Online ' + money(result.web)),
        h('span', null, 'Store ' + money(result.store)))
    }

    function resultPanel(view, send) {
      const { result, answer, supplement, supplementResult, resumeBlocked } = view
      const offer = canSupplement(view)
      const next = canAdvance(view)
      const amount = supplementResult || (answer.choice === 'sources' && result)
      return h('div', null,
        h('div', { style: row },
          h('strong', { style: { fontSize: 17 } }, 'Order ' + result.code),
          h('span', { role: 'status', style: secondary }, supplementResult ? 'Follow-up returned' : 'Returned')),
        amount && amounts(amount),
        supplementResult && h('div', { style: secondary }, 'From the saved order. No model call.'),
        supplement && !supplementResult && !resumeBlocked && h('div', { role: 'status' },
          supplement.received ? 'Follow-up received. Waiting for results.' : 'Confirming receipt of follow-up'),
        send && offer && button('Show amounts for this order', e => send('supplement', null, e), { number: 1 }),
        send && next && button('Check next order', e => send('task', null, e), { number: offer ? 2 : 1, minor: true }))
    }

    function business(view, send) {
      const { task, question, answer, result, paused, resumeBlocked } = view
      if (result) return resultPanel(view, send)
      if (resumeBlocked) return null
      if (answer) return answer.received ? 'Answer received. Waiting for results.' : 'Confirming receipt of answer'
      if (question) return h('div', null,
        h('strong', { style: { ...secondary, display: 'block', lineHeight: '31px' } }, 'Your turn · ' + question.code),
        h('div', { style: { fontSize: 17, fontWeight: 600, margin: '3px 0 12px' } }, 'The amounts differ. What should I list?'),
        send && button(answers.sources, e => send('answer', 'sources', e), { number: 1 }),
        send && button(answers.code, e => send('answer', 'code', e), { number: 2 }))
      if (task) return task.received ? 'Reviewer received the order' : 'Confirming receipt of order'
      return h('div', null,
        paused ? 'No orders dispatched' : 'Dispatch enabled',
        (send || !view.prompt) && button('Check order', e => send?.('task', null, e), { disabled: !send, number: 1 }))
    }

    function contents(state, send) {
      const { view, busy, pending } = state
      const { paused, online, resumeBlocked } = view
      const starting = pending?.op === 'start'
      const canPause = !resumeBlocked && (!paused || starting)
      const legacy = !view.prompt && view.firstUse && paused && !view.task && !resumeBlocked
      const header = (title, action) => h('div', { style: { display: 'flow-root' } },
        action && h('div', { style: { float: 'right', marginLeft: 10 } }, action),
        h('div', { 'aria-live': 'polite' }, title))
      const pause = canPause && button('Pause', e => send('pause', null, e), { title: 'Pause new actions and continue receiving results for dispatched orders' })
      if (fresh(view) && view.firstOffline) return h('div', { role: 'status' }, 'Reviewer connection unverified')
      if (!online && !resumeBlocked && !legacy) return header(disconnected, pause)
      if (starting) return h(React.Fragment, null,
        header(busy ? 'Dispatching first order' : 'First dispatch unconfirmed', pause), details('start', pending.id))
      if (legacy) return h(React.Fragment, null,
        header(online ? 'Dispatch has not started' : view.reason || disconnected,
          button('Enable dispatch', e => send('resume', null, e), { disabled: !online })),
        h('div', { style: secondary }, 'Once enabled, select Check order to send this order to Reviewer 01.'), evidence(view))
      const control = paused && !resumeBlocked
        ? button('Resume', e => send('resume', null, e), { title: 'Resume without dispatching orders or submitting answers' }) : pause
      const content = business(view, paused || busy || resumeBlocked ? undefined : send)
      const notice = resumeBlocked ? view.reason : paused ? 'Paused' : busy ? 'Submitting, awaiting confirmation' : null
      return h(React.Fragment, null,
        header(notice ? h('strong', { role: 'status' }, notice) : content, control),
        notice && content,
        paused && !resumeBlocked && h('div', { style: secondary }, 'Resuming does not submit anything automatically.'),
        !notice && canSupplement(view) && canAdvance(view) && h('div', {
          style: { ...secondary, float: 'right', marginTop: 5, maxWidth: 'calc(100% - 44px)', lineHeight: '24px' },
        }, 'Starting the next order archives this one and disables follow-up.'),
        evidence(view))
    }

    function apply(ctx) {
      if (!ctx.connection.isLoopback) return
      const { generation } = ctx.connection
      const starters = new Map()
      const listeners = new Set()
      function subscribe(fn) {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
      function setStart(session, start) {
        if (starters.get(session) === start) return
        if (start) starters.set(session, start)
        else starters.delete(session)
        for (const fn of listeners) fn()
      }
      function Panel({ session }) {
        const active = React.useSyncExternalStore(generation.subscribe, generation.getSnapshot)
        const [state, set] = React.useState(null)
        const handle = React.useRef(null)
        React.useLayoutEffect(() => {
          if (!active) return
          let start
          const observer = observe(ctx, session, active, value => {
            set(value && { ...value, active })
            start = value?.view && fresh(value.view) && value.view.online && !value.busy && !value.pending
              ? { key: crypto.randomUUID(), available: () => observer.current() && value.view.expires > Date.now(),
                submit: event => observer.send(value, 'start', null, event) } : undefined
            setStart(session, start)
          })
          handle.current = observer
          return () => {
            if (starters.get(session) === start) setStart(session, undefined)
            handle.current = null
            observer.dispose()
          }
        }, [active, session])
        if (!state) return null
        const error = state.active !== active || !active ? disconnected : state.error
        const view = !error && state.view
        if (view && fresh(view) && !view.firstOffline && !state.pending && !state.busy) return null
        return h('section', { style: panel, className: 'bridge-prompt', 'aria-label': 'Reviewer progress', 'data-round': view?.round },
          h('style', null, styles),
          error ? h('div', { role: 'status' }, error.split(' · ')[0],
            error === state.error && state.recovery && h('div', null, state.recovery),
            error === state.error && state.pending && details('pending', state.pending.id))
            : contents(state, (op, choice, event) => handle.current?.send(state, op, choice, event)))
      }
      function Dock({ sessionId, useSessionRetainInfo }) {
        const main = useSessionRetainInfo(info => (info?.retainedBy.mainView ?? 0) > 0)
        return main ? h(Panel, { key: sessionId, session: sessionId }) : null
      }
      function Start({ sessionId, useSessionRetainInfo }) {
        const main = useSessionRetainInfo(info => (info?.retainedBy.mainView ?? 0) > 0)
        const start = React.useSyncExternalStore(subscribe, () => starters.get(sessionId))
        return main && start?.available() ? h(React.Fragment, null, h('style', null, styles),
          button('Check order', start.submit, { className: 'bridge-order', title: 'Send to Reviewer 01 · /bridge-order' })) : null
      }
      ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left', id: 'bridge-single-start', order: 30,
      }, Start))
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'bridge-single', order: 30,
      }, Dock))
      ctx.inject?.(['inputTriggers'], scope => {
        const name = 'bridge-order'
        const token = '/' + name
        // Both Enter and menu selection require the host to consume the entire command before dispatch.
        function submit(sessionId, start) {
          if (!start?.available()) return
          const target = ctx.sessions.scope(sessionId)
          const guard = { kind: 'bare-token', token }
          if (target?.bail(target, 'slash/input-consume-token', { guard }) !== true) return
          start.submit()
          return 'handled'
        }
        scope.effect(() => scope.get('inputTriggers').registerSource({
          name, trigger: '/', showGroupTitle: false,
          async candidates({ sessionId }, { position, query, signal }) {
            const start = starters.get(sessionId)
            if (signal.aborted || position !== 'leading' || query !== name || !start?.available()) return []
            return [{ name, label: 'Check order', value: start.key }]
          },
          onPick({ session, position, via, action, candidate }) {
            if (position !== 'leading' || via !== 'menu' || action !== 'pick' || candidate.name !== name) return
            const start = starters.get(session.sessionId)
            if (start && candidate.value === start.key) return submit(session.sessionId, start)
          },
          async matchEnter({ sessionId }, line, signal) {
            if (line === token && !signal.aborted) return submit(sessionId, starters.get(sessionId))
          },
        }), 'bridge-single: order command')
      })
    }
    return { inject: ['sessions', 'slots', 'uiConversation', 'uiSession', 'connection'], apply }
  },
})
