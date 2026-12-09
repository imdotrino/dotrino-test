/**
 * DOS APARATOS DEL ACTA, EN LA MISMA RED, NEGOCIAN WEBRTC SIN EL PROXIO
 * (dotrino-proxy-client/docs/senales-locales.md).
 *
 * Dos cajas en una red bridge propia (cada una con su IP), con el proxio del banco en el host.
 * Las dos son miembros de la misma acta. Lo que se mide es lo que importa:
 *
 *   · se encuentran por el grupo UDP de la red local;
 *   · la oferta, la respuesta y los candidatos van por ahí: CERO señales de WebRTC por el proxio;
 *   · el canal directo se abre y el mensaje va por él;
 *   · un tercero que no está en el acta, en la misma red, no ve a nadie;
 *   · si la red local no deja pasar el UDP, se negocia por el proxio como siempre.
 *
 *   node smoke/lan-signals.mjs [--verbose]
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scenario, runScenarios, startProxy, teardown } from './lib/harness.js'
import { sleep } from './lib/wait.js'

const VERBOSE = process.argv.includes('--verbose')
const log = (m) => { if (VERBOSE) console.log(m) }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const IMAGE = process.env.SMOKE_IMAGE || 'node:22-bookworm-slim'
const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' })
const NET = `smoke-lan-${Date.now().toString(36)}`

const SCRIPT = `
import fs from 'node:fs'
import { WebSocketProxyClient } from '/eco/dotrino-proxy-client/src/client.js'
import { makeEncKeypair, exportEncPrivate } from '/eco/dotrino-proxy-client/src/sealing.js'

const [,, url, role] = process.argv
const id = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
const j = await crypto.subtle.exportKey('jwk', id.publicKey)
const pub = JSON.stringify({ crv: j.crv, ext: true, key_ops: ['verify'], kty: j.kty, x: j.x, y: j.y })
const ek = await makeEncKeypair()
fs.writeFileSync('/data/me.json', JSON.stringify({ pub, encPub: ek.encPub }))
console.log('ME=' + JSON.stringify({ pub, encPub: ek.encPub }))
// Los miembros del acta los escribe el banco cuando las cajas dijeron quiénes son.
let members = null
const c = new WebSocketProxyClient({ url, autoReconnect: false, lan: true, myEncPrivateKey: ek.privateKey, accountMembers: () => members })
let rtcViaProxy = 0
const one = c._proxySendOne.bind(c)
c._proxySendOne = (to, payload) => { if (payload?.t === '__cc_rtc__') rtcViaProxy++; return one(to, payload) }
c.on('error', (e) => { console.log('ERROR=' + (e?.type || '') + ' ' + (e?.error?.message || e?.error || e?.message || '')) })
// Sin precargar WebRTC: el pilar lo carga solo, como en un agente de verdad.
const token = await c.connect()
console.log('TOKEN=' + token)
while (!fs.existsSync('/data/members.json')) await new Promise((r) => setTimeout(r, 100))
members = JSON.parse(fs.readFileSync('/data/members.json', 'utf8'))
// Lo que haría identify (ya probado aparte): la identidad en el cable, y con ella el grupo local.
c.myPublickey = pub
await c._startLanSignals()
c.on('message', (_f, p) => console.log('RECEIVED=' + JSON.stringify(p)))
setInterval(() => {
  const s = c._lanSig ? { ...c._lanSig.stats } : null
  console.log('STATE=' + JSON.stringify({ rtcViaProxy, lan: s, seen: (c._lanSig ? [...c._lanSig.peers.values()].filter((p) => p.addr).map((p) => p.token) : []) }))
}, 1000)
if (role === 'a') {
  const other = process.argv[4]
  for (let i = 0; i < 100 && !c._lanSig?.peerByToken(other); i++) await new Promise((r) => setTimeout(r, 200))
  console.log('SEES_OTHER=' + !!c._lanSig?.peerByToken(other))
  c.send(other, { n: 1 })
  for (let i = 0; i < 80 && !c.isWebRTCOpen(other); i++) await new Promise((r) => setTimeout(r, 500))
  console.log('DIRECT=' + c.isWebRTCOpen(other) + ' rtcViaProxy=' + rtcViaProxy)
  c.send(other, { n: 2 })
}
`

const boxes = []
function box (name) {
  const id = `smoke-${name}-${Date.now().toString(36)}`
  const r = docker(['run', '-d', '--rm', '--cap-add', 'NET_ADMIN', '--network', NET, '-v', `${ROOT}:/eco:ro`,
    '--tmpfs', '/data:exec,mode=0777', '-w', '/eco', '--name', id, IMAGE, 'sleep', 'infinity'])
  if (r.status !== 0) throw new Error(`could not create box ${name}: ${r.stderr}`)
  const b = {
    id, name, output: [],
    write (file, text) { spawnSync('docker', ['exec', '-i', id, 'sh', '-c', `cat > ${file}`], { input: text }) },
    exec (cmd) { return docker(['exec', id, 'sh', '-c', cmd]) },
    launch (args) {
      const p = spawn('docker', ['exec', '-e', 'HOME=/data', id, 'node', '/data/node.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let buf = ''
      const feed = (d) => { buf += String(d); let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); b.output.push(l); if (!l.startsWith('STATE=')) log(`[${name}] ${l}`) } }
      p.stdout.on('data', feed); p.stderr.on('data', feed)
    }
  }
  b.write('/data/node.mjs', SCRIPT)
  boxes.push(b)
  return b
}
const line = async (b, re, what, ms = 60000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const l = [...b.output].reverse().find((x) => re.test(x))
    if (l) return re.exec(l)
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${what}\n    ${b.output.filter((l) => !l.startsWith('STATE=')).slice(-15).join('\n    ')}`)
}
const lastState = (b) => { const l = [...b.output].reverse().find((x) => x.startsWith('STATE=')); return l ? JSON.parse(l.slice(6)) : null }

let proxy = null
let hostIp = null
const ctx = {}

async function pair (names, members) {
  const bs = names.map(box)
  for (const b of bs) b.launch([`ws://${hostIp}:${proxy.port}`, b.name.startsWith('a') ? 'a' : 'b'])
  return bs
}

scenario('two members of the record find each other on the local network (and a stranger sees no one)', async () => {
  docker(['network', 'create', NET])
  hostIp = docker(['network', 'inspect', NET, '-f', '{{(index .IPAM.Config 0).Gateway}}']).stdout.trim()
  proxy = await startProxy({ log, host: '0.0.0.0' })
  const b = box('b-node')
  const x = box('x-stranger')
  b.launch([`ws://${hostIp}:${proxy.port}`, 'b'])
  x.launch([`ws://${hostIp}:${proxy.port}`, 'b'])
  const meB = JSON.parse((await line(b, /^ME=(.+)$/, "B's keys"))[1])
  const meX = JSON.parse((await line(x, /^ME=(.+)$/, "X's keys"))[1])
  const tB = (await line(b, /^TOKEN=(.+)$/, "B's token"))[1]
  const a = box('a-node')
  a.launch([`ws://${hostIp}:${proxy.port}`, 'a', tB])
  const meA = JSON.parse((await line(a, /^ME=(.+)$/, "A's keys"))[1])
  // A y B son el acta. X cree que A y B son de la suya; ellos no lo tienen.
  a.write('/data/members.json', JSON.stringify([meA, meB]))
  b.write('/data/members.json', JSON.stringify([meA, meB]))
  x.write('/data/members.json', JSON.stringify([meX, meA, meB]))
  Object.assign(ctx, { a, b, x, tB })
  const sees = await line(a, /^SEES_OTHER=(\w+)$/, 'A to see B on the local network')
  assert.equal(sees[1], 'true', 'A found B through the local group')
  await sleep(2500)
  const sx = lastState(x)
  assert.deepEqual(sx?.seen, [], 'the stranger sees no one: to it, everything is noise')
  assert.equal(lastState(x)?.lan?.received, 0)
})

scenario('the WebRTC negotiation goes over the local network: zero signals through the proxy', async () => {
  const m = await line(ctx.a, /^DIRECT=(\w+) rtcViaProxy=(\d+)$/, 'the direct channel', 60000)
  assert.equal(m[1], 'true', 'the direct channel opened')
  assert.equal(m[2], '0', 'A sent no WebRTC signal through the proxy')
  await line(ctx.b, /^RECEIVED=.*"n":2/, 'B to get the message sent over the direct channel')
  await sleep(1200)
  assert.equal(lastState(ctx.b)?.rtcViaProxy, 0, 'B sent no WebRTC signal through the proxy either')
  assert.ok(lastState(ctx.a)?.lan?.sent > 0 && lastState(ctx.b)?.lan?.received > 0)
})

scenario('if the local network drops the UDP, the negotiation goes through the proxy as before', async () => {
  for (const b of boxes) b.exec('pkill -f node.mjs')
  const c = box('a-noudp')
  const d = box('b-noudp')
  for (const b of [c, d]) {
    const r = b.exec('apt-get -qq update >/dev/null 2>&1; apt-get -qq install -y iptables >/dev/null 2>&1; iptables -A INPUT -p udp --dport 47768 -j DROP && echo ok')
    assert.match(r.stdout, /ok/, 'could not cut the local UDP: ' + r.stderr)
  }
  d.launch([`ws://${hostIp}:${proxy.port}`, 'b'])
  const meD = JSON.parse((await line(d, /^ME=(.+)$/, "D's keys"))[1])
  const tD = (await line(d, /^TOKEN=(.+)$/, "D's token"))[1]
  c.launch([`ws://${hostIp}:${proxy.port}`, 'a', tD])
  const meC = JSON.parse((await line(c, /^ME=(.+)$/, "C's keys"))[1])
  c.write('/data/members.json', JSON.stringify([meC, meD]))
  d.write('/data/members.json', JSON.stringify([meC, meD]))
  const sees = await line(c, /^SEES_OTHER=(\w+)$/, 'C to give up looking', 40000)
  assert.equal(sees[1], 'false')
  const m = await line(c, /^DIRECT=(\w+) rtcViaProxy=(\d+)$/, 'the direct channel', 60000)
  assert.equal(m[1], 'true', 'the direct channel still opened')
  assert.ok(Number(m[2]) > 0, 'negotiated through the proxy')
})

await runScenarios()
for (const b of boxes) docker(['rm', '-f', b.id])
docker(['network', 'rm', NET])
await teardown()
