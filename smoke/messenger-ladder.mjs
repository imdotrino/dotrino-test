/**
 * smoke:messenger-ladder — EL MESSENGER Y LA TERMINAL, ESCALÓN POR ESCALÓN.
 *
 * Dueño (2026-12-09): «no se va a hacer un release hasta que funcione perfectamente con los
 * mensajes enviados en todos los niveles de comunicación». Esto es esa prueba.
 *
 * Dos aparatos de la misma cuenta:
 *   · la PC: el agente de terminal de verdad (`dotrino-terminal/agent`, lo instalado), en SU
 *     caja Docker con red propia. `dotrino-terminal send` / `inbox` son su socket local
 *     (escalón 1, de la consola al agente).
 *   · el teléfono: la PWA del messenger construida del repo, en Chromium, con el iframe de
 *     identidad y el del almacén servidos del disco.
 *
 * Todo local: proxio, bóveda, un coturn en otra caja (el TURN del perfil) y un buzón S3 falso
 * por https (el buzón del perfil). El escalón no se elige con una bandera: se CORTA LA RED de la
 * caja de la PC con iptables, como pasaría de verdad, y el pilar tiene que bajar solo.
 *
 *   direct   sin cortes                       → WebRTC directo (escalón 2)
 *   turn     solo UDP hacia el coturn          → WebRTC por el TURN del perfil (escalón 4)
 *   proxy    sin UDP y sin coturn              → el proxio hasta 768 KB, el buzón para lo demás (5)
 *
 * En cada escalón, y en los dos sentidos: texto, 100 KB, 1 MB (pasa de 768 KB: partes o buzón),
 * uno grande, tres a la vez, los acuses, y que el camino medido (stats del agente y la etiqueta
 * del chat) sea el del escalón. Al final, sin conexión: la cola del proxio en los dos sentidos.
 *
 * El escalón 3 (Bluetooth) no está aquí: el navegador no lo tiene y una caja no tiene radio.
 * Lo cubre `dotrino-proxy-client` (aire falso) y hace falta hardware para lo demás.
 *
 *   npm run smoke:messenger-ladder [-- --verbose]  [-- --headed] [-- --only=direct,turn,proxy,offline]
 * Requiere Docker y el build de la consola:  cd dotrino-vault/web && npm run build
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { scenario, runScenarios, startProxy, startVault, teardown, serveStatic, tmpDir, freePort, ROOT } from './lib/harness.js'
import { waitFor, sleep } from './lib/wait.js'

const VERBOSE = process.argv.includes('--verbose')
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean)
const T0 = Date.now()
const log = (m) => { if (VERBOSE) console.log(`${((Date.now() - T0) / 1000).toFixed(1).padStart(7)} ${m}`) }
const IMAGE = 'dotrino-smoke-net:1'
const PC_LABEL = 'PC de casa'
const PHONE_LABEL = 'Teléfono'
const TURN_SECRET = 'ladder-s3cret'
const MB = 1024 * 1024

const CONSOLE_DIST = path.join(ROOT, 'dotrino-vault/web/dist')
const IFRAME = path.join(ROOT, 'dotrino-identity/vault')
const STORE_PAGE = path.join(ROOT, 'dotrino-store/store')
const MESSENGER = path.join(ROOT, 'dotrino-messenger')
// SMOKE_TERMINAL_AGENT=<carpeta>: probar otro agente (p. ej. una copia limpia de lo publicado)
// en vez del árbol de trabajo, que puede tener cambios de otra tarea a medio hacer.
const AGENT_DIR = process.env.SMOKE_TERMINAL_AGENT ? path.resolve(process.env.SMOKE_TERMINAL_AGENT) : null
const AGENT = AGENT_DIR ? '/agent' : '/eco/dotrino-terminal/agent'

let hostIp = null
let proxy = null
let vault = null
let turn = null
let mailbox = null
let cf = null
let s3 = null
let web = {}
let browser = null
let context = null
let page = null
let phonePub = null
const pc = { box: null, proc: null, output: [] }

// ─── cajas ────────────────────────────────────────────────────────────────────────────────

const docker = (args, opts = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opts })
const boxIp = (id) => docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', id]).stdout.trim()

/** Una caja con red PROPIA (bridge), no la del host: así iptables corta solo lo suyo. */
function bridgeBox (name, cmd = ['sleep', 'infinity']) {
  const id = `smoke-${name}-${Date.now().toString(36)}`
  // Las raíces de certificados del host: la imagen slim no trae `ca-certificates`, y sin ellas
  // cloudflared (Go) no verifica a api.trycloudflare.com y el túnel nunca se abre.
  const r = docker(['run', '-d', '--rm', '--cap-add', 'NET_ADMIN', '-v', `${ROOT}:/eco:ro`, ...(AGENT_DIR ? ['-v', `${AGENT_DIR}:/agent:ro`] : []),
    '-v', '/etc/ssl/certs:/etc/ssl/certs:ro', '--tmpfs', '/data:exec,mode=0777', '-w', '/eco', '--name', id, IMAGE, ...cmd])
  if (r.status !== 0) throw new Error(`could not create box ${name}: ${r.stderr}`)
  return {
    id,
    ip: boxIp(id),
    /** Ejecuta y espera, sin bloquear este proceso (aquí vive el buzón falso). */
    run (cmd, { input = null, env = {} } = {}) {
      const e = Object.entries({ HOME: '/data', ...env }).flatMap(([k, v]) => ['-e', `${k}=${v}`])
      return new Promise((resolve) => {
        const p = spawn('docker', ['exec', ...(input ? ['-i'] : []), ...e, id, 'sh', '-c', cmd])
        let stdout = ''; let stderr = ''
        p.stdout.on('data', (d) => { stdout += d })
        p.stderr.on('data', (d) => { stderr += d })
        p.on('close', (status) => resolve({ status, stdout, stderr }))
        if (input) p.stdin.end(input)
      })
    },
    launch (cmd, { env = {}, onLine = () => {} } = {}) {
      const e = Object.entries({ HOME: '/data', ...env }).flatMap(([k, v]) => ['-e', `${k}=${v}`])
      const p = spawn('docker', ['exec', ...e, id, 'sh', '-c', cmd], { stdio: ['ignore', 'pipe', 'pipe'] })
      let buf = ''
      const feed = (b) => { buf += String(b); let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1) } }
      p.stdout.on('data', feed); p.stderr.on('data', feed)
      return p
    },
    destroy () { docker(['rm', '-f', id], { stdio: 'ignore' }) }
  }
}

