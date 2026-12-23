window.__ModuleLoader__.load({
  id: 'bridge-team-probe',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const disconnected = 'Disconnected. Status unknown.'
    const expired = 'Pairing expired'
    const controls = new Map()

    // Store only pending control IDs and their origin in this tab. Never store credentials or work content.
    function pendingControl(session) {
      if (controls.has(session)) return controls.get(session)
      try {
        const saved = JSON.parse(window.sessionStorage?.getItem('bridge-team-probe/' + session) ?? 'null')
        if (saved?.op === 'pause' || saved?.op === 'resume') {
          const { op, id, generation, scope, epoch } = saved
          return { op, id, generation, scope, epoch }
        }
      } catch {
        // When storage is disabled, the in-memory map survives view changes until the plugin unloads.
      }
    }

    function remember(session, pending) {
      if (pending) controls.set(session, pending)
      else controls.delete(session)
      try {
        const key = 'bridge-team-probe/' + session
        if (pending) window.sessionStorage?.setItem(key, JSON.stringify(pending))
        else window.sessionStorage?.removeItem(key)
      } catch {
        // The original ID remains in memory.
      }
    }

    function pendingLabel(pending) {
      return (pending.op === 'pause' ? 'Pause unconfirmed' : 'Resume unconfirmed') + ' · ' + pending.id
    }

    function observe(ctx, session, member, generation, publish) {
      const binding = ctx.sessions.binding(session)
      const lifetime = new AbortController()
      const channel = session + '/' + member
      let pending = pendingControl(channel)
      let timer, deadline, snapshot, busy, reading, lastPause, serial = 0, lastSeq = -1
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
          if (pending) remember(channel, null)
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
          response = await ctx.connection.rpc.call('/bridge-team-probe', op, { ...payload, session, member }, signal)
        } catch {
          // The request may have gone through. Read the snapshot without resending.
        }
        if (!current() || ticket !== serial) return
        if (query) reading = undefined
        busy = undefined
        if (response?.ok && response.value === null) {
          snapshot = undefined
          clearTimeout(deadline)
          publish(null)
          return
        }
        const { scope, view, error, control } = response?.value ?? {}
        if (error === expired || view?.expires <= Date.now()) return expire()
        if (!view || !scope || !Number.isSafeInteger(view.seq) || view.seq < lastSeq) {
          snapshot = undefined
          publish({ error: pending ? pendingLabel(pending) : error || disconnected })
          return
        }
        if (pending) {
          const confirmed = control && control.id === pending.id && control.op === pending.op
            && control.epoch === pending.epoch && control.generation === pending.generation
            && view.epoch > pending.epoch
          const sealed = query && payload.id === pending.id && !control
            && (view.epoch > pending.epoch || view.generation > pending.generation)
          if (!confirmed && !sealed) {
            snapshot = undefined
            publish({ error: pendingLabel(pending) })
            return
          }
          pending = null
          remember(channel, null)
        }
        if (query && snapshot?.scope === scope && snapshot.view.seq === view.seq) return
        lastSeq = view.seq
        clearTimeout(deadline)
        deadline = setTimeout(expire, view.expires - Date.now())
        snapshot = { scope, view }
        publish(snapshot)
      }

      async function update(op, payload, ticket) {
        await run(op, payload, ticket)
        if (ticket !== serial || !current()) return
        timer = setTimeout(poll, snapshot && !pending ? 10 : 300)
      }

      function poll() {
        if (busy || reading || !current()) return
        const cursor = snapshot && { scope: snapshot.scope, afterSeq: snapshot.view.seq }
        return update('view', pending || cursor || {}, serial)
      }

      function send(seen, op, choice, event) {
        if (!current() || pending || !snapshot || (busy && (op !== 'pause' || busy === 'pause'))) return
        if (snapshot.view.resumeBlocked) return
        const { scope, view } = seen
        if (scope !== snapshot.scope || view.epoch !== snapshot.view.epoch) return
        if (op !== 'pause' && view.seq !== snapshot.view.seq) return
        if (view.expires <= Date.now()) return expire()
        if (event?.detail > 0) {
          const { clientX: x, clientY: y } = event
          const now = Date.now()
          if (op === 'resume' && lastPause && now - lastPause.at < 1200
            && Math.hypot(x - lastPause.x, y - lastPause.y) <= 12) return
          if (op === 'pause') lastPause = { x, y, at: now }
        }
        const payload = { scope, id: member + '_' + crypto.randomUUID(), epoch: view.epoch }
        if (op === 'task' && view.task) {
          if (!view.result || !(view.round < view.limit)) return
          payload.task = view.task.id
        }
        if (op === 'pause' || op === 'resume') {
          pending = { ...payload, op, generation: view.generation }
          remember(channel, pending)
        }
        if (op === 'answer') Object.assign(payload, {
          task: view.task.id, question: view.question.id, version: view.question.version, choice,
        })
        busy = op
        clearTimeout(timer)
        reading?.abort()
        reading = undefined
        publish(pending ? { error: pendingLabel(pending) } : { ...snapshot, busy })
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
      return { send, dispose }
    }


    const border = '1px solid var(--dsw-alias-border-l1,#c8ced1)'
    const panel = {
      boxSizing: 'border-box', width: 'calc(100% - 32px)', maxWidth: 'var(--dsh-composer-card-max-width,680px)',
      margin: '0 auto 8px', border, borderRadius: 12, padding: '6px 10px',
      fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)', overflowWrap: 'anywhere',
    }
    const line = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '2px 6px' }
    const time = at => at ? new Date(at).toLocaleTimeString('en-GB', { hour12: false }) : 'Time unknown'
    const money = cents => (cents / 100).toFixed(2) + ' CNY'
    const labels = {
      task_registered: 'Service registered task', task_received: 'Original worker received task', question: 'Original worker asked a question',
      answer_registered: 'Service registered answer', answer_received: 'Original worker received answer', result: 'Original worker returned result',
    }
    function button(label, onClick, disabled = false, props) {
      return h('button', {
        type: 'button', onClick, disabled, ...props,
        onKeyDown(event) {
          if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation()
            if (event.repeat) event.preventDefault()
          }
        },
        style: {
          border, borderRadius: 7, minHeight: 26, padding: '2px 7px', background: 'transparent',
          color: 'inherit', font: 'inherit', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1,
        },
      }, label)
    }

    function evidence(view, disabled, answer) {
      const { task, question, answer: reply, result, events } = view
      return h('div', { style: { marginTop: 3, maxHeight: '19vh', overflowY: 'auto' } },
        question && !reply && h('div', null,
          h('div', null, 'The online and store totals differ. Show both amounts?'),
          !view.resumeBlocked && h('div', { style: line },
            button('Check online and store amounts', () => answer('sources'), disabled),
            button('Order number only', () => answer('code'), disabled),
            view.paused && 'Resume to answer')),
        reply && h('div', null, reply.choice === 'code' ? 'Order number only' : 'Check online and store amounts',
          result && ' · Result received. Original unverified, acceptance pending'),
        result && reply.choice === 'sources' && h('div', null, 'Online ' + money(result.web)
          + ' Store ' + money(result.store) + ' Difference ' + money(result.difference)),
        h('div', null, 'Task ', h('code', null, task.id)),
        question && h('div', null, 'Question ', h('code', null, question.id), ' · v', question.version),
        reply && h('div', null, 'Answer ', h('code', null, reply.id)),
        h('div', null, 'First recorded by the service'),
        events?.map(({ kind, at }) => Object.hasOwn(labels, kind) &&
          h('div', { key: kind, 'data-event': kind }, labels[kind], ' ', time(at))))
    }

    function apply(ctx) {
      if (!ctx.connection.isLoopback) return
      const { generation } = ctx.connection

      function Member({ session, member, active, selected, select }) {
        const [state, set] = React.useState(null)
        const handle = React.useRef(null)
        const toggle = React.useRef(null)
        React.useLayoutEffect(() => {
          const observer = observe(ctx, session, member, active, value => set(value || { error: disconnected }))
          handle.current = observer
          return () => {
            handle.current = null
            observer.dispose()
          }
        }, [session, member, active])

        const view = state?.view
        const wrapper = {
          'data-member': member, 'data-round': view?.round, 'aria-label': 'Reviewer ' + member,
          role: 'group', style: { borderTop: border, padding: '5px 0' },
        }
        const name = h('b', null, 'Reviewer ' + member)
        const mode = h('span', null, view?.real === true ? 'Agent mode'
          : view?.real === false ? 'Controlled process · No model' : 'Mode unknown')
        if (!view) return h('div', wrapper, name, ' ', state?.error || 'Checking connection', ' ', mode)
        const { task, question, answer, result, online, paused, resumeBlocked } = view
        const pending = question && !answer && !resumeBlocked
        const heading = result ? 'Review result · ' + result.code
          : pending ? 'Your turn · ' + question.code
            : question ? 'Original question · ' + question.code
              : task ? (task.received ? 'Waiting for the original worker' : 'Task registered') : 'Ready for dispatch'
        const key = [member, state.scope, view.epoch, task?.id, question?.id, answer?.id].join('/')
        const expanded = selected === key
        const send = (op, choice, event) => handle.current?.send(state, op, choice, event)
        const disabled = !!state.busy || paused || !online || resumeBlocked
        wrapper.onKeyDown = event => {
          if (event.key === 'Escape' && expanded) {
            event.stopPropagation()
            select(null)
            toggle.current?.focus()
          }
        }
        return h('div', wrapper,
          h('div', { style: { ...line, justifyContent: 'space-between' } },
            h('div', null,
              h('div', { style: line }, name, h('strong', null, heading),
                h('span', null, 'Order ', view.round, '/', view.limit), h('span', null, time(view.updatedAt))),
              h('div', { style: line },
                mode,
                h('span', null, online ? 'Reachable at last check' : 'Connection unverified'),
                h('span', null, paused ? 'Paused' : 'Dispatch enabled'),
                task && h('span', null, task.received ? 'Task received' : 'Receipt pending'),
                answer && h('span', null, answer.received ? 'Answer received' : 'Answer registered, receipt pending'))),
            h('div', { style: line },
              task && button(expanded ? 'Collapse' : pending ? 'View question' : 'View records',
                () => select(expanded ? null : key), false, { ref: toggle, 'aria-expanded': expanded }),
              !resumeBlocked && (!task || result && view.round < view.limit) &&
                button(task ? 'Check next order' : 'Check order', () => send('task'), disabled),
              !resumeBlocked && (paused
                ? button('Resume dispatch', e => send('resume', null, e), !!state.busy || !online)
                : button('Pause dispatch', e => send('pause', null, e))))),
          view.reason && !['Paused', 'Check the status before resuming dispatch.'].includes(view.reason)
            && h('div', { role: 'status' }, 'Reason for pause · ', view.reason),
          expanded && evidence(view, disabled, choice => {
            select(null)
            send('answer', choice)
          }))
      }

      function Panel({ session }) {
        const active = React.useSyncExternalStore(generation.subscribe, generation.getSnapshot)
        const binding = ctx.sessions.binding(session)
        const [roster, setRoster] = React.useState(null)
        const [selected, select] = React.useState(null)
        React.useLayoutEffect(() => {
          if (!active || !binding) return
          const stop = new AbortController()
          let timer
          async function discover() {
            let members
            try {
              const result = await ctx.connection.rpc.call('/bridge-team-probe', 'roster', { session },
                AbortSignal.any([stop.signal, AbortSignal.timeout(2500)]))
              if (result?.ok) members = result.value?.members
            } catch {
              // Refresh the roster after the isolated host restarts.
            }
            if (stop.signal.aborted || generation.getSnapshot() !== active) return
            const valid = ctx.sessions.binding(session) === binding &&
              Array.isArray(members) && [2, 5].includes(members.length)
              && members.every((id, index) => id === '0' + (index + 1))
            setRoster(previous => valid
              ? previous?.active === active && previous.binding === binding && previous.members.length === members.length
                ? previous : { active, binding, members }
              : null)
            timer = setTimeout(discover, 800)
          }
          void discover()
          return () => {
            stop.abort()
            clearTimeout(timer)
          }
        }, [session, active, binding])
        if (!roster || roster.active !== active || roster.binding !== binding) return null
        return h('section', { 'aria-label': 'Team review experiment', style: panel },
          h('div', { style: { ...line, paddingBottom: 4 } },
            h('b', null, 'Order review'), 'Pause and resume each reviewer'),
          roster.members.map(member => h(Member, { key: member, session, member, active, selected, select })))
      }

      function Dock({ sessionId, useSessionRetainInfo }) {
        const main = useSessionRetainInfo(info => (info?.retainedBy.mainView ?? 0) > 0)
        return main ? h(Panel, { key: sessionId, session: sessionId }) : null
      }
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'bridge-team-probe', order: 30,
      }, Dock))
    }
    return { inject: ['sessions', 'slots', 'uiConversation', 'uiSession', 'connection'], apply }
  },
})
