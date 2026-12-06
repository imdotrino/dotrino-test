/**
 * MENSAJES ENTRE LOS APARATOS DE UNA CUENTA (dueño, 2026-12-04): Claude, en una consola de la
 * PC, le manda al teléfono una vista previa (`dotrino-terminal send`), y el teléfono contesta
 * (`dotrino-terminal inbox`). Todo en local: un proxio, una bóveda, un agente de terminal de
 * verdad (su proceso) y un «teléfono» con la identidad del navegador (el mismo núcleo que
 * id.dotrino.com) y los amigos del messenger (`@dotrino/profile/friends`).
 *
 * Lo que prueba:
 *   · el agente sella con su llave (`@dotrino/identity/e2e`) un sobre que el núcleo del
 *     navegador abre, y friends lo reconoce como un aparato del acta (`who.own`), sin amistad;
 *   · el archivo llega entero, como bytes;
 *   · lo que contesta el teléfono llega a la bandeja del agente, y los acuses van y vuelven;
 *   · lo que manda alguien que no está en el acta no entra en la bandeja.
 *
 *   npm run smoke:own-messages
 *   node smoke/own-messages.mjs --verbose
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { scenario, runScenarios, startProxy, startVault, teardown, tmpDir, ROOT } from './lib/harness.js'
import { waitFor } from './lib/wait.js'

const VERBOSE = process.argv.includes('--verbose')
const log = (m) => { if (VERBOSE) console.log(m) }
const AGENT = path.join(ROOT, 'dotrino-terminal/agent')
const PC_LABEL = 'PC de casa'
const PHONE_LABEL = 'Teléfono'

let proxy = null
let vault = null
const pc = { dir: null, proc: null, pub: null }
const phone = { id: null, client: null, friends: null, got: [] }
let stranger = null

/** Una identidad del navegador (el núcleo de id.dotrino.com, en Node), conectada al proxio con el sellado del messenger. */
async function browserIdentity (dir) {
  const { Identity } = await import(path.join(ROOT, 'dotrino-identity/src/node.js'))
  return Identity.connect({ dir })
}
async function connectAsMessenger (id) {
  const { WebSocketProxyClient, identitySealing } = await import(path.join(ROOT, 'dotrino-proxy-client/src/index.js'))
  const client = new WebSocketProxyClient({
    url: proxy.url, autoReconnect: false, enableWebRTC: false, requireSealed: true,
    myEncPub: await id.getEncryptionPubkey(), sealing: identitySealing(id, { app: 'messenger' })
  })
  await client.connect()
  let cert = null
  try { cert = (await id.getVaultCert?.())?.cert || null } catch (_) {}
  await client.identifyAs({ publickey: id.me.publickey, sign: (d) => id.signData(d), cert })
  return client
}

