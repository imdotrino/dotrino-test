/**
 * EL AGENTE DE WHATSAPP (dueño, 2026-12-11): un proxio, una bóveda, el agente enrolado de verdad
 * y un «teléfono» con la identidad del navegador y los amigos del messenger. La Cloud API de Meta
 * y el modelo son de mentira; el sellado, el acta y el transporte, no.
 *
 *   npm run smoke:whatsapp
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { scenario, runScenarios, startProxy, startVault, teardown, tmpDir, ROOT } from './lib/harness.js'
import { waitFor } from './lib/wait.js'

const log = (m) => { if (process.argv.includes('--verbose')) console.log(m) }
const APP = path.join(ROOT, 'dotrino-whatsapp')
const PHONE_ID = '111'
let proxy, vault, agent, bridge, client, friends, agentPub
const got = []
const sent = []

const notice = (id, body) => ({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: PHONE_ID }, contacts: [{ wa_id: '593990000001', user_id: 'EC.1', profile: { name: 'Ana' } }], messages: [{ from: '593990000001', from_user_id: 'EC.1', id, type: 'text', text: { body } }] } }] }] })

scenario('the WhatsApp agent and the phone join the same record', async () => {
  const { enroll } = await import(path.join(APP, 'node_modules/@dotrino/remote-agent/src/link.js'))
  const { startRemoteAgent } = await import(path.join(APP, 'node_modules/@dotrino/remote-agent/src/agent.js'))
  const { createBridge } = await import(path.join(APP, 'src/bridge.js'))
  const { State } = await import(path.join(APP, 'src/state.js'))
  const dir = tmpDir('whatsapp')
  await enroll({ qr: await vault.pair({ label: 'whatsapp' }), dir, label: 'whatsapp', onChallenge: ({ code }) => { vault.waitPending().then(() => vault.approve(code)) } })
  const { Identity } = await import(path.join(ROOT, 'dotrino-identity/src/node.js'))
  const id = await Identity.connect({ dir: tmpDir('wa-phone') })
  id.onVault((e) => { if (e.phase === 'challenge') vault.waitPending().then(() => vault.approve(e.code)) })
  await id.enrollDevice(await vault.pair({ label: 'Teléfono' }), { label: 'Teléfono', join: 'new' })
  agentPub = vault.acta().members.find((m) => m.label === 'whatsapp').pub

  agent = await startRemoteAgent({ label: 'whatsapp', product: 'whatsapp', version: '0.0.0', dir, proxyUrl: proxy.url, quiet: true, onOwnMessage: (m) => { bridge.fromOwner(m) } })
  bridge = createBridge({
    state: new State(dir), sendOwn: agent.sendOwn, log, assistant: async () => 'Soy el asistente',
    cloud: { send: async (who, msg) => { sent.push(msg); return 'wamid.out' + sent.length }, typing: async () => {}, download: async () => { throw new Error('no media') } }
  })

  const { WebSocketProxyClient, identitySealing } = await import(path.join(ROOT, 'dotrino-proxy-client/src/index.js'))
  const { createFriends, createRequestInbox, memoryStorage } = await import(path.join(ROOT, 'dotrino-profile/src/friends/index.js'))
  client = new WebSocketProxyClient({ url: proxy.url, autoReconnect: false, requireSealed: true, myEncPub: await id.getEncryptionPubkey(), sealing: identitySealing(id, { app: 'messenger' }) })
  await client.connect()
  await client.identifyAs({ publickey: id.me.publickey, sign: (d) => id.signData(d), cert: (await id.getVaultCert()).cert })
  friends = createFriends({ identity: id, client, nickname: () => 'Tel', inbox: createRequestInbox({ key: 'r', storage: memoryStorage() }) })
  client.on('message', (from, payload, meta) => { friends.receive(from, payload, meta).then((r) => { if (r && !r.handled) got.push({ payload, who: r.who }) }).catch((e) => log(e.message)) })
})

scenario('a WhatsApp message and the assistant answer land in that person\'s chat', async () => {
  const { readWebhook } = await import(path.join(APP, 'src/webhook.js'))
  await bridge.receive(readWebhook(notice('wamid.1', 'hola'), PHONE_ID).messages[0])
  await waitFor(() => got.filter((g) => g.payload.type === 'DM').length >= 2, { what: 'both messages on the phone', timeoutMs: 20000 })
  const [a, b] = got.filter((g) => g.payload.type === 'DM')
  assert.equal(a.who.own?.pub, agentPub, 'the messenger takes the agent as one of my devices')
  assert.equal(a.payload.text, 'hola'); assert.equal(a.payload.chat.title, 'Ana · +593990000001')
  assert.equal(b.payload.text, 'Soy el asistente'); assert.equal(b.payload.chat.id, a.payload.chat.id)
})

scenario('what the owner answers goes to WhatsApp, quoting the message', async () => {
  const a = got.find((g) => g.payload.text === 'hola').payload
  await friends.sendOwn(agentPub, { type: 'DM', mid: 'o1', text: 'Soy yo', ts: Date.now(), re: a.mid, chat: a.chat })
  await waitFor(() => sent.some((s) => s.text === 'Soy yo'), { what: 'the answer in WhatsApp', timeoutMs: 20000 })
  assert.equal(sent.find((s) => s.text === 'Soy yo').quote, 'wamid.1')
})

process.on('unhandledRejection', (e) => log('[unhandled] ' + (e?.message || e)))

proxy = await startProxy({ log })
vault = await startVault({ proxyUrl: proxy.url, log })
const ok = await runScenarios()
try { client?.close?.(); agent?.close() } catch (e) { log(e.message) }
await teardown()
process.exit(ok ? 0 : 1)