// ─── el buzón del perfil: un S3 falso por https ─────────────────────────────────────────────

async function startMailbox () {
  const dir = tmpDir('mailbox-tls')
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=mailbox',
    '-addext', `subjectAltName=IP:${hostIp},IP:127.0.0.1`, '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error('openssl: ' + r.stderr)
  const objects = new Map()
  const counts = { put: 0, get: 0, putBytes: 0 }
  const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Access-Control-Expose-Headers', 'ETag')
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
    const key = new URL(req.url, 'https://x').pathname
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        objects.set(key, body); counts.put++; counts.putBytes += body.length
        log(`[mailbox] PUT ${key} ${body.length}`)
        res.writeHead(200, { ETag: '"x"' }).end()
      })
      return
    }
    if (req.method === 'GET') {
      const body = objects.get(key)
      counts.get++
      log(`[mailbox] GET ${key} ${body ? body.length : 404}`)
      if (!body) { res.writeHead(404).end(); return }
      res.writeHead(200, { 'Content-Length': body.length }).end(body)
      return
    }
    res.writeHead(405).end()
  })
  const port = await freePort()
  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve))
  return { url: `https://${hostIp}:${port}`, port, counts, cert: path.join(dir, 'c.pem'), key: path.join(dir, 'k.pem'), close: () => server.close() }
}

// ─── Cloudflare TURN, de mentira: la API generate-ice-servers, que da credenciales del coturn ──

const CF_KEY_ID = 'cf-key-ladder'
const CF_TOKEN = 'cf-token-ladder'
async function cfIceServers (bodyText) {
  const ttl = Number(JSON.parse(bodyText || '{}').ttl) || 600
  const username = `${Math.floor(Date.now() / 1000) + ttl}:cf`
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64')
  // La forma de la respuesta real: una lista con el STUN y el TURN.
  return { iceServers: [{ urls: [`stun:${turn.ip}:3478`] }, { urls: [`turn:${turn.ip}:3478?transport=udp`], username, credential }] }
}
/** El navegador la pide desde el iframe (se intercepta en el contexto); el agente, por https a esta. */
async function startFakeCloudflare () {
  const calls = { browser: 0, agent: 0, badAuth: 0 }
  const server = https.createServer({ key: fs.readFileSync(mailbox.key), cert: fs.readFileSync(mailbox.cert) }, (req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      const ok = req.method === 'POST' && req.url === `/v1/turn/keys/${CF_KEY_ID}/credentials/generate-ice-servers` && req.headers.authorization === `Bearer ${CF_TOKEN}`
      log(`[cloudflare] agent ${req.method} ${req.url} ${ok ? 'ok' : 'REJECTED'}`)
      if (!ok) { calls.badAuth++; res.writeHead(401).end(); return }
      calls.agent++
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify(await cfIceServers(body)))
    })
  })
  const port = await freePort()
  await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve))
  return { port, calls, close: () => server.close() }
}

// ─── un S3 de verdad (versitygw): comprueba la firma SigV4 y responde CORS como un bucket ────────

const S3_BUCKET = 'ladder-s3'
function startS3 () {
  const dir = tmpDir('s3')
  fs.mkdirSync(path.join(dir, 'gw', S3_BUCKET), { recursive: true })
  fs.mkdirSync(path.join(dir, 'tls'))
  fs.copyFileSync(mailbox.cert, path.join(dir, 'tls/c.pem')); fs.copyFileSync(mailbox.key, path.join(dir, 'tls/k.pem'))
  spawnSync('chmod', ['-R', 'a+rwX', dir])
  const id = `smoke-s3-${Date.now().toString(36)}`
  const r = docker(['run', '-d', '--rm', '--name', id, '-v', `${dir}/gw:/gw`, '-v', `${dir}/tls:/tls:ro`, 'versity/versitygw:latest',
    '--access', 'AKIDS3LADDER', '--secret', 's3-ladder-secret', '--cert', '/tls/c.pem', '--key', '/tls/k.pem',
    '--cors-allow-origin', '*', '--port', ':7070', 'posix', '/gw'])
  if (r.status !== 0) throw new Error('could not start versitygw: ' + r.stderr)
  const objects = () => (fs.readdirSync(path.join(dir, 'gw', S3_BUCKET), { recursive: true }).filter((f) => fs.statSync(path.join(dir, 'gw', S3_BUCKET, f)).isFile()))
  return { url: `https://${boxIp(id)}:7070`, objects, destroy: () => docker(['rm', '-f', id], { stdio: 'ignore' }) }
}

// ─── la PC: el agente de terminal en su caja ───────────────────────────────────────────────

const ENROLL = `
import { enroll } from '${AGENT}/link.js'
const qr = JSON.parse(process.argv[2])
await enroll({ qr, dir: '/data/pc', onChallenge: ({ code }) => console.log('CODE=' + code) })
console.log('ENROLLED')
process.exit(0)
`
const ASK = `
import { connectLocal } from '${AGENT}/local.js'
const msg = JSON.parse(process.argv[2]); const type = process.argv[3]; const ms = Number(process.argv[4] || 30000)
const c = await connectLocal('/data/pc')
setTimeout(() => { console.log(JSON.stringify({ type: 'fail', code: 'timeout', message: 'no ' + type + ' in ' + ms + ' ms' })); process.exit(2) }, ms)
c.on('message', (m) => { if (m.type === type || m.type === 'fail') { console.log(JSON.stringify(m)); process.exit(0) } })
c.send(msg)
`
// Lo que hace WebRTC en el agente (werift), a su salida: el mismo rastro que en el navegador.
const RTC_TRACE = `
const w = await import('${AGENT}/node_modules/@dotrino/webrtc/lib/index.mjs')
const Real = w.RTCPeerConnection
let n = 0
globalThis.RTCPeerConnection = class extends Real {
  constructor (cfg) {
    super(cfg)
    const id = ++n
    const say = (m) => console.log('[rtc ' + id + '] ' + m)
    say('new ' + JSON.stringify((cfg?.iceServers || []).map((s) => s.urls)))
    for (const m of ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription', 'addIceCandidate']) {
      const f = this[m].bind(this)
      this[m] = async (...a) => {
        say(m + (a[0]?.type ? ' ' + a[0].type : a[0]?.candidate ? ' ' + a[0].candidate : ''))
        try { return await f(...a) } catch (e) { say(m + ' FAILED ' + e.message); throw e }
      }
    }
    let last = ''
    const t = setInterval(() => {
      const st = this.connectionState + '/' + this.iceConnectionState
      if (st !== last) { last = st; say('state ' + st) }
      if (this.connectionState === 'closed') clearInterval(t)
    }, 250)
    t.unref?.()
  }
}
`
const AGENT_ENV = { NODE_TLS_REJECT_UNAUTHORIZED: '0', SHELL: '/bin/sh', NODE_OPTIONS: '--import /data/rtc-trace.mjs' }