/** El socket local del agente de la PC: lo que usa `dotrino-terminal send` / `inbox`. */
async function ask (msg, type, ms = 30000) {
  const { connectLocal } = await import(path.join(AGENT, 'local.js'))
  const c = await connectLocal(pc.dir)
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${type} in ${ms} ms`)), ms)
      c.on('message', (m) => { if (m.type === type || m.type === 'fail') { clearTimeout(timer); resolve(m) } })
      c.send(msg)
    })
  } finally { c.close() }
}

scenario('the PC (a terminal agent) and the phone (a browser identity) join the same record', async () => {
  const { enroll } = await import(path.join(AGENT, 'link.js'))
  pc.dir = tmpDir('own-pc')
  const qr = await vault.pair({ label: PC_LABEL })
  await enroll({ qr, dir: pc.dir, onChallenge: ({ code }) => { vault.waitPending().then(() => vault.approve(code)) } })
  pc.proc = spawn(process.execPath, [path.join(AGENT, 'bin/cli.js'), '--dir', pc.dir, '--shell', '/bin/sh'], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SHELL: '/bin/sh' } })
  let output = ''
  pc.proc.stdout.on('data', (d) => { output += d; log(`[pc] ${String(d).trimEnd()}`) })
  pc.proc.stderr.on('data', (d) => { output += d; log(`[pc!] ${String(d).trimEnd()}`) })
  await waitFor(() => /máquina: /.test(output), { what: `the PC agent to start\n${output}` })

  phone.id = await browserIdentity(tmpDir('own-phone'))
  phone.id.onVault((e) => { if (e.phase === 'challenge') vault.waitPending().then(() => vault.approve(e.code)) })
  await phone.id.enrollDevice(await vault.pair({ label: PHONE_LABEL }), { label: PHONE_LABEL, join: 'new' })

  const acta = vault.acta()
  log('[acta] profileId=' + acta.profileId.slice(40, 60) + ' sealedBy=' + String(acta.sealedBy).slice(40, 60))
  for (const m of acta.members) log('[acta] ' + JSON.stringify({ pub: m.pub.slice(40, 60), label: m.label, caps: m.caps, cn: m.cn, vault: !!m.vault, enc: !!m.encPub, keys: Object.keys(m) }))
  pc.pub = acta.members.find((m) => m.label === PC_LABEL)?.pub
  assert.ok(pc.pub, 'the PC is in the record')
  const ph = acta.members.find((m) => m.label === PHONE_LABEL)
  assert.ok(ph, 'the phone is in the record')
  assert.equal(ph.encPub, await phone.id.getEncryptionPubkey(), 'the record has the phone\'s encryption key')
})

scenario('the phone connects as the messenger does (sealed, friends)', async () => {
  const { createFriends, createRequestInbox, memoryStorage } = await import(path.join(ROOT, 'dotrino-profile/src/friends/index.js'))
  phone.client = await connectAsMessenger(phone.id)
  phone.friends = createFriends({
    identity: phone.id, client: phone.client, nickname: () => 'Tel',
    inbox: createRequestInbox({ key: 'r', storage: memoryStorage() })
  })
  phone.client.on('message', (from, payload, meta) => {
    phone.friends.receive(from, payload, meta).then((r) => { if (r && !r.handled) phone.got.push({ payload, who: r.who }) })
      .catch((e) => log('[phone!] ' + e.message))
  })
  const devices = await phone.friends.ownDevices()
  assert.deepEqual(devices.map((d) => d.label), [PC_LABEL], 'the phone sees the PC among its devices (not itself, not the vault)')
})

let sentId = null
const CLIP = Buffer.from('ID3' + 'x'.repeat(5000))   // un «mp3» de 5 KB
scenario('the PC sends the phone a preview with a file (dotrino-terminal send)', async () => {
  const devices = await ask({ type: 'own-devices' }, 'own-devices')
  assert.deepEqual(devices.list.map((d) => d.label), [PHONE_LABEL], 'the PC sees the phone: ' + JSON.stringify(devices))
  const file = path.join(tmpDir('own-file'), 'preview.mp3')
  fs.writeFileSync(file, CLIP)
  const r = await ask({ type: 'own-send', text: 'Vista previa', path: file }, 'own-sent')
  assert.equal(r.type, 'own-sent', JSON.stringify(r))
  assert.deepEqual(r.sentTo.map((d) => d.label), [PHONE_LABEL])
  sentId = r.id
  await waitFor(() => phone.got.some((g) => g.payload.type === 'DM' && g.payload.mid === sentId), { what: 'the DM on the phone', timeoutMs: 20000 })
  const g = phone.got.find((x) => x.payload.mid === sentId)
  assert.equal(g.who.own?.pub, pc.pub, 'friends says it is one of my devices')
  assert.equal(g.who.own?.label, PC_LABEL)
  assert.equal(g.who.contact, null, 'and not a friend')
  assert.equal(g.payload.text, 'Vista previa')
  assert.equal(g.payload.file.mime, 'audio/mpeg')
  assert.ok(g.payload.file.data instanceof Uint8Array, 'the file arrives as bytes')
  assert.deepEqual(Buffer.from(g.payload.file.data), CLIP, 'and whole')
})

// VARIOS VIDEOS A LA VEZ (dueño, 2026-12-06: el messenger de Android se atoraba cuando la terminal
// le mandaba varios). Tres por la cola del proxio (≤ 8 MB, por pubkey) y tres en vivo (> 8 MB,
// por token), los tres de cada tanda a la vez. Cada uno tiene que llegar entero, y la llave del
// teléfono se tiene que pedir UNA vez por video, no una por parte: en el teléfono esa llave
// vive en la app Identidad y cada vez es una llamada entre apps.
const video = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = ((i + seed) * 2654435761) >>> 24; return b }
for (const [what, size] of [['queued in the proxy (6 MB each)', 6 * 1024 * 1024], ['live by token (12 MB each)', 12 * 1024 * 1024]]) {
  scenario(`the PC sends the phone three videos at once, ${what}`, async () => {
    const dir = tmpDir('own-videos')
    const files = [0, 1, 2].map((i) => {
      const data = video(size + i * 1000, i + size)
      const file = path.join(dir, `video-${i}.mp4`)
      fs.writeFileSync(file, data)
      return { file, data }
    })
    const decrypt = phone.id.decrypt.bind(phone.id)
    let opens = 0
    phone.id.decrypt = (...a) => { opens++; return decrypt(...a) }
    try {
      const t0 = Date.now()
      const sent = await Promise.all(files.map((f) => ask({ type: 'own-send', text: '', path: f.file }, 'own-sent', 120000)))
      for (const r of sent) assert.equal(r.type, 'own-sent', JSON.stringify(r))
      await waitFor(() => sent.every((r) => phone.got.some((g) => g.payload.mid === r.id)), { what: 'the three videos on the phone', timeoutMs: 90000 })
      log(`[videos] ${what}: ${Date.now() - t0} ms, ${opens} key opens`)
      sent.forEach((r, i) => {
        const g = phone.got.find((x) => x.payload.mid === r.id)
        assert.equal(g.payload.file.mime, 'video/mp4')
        assert.ok(Buffer.from(g.payload.file.data).equals(files[i].data), `video ${i} arrives whole`)
      })
      assert.equal(opens, 3, 'one key open per video, not one per part')
    } finally { phone.id.decrypt = decrypt }
  })
}

scenario('the phone acknowledges it and the PC sees the receipt', async () => {
  await phone.friends.sendOwn(pc.pub, { type: 'DM_ACK', id: sentId }, { quiet: true })
  await waitFor(async () => (await ask({ type: 'own-acked', id: sentId }, 'own-acked')).by.includes(phone.id.me.publickey), { what: 'the receipt on the PC', timeoutMs: 15000 })
})

scenario('the phone answers and it lands in the PC inbox (dotrino-terminal inbox), with its receipt', async () => {
  const mid = 'reply-' + Date.now()
  await phone.friends.sendOwn(pc.pub, { type: 'DM', mid, text: 'Me gusta, sigue', ts: Date.now() })
  const r = await ask({ type: 'own-inbox', waitMs: 15000 }, 'own-inbox', 20000)
  const m = r.list.find((x) => x.id === mid)
  assert.ok(m, 'the answer is in the inbox: ' + JSON.stringify(r.list))
  assert.equal(m.text, 'Me gusta, sigue')
  assert.equal(m.device, PHONE_LABEL)
  await waitFor(() => phone.got.some((g) => g.payload.type === 'DM_ACK' && g.payload.id === mid), { what: 'the PC receipt on the phone', timeoutMs: 15000 })
})

scenario('someone outside the record cannot write into the PC inbox', async () => {
  stranger = await browserIdentity(tmpDir('own-stranger'))
  const client = await connectAsMessenger(stranger)
  const pcEnc = vault.acta().members.find((m) => m.pub === pc.pub).encPub
  const mid = 'forged-' + Date.now()
  await client.sendSealed([pc.pub], { type: 'DM', mid, text: 'soy tu teléfono', ts: Date.now() }, { peerEncPub: pcEnc })
  const r = await ask({ type: 'own-inbox', since: '', waitMs: 3000 }, 'own-inbox', 10000)
  assert.ok(!r.list.some((x) => x.id === mid), 'the stranger\'s message is not in the inbox')
  client.close?.()
})

process.on('unhandledRejection', (e) => log('[unhandled] ' + (e?.message || e)))

async function main () {
  proxy = await startProxy({ log })
  vault = await startVault({ proxyUrl: proxy.url, log })
  const ok = await runScenarios()
  try { phone.client?.close?.() } catch (_) {}
  try { pc.proc?.kill() } catch (_) {}
  await teardown()
  process.exit(ok ? 0 : 1)
}
main().catch(async (e) => { console.error(e); try { pc.proc?.kill() } catch (_) {} await teardown(); process.exit(1) })
