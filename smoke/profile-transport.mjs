/**
 * smoke:profile-transport — EL TRANSPORTE DEL PERFIL, desde un navegador de verdad.
 *
 * Dueño (2026-12-06): no hay TURN público; el TURN y el buzón van en el cajón `transport` de la
 * bóveda de cada cuenta, y «a los que tienen el permiso de transporte se les hace sus sobres y
 * listo» (`dotrino-proxy-client/docs/transporte-del-perfil.md`).
 *
 * Todo en local y con Chromium: bóveda y proxio aquí, la consola y el iframe de identidad del disco.
 *
 *   1. El navegador se empareja. Sin el permiso `transport`, pedir el transporte falla con
 *      `no-transport-permission`.
 *   2. El dueño le da `transport` y guarda el cajón (públicas: pedirlas no hace sonar el teléfono).
 *   3. Desde una app (otro origen), `identity.vaultTransport('status' | 'ice' | 'mailbox')` da lo
 *      corto: qué hay, una credencial coturn y dos URLs firmadas. Las llaves no salen del iframe.
 *
 *   npm run smoke:profile-transport [-- --verbose]
 * Requiere el build de la consola:  cd dotrino-vault/web && npm run build
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { scenario, runScenarios, startProxy, startVault, teardown, serveStatic, ROOT } from './lib/harness.js'

const VERBOSE = process.argv.includes('--verbose')
const log = (m) => { if (VERBOSE) console.log(m) }
const CONSOLE_DIST = path.join(ROOT, 'dotrino-vault/web/dist')
const IFRAME = path.join(ROOT, 'dotrino-identity/vault')
const IDENTITY = path.join(ROOT, 'dotrino-identity')

let proxy = null
let vault = null
let webConsole = null
let webIframe = null
let webApp = null
let browser = null
let context = null
let page = null
let me = null

const iframeUrl = () => `${webIframe.url}/?proxy=${encodeURIComponent(proxy.url)}`
const b64url = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const q = () => `?vault=${encodeURIComponent(iframeUrl())}&proxy=${encodeURIComponent(proxy.url)}`

/** Lo que una app le pide a identity, desde otro origen (el de la app). */
async function askTransport (op) {
  const app = await context.newPage()
  app.on('console', (m) => log('[app] ' + m.text()))
  try {
    await app.goto(`${webApp.url}/src/index.js`)
    return await app.evaluate(async ({ vaultUrl, op }) => {
      const { Identity } = await import('/src/index.js')
      const id = await Identity.connect({ vaultUrl, timeoutMs: 30000, promptUnlock: false })
      try { return { ok: await id.vaultTransport(op) } } catch (e) { return { error: e.message, code: e.code } }
    }, { vaultUrl: iframeUrl(), op })
  } finally { await app.close() }
}

scenario('the browser pairs; without `transport` the drawer is refused', async () => {
  const qr = await vault.pair({ label: 'navegador' })
  page = await context.newPage()
  page.on('console', (m) => log('[browser] ' + m.text()))
  await page.goto(`${webConsole.url}/vault${q()}#vault=${b64url(qr)}`)
  const codeBox = page.locator('[data-testid="pair-code"] .digits')
  await codeBox.waitFor({ timeout: 30000 })
  const code = (await codeBox.innerText()).trim()
  await vault.waitPending()
  vault.approve(code)
  await page.waitForFunction(() => !document.querySelector('[data-testid="pair-code"]'), null, { timeout: 30000 })
  me = (await vault.members()).members.find((m) => m.label === 'navegador')
  assert.ok(me, 'the browser is in the record')

  await vault.setSecret('transport', 'TURN_PROVIDER', 'coturn', true)
  await vault.setSecret('transport', 'TURN_URLS', 'turn:t.example.com:3478', true)
  await vault.setSecret('transport', 'TURN_SECRET', 's3cret', true)
  const r = await askTransport('status')
  assert.equal(r.code, 'no-transport-permission', JSON.stringify(r))
})

scenario('with `transport`, an app gets status, a TURN credential and mailbox URLs', async () => {
  await vault.caps(me.pub, [...new Set([...(me.caps || []), 'transport'])])
  await vault.setSecret('transport', 'MAILBOX_BUCKET', 'my-box', true)
  await vault.setSecret('transport', 'MAILBOX_ACCESS_KEY_ID', 'AKIDEXAMPLE', true)
  await vault.setSecret('transport', 'MAILBOX_SECRET_ACCESS_KEY', 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', true)

  const status = await askTransport('status')
  assert.deepEqual(status.ok, { turn: true, mailbox: true }, JSON.stringify(status))

  const ice = await askTransport('ice')
  assert.ok(ice.ok, JSON.stringify(ice))
  const [srv] = ice.ok.iceServers
  assert.deepEqual(srv.urls, ['turn:t.example.com:3478'])
  assert.match(srv.username, /^\d+:[0-9a-f]{32}$/, 'expiry and the device key id: ' + srv.username)
  assert.ok(srv.credential && !JSON.stringify(ice.ok).includes('s3cret'), 'the secret itself never leaves the iframe')

  const box = await askTransport('mailbox')
  assert.ok(box.ok, JSON.stringify(box))
  assert.ok(box.ok.put.startsWith('https://s3.us-east-1.amazonaws.com/my-box/dotrino/'))
  assert.match(new URL(box.ok.get).searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(box.ok).includes('wJalrXUtnFEMI'), 'the S3 secret never leaves the iframe')
})

console.log('\nSMOKE · profile transport (Playwright), all local\n')
if (!fs.existsSync(path.join(CONSOLE_DIST, 'index.html'))) {
  console.error('Missing the console build. Build it with:  cd dotrino-vault/web && npm run build\n')
  process.exit(2)
}
try {
  const { chromium } = await import('playwright')
  proxy = await startProxy({ log })
  vault = await startVault({ proxyUrl: proxy.url, name: 'vault', log })
  webConsole = await serveStatic(CONSOLE_DIST, { spa: true })
  webIframe = await serveStatic(IFRAME)
  webApp = await serveStatic(IDENTITY)
  browser = await chromium.launch({ headless: !VERBOSE })
  context = await browser.newContext({ locale: 'es-ES' })
  const ok = await runScenarios()
  await context?.close(); await browser?.close()
  await teardown()
  process.exit(ok ? 0 : 1)
} catch (e) {
  console.error('\ncould not set up the scenario:', e?.stack || e)
  try { await context?.close(); await browser?.close() } catch (_) {}
  await teardown()
  process.exit(1)
}