/** Lo que hace `dotrino-terminal send` / `inbox`: el socket local del agente. */
async function ask (msg, type, ms = 30000) {
  if (msg.type === 'own-send') log(`[smoke] own-send ${msg.text || ''} ${msg.path || ''}`)
  const r = await pc.box.run(`node /data/ask.mjs '${JSON.stringify(msg).replace(/'/g, "'\\''")}' ${type} ${ms}`)
  const line = r.stdout.trim().split('\n').pop()
  try { return JSON.parse(line) } catch { throw new Error(`ask ${type}: ${r.stdout} ${r.stderr}`) }
}

async function startAgent () {
  pc.output = []
  pc.proc = pc.box.launch(`echo $$ > /data/agent.pid; exec node ${AGENT}/bin/cli.js --dir /data/pc --shell /bin/sh`, {
    env: AGENT_ENV, onLine: (l) => { pc.output.push(l); log('[pc] ' + l) }
  })
  await waitFor(() => pc.output.some((l) => /máquina: /.test(l)), { what: () => 'the PC agent to start\n' + pc.output.join('\n'), timeoutMs: 30000 })
  await waitFor(async () => (await ask({ type: 'own-devices' }, 'own-devices', 10000)).list?.length, { what: 'the PC to see the phone', timeoutMs: 30000, every: 1000 })
}
async function stopAgent () {
  await pc.box.run('kill $(cat /data/agent.pid) 2>/dev/null; for i in $(seq 50); do kill -0 $(cat /data/agent.pid) 2>/dev/null || exit 0; sleep 0.1; done; kill -9 $(cat /data/agent.pid)')
  pc.proc = null
}

/** Corta la red de la caja de la PC para dejar solo el escalón pedido. */
async function cutTo (rung) {
  const rules = ['iptables -F OUTPUT']
  if (rung === 'turn') {
    rules.push(`iptables -A OUTPUT -p udp -d ${turn.ip} -j ACCEPT`, 'iptables -A OUTPUT -p udp --dport 53 -j ACCEPT', 'iptables -A OUTPUT -p udp -j DROP')
  } else if (rung === 'proxy') {
    rules.push('iptables -A OUTPUT -p udp --dport 53 -j ACCEPT', 'iptables -A OUTPUT -p udp -j DROP', `iptables -A OUTPUT -d ${turn.ip} -j DROP`)
  } else if (rung === 'turn-tcp') {
    // Una red que no deja salir UDP (muchas de empresa): sin UDP, y hacia el host solo los
    // servicios (proxio, Cloudflare, buzones), para que tampoco salga un WebRTC directo por TCP.
    rules.push('iptables -A OUTPUT -p udp --dport 53 -j ACCEPT', 'iptables -A OUTPUT -p udp -j DROP',
      `iptables -A OUTPUT -p tcp -d ${hostIp} -m multiport --dports ${proxy.port},${cf.port},${mailbox.port} -j ACCEPT`,
      `iptables -A OUTPUT -p tcp -d ${hostIp} -j DROP`)
  }
  const r = await pc.box.run(rules.join(' && '))
  assert.equal(r.status, 0, 'iptables: ' + r.stderr)
}

/** Los bytes de un archivo, distintos para cada semilla. */
const bytes = (n, seed) => { const b = Buffer.alloc(n); let x = seed * 2654435761 >>> 0; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24 } return b }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

async function putInPc (name, data) {
  const r = await pc.box.run(`mkdir -p /data/files && cat > /data/files/${name}`, { input: data })
  assert.equal(r.status, 0, r.stderr)
  return `/data/files/${name}`
}

// ─── el teléfono: el messenger en Chromium ──────────────────────────────────────────────────

/** Abre el messenger. El hilo de un aparato sale en la lista cuando ya tiene mensajes: `select: false` solo entra. */
async function openMessenger ({ select = true } = {}) {
  if (page) { log('[smoke] closing the messenger page'); await page.close().catch(() => {}) }
  page = await context.newPage()
  log('[smoke] new messenger page')
  page.on('pageerror', (e) => log('[messenger PAGEERROR] ' + e.message))
  page.on('console', (m) => log('[messenger] ' + m.text().slice(0, 300)))
  await page.goto(web.messenger.url + '/', { waitUntil: 'domcontentloaded' })
  const nick = page.getByTestId('nickname-input')
  const device = page.getByTestId('own-device-item').filter({ hasText: PC_LABEL })
  await Promise.race([nick.waitFor({ timeout: 60000 }), device.waitFor({ timeout: 60000 })])
  if (await nick.isVisible()) { await nick.fill('Tel'); await page.getByTestId('nickname-submit').click() }
  if (select) await selectPc()
}
async function selectPc () {
  const device = page.getByTestId('own-device-item').filter({ hasText: PC_LABEL })
  await device.waitFor({ timeout: 60000 })
  await device.click()
  await page.getByTestId('composer-input').waitFor({ timeout: 30000 })
}

const route = () => page.getByTestId('route').getAttribute('data-route')

