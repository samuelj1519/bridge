function mountBridgeConsole(root, dock = false) {
  const style = document.createElement('style')
  style.textContent = `
    .bridge-console {
      --fg: #1b2738; --dim: #556476; --line: #d6deea; --panel: #fff;
      --accent: #095d54; --soft: #ddf5ed; --warning: #99431a; --bg: #f4f6fa;
      --mono: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
      --gap: 18px; --height: clamp(296px, 49vh, 680px);
      color: var(--fg); font: 14px/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      text-align: left; isolation: isolate; container-type: inline-size; min-width: 0;
      overflow-wrap: anywhere; user-select: text; color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark) {
      .bridge-console { --fg: #e1e9f6; --dim: #b2bfd0; --line: #354052; --panel: #1b2230;
        --accent: #8de9cf; --soft: #103f3a; --warning: #ffb883; --bg: #0e131d }
    }
    .bridge-console, .bridge-console * { box-sizing: border-box }
    .bridge-console [hidden] { display: none !important }
    .bridge-console.bc-page { background: var(--bg); min-height: 100vh; padding: clamp(16px, 4vw, 56px) }
    .bridge-console.bc-dock { --gap: 8px; --height: clamp(85px, 15vh, 170px); font-size: 12px }
    .bridge-console.bc-dock[data-large] { --height: clamp(126px, 31vh, 400px) }
    .bc-layout { display: grid; gap: var(--gap); max-width: 1540px; margin: auto; grid-template-columns: minmax(0, 1fr) }
    .bc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px }
    .bc-row > * { min-width: 0 }
    .bc-logo { width: 34px; height: 34px; border-radius: 10px; background: #132335; color: #6af5cd;
      display: inline-grid; place-items: center; box-shadow: inset 0 0 0 1px #334a5f }
    .bc-title { font-size: 21px; font-weight: 650; letter-spacing: .02em }
    .bc-source { color: var(--dim); font: 13px/1.6 var(--mono); direction: ltr; unicode-bidi: isolate }
    .bc-toolbar { margin-inline-start: auto; gap: 4px }
    .bridge-console .bc-btn, .bridge-console .bc-select {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px; margin: 0;
      cursor: pointer; border: 1px solid var(--line); padding: 0 11px; border-radius: 8px;
      background: var(--panel); color: var(--fg);
      font-family: inherit; font-size: 13px; font-weight: 500; line-height: 1.35;
      height: 34px; min-height: 28px; min-width: 28px; white-space: nowrap
    }
    .bridge-console .bc-btn:hover, .bridge-console .bc-btn[aria-pressed=true] {
      color: var(--accent); border-color: var(--accent); background: var(--soft)
    }
    .bridge-console :is(button,select,[tabindex]):focus-visible { outline: 2px solid #1687fc; outline-offset: 2px }
    .bc-icon { display: inline-flex; flex-shrink: 0 }
    .bc-summary { border-top: 1px solid var(--line); padding-top: var(--gap) }
    .bc-status { font-weight: 630; font-size: 16px }
    .bc-state::before { content: ""; display: inline-block; width: .52em; height: .52em; margin-right: .55em;
      border-radius: 50%; vertical-align: .1em; background: currentColor }
    .bc-note, .bc-pass { color: var(--dim); font-size: 13px }
    .bridge-console [data-tone=ok] { color: var(--accent) }
    .bridge-console [data-tone=error] { color: var(--warning) }
    .bc-version { font: 600 12px/1.6 var(--mono); border-radius: 6px; padding: 1px 7px;
      background: var(--panel); border: 1px solid var(--line) }
    .bc-guide { background: var(--soft); color: var(--accent); padding: 8px 12px; border-radius: 9px;
      max-height: min(25vh, 140px); overflow: auto }
    .bc-reason { padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px;
      background: var(--panel); font-size: 13px; max-height: 34vh; overflow: auto }
    .bridge-console [data-usage-toggle] { font-variant-numeric: tabular-nums; flex-wrap: wrap; height: auto;
      padding-block: 4px; max-width: 100%; white-space: normal; color: var(--accent) }
    .bc-page [data-usage-toggle] { margin-inline-start: auto }
    .bridge-console [data-usage-toggle][aria-expanded=true] { background: var(--soft); border-color: var(--accent) }
    .bc-usage { display: grid; gap: 10px 28px; grid-template-columns: minmax(0,1fr);
      font-variant-numeric: tabular-nums; scrollbar-width: thin; overscroll-behavior: contain }
    .bc-usage table { width: 100%; border-collapse: collapse; table-layout: fixed; font: inherit; color: inherit;
      align-self: start }
    .bc-usage :is(td, th) { background: none; border: 0; border-bottom: 1px solid var(--line);
      padding: 5px 2px; text-align: right; vertical-align: top; font-weight: 450 }
    .bc-usage th:first-child { width: 29%; text-align: left; font-weight: 600 }
    .bc-usage td:last-child { font-weight: 650; color: var(--accent) }
    .bc-usage thead, .bc-usage small { color: var(--dim); font-size: 12px }
    .bc-usage small { display: block; font-weight: 400 }
    .bc-usage > :is(.bc-note, details) { grid-column: 1 / -1 }
    .bc-usage td.bc-cache { text-align: left; color: var(--dim); font-weight: 400; font-size: 12px }
    .bc-usage tr:has(+ .bc-cache-row) > * { border-bottom: 0; padding-bottom: 0 }
    .bc-usage summary { cursor: pointer; line-height: 28px; color: var(--accent) }
    .bc-usage summary:focus-visible { outline: 2px solid currentColor; outline-offset: -2px }
    .bc-dock .bc-usage { padding: 8px; font-size: 12px; max-height: none }
    @container (min-width: 620px) {
      .bc-usage { grid-template-columns: repeat(2,minmax(0,1fr)); max-height: 46vh; column-gap: 20px }
    }
    @container (max-width: 619px) {
      .bc-page .bc-usage { max-height: none }
      .bc-dock .bc-usage:has(tbody tr) .bc-note:first-child::after { content: " Scroll down for the stage breakdown." }
    }
    .bc-proof + .bc-proof { border-top: 1px solid var(--line); padding-top: 10px; margin-top: 10px }
    .bc-output { font: 13px/1.6 var(--mono); white-space: pre-wrap; color: var(--fg); margin-top: 4px }
    .bc-work { display: grid; gap: var(--gap); grid-template-columns: minmax(0, 1fr); align-items: start }
    .bc-columns { display: grid; gap: var(--gap); grid-template-columns: repeat(2, minmax(0, 1fr)) }
    .bridge-console[data-visible="1"] .bc-columns { grid-template-columns: minmax(0, 1fr) }
    .bc-work[data-split] { grid-template-columns: minmax(236px, 23%) minmax(0, 1fr) }
    .bc-work[data-split] .bc-roster { max-height: min(72vh, 820px) }
    .bc-work[data-split] .bc-term { --height: clamp(320px, 55vh, 700px) }
    .bc-roster, .bc-recap {
      min-width: 0; overflow: auto; scrollbar-width: thin; background: var(--panel);
      border: 1px solid var(--line); border-radius: 13px; padding: 6px;
    }
    .bc-roster { max-height: min(27vh, 240px); overscroll-behavior: contain }
    .bc-dock .bc-roster { display: grid; max-height: 19vh; gap: 2px }
    .bc-dock .bc-person { padding-block: 1px }
    .bc-dock .bc-person + .bc-person { margin: 0 }
    .bc-dock[data-layout=roster] .bc-layout { max-height: 52vh }
    .bc-dock[data-layout=roster]:not([data-large]) .bc-term { --height: clamp(72px, 11vh, 126px) }
    @container (min-width: 510px) {
      .bc-dock .bc-roster { grid-template-columns: repeat(2, minmax(0, 1fr)) }
    }
    .bc-person { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center;
      border-radius: 8px; padding: 4px 7px; gap: 6px }
    .bc-person + .bc-person { margin-top: 3px }
    .bc-person[data-active] { background: var(--soft); box-shadow: inset 3px 0 var(--accent) }
    .bridge-console .bc-person [data-pick] { height: auto; border: none; display: grid; grid-template-columns: minmax(0, 1fr);
      gap: 3px; text-align: left; padding: 4px; background: transparent; color: var(--fg) }
    .bridge-console .bc-person [data-pick]:hover { color: var(--accent) }
    .bc-person .bc-row { justify-content: space-between; font-weight: 600; font-size: 13px }
    .bc-person .bc-state { font-size: 12px; color: var(--dim); font-weight: 500 }
    .bc-person .bc-state[data-tone=error] { color: var(--warning) }
    .bc-person .bc-state[data-tone=ok] { color: var(--accent) }
    .bc-last { display: block; overflow: hidden; text-overflow: ellipsis; color: var(--dim);
      font: 12px/1.45 var(--mono); white-space: nowrap }
    .bridge-console [data-pin] { padding: 0; width: 29px }
    .bridge-console [data-pin]:disabled { opacity: .45; cursor: default }
    .bc-selection { margin-left: auto; font-size: 12px; color: var(--dim) }
    .bc-selection [data-clear] { height: 28px; font-size: 12px; padding: 0 7px }
    .bc-recap { padding: 20px; order: 1; display: grid; align-content: center; gap: 14px }
    .bc-recap > div:first-child { color: var(--dim); font-size: 12px }
    .bc-recap .bc-metric { font-size: 19px; font-weight: 650 }
    .bc-recap .bc-note { border-top: 1px solid var(--line); padding-top: 12px }
    @container (min-width: 1060px) {
      .bc-page[data-layout=grid]:is([data-visible="3"],[data-visible="5"],[data-visible="6"]) .bc-columns {
        grid-template-columns: repeat(3, minmax(0, 1fr))
      }
    }
    .bc-page:is([data-visible="4"],[data-visible="5"],[data-visible="6"]) .bc-term,
    .bc-page[data-layout=roster][data-visible="3"] .bc-term { --height: clamp(150px, 28vh - 58px, 330px) }
    @container (max-width: 1020px) {
      .bc-work[data-split] .bc-columns { grid-template-columns: minmax(0, 1fr) }
    }
    .bc-term {
      --term: #101824; --muted: #a4b5c9; --hue: #66e4c6;
      min-width: 0; overflow: hidden; border: 1px solid #354258; color: #e8f0f9;
      background: var(--term); border-radius: 15px; box-shadow: 0 4px 12px #0a152112;
      display: grid; grid-template-rows: auto 1fr auto; align-content: start; color-scheme: dark
    }
    .bc-term[data-kind=agy] { --hue: #c6aaff }
    .bc-term[data-fixed] { border-color: var(--hue); box-shadow: 0 0 0 1px var(--hue) }
    .bc-top { min-height: 54px; padding: 10px 14px; background: #192434; border-bottom: 1px solid #2b394d; gap: 7px }
    .bc-name { font: 650 15px/1.4 var(--mono); color: var(--hue) }
    .bc-job { color: #bdcbdd; font-size: 12px }
    .bc-controls { margin-inline-start: auto; gap: 5px }
    .bc-term .bc-btn, .bc-term .bc-select { background: #111b2a; color: #d6e2f4;
      border-color: #506077; padding: 0 7px; font: 12px/1.4 var(--mono); height: 29px; border-radius: 6px }
    .bc-term .bc-btn:hover, .bc-term .bc-btn[aria-pressed=true], .bc-term .bc-select:hover {
      background: #1e3445; color: #fff; border-color: var(--hue)
    }
    .bc-term :is(button,select,[tabindex]):focus-visible { outline-color: #97c8ff }
    .bc-window { position: relative; min-width: 0; background: var(--term) }
    .bc-screen {
      padding: 16px 18px; height: var(--height); overflow: auto;
      font: 13.5px/1.82 var(--mono); font-variant-ligatures: none; font-feature-settings: "liga" 0;
      white-space: pre-wrap; overflow-wrap: anywhere; word-break: normal; tab-size: 4;
      user-select: text; cursor: text; overscroll-behavior: contain; overflow-anchor: none;
      direction: ltr; unicode-bidi: plaintext; scrollbar-color: #485873 var(--term); scrollbar-width: thin
    }
    .bc-screen:focus-visible { outline-offset: -3px !important }
    .bc-screen ::selection, .bc-screen::selection { background: #244f78; color: white }
    .bridge-console:not([data-raw]) .bc-key { color: #94caff; font-weight: 620 }
    .bridge-console:not([data-raw]) .bc-key[data-part=Task] { color: #e1b1ff }
    .bridge-console:not([data-raw]) .bc-key:is([data-part=Progress],[data-part=Status]) { color: #ffd082 }
    .bridge-console:not([data-raw]) .bc-key:is([data-part=Output],[data-part=Reply]) { color: #73dded }
    .bridge-console:not([data-raw]) .bc-key[data-part=Done] { color: #73e4bb }
    .bridge-console:not([data-raw]) .bc-key[data-part=Error] { color: #ff9d91 }
    .bridge-console:not([data-raw]) .bc-key[data-part=Continuation] { color: #627e9d }
    .bc-empty { position: absolute; inset: 0; display: grid; place-content: center; text-align: center;
      pointer-events: none; text-wrap: balance; color: var(--muted); font-size: 13px; padding: 12px }
    .bc-term .bc-bottom { border-color: #8198b3;
      background: #24344a; box-shadow: 0 1px 6px #0004; font-family: inherit }
    .bc-foot { padding: 10px 16px; border-top: 1px solid #2b394d; color: var(--muted); font-size: 12px;
      gap: 5px 7px; justify-content: space-between; font-variant-numeric: tabular-nums }
    .bc-foot [data-tone=ok] { color: #73e4bb }
    .bc-foot [data-tone=error] { color: #ffc090 }
    .bc-clock { font: 12px/1.5 var(--mono) }
    .bc-dock .bc-top, .bc-dock .bc-foot { padding: 5px 9px; min-height: unset }
    .bc-dock .bc-name { font-size: 13px }
    .bc-dock .bc-screen { padding: 8px 10px; font-size: 12.5px; line-height: 1.65 }
    .bc-dock .bc-term { border-radius: 10px; box-shadow: none }
    .bc-dock .bc-summary { padding: 0; border: none; gap: 4px 8px }
    .bc-dock .bc-summary .bc-toolbar { margin-inline-start: auto }
    .bc-dock .bc-note, .bc-dock .bc-pass { font-size: 12px }
    .bc-dock .bc-btn { padding: 0 7px; height: 28px; font-size: 12px }
    .bc-dock .bc-status { font-size: 13px }
    .bc-dock .bc-layout { overflow-y: auto; max-height: 40vh; padding: 4px; overscroll-behavior: contain }
    .bc-dock[data-large] .bc-layout { max-height: 57vh }
    @container (max-width: 670px) {
      .bc-page .bc-columns { grid-template-columns: minmax(0, 1fr) }
      .bc-page .bc-term { --height: clamp(174px, 30vh, 380px) }
      .bc-page .bc-toolbar { margin-inline-start: 0 }
      .bc-page .bc-screen { padding: 12px; font-size: 13px; line-height: 1.7 }
      .bc-page .bc-title { font-size: 18px }
      .bc-page .bc-top, .bc-page .bc-foot { padding: 8px 12px; min-height: unset }
      .bc-page .bc-summary { gap: 4px 10px }
    }
    @container (max-width: 490px) {
      .bc-dock .bc-columns { grid-template-columns: minmax(0, 1fr) }
      .bc-dock .bc-term { --height: clamp(70px, 12vh, 136px) }
      .bc-dock[data-large] .bc-term { --height: clamp(126px, 20vh, 210px) }
    }
    @media (forced-colors: active) { .bc-term { border: 1px solid CanvasText } }
  `

  function element(parent, tag, classes, label) {
    const node = document.createElement(tag)
    if (classes) node.className = classes
    if (label) node.textContent = label
    parent.append(node)
    return node
  }

  const paths = {
    pin: 'M15 3l6 6-2 2-1-1-5 5v4l-8-8h4l5-5-1-1zM9 15l-6 6',
    terminal: 'M4 6l6 6-6 6m9 0h7', expand: 'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',
    restore: 'M4 10h6V4m4 0v6h6m0 4h-6v6m-4 0v-6H4', checks: 'M4 7l2 2 4-5m3 3h7M4 16l2 2 4-5m3 3h7',
    down: 'M5 8l7 7 7-7M5 19h14', plain: 'M3 6h18M3 12h12M3 18h15',
    usage: 'M4 19h16M6 15V9m6 6V4m6 11v-4',
  }
  function icon(parent, name, size = 15) {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    for (const [key, value] of Object.entries({ width: size, height: size, viewBox: '0 0 24 24',
      stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      fill: 'none', 'aria-hidden': 'true', class: 'bc-icon' })) svg.setAttribute(key, value)
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', paths[name])
    svg.append(path)
    parent.append(svg)
    return path
  }
  function button(parent, key, name, label, click) {
    const node = element(parent, 'button', 'bc-btn')
    node.type = 'button'
    node.dataset[key] = ''
    if (name) icon(node, name)
    if (label) node.append(label)
    node.onclick = click
    return node
  }

  function label(node, text, tone = '') {
    if (node.textContent !== text) node.textContent = text
    if (node.dataset.tone !== tone) node.dataset.tone = tone
  }

  const stamp = time => time ? new Date(time).toTimeString().slice(0, 8) : ''
  const nameOf = id => id === 'codex' ? 'Codex CLI' : id.replace(/^(codex|agy)(\d+)$/,
    (_, kind, n) => (kind === 'codex' ? 'Codex' : 'agy') + ' ' + n.padStart(2, '0'))
  const operation = job => job.op === 'author' ? (job.version ? 'Revising' : 'Drafting') : job.op === 'review' ? 'Reviewing' : 'Consulting'
  const jobKey = job => job?.token || job?.address
  const summaryLabels = { live: 'Running', finished: 'Reply received', history: 'Past summary', waiting: 'Waiting for summary', stale: 'Summary out of date' }
  const screenLabels = { live: 'Running · Live screen', finished: 'Exited · Final screen', history: 'Past final screen', waiting: 'Waiting for first frame', stale: 'Screen out of date' }
  const hasEnded = () => ['failed', 'complete'].includes(board.state)

  root.replaceChildren(style)
  root.classList.add('bridge-console', dock ? 'bc-dock' : 'bc-page')
  const reopen = button(root, 'reopen', 'terminal', 'View console', () => {
    hidden = false
    render()
    collapse.focus()
  })
  const retainedUsage = element(root, 'span', 'bc-note')
  retainedUsage.hidden = true
  const layout = element(root, 'div', 'bc-layout')
  const heading = element(layout, 'div', 'bc-row')
  heading.hidden = dock
  icon(element(heading, 'div', 'bc-logo'), 'terminal', 21)
  element(heading, 'div', 'bc-title', 'Work console')
  const source = element(heading, 'bdi', 'bc-source')
  const summary = element(layout, 'div', 'bc-summary bc-row')
  const status = element(summary, 'span', 'bc-status bc-state')
  status.setAttribute('role', 'status')
  const version = element(summary, 'span', 'bc-version')
  const progress = element(summary, 'span', 'bc-pass')
  const usageToggle = button(summary, 'usageToggle', 'usage', '', () => {
    usageOpen = !usageOpen
    evidenceOpen = false
    render()
  })
  usageToggle.hidden = true
  usageToggle.title = 'Show token usage by member and stage'
  const usageAmount = element(usageToggle, 'strong')
  const coverage = element(usageToggle, 'span', 'bc-note')
  const controls = element(dock ? summary : heading, 'div', 'bc-toolbar bc-row')
  controls.hidden = true
  reopen.hidden = true
  const plain = button(controls, 'plain', 'plain', '', () => {
    plain.setAttribute('aria-pressed', root.toggleAttribute('data-raw'))
  })
  const plainLabel = element(plain, 'span')
  plain.setAttribute('aria-pressed', false)
  const checks = button(controls, 'checks', 'checks', 'Checks', () => {
    evidenceOpen = !evidenceOpen
    usageOpen = false
    render()
  })
  const expand = button(controls, 'size', null, 'Expand', () => {
    large = !large
    render()
  })
  const collapse = button(controls, 'collapse', null, 'Collapse', () => {
    hidden = true
    render()
    reopen.focus()
  })
  const guide = element(layout, 'div', 'bc-guide')
  guide.setAttribute('role', 'status')
  const notice = element(layout, 'div', 'bc-note')
  const usagePanel = element(layout, 'section', 'bc-reason bc-usage')
  usagePanel.dataset.usagePanel = ''
  usagePanel.setAttribute('aria-label', 'Token usage for this run')
  usagePanel.tabIndex = 0
  usagePanel.hidden = true
  const evidence = element(layout, 'div', 'bc-reason')
  evidence.dataset.evidence = ''
  evidence.tabIndex = 0
  const selection = element(summary, 'div', 'bc-selection bc-row')
  const instruction = element(selection, 'span')
  const clear = button(selection, 'clear', null, 'Unpin all', () => {
    pins.clear()
    focus = ''
    render()
  })
  const work = element(layout, 'div', 'bc-work')
  const roster = element(work, 'div', 'bc-roster')
  roster.dataset.roster = ''
  roster.setAttribute('role', 'group')
  roster.setAttribute('aria-label', 'All members')
  const columns = element(work, 'div', 'bc-columns')
  const recap = element(columns, 'div', 'bc-recap')
  recap.dataset.summary = ''
  element(recap, 'div', '', 'This run')
  const stageLabel = element(recap, 'div', 'bc-metric')
  const checkLabel = element(recap, 'div')
  const countLabel = element(recap, 'div', 'bc-note')
  const rows = new Map()
  const pins = new Set()
  let primary, compact
  selection.hidden = roster.hidden = recap.hidden = true
  const tip = element(layout, 'div', 'bc-note')
  let board, focus = '', answered, offline = false, evidenceOpen = false, large = false, hidden = false
  let proof = ''
  let usageOpen = false, usageKey
  const panes = new Map()

  const count = value => value.toLocaleString('en-US')
  const stages = {consult:'Consultation',author:'Draft',repair:'Revision',review:'Review',leader:'Lead'}
  const percent = (n,d) => d ? (n / d).toLocaleString('en-US',{style:'percent',maximumFractionDigits:1}) : 'Unknown'
  function separateRead(detail) {
    const {reported,reportedAttempts,reportedRead} = detail
    const amount = reportedRead == null ? 'Unknown' : count(reportedRead)
    return 'Reported separately ' + reported + '/' + reportedAttempts + ' · ' +
      (reported && reported < reportedAttempts ? 'Known extra cache reads ' : 'Extra cache reads ') + amount + ', excluded from input'
  }
  function cacheText(item, detail) {
    const info = []
    if (detail) {
      info.push('Cache breakdown ' + detail.split + '/' + item.attempts)
      if (detail.reason) info.push(detail.reason)
    }
    if (item.known && item.cached != null && item.uncached != null) {
      info.push('Reads ' + count(item.cached), 'Share of input ' +
        (item.known === item.attempts ? percent(item.cached,item.input) : 'Unknown'))
      if (item.write != null) info.push('Writes ' + count(item.write))
    } else if (detail?.snapshotRead != null || detail?.snapshotWrite != null) {
      const value = n => n == null ? 'Unknown' : count(n)
      info.push('Snapshot reads ' + value(detail.snapshotRead) + ', writes ' + value(detail.snapshotWrite) + ', turn total unknown')
    } else if (!detail?.reportedAttempts && item.known && item.cached != null) {
      info.push('Extra cache reads ' + count(item.cached) + ', excluded from input')
    } else if (item.known && !detail?.reportedAttempts) info.push('Read and write counts incomplete')
    if (item.known && item.uncached != null) info.push('Uncached ' + count(item.uncached))
    if (detail?.reportedAttempts) info.push(separateRead(detail))
    return info.join(' · ')
  }

  function usageTable(title, items, name, details, parent = usagePanel) {
    const table = element(parent, 'table')
    table.setAttribute('aria-label', 'Usage by ' + title.toLowerCase())
    const headings = element(element(table, 'thead'), 'tr')
    for (const heading of [title,'Input','Output','Total']) element(headings,'th','',heading).scope = 'col'
    const body = element(table, 'tbody')
    for (const item of items) {
      const row = element(body, 'tr')
      const header = element(row, 'th', '', name(item.id))
      header.scope = 'row'
      if (item.known < item.attempts) element(header, 'small', '', 'Reported ' + item.known + '/' + item.attempts)
      for (const key of ['input','output','total']) {
        const missing = key !== 'total' ? '—' : item.attempts ? 'Unknown' : 'No activity'
        const cell = element(row, 'td', '', item.known ? count(item[key]) : missing)
        if (key === 'input' && item.known && !details) {
          if (item.cached != null) element(cell, 'small', '', (item.uncached == null ? 'Extra cache reads ' : 'Includes cached ') + count(item.cached))
          else if (item.uncached != null) element(cell, 'small', '', 'Uncached ' + count(item.uncached))
        }
      }
      if (details && item.attempts) {
        const line = element(body, 'tr', 'bc-cache-row')
        element(line, 'td', 'bc-cache', cacheText(item,details[item.id])).colSpan = 4
      }
    }
  }

  function drawUsage(usage) {
    usageToggle.hidden = !usage
    retainedUsage.hidden = !hidden || !usage
    if (!usage) usageOpen = false
    usageToggle.setAttribute('aria-expanded', usageOpen)
    usagePanel.hidden = !usageOpen
    if (!usage) return
    const {known, attempts, total, input, output} = usage.total
    const amount = known ? count(total) + (total === 1 ? ' token' : ' tokens') : attempts ? 'Usage unknown' : 'Usage pending'
    const scope = !attempts ? '' : (known && known < attempts ? 'Partial' : 'Reported') + ' ' + known + '/' + attempts
    label(usageAmount, amount)
    label(coverage, scope)
    usageToggle.setAttribute('aria-label', ((known ? 'Usage ' : '') + amount + ' ' + scope).trim())
    label(retainedUsage, ' ' + amount + ' ' + scope)
    if (!usageOpen) return
    const key = JSON.stringify([board.leader,usage])
    if (key === usageKey) return
    usageKey = key
    usagePanel.replaceChildren()
    const note = known ? 'Reported input ' + count(input) + ', output ' + count(output) + '. ' : ''
    element(usagePanel, 'div', 'bc-note', note + (attempts
      ? 'Each lead turn and each member attempt count once. Unsent requests are excluded. Totals include only reported usage.'
      : 'Usage will update automatically after the first assignment.'))
    const detail = usage.coverage
    if (detail && attempts) {
      const {split,splitInput} = detail.total
      const scope = known === attempts && input && splitInput != null ? percent(splitInput,input) : 'Unknown'
      element(usagePanel, 'div', 'bc-note', 'Usage coverage ' + known + '/' + attempts +
        ' · Cache breakdown ' + split + '/' + attempts + ' · Share of input with cache data ' + scope)
      if (detail.total.reportedAttempts) element(usagePanel, 'div', 'bc-note', separateRead(detail.total))
    }
    usageTable('Member', usage.members, id => id === 'leader' ? board.leader + ' · Lead' : nameOf(id), detail?.members)
    usageTable('Stage', usage.stages, id => stages[id], detail?.stages)
    if (detail?.steps?.length) {
      const steps = element(usagePanel, 'details')
      element(steps, 'summary', '', 'Lead turn · ' + detail.steps.length + (detail.steps.length === 1 ? ' step' : ' steps'))
      const rows = detail.steps.map((step,index) => ({...step,id:index+1,known:1,attempts:1}))
      usageTable('Step',rows,id => 'Step ' + id,{},steps)
    }
  }

  function colorize(screen, text) {
    const chunk = document.createDocumentFragment()
    let end = 0
    const marks = board.native ? /^(?:(Assignment summary|Task|Status|Reply)(?:  | · )|    │ )/gm
      : /^(?:(Task|Start|Progress|Output|Done|Error)  |    │ )/gm
    for (const match of text.matchAll(marks)) {
      chunk.append(text.slice(end, match.index))
      element(chunk, 'span', 'bc-key', match[0]).dataset.part = match[1] || 'Continuation'
      end = match.index + match[0].length
    }
    chunk.append(text.slice(end))
    screen.replaceChildren(chunk)
  }

  function staleFrame(job) {
    return job?.state === 'stale' || job?.state === 'live' &&
      (hasEnded() || offline || Date.now() - job.sampledAt > 3000)
  }

  function pinControl(parent, id) {
    const pin = button(parent, 'pin', 'pin', '', () => {
      if (pins.has(id)) pins.delete(id)
      else pins.add(id)
      focus = ''
      render()
    })
    return () => {
      const fixed = pins.has(id)
      pin.disabled = !fixed && pins.size >= (board.members.length > 6 ? 4 : 2)
      pin.title = (fixed ? 'Unpin ' : 'Pin ') + nameOf(id)
      pin.setAttribute('aria-label', pin.title)
      pin.setAttribute('aria-pressed', fixed)
    }
  }

  function createRow(id) {
    const row = element(roster, 'div', 'bc-person')
    row.dataset.row = id
    const pick = button(row, 'pick', null, '', () => {
      focus = focus === id ? '' : id
      render()
    })
    const heading = element(pick, 'span', 'bc-row')
    element(heading, 'span', '', nameOf(id))
    const state = element(heading, 'span', 'bc-state')
    const last = element(pick, 'span', 'bc-last')
    last.dataset.last = ''
    const drawPin = pinControl(row, id)
    return (job, active) => {
      const line = job?.text.trimEnd().split('\n').at(-1) || ''
      const stale = staleFrame(job)
      const failed = job?.check?.ok === false || line.startsWith('Error  ')
      const live = job?.state === 'live'
      const words = board.native ? summaryLabels : screenLabels
      const message = stale ? words.stale : failed ? 'Check required' : live ? operation(job)
        : job?.state === 'finished' ? (board.native ? words.finished : 'Exited') : job ? words.waiting : hasEnded() ? 'Unassigned' : 'Ready'
      label(state, message, stale || failed ? 'error' : live ? 'ok' : '')
      label(last, line || (job ? 'No output yet' : '—'))
      row.toggleAttribute('data-active', active)
      pick.setAttribute('aria-pressed', active)
      pick.title = (board.native ? 'View assignment summary for ' : 'View terminal for ') + nameOf(id)
      drawPin()
      return { row, issue: failed || stale }
    }
  }

  function arrange(members) {
    const count = members.length
    const multi = count >= 3
    const list = multi && (compact || count > 6)
    primary ??= members.find(m => m.jobs.at(-1)?.state === 'live')?.id || members[0]?.id
    const chosen = focus ? new Set([focus]) : list || pins.size > 1
      ? pins.size ? pins : new Set([primary]) : new Set(members.map(m => m.id))
    root.dataset.layout = list ? 'roster' : multi ? 'grid' : 'pair'
    root.dataset.count = count
    root.dataset.visible = chosen.size
    root.dataset.pinned = [...pins].join(' ')
    work.toggleAttribute('data-split', list && !compact)
    selection.hidden = !multi
    clear.hidden = !pins.size
    label(instruction, count + ' members · ' + (pins.size ? pins.size + ' pinned' :
      count > 6 ? 'Pin up to 4 members' : 'Pin two to compare'))
    recap.hidden = count !== 5 || chosen.size !== 5
    if (!recap.hidden) {
      label(stageLabel, status.textContent)
      label(checkLabel, board.version ? 'v' + board.version + ' · ' + progress.textContent : 'No draft submitted yet')
      const jobs = members.flatMap(m => m.jobs)
      label(countLabel, 'Assignments ' + jobs.length + ' · Checks ' + jobs.filter(job => job.check).length)
    }
    roster.hidden = !list
    if (list) {
      const order = members.map(member => {
        if (!rows.has(member.id)) rows.set(member.id, createRow(member.id))
        return rows.get(member.id)(member.jobs.at(-1), chosen.has(member.id))
      }).sort((a, b) => Number(b.issue) - Number(a.issue))
      const active = document.activeElement
      order.forEach(({ row }, index) => {
        if (roster.children[index] !== row) roster.insertBefore(row, roster.children[index])
      })
      if (roster.contains(active) && document.activeElement !== active) active.focus({ preventScroll: true })
    }
    return chosen
  }

  function createPane(member) {
    const id = member.id
    const name = nameOf(id)
    const article = element(columns, 'div', 'bc-term')
    article.dataset.member = id
    article.dataset.kind = member.kind || id
    const top = element(article, 'div', 'bc-row bc-top')
    const title = element(top, 'span', 'bc-name', name)
    const jobName = element(top, 'span', 'bc-job')
    const buttons = element(top, 'div', 'bc-controls bc-row')
    const history = element(buttons, 'select', 'bc-select')
    history.dataset.history = ''
    history.setAttribute('aria-label', name + ' assignment history')
    let selected = '', displayed, follow = true
    history.onchange = () => {
      selected = history.value
      follow = true
      render()
    }
    const drawPin = board.members.length > 2 && pinControl(buttons, id)
    const zoom = button(buttons, 'expand', null, '', () => {
      focus = focus === id ? '' : id
      evidenceOpen = false
      render()
    })
    const symbol = icon(zoom, 'expand')
    const viewport = element(article, 'div', 'bc-window')
    const screen = element(viewport, 'div', 'bc-screen')
    screen.dataset.screen = ''
    screen.tabIndex = 0
    screen.setAttribute('role', 'region')
    screen.setAttribute('aria-label', name + (board.native ? ' Assignment summary' : ' terminal text'))
    const empty = element(viewport, 'div', 'bc-empty')
    const footer = element(article, 'div', 'bc-row bc-foot')
    const state = element(footer, 'span', 'bc-state')
    const address = element(footer, 'span', 'bc-clock')
    address.dataset.terminal = ''
    const sampled = element(footer, 'span', 'bc-clock')
    const selecting = () => {
      const range = window.getSelection()
      return range && !range.isCollapsed && range.containsNode(screen, true)
    }
    const reading = () => !follow || selecting()
    const bottom = button(footer, 'latest', 'down', '', () => {
      if (selecting()) window.getSelection().removeAllRanges()
      selected = ''
      follow = true
      render()
      screen.focus({preventScroll: true})
    })
    bottom.classList.add('bc-bottom')
    const action = element(bottom, 'span')
    screen.onscroll = () => {
      if (article.hidden || layout.hidden) return
      const end = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 3
      if (end === follow) return
      follow = end
      render()
    }
    function draw({ jobs }, switched, visible) {
      article.hidden = !visible
      article.toggleAttribute('data-fixed', pins.has(id))
      if (drawPin) drawPin()
      symbol.setAttribute('d', paths[focus ? 'restore' : 'expand'])
      const words = board.native ? summaryLabels : screenLabels
      const view = board.native ? 'summary' : 'terminal'
      zoom.title = focus ? 'Back to ' + view + ' overview' : 'Focus on ' + name + ' ' + view
      zoom.setAttribute('aria-label', zoom.title)
      zoom.setAttribute('aria-pressed', focus === id)
      const newest = jobs.at(-1)
      if (switched) {
        selected = ''
        follow = true
      }
      const hold = !switched && reading()
      if (hold && !selected && jobKey(displayed) !== jobKey(newest)) selected = jobKey(displayed)
      const past = selected && jobs.find(job => jobKey(job) === selected)
      if (!past || past === newest) selected = ''
      const job = past || newest
      const running = job?.state === 'live'
      const stale = staleFrame(job)
      const live = running && !stale
      const finished = job?.state === 'finished'
      article.dataset.status = stale ? 'stale' : job?.state || 'waiting'
      title.title = job?.task || name
      label(jobName, job ? operation(job) : '')
      const list = jobs.map(jobKey).join(',')
      if (history.dataset.list !== list) {
        history.dataset.list = list
        history.replaceChildren()
        for (let index = jobs.length - 1; index >= 0; index--) {
          const entry = jobs[index]
          const title = board.native ? 'Assignment ' + (index + 1) : entry.address
          const option = element(history, 'option', '', (entry === newest ? 'Latest · ' : '') + title)
          option.value = entry === newest ? '' : jobKey(entry)
        }
      }
      history.hidden = jobs.length < 2
      history.value = selected
      // Keep the displayed node and timestamp while the board receives new frames.
      const pending = hold && jobKey(displayed) && jobKey(displayed) === jobKey(job) && displayed.text !== job.text
      if (!pending) {
        if (displayed?.text !== job?.text) colorize(screen, job?.text || '')
        displayed = job
      }
      if (board.native) article.dataset.dispatch = displayed?.token || ''
      empty.hidden = !!displayed?.text
      label(empty, !job ? (hasEnded() ? 'No assignment this run' : 'Waiting for assignment')
        : board.native ? (stale ? words.stale : words.waiting)
        : stale ? 'Screen temporarily unavailable' : finished ? 'No terminal output' : 'Waiting for terminal output')
      label(state, stale ? words.stale : pending ? 'Viewing history · Updates available' : selected ? words.history : live ? words.live
        : finished ? words.finished : job ? words.waiting : hasEnded() ? 'Unassigned' : 'Ready',
      stale ? 'error' : live ? 'ok' : '')
      label(address, job?.address || '')
      label(sampled, (displayed?.truncated ? 'Truncated · ' : '') + stamp(displayed?.sampledAt))
      label(action, selected || pending ? 'Show latest' : 'Jump to bottom')
      bottom.hidden = follow && !selected && !pending
      if (!hold && !article.hidden && !layout.hidden) screen.scrollTop = screen.scrollHeight
    }
    return { draw, reading: () => !article.hidden && (selected || reading()) }
  }

  function render() {
    const ended = hasEnded()
    const { members, version: v, selfPassed, reviewPassed, guide: hint } = board
    const changed = hint?.status === 'answered' &&
      (hint.seq !== answered?.seq || hint.revision !== answered?.revision)
    if (changed) answered = { seq: hint.seq, revision: hint.revision }
    const switched = changed && !pins.size
    if (switched) {
      focus = hint.view === 'terminal' && members.some(m => m.id === hint.member) ? hint.member : ''
      evidenceOpen = hint.view === 'checks'
      usageOpen = false
      large = dock
    }
    root.dataset.state = offline ? 'offline' : board.state
    root.dataset.focus = focus
    root.dataset.view = evidenceOpen ? 'checks' : focus ? 'terminal' : 'all'
    root.toggleAttribute('data-large', large)
    layout.hidden = hidden
    controls.hidden = false
    reopen.hidden = !hidden
    expand.hidden = !dock || ended
    collapse.hidden = !dock || !ended
    label(plainLabel, board.native ? 'Monochrome' : 'Raw')
    plain.title = board.native ? 'Toggle color highlighting in the summary' : 'Toggle color highlighting in the terminal'
    label(expand, large ? 'Shrink' : 'Expand')
    expand.setAttribute('aria-expanded', large)
    label(source, board.sourceName)
    const working = members.filter(m => m.jobs.at(-1)?.state === 'live')
    const active = working[0]
    const stage = { ready: 'Waiting for goal', complete: 'Delivered', failed: 'Not delivered',
      running: working.length > 1 ? working.length + ' members working' : active
        ? nameOf(active.id) + ' · ' + operation(active.jobs.at(-1)) : board.message || 'Working' }
    const stageLabel = board.native ? 'Assignment summary · ' + stage[board.state] : stage[board.state]
    label(status, offline ? (board.native ? summaryLabels : screenLabels).stale : stageLabel,
      offline || board.state === 'failed' ? 'error' : ended || active ? 'ok' : '')
    label(version, 'v' + v)
    version.hidden = !v
    const tested = members.flatMap(m => m.jobs.filter(j => j.check).map(j => ({...j, name: nameOf(m.id)})))
    const checked = tested.filter(j => j.check.version === v)
    const latest = checked.findLast(j => j.op === 'review') || checked.at(-1)
    label(progress, board.needsRevision ? 'Waiting for revision' : !v ? '' : reviewPassed ? 'Verification passed' : latest?.op === 'review' ? 'Verification failed'
      : selfPassed ? 'Self-check passed' : latest ? 'Self-check failed' : 'No check results yet',
    board.needsRevision ? '' : (reviewPassed || selfPassed && latest?.op !== 'review') ? 'ok' : latest ? 'error' : '')
    progress.hidden = !v && !board.needsRevision
    drawUsage(board.usage)
    guide.hidden = !hint
    if (hint) label(guide, (hint.status === 'pending' ? 'Waiting for the lead' : hint.revise ? 'Lead response · Revision requested' : 'Lead response')
      + (hint.message ? ' · ' + hint.message : ''))
    const canSteer = !offline && board.canSteer && !reviewPassed
    const wait = dock && !ended && !canSteer
    notice.hidden = !offline && !wait && (dock || !['failed', 'ready'].includes(board.state))
    label(notice, offline ? (board.native ? 'Showing the last summary' : 'Showing the last screen') + ' while waiting for updates. Check that the launcher is still running.'
      : wait ? 'Do not send more messages. They could interrupt delivery.' : board.message,
      offline || wait || board.state === 'failed' ? 'error' : '')
    checks.setAttribute('aria-expanded', evidenceOpen)
    checks.setAttribute('aria-pressed', evidenceOpen)
    evidence.hidden = !evidenceOpen
    if (evidenceOpen) {
      const key = JSON.stringify(tested.map(j => [jobKey(j), j.check]))
      if (proof !== key) {
        proof = key
        evidence.replaceChildren()
        if (!tested.length) label(evidence, 'No local check results yet.')
        for (const { name, address, op, check } of tested.sort((a, b) =>
          b.check.version - a.check.version || (b.op === 'review') - (a.op === 'review'))) {
          const row = element(evidence, 'div', 'bc-proof')
          label(element(row, 'div'), 'v' + check.version + ' · ' + name + ' · ' + address +
            (op === 'review' ? ' · Review check' : ' · Self-check') + (check.ok ? ' passed' : ' failed'), check.ok ? 'ok' : 'error')
          element(row, 'div', 'bc-output', check.output || 'The checker produced no output.')
        }
      }
    }
    if (compact === undefined) compact = dock || layout.clientWidth < 690
    const chosen = arrange(members)
    for (const member of members) {
      if (!panes.has(member.id)) panes.set(member.id, createPane(member))
      panes.get(member.id).draw(member, switched, chosen.has(member.id))
    }
    tip.hidden = dock && ended
    const advice = canSteer ? 'You can add requirements in the original chat before the lead requests delivery. ' : ''
    const mode = board.native ? 'View native terminals in Herdr while the team works. '
      : dock ? '' : 'Read-only view of the live or final hc screen. Colors distinguish output types. '
    label(tip, mode + (dock ? advice + 'Use the Stop button to end this run. Stopped runs cannot resume.'
      : ended ? 'Check the result in the original chat.' : 'Closing this page leaves the team running. Press Ctrl+C in the launch terminal to stop. Stopped runs cannot resume.'))
  }
  layout.onkeydown = event => {
    if (event.key !== 'Escape' || event.target.tagName === 'SELECT' || (!focus && !evidenceOpen && !large && !usageOpen)) return
    event.preventDefault()
    event.stopPropagation()
    if (usageOpen) {
      usageOpen = false
      usageToggle.focus()
    } else if (evidenceOpen) evidenceOpen = false
    else if (focus) focus = ''
    else large = false
    render()
  }
  const sizing = new ResizeObserver(() => {
    if (hidden || !board || board.members.length < 3 || dock) return
    const narrow = layout.clientWidth < 690
    if (narrow === compact) return
    compact = narrow
    render()
  })
  sizing.observe(layout)
  return {
    dispose() { sizing.disconnect() },
    update(snapshot) {
      if (!snapshot && !board) {
        root.dataset.state = 'offline'
        label(status, 'View temporarily unavailable. Check that the launcher is still running.', 'error')
        return
      }
      offline = !snapshot
      if (snapshot) {
        if (dock && ['complete', 'failed'].includes(snapshot.state) && board?.state !== snapshot.state &&
            !usageOpen && !Array.from(panes.values()).some(pane => pane.reading())) hidden = true
        board = snapshot
      }
      render()
    },
  }
}

