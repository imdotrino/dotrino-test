/**
 * EL MESSENGER DE ANDROID ENSEÑA EL AVISO SIEMPRE: abierto, en segundo plano, congelado y cerrado.
 *
 * Nació el 2026-12-22 («las notificaciones son el problema, se las come»): la tablet se despertaba con el
 * timbre, bajaba el mensaje y se volvía a dormir antes de ponerlo en su chat. Las pruebas de la decisión
 * están en dotrino-native (`RingWaitTest`); aquí, el timbre de verdad (FCM) contra un emulador.
 *
 * Un usuario web (messenger.dotrino.com, Chromium sin ventana) canjea el código que enseña la app, la app
 * acepta, y la web le escribe con la app en cada estado. Se mira la bandeja de Android (`dumpsys
 * notification`), no la pantalla.
 *
 *   [SMOKE_PWA=http://localhost:4173/] ANDROID_SERIAL=emulator-5580 node smoke/native-messenger-notices.mjs [--verbose]
 *
 * Exige: un emulador con Google Play, desbloqueado, con Identidad y el messenger FIRMADOS e instalados y
 * un perfil ya creado, en inglés. No instala ni borra nada; deja un contacto «Web_Notices_…».
 */
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { scenario, runScenarios, teardown } from './lib/harness.js'
import { waitFor } from './lib/wait.js'

const VERBOSE = process.argv.includes('--verbose')
const log = (m) => { if (VERBOSE) console.log(m) }
const SERIAL = process.env.ANDROID_SERIAL
const APP = 'com.dotrino.messenger'
const NICK = 'Web_Notices_' + Date.now().toString(36).slice(-4)
if (!SERIAL?.startsWith('emulator-')) throw new Error('ANDROID_SERIAL must name an emulator (emulator-…)')

let browser = null
let page = null
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sh (...args) {
  const r = spawnSync('adb', ['-s', SERIAL, 'shell', ...args], { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024 })
  return (r.stdout || '') + (r.stderr || '')
}
function screen () {
  sh('uiautomator', 'dump', '/sdcard/smoke.xml')
  return [...sh('cat', '/sdcard/smoke.xml').matchAll(/<node [^>]*?text="([^"]*)"[^>]*?content-desc="([^"]*)"[^>]*?bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)]
    .map(([, text, desc, x1, y1, x2, y2]) => ({ text, desc, x: (Number(x1) + Number(x2)) >> 1, y: (Number(y1) + Number(y2)) >> 1 }))
}
async function tap (match, what) {
  let n = null
  await waitFor(async () => { const all = screen(); n = all.find((x) => match(x, all)); return !!n }, { timeoutMs: 60_000, what })
  sh('input', 'tap', String(n.x), String(n.y))
}
const open = () => sh('am', 'start', '-n', `${APP}/.MainActivity`)
const home = () => sh('input', 'keyevent', 'KEYCODE_HOME')
/** The messenger's notices in the tray, as text. */
const tray = () => sh('dumpsys', 'notification', '--noredact').split('NotificationRecord(').filter((r) => r.includes(`pkg=${APP} `)).join('\n')

/** The tutorial bubbles of a new browser cover the inbox. */
const skipTour = () => page.getByText('Skip', { exact: true }).click({ timeout: 3_000 }).catch(() => {})

/** The app's chat on the web: the other contact is Dotrino, always there. */
const chat = () => page.getByTestId('contact-item').filter({ hasNotText: 'Dotrino' }).first()

/** The web writes; the notice has to show in the tray with its text, not the empty one. */
async function noticeOf (what, { reload = false } = {}) {
  const text = `${what} (${NICK.slice(-4)})`   // the tray may still have the notices of another run
  // A page just loaded does not know the app's connection and writes to its KEY (queue + ring), as the PC's
  // terminal does. With the connection known it writes to it, and one that just died gives no ring.
  if (reload) {
    await page.reload()
    await chat().click({ timeout: 60_000 })
  }
  const t0 = Date.now()
  await page.getByTestId('composer-input').fill(text)
  await page.getByTestId('send-message').click()
  try { await waitFor(async () => tray().includes(text), { timeoutMs: 40_000, what: `the notice «${text}»` }) } catch (e) {
    const lines = spawnSync('adb', ['-s', SERIAL, 'logcat', '-d', '-s', 'messenger:V', 'ActivityManager:D'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /ring|notice|freez|messenger: [a-z]/.test(l)).slice(-25).join('\n')
    throw new Error(`${e.message}\ntray: ${(tray().match(/android\.(title|text)=[^\n]*/g) || []).join(' ')}\n${lines}`)
  }
  console.log(`   «${text}»: ${((Date.now() - t0) / 1000).toFixed(1)} s`)
}

scenario('the web user and the app are contacts', async () => {
  browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
  page = await (await browser.newContext({ locale: 'en-US' })).newPage()
  await page.goto(process.env.SMOKE_PWA || 'https://messenger.dotrino.com/')
  const nick = page.getByTestId('nickname-input')
  await nick.waitFor({ timeout: 60_000 })
  await nick.fill(NICK)
  await page.getByTestId('nickname-submit').click()
  open()
  let code = null
  await waitFor(async () => { code = screen().find((n) => /^[A-Z0-9]{6}$/.test(n.text))?.text; return !!code }, { timeoutMs: 60_000, what: 'the code of the app' })
  log(`code ${code}`)
  await skipTour()
  await page.getByTestId('add-contact').click()
  await page.getByTestId('code-input').fill(code)
  await page.getByTestId('send-hello').click({ timeout: 60_000 })
  // Its own request: one left by another run may be on the list too.
  await tap((n, all) => {
    const row = all.find((m) => m.text.startsWith(NICK))
    return !!row && /^Accept/.test(n.desc) && Math.abs(n.y - row.y) === Math.min(...all.filter((m) => /^Accept/.test(m.desc)).map((m) => Math.abs(m.y - row.y)))
  }, 'the request in the app')
  await skipTour()
  await chat().click({ timeout: 60_000 })
})

scenario('open, on the list', async () => {
  open(); await sleep(3_000)
  await noticeOf('con la app abierta')
})
scenario('just sent to the background', async () => {
  home(); await sleep(2_000)
  await noticeOf('en segundo plano')
})
scenario('frozen by Android, with its connection already dead', async () => {
  // Long enough for the proxy to notice (30 s heartbeat) or not: both have happened to the owner.
  for (const wait of [5_000, 75_000]) {
    home(); sh('am', 'freeze', '--sticky', APP); await sleep(wait)
    sh('am', 'unfreeze', '--sticky', APP)
    sh('am', 'freeze', APP)
    await noticeOf(`congelada ${wait / 1000} s`, { reload: true })
  }
})
scenario('closed: its process is gone', async () => {
  home(); await sleep(2_000); sh('am', 'kill', APP); await sleep(2_000)
  if (sh('pidof', APP).trim()) throw new Error('the process is still there')
  await noticeOf('con la app cerrada', { reload: true })
  await sleep(8_000)
  await noticeOf('y otro enseguida')
})

runScenarios().then((ok) => { process.exitCode = ok ? 0 : 1 }).finally(async () => {
  if (browser) await browser.close().catch(() => {})
  await teardown()
})