/** Un mensaje que llegó al messenger, por su id. Si trae archivo, se baja con su botón y se compara. */
async function arrivedInMessenger (mid, { text, data, timeoutMs = 60000 } = {}) {
  const item = page.locator(`[data-testid="msg-in"][data-mid="${mid}"]`)
  await item.waitFor({ timeout: timeoutMs })
  if (text) assert.equal((await item.getByTestId('msg-text').innerText()).trim(), text)
  if (data) {
    const dl = item.getByTestId('msg-file-download')
    await waitFor(() => dl.isEnabled().catch(() => false), { what: `the download button of ${mid}`, timeoutMs })
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: timeoutMs }), dl.click()])
    const got = fs.readFileSync(await download.path())
    assert.equal(got.length, data.length, `${mid}: size`)
    assert.equal(sha(got), sha(data), `${mid}: the bytes arrive whole`)
  }
}

/** Lo que el agente dice de su conexión con el teléfono: camino y bytes por camino. */
async function pcRouteToPhone () {
  const r = await ask({ type: 'net' }, 'net', 15000)
  log('[net turn] ' + JSON.stringify((r.transports || []).map((t) => t.turn ?? null)))
  const peers = (r.transports || []).flatMap((t) => t.peers || []).filter((p) => p.pubkey === phonePub)
  log('[net→phone] ' + JSON.stringify(peers.map((p) => ({ token: p.token?.slice(0, 8), route: p.route, out: p.bytesOut, in: p.bytesIn }))))
  // Una entrada por conexión (token) y otra por pubkey (la cola): la que cuenta es la conexión
  // por la que pasó casi todo.
  return peers.filter((p) => p.token).sort((a, b) => (sum(b.bytesOut) + sum(b.bytesIn)) - (sum(a.bytesOut) + sum(a.bytesIn)))[0] || null
}
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0)

// ─── escenarios ─────────────────────────────────────────────────────────────────────────────

scenario('the PC (a terminal agent in its own box) and the browser join the same account', async () => {
  pc.box = bridgeBox('pc')
  await pc.box.run('cat > /data/enroll.mjs', { input: ENROLL })
  await pc.box.run('cat > /data/ask.mjs', { input: ASK })
  await pc.box.run('cat > /data/rtc-trace.mjs', { input: RTC_TRACE })
  const cfr = await pc.box.run(`echo '${hostIp} rtc.live.cloudflare.com' >> /etc/hosts && iptables -t nat -A OUTPUT -p tcp -d ${hostIp} --dport 443 -j DNAT --to-destination ${hostIp}:${cf.port}`)
  assert.equal(cfr.status, 0, 'cloudflare redirect: ' + cfr.stderr)
  const qr = await vault.pair({ label: PC_LABEL })
  const out = []
  const p = pc.box.launch(`node /data/enroll.mjs '${JSON.stringify(qr).replace(/'/g, "'\\''")}'`, { env: AGENT_ENV, onLine: (l) => { out.push(l); log('[pc enroll] ' + l) } })
  const code = (await waitFor(() => out.map((l) => /^CODE=(.+)$/.exec(l)).find(Boolean), { what: () => 'the enroll code\n' + out.join('\n') }))[1]
  await vault.waitPending(); vault.approve(code)
  await waitFor(() => out.includes('ENROLLED'), { what: () => 'the PC to enroll\n' + out.join('\n') })
  p.kill()

  // El navegador se empareja por la consola, como lo haría el dueño.
  const qrPhone = await vault.pair({ label: PHONE_LABEL })
  const con = await context.newPage()
  con.on('console', (m) => log('[console] ' + m.text().slice(0, 200)))
  const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  await con.goto(`${web.console.url}/vault?vault=${encodeURIComponent(web.iframeUrl)}&proxy=${encodeURIComponent(proxy.url)}#vault=${b64url(qrPhone)}`)
  const codeBox = con.locator('[data-testid="pair-code"] .digits')
  await codeBox.waitFor({ timeout: 30000 })
  const phoneCode = (await codeBox.innerText()).trim()
  await vault.waitPending(); vault.approve(phoneCode)
  await con.waitForFunction(() => !document.querySelector('[data-testid="pair-code"]'), null, { timeout: 30000 })
  await con.close()

  const acta = vault.acta()
  const ph = acta.members.find((m) => m.label === PHONE_LABEL)
  assert.ok(acta.members.find((m) => m.label === PC_LABEL), 'the PC is in the record')
  assert.ok(ph?.encPub, 'the phone is in the record, with its encryption key')
  phonePub = ph.pub
})

scenario('the messenger opens and lists the PC under your devices', async () => {
  await startAgent()
  await openMessenger({ select: false })
  // El primer mensaje de la PC abre su hilo en «Tus aparatos».
  const r = await ask({ type: 'own-send', text: 'primer saludo' }, 'own-sent', 60000)
  assert.equal(r.type, 'own-sent', JSON.stringify(r))
  try {
    await selectPc()
  } catch (e) {
    const acked = (await ask({ type: 'own-acked', id: r.id }, 'own-acked')).by?.includes(phonePub)
    await openMessenger({ select: false })
    const listed = await page.getByTestId('own-device-item').count()
    throw new Error(`the PC's first message did not open its thread · sent=${JSON.stringify(r)} · acked by the phone=${acked} · devices listed after a reload=${listed}`)
  }
  await arrivedInMessenger(r.id, { text: 'primer saludo' })
})

const RUNGS = [
  { rung: 'direct', label: 'direct WebRTC (rung 2)', routes: ['direct'], labels: ['direct'], big: 12 * MB },
  { rung: 'turn', label: 'WebRTC over the profile TURN (rung 4)', routes: ['turn'], labels: ['turn'], big: 12 * MB },
  // `failed`: WebRTC se intentó, no salió, y sigue por el proxio (proxy-client `stats()`).
  { rung: 'proxy', label: 'the proxy, and the profile mailbox past 768 KB (rung 5)', routes: ['proxy', 'failed'], labels: ['proxy'], big: 3 * MB }
].filter((r) => !ONLY.length || ONLY.includes(r.rung))