if (!window.__ModuleLoader__) window.mountBridgeConsole = mountBridgeConsole
else window.__ModuleLoader__.load({
  id: 'bridge-team-desktop',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const css = `
      .bridge-team {
        box-sizing: border-box; width: calc(100% - 32px); margin: 0 auto 10px;
        max-width: var(--dsh-composer-card-max-width, 680px);
        border: 1px solid var(--dsw-alias-border-l1, currentColor);
        border-radius: 14px; padding: 10px 14px; font-size: 13px; line-height: 1.6;
        color: var(--dsw-alias-label-primary, inherit); overflow-wrap: anywhere;
        background-color: var(--dsw-alias-bg-base, Canvas);
      }
      .bridge-team header {display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px}
      .bridge-team strong {font-size: 14px; font-weight: 600}
      .bridge-team summary, .bridge-team button {
        cursor: pointer; min-height: 28px; line-height: 28px; color: inherit;
      }
      .bridge-team button {
        margin-inline-start: auto; padding: 0 10px; border-radius: 8px;
        border: 1px solid currentColor; background: transparent;
      }
      .bridge-team :focus-visible {outline: 2px solid currentColor; outline-offset: 1px; border-radius: 4px}
      .bridge-team code, .bridge-team pre {
        display: block; white-space: pre-wrap; overflow-wrap: anywhere;
        user-select: text; cursor: text; font-size: 13px;
      }
      .bridge-team pre {margin: 6px 0; padding: 8px; border-radius: 8px;
        background: color-mix(in srgb, currentColor 5%, transparent);
        max-height: min(22vh, 180px); overflow: auto}
    `

    function Delivery({ result }) {
      const [notice, setNotice] = React.useState('')
      async function copy() {
        try {
          await navigator.clipboard.writeText(result.text)
          setNotice('Copied')
        } catch {
          setNotice('Expand the result and copy manually')
        }
      }
      return h(React.Fragment, null,
        h('header', null,
          h('strong', { role: 'status' }, 'Delivered'),
          h('span', null, 'Version ' + result.verified.version + ' · Verification passed'),
          h('button', { type: 'button', onClick: copy }, 'Copy result')),
        h('div', { role: 'status' }, notice),
        h('details', null,
          h('summary', null, 'Show result and file path'),
          result.verified.reviewer && h('div', null,
            'Author ' + result.verified.author + ' · Reviewer ' + result.verified.reviewer +
            (result.verified.reviewerConsulted === true ? ' (also consulted)' :
              result.verified.reviewerConsulted === false ? ' (not consulted)' : '')),
          h('pre', { tabIndex: 0, 'aria-label': 'Delivered text' }, result.text),
          h('code', { dir: 'ltr' }, result.artifact)))
    }

    function valid(view) {
      if (typeof view?.sourceName !== 'string' || typeof view.message !== 'string') return false
      if (view.state !== 'complete') return ['ready', 'running', 'failed'].includes(view.state)
      return typeof view.text === 'string' && typeof view.artifact === 'string' && view.artifact.startsWith('/') &&
        Number.isSafeInteger(view.verified?.version) && view.verified.version > 0 &&
        /^[a-f0-9]{64}$/.test(view.verified.sha256)
    }

    function contents(view) {
      if (view.state === 'complete') return h(Delivery, { result: view })
      const ready = view.state === 'ready'
      const title = { ready: 'Assign to team', running: view.message, failed: 'Not delivered', offline: 'Reconnecting' }
      const hint = {
        ready: 'Send your goal once. DSH works with Codex and agy online. This counts against your plan.' +
          (view.native ? ' View the assignment summary here and the native terminals in Herdr.' : ''),
        running: (view.native ? 'Assignment summary' : 'Terminal view') + ' temporarily unavailable. Retrying. Keep this window open.',
        failed: view.message?.endsWith('.') ? view.message : view.message + '. Restart the dedicated desktop to try again.',
        offline: 'Checking status. Do not resend your message.',
      }
      return h('div', { role: 'status' },
        h('header', null, h('strong', null, title[view.state]),
          ready && h('bdi', null, view.sourceName)),
        hint[view.state])
    }

    function Console({ board }) {
      const root = React.useRef(null)
      const panel = React.useRef(null)
      React.useLayoutEffect(() => {
        panel.current = mountBridgeConsole(root.current, true)
        return () => panel.current.dispose()
      }, [])
      React.useLayoutEffect(() => panel.current.update(board), [board])
      return h('div', { ref: root })
    }

    function apply(ctx) {
      if (!ctx.connection.isLoopback) return
      const { generation, rpc } = ctx.connection
      function Panel({ session }) {
        const active = React.useSyncExternalStore(generation.subscribe, generation.getSnapshot)
        const binding = ctx.sessions.binding(session)
        const [snapshot, set] = React.useState(null)
        React.useLayoutEffect(() => {
          if (!active || !binding) return
          const lifetime = new AbortController()
          const current = () => !lifetime.signal.aborted && generation.getSnapshot() === active &&
            ctx.sessions.binding(session) === binding &&
            ctx.sessions.retainInfo(session).getSnapshot().retainedBy.mainView > 0
          let bound = false, timer
          async function update() {
            if (!current()) return
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)])
            let response
            try {
              response = await rpc.call('/bridge-team', bound ? 'view' : 'bind', { session }, signal)
            } catch { /* Check this session again without resending any user message. */ }
            if (!current()) return
            const view = !signal.aborted && response?.ok ? response.value : undefined
            if (view === null) set(null)
            else if (valid(view)) {
              bound = true
              set({ active, binding, view })
              if (view.state === 'complete' || view.state === 'failed') return
            } else if (bound) {
              set({ active, binding, view: { state: 'offline' } })
            }
            timer = setTimeout(update, bound ? 350 : 850)
          }
          update()
          return () => {
            clearTimeout(timer)
            lifetime.abort()
          }
        }, [active, binding, session])
        if (!snapshot || snapshot.active !== active || snapshot.binding !== binding) return null
        const { view } = snapshot
        return h('section', {
          className: 'bridge-team', 'aria-label': 'Team task', 'data-state': snapshot.view.state,
        }, h('style', null, css), view.board && view.state === 'running' ? null : contents(view),
        view.board && h(Console, { board: view.board }))
      }
      function Dock({ sessionId, useSessionRetainInfo }) {
        const main = useSessionRetainInfo(info => (info?.retainedBy.mainView ?? 0) > 0)
        return main ? h(Panel, { key: sessionId, session: sessionId }) : null
      }
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
        name: 'conversation.input.dock', id: 'bridge-team-desktop', order: 30,
      }, Dock))
    }
    return { inject: ['sessions', 'slots', 'uiConversation', 'uiSession', 'connection'], apply }
  },
})
