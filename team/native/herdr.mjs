import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { confirm } from '../host.mjs'
import { publish } from '../hc.mjs'

export function herdr(config, dir, hc) {
  const {root, bins, workId} = config
  const profile = join(dir, 'herdr')
  const home = join(root, 'host')
  const env = {
    HOME:home, CFFIXED_USER_HOME:home, TMPDIR:home, USER:config.user, LANG:'en_US.UTF-8',
    PATH:'/usr/bin:/bin:/usr/sbin:/sbin', SHELL:'/bin/sh',
    HC_SESSION:'bridge'+workId.slice(0,8), HC_SOCKET:join(home,'hc.sock'),
    HERDR_APP_HOME:profile, HERDR_APP_NO_UPDATE:'1', HERDR_TELEMETRY:'0', DO_NOT_TRACK:'1'
  }
  const socket = join(profile,'herdr-app.sock')
  let child, endpoint, panes
  const alive = () => child?.pid && child.exitCode === null && !child.signalCode
  function identity() {
    const stat = lstatSync(socket)
    if (!stat.isSocket() || stat.uid !== process.getuid()) throw Error('Herdr endpoint mismatch')
    return [stat.dev, stat.ino].join('/')
  }
  function app(...args) {
    if (!alive() || identity() !== endpoint) throw Error('Herdr instance exited')
    return JSON.parse(execFileSync(confirm(bins.herdr),args,
      {env,cwd:root,stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:5000}))
  }
  const act = (command,body) => app('do',command,JSON.stringify(body))
  const list = () => app('ls').spaces[0].tabs[0].terminals
  return {
    async open(signal) {
      mkdirSync(profile,{mode:0o700})
      publish(join(profile,'settings.json'),{updates:'off',telemetry:false,core:confirm(bins.hc),sounds:{enabled:false},appearance:'dark'})
      publish(join(profile,'update-notes.json'),{last_run:'0.1.21',presented:[]})
      publish(join(profile,'shared.json'),{'frame.welcomed':'skipped'})
      child = spawn(confirm(bins.herdr),[],{env,cwd:root,stdio:'ignore'})
      child.on('error',()=>{})
      while (!existsSync(socket) && alive()) await sleep(100,undefined,{signal})
      endpoint = identity()
      await sleep(850,undefined,{signal})
      const argv = ['/bin/sleep','630']
      const left = act('space.new',{name:'Bridge · Team',folder:root,tab:'Native terminals',argv})
      await sleep(250,undefined,{signal})
      if (hc('get',left.terminal).cwd !== root) throw Error('Herdr did not use the hc instance for this run')
      act('pane.split',{direction:'right',argv})
      await sleep(300,undefined,{signal})
      panes = list().map(t=>t.pane)
      if (panes.length !== 2 || !panes.every(Boolean) || panes[0] === panes[1]) throw Error('Could not verify the Herdr split view')
    },
    async show(terminals,signal) {
      for (const [i, member] of ['codex','agy'].entries()) {
        const {address} = terminals[member].inspect()
        act('pane.rename',{pane:panes[i],name:(i?'agy':'Codex')+' · '+address})
        act('terminal.show',{pane:panes[i],terminal:address})
      }
      await sleep(500,undefined,{signal})
      // ls retains the host pane terminal IDs. Check the actual terminal.show output separately in the app window.
      const state = app('status')
      if (JSON.stringify(list().map(t=>t.pane)) !== JSON.stringify(panes) ||
          !panes.includes(state.focused_pane) || state.errors?.length !== 0)
        throw Error('Could not verify that both Herdr panes opened')
      for (const terminal of Object.values(terminals)) terminal.verifyIdle()
      return {pid:child.pid,panes}
    },
    async close() {
      if (!alive()) return
      try { act('app.quit',{}) } catch { /* The app may have closed its socket during shutdown. */ }
      for (let i=0;i<50 && alive();i++) {
        if (i===25) child.kill('SIGTERM')
        await sleep(100)
      }
      if (alive()) {
        child.kill('SIGKILL')
        throw Error('Herdr instance did not exit normally')
      }
    }
  }
}