let seed = 1
for (const R of RUNGS) {
  const tag = `[${R.rung}]`
  scenario(`${tag} cut the PC network down to ${R.label}`, async () => {
    await stopAgent()
    await cutTo(R.rung)
    await startAgent()
    await openMessenger()
  })

  scenario(`${tag} PC → messenger: a text, and the route settles where it should`, async () => {
    const r = await ask({ type: 'own-send', text: `hola ${R.rung}` }, 'own-sent', 60000)
    assert.equal(r.type, 'own-sent', JSON.stringify(r))
    try {
      await arrivedInMessenger(r.id, { text: `hola ${R.rung}`, timeoutMs: 30000 })
    } catch (e) {
      // ¿Llegó y no se pinta, o no llegó? El acuse lo dice, y recargar dice si quedó guardado.
      const acked = (await ask({ type: 'own-acked', id: r.id }, 'own-acked')).by?.includes(phonePub)
      await openMessenger()
      const afterReload = await page.locator(`[data-mid="${r.id}"]`).count()
      throw new Error(`the text did not show up in the messenger · sent=${JSON.stringify(r)} · acked by the phone=${acked} · shown after a reload=${afterReload > 0}`)
    }
    // El primero pudo ir por el proxio mientras se negociaba: el camino se mira después.
    await waitFor(async () => R.routes.includes((await pcRouteToPhone())?.route), {
      what: `the PC's route to settle on ${R.routes}`, timeoutMs: 45000, every: 1000
    }).catch(async (e) => { throw new Error(e.message + ' · now: ' + JSON.stringify(await pcRouteToPhone())) })
    await waitFor(async () => R.labels.includes(await route()), { what: `the chat label to say ${R.labels}`, timeoutMs: 20000, every: 500 })
      .catch(async (e) => { throw new Error(e.message + ' · it says: ' + await route()) })
  })

  for (const [what, size] of [['100 KB', 100 * 1024], ['1 MB (past 768 KB)', MB], [`${R.big / MB} MB`, R.big]]) {
    scenario(`${tag} PC → messenger: a file of ${what} arrives whole`, async () => {
      const before = { ...mailbox.counts }
      const data = bytes(size, seed++)
      const file = await putInPc(`f-${R.rung}-${size}.bin`, data)
      const r = await ask({ type: 'own-send', text: '', path: file }, 'own-sent', 180000)
      assert.equal(r.type, 'own-sent', JSON.stringify(r))
      await arrivedInMessenger(r.id, { data, timeoutMs: 180000 })
      if (R.rung === 'proxy' && size > 768 * 1024) assert.ok(mailbox.counts.put > before.put, 'past 768 KB with no direct path it goes through the profile mailbox')
      if (R.rung !== 'proxy') assert.equal(mailbox.counts.put, before.put, 'with a WebRTC path the mailbox is not used')
    })
  }

  scenario(`${tag} PC → messenger: three files at once`, async () => {
    const files = await Promise.all([0, 1, 2].map(async (i) => {
      const data = bytes(1.5 * MB + i * 777, seed++)
      return { data, path: await putInPc(`three-${R.rung}-${i}.bin`, data) }
    }))
    const sent = await Promise.all(files.map((f) => ask({ type: 'own-send', text: '', path: f.path }, 'own-sent', 180000)))
    for (const r of sent) assert.equal(r.type, 'own-sent', JSON.stringify(r))
    for (const [i, r] of sent.entries()) await arrivedInMessenger(r.id, { data: files[i].data, timeoutMs: 180000 })
    // Y los acusa: si no, el agente los volvería a mandar.
    await waitFor(async () => {
      const acks = await Promise.all(sent.map((r) => ask({ type: 'own-acked', id: r.id }, 'own-acked')))
      return acks.every((a) => (a.by || []).includes(phonePub))
    }, { what: 'the phone to acknowledge the three', timeoutMs: 60000, every: 1000 })
  })

  scenario(`${tag} messenger → PC: a text and files land in the PC inbox, whole`, async () => {
    const t0 = Date.now()
    const text = `respuesta ${R.rung} ${t0}`
    await page.getByTestId('composer-input').fill(text)
    await page.getByTestId('send-message').click()
    const sizes = R.rung === 'proxy' ? [100 * 1024, MB] : [100 * 1024, MB, 5 * MB]
    const sent = []
    for (const size of sizes) {
      const data = bytes(size, seed++)
      const name = `up-${R.rung}-${size}.bin`
      await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: data })
      sent.push({ name, data })
      await waitFor(async () => !(await page.getByTestId('file-error').isVisible().catch(() => false)) && await page.getByTestId('attach-file').isEnabled().catch(() => true), { what: 'the messenger to finish sending ' + name, timeoutMs: 120000 })
    }
    const inbox = await waitFor(async () => {
      const r = await ask({ type: 'own-inbox', since: '', waitMs: 3000 }, 'own-inbox', 10000)
      const list = r.list || []
      return list.some((m) => m.text === text) && sent.every((s) => list.some((m) => m.file?.name === s.name)) ? list : null
    }, { what: 'the text and the files in the PC inbox', timeoutMs: 180000, every: 1500 })
    for (const s of sent) {
      const m = inbox.find((x) => x.file?.name === s.name)
      assert.equal(m.file.size, s.data.length, s.name + ': size')
      const h = await pc.box.run(`sha256sum '${m.file.path}'`)
      assert.equal(h.stdout.split(' ')[0], sha(s.data), s.name + ': the bytes arrive whole')
    }
    const mine = page.locator('[data-testid="msg-out"]').filter({ hasText: text })
    await mine.waitFor({ timeout: 10000 })
  })

  scenario(`${tag} the bytes went by the rung's path`, async () => {
    const p = await pcRouteToPhone()
    assert.ok(p, 'the PC has a connection with the phone')
    log(`${tag} route=${p.route} in=${JSON.stringify(p.bytesIn)} out=${JSON.stringify(p.bytesOut)}`)
    assert.ok(R.routes.includes(p.route), `route ${p.route}`)
    const total = sum(p.bytesOut)
    if (R.rung === 'direct') assert.ok(p.bytesOut.direct > total * 0.8, `most of it went direct: ${JSON.stringify(p.bytesOut)}`)
    if (R.rung === 'turn') assert.ok(p.bytesOut.turn > total * 0.8, `most of it went over TURN: ${JSON.stringify(p.bytesOut)}`)
    if (R.rung === 'proxy') assert.equal((p.bytesOut.direct || 0) + (p.bytesOut.turn || 0) + (p.bytesOut.webrtc || 0), 0, 'nothing went over WebRTC')
  })
}

if (!ONLY.length || ONLY.includes('offline')) {
  scenario('[offline] the PC is off: what the messenger sends waits and arrives when it comes back', async () => {
    await stopAgent()
    await cutTo('direct')
    const text = `mientras dormías ${Date.now()}`
    await page.getByTestId('composer-input').fill(text)
    await page.getByTestId('send-message').click()
    await sleep(3000)
    await startAgent()
    await waitFor(async () => ((await ask({ type: 'own-inbox', since: '', waitMs: 2000 }, 'own-inbox', 10000)).list || []).some((m) => m.text === text),
      { what: 'the queued message in the PC inbox', timeoutMs: 90000, every: 1500 })
  })

  scenario('[offline] the messenger is closed: what the PC sends waits and shows up when it opens', async () => {
    await page.close(); page = null
    await sleep(2000)
    const data = bytes(200 * 1024, seed++)
    const file = await putInPc('while-closed.bin', data)
    const r = await ask({ type: 'own-send', text: 'para cuando abras', path: file }, 'own-sent', 60000)
    assert.equal(r.type, 'own-sent', JSON.stringify(r))
    assert.ok(r.queued || r.sentTo?.length, JSON.stringify(r))
    await sleep(2000)
    await openMessenger()
    await arrivedInMessenger(r.id, { text: 'para cuando abras', data, timeoutMs: 90000 })
  })
}

// ─── cada forma de configurar el transporte del perfil, fuera de la red local ──────────────────
//
// Lo grande (>768 KB) sin camino directo sale por lo que el PERFIL tenga configurado en su cajón
// `transport`. Una por una, y con archivos de varios tipos: no solo imágenes.

const TRANSPORT_KEYS = ['TURN_PROVIDER', 'TURN_URLS', 'TURN_SECRET', 'TURN_KEY_ID', 'TURN_KEY_API_TOKEN',
  'MAILBOX_BUCKET', 'MAILBOX_ENDPOINT', 'MAILBOX_REGION', 'MAILBOX_ACCESS_KEY_ID', 'MAILBOX_SECRET_ACCESS_KEY', 'MAILBOX_TTL_HOURS',
  'TUNNEL_PROVIDER', 'NGROK_AUTHTOKEN']
/** Deja el cajón `transport` con estas variables y nada más. */
async function setTransport (vars) {
  for (const k of TRANSPORT_KEYS) {
    if (k in vars) await vault.setSecret('transport', k, vars[k], true)
    else await vault.rmSecret('transport', k)
  }
}
const s3Vars = () => ({ MAILBOX_BUCKET: S3_BUCKET, MAILBOX_ENDPOINT: s3.url, MAILBOX_ACCESS_KEY_ID: 'AKIDS3LADDER', MAILBOX_SECRET_ACCESS_KEY: 's3-ladder-secret' })

const PROFILES = [
  {
    id: 'turn-tcp', what: 'coturn over TCP (a network that blocks UDP)', cut: 'turn-tcp', route: 'turn',
    vars: () => ({ TURN_PROVIDER: 'coturn', TURN_URLS: `turn:${turn.ip}:3478?transport=tcp`, TURN_SECRET }),
    down: { name: 'grabacion.mp4', mime: 'video/mp4', size: 4 * MB }, up: { name: 'informe.pdf', mime: 'application/pdf', size: 2 * MB }
  },
  {
    id: 'turn-tls', what: 'coturn over TLS (turns:, port 5349)', cut: 'turn-tcp', route: 'turn',
    vars: () => ({ TURN_PROVIDER: 'coturn', TURN_URLS: `turns:${turn.ip}:5349?transport=tcp`, TURN_SECRET }),
    down: { name: 'copia.zip', mime: 'application/zip', size: 4 * MB }, up: { name: 'nota-de-voz.mp3', mime: 'audio/mpeg', size: 2 * MB }
  },
  {
    id: 'cloudflare', what: 'Cloudflare TURN (the API that hands out credentials)', cut: 'turn', route: 'turn',
    vars: () => ({ TURN_PROVIDER: 'cloudflare', TURN_KEY_ID: CF_KEY_ID, TURN_KEY_API_TOKEN: CF_TOKEN }),
    down: { name: 'pelicula.mkv', mime: 'video/x-matroska', size: 4 * MB }, up: { name: 'datos.json', mime: 'application/json', size: 2 * MB },
    check: () => { assert.ok(cf.calls.browser > 0, 'the browser asked Cloudflare'); assert.ok(cf.calls.agent > 0, 'the PC asked Cloudflare'); assert.equal(cf.calls.badAuth, 0, 'always with the key of the profile') }
  },
  {
    id: 's3', what: 'a mailbox in an S3 that checks the signature (versitygw)', cut: 'proxy', route: 'proxy', mailbox: 's3',
    vars: s3Vars,
    down: { name: 'presentacion.pdf', mime: 'application/pdf', size: 3 * MB }, up: { name: 'audio.ogg', mime: 'audio/ogg', size: 2 * MB }
  },
  {
    id: 'tunnel', what: "the PC's own ephemeral server behind a Cloudflare quick tunnel (needs internet)", cut: 'proxy', route: 'proxy', mailbox: 'tunnel', internet: true,
    vars: () => ({ TUNNEL_PROVIDER: 'cloudflare', ...s3Vars() }),
    down: { name: 'video-largo.webm', mime: 'video/webm', size: 3 * MB }, up: { name: 'hoja.zip', mime: 'application/zip', size: 2 * MB }
  },
  {
    id: 'none', what: 'nothing configured: past 768 KB it says so, and text still goes', cut: 'proxy', route: 'proxy', fails: true,
    vars: () => ({}),
    down: { name: 'grande.bin', mime: 'application/octet-stream', size: 2 * MB }, up: { name: 'grande.pdf', mime: 'application/pdf', size: 2 * MB }
  }
].filter((p) => (!ONLY.length || ONLY.includes(p.id) || ONLY.includes('profiles')) && !(p.internet && process.argv.includes('--no-internet')))

for (const P of PROFILES) {
  const tag = `[${P.id}]`
  scenario(`${tag} the profile transport is ${P.what}`, async () => {
    await setTransport(P.vars())
    await stopAgent()
    await cutTo(P.cut)
    await startAgent()
    await openMessenger()
    const r = await ask({ type: 'own-send', text: `hola ${P.id}` }, 'own-sent', 60000)
    assert.equal(r.type, 'own-sent', JSON.stringify(r))
    try {
      await arrivedInMessenger(r.id, { text: `hola ${P.id}`, timeoutMs: 30000 })
    } catch (e) {
      const acked = (await ask({ type: 'own-acked', id: r.id }, 'own-acked')).by?.includes(phonePub)
      const late = await page.locator(`[data-mid="${r.id}"]`).waitFor({ timeout: 90000 }).then(() => true, () => false)
      await openMessenger()
      const afterReload = await page.locator(`[data-mid="${r.id}"]`).count()
      throw new Error(`the text did not show up in 30 s · sent=${JSON.stringify(r)} · acked=${acked} · shown within 90 s more=${late} · after a reload=${afterReload > 0}`)
    }
    await waitFor(async () => (await pcRouteToPhone())?.route === P.route || (P.route === 'proxy' && (await pcRouteToPhone())?.route === 'failed'), {
      what: `the PC's route to settle on ${P.route}`, timeoutMs: 45000, every: 1000
    }).catch(async (e) => { throw new Error(e.message + ' · now: ' + JSON.stringify(await pcRouteToPhone())) })
  })

  scenario(`${tag} PC → messenger: ${P.down.name} (${P.down.size / MB} MB) ${P.fails ? 'fails saying a direct path or a profile setting is needed' : 'arrives whole'}`, async () => {
    const before = { fake: mailbox.counts.put, s3: s3.objects().length }
    const data = bytes(P.down.size, seed++)
    const file = await putInPc(P.down.name, data)
    const r = await ask({ type: 'own-send', text: '', path: file }, 'own-sent', 240000)
    if (P.fails) {
      assert.equal(r.type, 'fail', 'it does not pretend it went: ' + JSON.stringify(r))
      assert.equal(r.code, 'needs-direct-or-config', JSON.stringify(r))
      return
    }
    assert.equal(r.type, 'own-sent', JSON.stringify(r))
    await arrivedInMessenger(r.id, { data, timeoutMs: 240000 })
    if (/^(video|audio)\//.test(P.down.mime)) {
      const kind = P.down.mime.startsWith('video') ? 'msg-video' : 'msg-audio'
      assert.ok(await page.locator(`[data-mid="${r.id}"] [data-testid="${kind}"]`).count(), `${P.down.name} shows as ${kind}`)
    }
    assert.equal(mailbox.counts.put, before.fake, 'the mailbox of the main ladder is not configured here')
    if (P.mailbox === 's3') assert.ok(s3.objects().length > before.s3, 'it went through the S3 mailbox')
    if (P.mailbox === 'tunnel') {
      assert.equal(s3.objects().length, before.s3, 'the PC serves it itself: the S3 bucket is not used')
      assert.ok(pc.output.some((l) => /trycloudflare\.com/.test(l)), 'the quick tunnel came up')
    }
    if (!P.mailbox) assert.equal(s3.objects().length, before.s3, 'with a TURN path no mailbox is used')
  })

  scenario(`${tag} messenger → PC: ${P.up.name} (${P.up.size / MB} MB) ${P.fails ? 'waits for a direct path' : 'lands whole'}`, async () => {
    const before = s3.objects().length
    const data = bytes(P.up.size, seed++)
    await page.getByTestId('file-input').setInputFiles({ name: P.up.name, mimeType: P.up.mime, buffer: data })
    if (P.fails) {
      const w = page.locator('[data-testid="msg-out"]').filter({ hasText: P.up.name }).getByTestId('msg-waits')
      await w.waitFor({ timeout: 60000 })
      assert.equal(await w.getAttribute('data-waits'), 'direct')
      return
    }
    const m = await waitFor(async () => {
      const r = await ask({ type: 'own-inbox', since: '', waitMs: 3000 }, 'own-inbox', 10000)
      return (r.list || []).find((x) => x.file?.name === P.up.name) || null
    }, { what: `${P.up.name} in the PC inbox`, timeoutMs: 240000, every: 1500 })
    assert.equal(m.file.size, data.length, 'size')
    const h = await pc.box.run(`sha256sum '${m.file.path}'`)
    assert.equal(h.stdout.split(' ')[0], sha(data), 'the bytes arrive whole')
    if (P.mailbox) assert.ok(s3.objects().length > before, 'from the browser it goes through the S3 mailbox')
    else assert.equal(s3.objects().length, before, 'with a TURN path no mailbox is used')
  })

  if (!P.fails && P.route !== 'proxy') {
    scenario(`${tag} the bytes went over TURN`, async () => {
      const p = await pcRouteToPhone()
      assert.equal(p?.route, 'turn', JSON.stringify(p))
      assert.ok(p.bytesOut.turn > sum(p.bytesOut) * 0.8, JSON.stringify(p.bytesOut))
      P.check?.()
    })
  } else if (P.check) scenario(`${tag} checks`, async () => P.check())
}

// ─── arranque ───────────────────────────────────────────────────────────────────────────────

process.on('unhandledRejection', (e) => log('[unhandled] ' + (e?.stack || e)))

async function main () {
  console.log('\nSMOKE · messenger ↔ terminal, rung by rung (Docker + Playwright), all local\n')
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) { console.error('Needs Docker.'); process.exit(2) }
  if (!fs.existsSync(path.join(CONSOLE_DIST, 'index.html'))) { console.error('Missing the console build:  cd dotrino-vault/web && npm run build'); process.exit(2) }
  if (docker(['image', 'inspect', IMAGE]).status !== 0) {
    const b = spawnSync('docker', ['build', '-t', IMAGE, path.join(ROOT, 'dotrino-test/smoke/boxes/net')], { stdio: VERBOSE ? 'inherit' : 'ignore' })
    if (b.status !== 0) { console.error('could not build ' + IMAGE); process.exit(2) }
  }
  hostIp = (/inet (\d+\.\d+\.\d+\.\d+)/.exec(spawnSync('ip', ['-4', 'addr', 'show', 'docker0'], { encoding: 'utf8' }).stdout) || [])[1]
  if (!hostIp) { console.error('no docker0 address'); process.exit(2) }

  const p = await startProxy({ log })
  // Por la IP del puente: es la única dirección del host que alcanzan el navegador y la caja.
  proxy = { ...p, url: `ws://${hostIp}:${p.port}` }
  vault = await startVault({ proxyUrl: proxy.url, log })

  mailbox = await startMailbox()
  turn = bridgeBox('turn')
  // UDP y TCP en 3478, TLS en 5349 (con el mismo certificado autofirmado del buzón).
  await turn.run('cat > /data/c.pem', { input: fs.readFileSync(mailbox.cert) })
  await turn.run('cat > /data/k.pem', { input: fs.readFileSync(mailbox.key) })
  turn.proc = turn.launch(['turnserver', '-n', '--listening-port=3478', '--tls-listening-port=5349', '--use-auth-secret', `--static-auth-secret=${TURN_SECRET}`,
    '--realm=dotrino.test', '--cert=/data/c.pem', '--pkey=/data/k.pem', '--no-dtls', '--no-cli', '--fingerprint', '--log-file=stdout', ...(VERBOSE ? ['--verbose'] : [])].join(' '),
  { onLine: (l) => log('[turn] ' + l) })
  cf = await startFakeCloudflare()
  s3 = startS3()
  await vault.setSecret('transport', 'TURN_PROVIDER', 'coturn', true)
  await vault.setSecret('transport', 'TURN_URLS', `turn:${turn.ip}:3478`, true)
  await vault.setSecret('transport', 'TURN_SECRET', TURN_SECRET, true)
  await vault.setSecret('transport', 'MAILBOX_BUCKET', 'ladder', true)
  await vault.setSecret('transport', 'MAILBOX_ENDPOINT', mailbox.url, true)
  await vault.setSecret('transport', 'MAILBOX_ACCESS_KEY_ID', 'AKIDLADDER', true)
  await vault.setSecret('transport', 'MAILBOX_SECRET_ACCESS_KEY', 'ladder-secret-key', true)

  web.iframe = await serveStatic(IFRAME)
  web.iframeUrl = `${web.iframe.url}/?proxy=${encodeURIComponent(proxy.url)}`
  web.store = await serveStatic(STORE_PAGE)
  web.console = await serveStatic(CONSOLE_DIST, { spa: true })

  // El messenger del repo, apuntando a este banco de pruebas.
  const out = tmpDir('messenger-dist')
  const b = spawnSync('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: MESSENGER, encoding: 'utf8',
    env: { ...process.env, VITE_IDENTITY_URL: web.iframeUrl, VITE_STORE_URL: web.store.url + '/', VITE_WS_URL: proxy.url }
  })
  if (b.status !== 0) throw new Error('messenger build failed:\n' + b.stdout + b.stderr)
  web.messenger = await serveStatic(out, { spa: true })

  const { chromium } = await import('playwright')
  // `--ignore-certificate-errors`: el TURN por TLS (turns:) del banco lleva un certificado
  // autofirmado, y Chromium lo comprueba fuera de `ignoreHTTPSErrors` (que solo cubre las páginas).
  browser = await chromium.launch({ headless: !process.argv.includes('--headed'), args: ['--ignore-certificate-errors'] })
  context = await browser.newContext({ locale: 'es-ES', ignoreHTTPSErrors: true, acceptDownloads: true, viewport: { width: 1280, height: 900 } })
  await context.addInitScript((u) => {
    for (const id of ['profile', 'token', 'add', 'share', 'contacts', 'compose']) { try { localStorage.setItem(`messenger.tutorial:seen:${id}`, '1') } catch (_) {} }
    try { if (location.port && !localStorage.getItem('messenger_proxy_url')) localStorage.setItem('messenger_proxy_url', u) } catch (_) {}
  }, proxy.url)
  await context.route('https://rtc.live.cloudflare.com/**', async (r) => {
    const req = r.request()
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'POST' }
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cors })
    const ok = new URL(req.url()).pathname === `/v1/turn/keys/${CF_KEY_ID}/credentials/generate-ice-servers` && req.headers().authorization === `Bearer ${CF_TOKEN}`
    log(`[cloudflare] browser ${req.method()} ${req.url()} ${ok ? 'ok' : 'REJECTED'}`)
    if (!ok) { cf.calls.badAuth++; return r.fulfill({ status: 401, headers: cors }) }
    cf.calls.browser++
    return r.fulfill({ status: 201, headers: cors, contentType: 'application/json', body: JSON.stringify(await cfIceServers(req.postData())) })
  })
  // Lo que hace WebRTC en el navegador, a la consola (se ve con --verbose): sin esto, un canal
  // que no abre no deja rastro en ningún lado.
  await context.addInitScript(() => {
    const Real = globalThis.RTCPeerConnection
    if (!Real) return
    let n = 0
    globalThis.RTCPeerConnection = class extends Real {
      constructor (cfg) {
        super(cfg)
        const id = ++n
        const say = (m) => console.log(`[rtc ${id}] ${m}`)
        say('new ' + JSON.stringify((cfg?.iceServers || []).map((s) => s.urls)) + (cfg?.iceTransportPolicy ? ' policy=' + cfg.iceTransportPolicy : ''))
        this.addEventListener('icecandidate', (e) => say('local ' + (e.candidate ? e.candidate.candidate : 'end')))
        this.addEventListener('iceconnectionstatechange', () => say('ice ' + this.iceConnectionState))
        this.addEventListener('connectionstatechange', () => say('conn ' + this.connectionState))
        this.addEventListener('signalingstatechange', () => say('sig ' + this.signalingState))
        const add = this.addIceCandidate.bind(this)
        this.addIceCandidate = (c) => { say('remote ' + (c?.candidate ?? JSON.stringify(c))); return add(c).catch((e) => { say('remote FAILED ' + e.message); throw e }) }
      }
    }
  })

  const ok = await runScenarios()
  console.log(`\n  mailbox: ${mailbox.counts.put} uploads (${(mailbox.counts.putBytes / MB).toFixed(1)} MB), ${mailbox.counts.get} downloads`)
  await cleanup()
  process.exit(ok ? 0 : 1)
}

async function cleanup () {
  try { await context?.close(); await browser?.close() } catch (_) {}
  try { pc.box?.destroy() } catch (_) {}
  try { turn?.destroy() } catch (_) {}
  try { s3?.destroy() } catch (_) {}
  try { cf?.close() } catch (_) {}
  try { mailbox?.close() } catch (_) {}
  await teardown()
}

main().catch(async (e) => { console.error('\ncould not set up the scenario:', e?.stack || e); await cleanup(); process.exit(1) })
