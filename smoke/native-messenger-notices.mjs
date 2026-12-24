/**
 * EL MESSENGER DE ANDROID ENSEÑA EL AVISO SIEMPRE, Y NINGUNO SIN DUEÑO.
 *
 * Ampliada el 24 dic 2026 («siguen llegando
 * notificaciones fantasma, que cuando se abren no tienen ningún marcador de qué son ni a qué chat o
 * perfil pertenecen»). Los escenarios del original siguen igual; se suman cuatro:
 * un acuse que timbra, un mensaje que no llega, otro perfil activo y lo ya leído en otro aparato.
 *
 * Un usuario web (messenger, Chromium sin ventana) canjea el código que enseña la app, la app acepta, y
 * la web le escribe con la app en cada estado. Se mira la bandeja de Android (`dumpsys notification`).
 *
 *   ANDROID_SERIAL=emulator-5580 node native-messenger-notices.mjs [--verbose] [--headed]
 *
 *   SMOKE_PWA=http://localhost:4173/   la web que escribe (por defecto, la publicada)
 *   SMOKE_MARKS=1                      la web y el proxio ya ponen la marca: se exige el aviso con chat
 *                                      antes de la red. Sin esto se exige que no salga NINGUNO vacío.
 *   SMOKE_OTHER_PROFILE=<id local>     otro perfil del teléfono, para el caso «otro perfil activo»
 *   SMOKE_OWN_BROWSER=<carpeta>        perfil de Chromium con el messenger YA enlazado a la misma cuenta
 *                                      del teléfono, para el caso «leído en otro aparato»
 *   DOTRINO_TEST=<carpeta>             dotrino-test (por defecto ~/dev/Dotrino/dotrino-test)
 *
 * Exige: un emulador con Google Play, desbloqueado, con Identidad y el messenger FIRMADOS e instalados y
 * un perfil ya creado, en inglés. No instala ni borra nada; deja un contacto «Web_Notices_…». Un caso al
 * que le falta su variable se dice como NO PROBADO y la corrida no termina en verde.
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.DOTRINO_IDENTITY_SOCKET = '/nonexistent'
const TEST = process.env.DOTRINO_TEST || path.join(homedir(), 'dev/Dotrino/dotrino-test')
const { chromium } = createRequire(path.join(TEST, 'package.json'))('playwright')
const { scenario, runScenarios, teardown } = await import(pathToFileURL(path.join(TEST, 'smoke/lib/harness.js')).href)
const { waitFor } = await import(pathToFileURL(path.join(TEST, 'smoke/lib/wait.js')).href)

const VERBOSE = process.argv.includes('--verbose')
const log = (m) => { if (VERBOSE) console.log(m) }
const SERIAL = process.env.ANDROID_SERIAL
const MARKS = process.env.SMOKE_MARKS === '1'
const PWA = process.env.SMOKE_PWA || 'https://messenger.dotrino.com/'
const APP = 'com.dotrino.messenger'
const NICK = 'Web_Notices_' + Date.now().toString(36).slice(-4)
if (!SERIAL?.startsWith('emulator-')) throw new Error('ANDROID_SERIAL must name an emulator (emulator-…)')

let browser = null
let page = null
let context = null
let proxyCut = false
const untested = []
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
/** With `account`, on that profile of the phone, as a tapped notice does. */
const open = (account = null) => sh('am', 'start', '-n', `${APP}/.MainActivity`, ...(account ? ['--es', 'account', account] : []))
const home = () => sh('input', 'keyevent', 'KEYCODE_HOME')
/** The messenger's notices in the tray, as text. */
const records = () => sh('dumpsys', 'notification', '--noredact').split('NotificationRecord(').filter((r) => r.includes(`pkg=${APP} `))
const tray = () => records().join('\n')
/** Each notice: whose profile (its tag), its title and its text. */
const notices = () => records().map((r) => ({
  tag: r.match(/ tag=(\S+)/)?.[1] ?? null,
  title: r.match(/android\.title=\w+ \((.*)\)/)?.[1] ?? '',
  text: r.match(/android\.text=\w+ \((.*)\)/)?.[1] ?? ''
}))
/** THE GHOST: the generic notice, with neither chat nor profile. */
const ghosts = () => notices().filter((n) => n.title === 'You have new messages' || n.tag === null || n.tag === 'null')
const said = () => notices().map((n) => `[${n.tag}] ${n.title} — ${n.text}`).join(' | ') || '(empty)'

/** For `ms`, no ghost shows, not even for a moment. */
async function noGhostFor (ms, what) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (ghosts().length) throw new Error(`a ghost notice after ${what}: ${said()}`)
    await sleep(700)
  }
}
async function closeApp () {
  home(); await sleep(2_000); sh('am', 'kill', APP); await sleep(2_000)
  if (sh('pidof', APP).trim()) throw new Error('the process is still there')
}

/** The tutorial bubbles of a new browser cover the inbox. */
const skipTour = (p = page) => p.getByText('Skip', { exact: true }).click({ timeout: 3_000 }).catch(() => {})
/** The app's chat on the web: the other contact is Dotrino, always there. */
const chat = () => page.getByTestId('contact-item').filter({ hasNotText: 'Dotrino' }).first()

/** The web writes. `reload`: a page just loaded does not know the app's connection and writes to its KEY (queue + ring). */
async function write (what, { reload = false } = {}) {
  const text = `${what} (${NICK.slice(-4)})`   // the tray may still have the notices of another run
  if (reload) {
    await page.reload()
    await chat().click({ timeout: 60_000 })
  }
  await page.getByTestId('composer-input').fill(text)
  await page.getByTestId('send-message').click()
  return text
}

/** The web writes; the notice has to show in the tray with its text, not the empty one. */
async function noticeOf (what, opts) {
  const t0 = Date.now()
  const text = await write(what, opts)
  try { await waitFor(async () => tray().includes(text), { timeoutMs: 40_000, what: `the notice «${text}»` }) } catch (e) {
    const lines = spawnSync('adb', ['-s', SERIAL, 'logcat', '-d', '-s', 'messenger:V', 'ActivityManager:D'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /ring|notice|freez|messenger: [a-z]/.test(l)).slice(-25).join('\n')
    throw new Error(`${e.message}\ntray: ${said()}\n${lines}`)
  }
  if (ghosts().length) throw new Error(`the message is announced and a ghost stays next to it: ${said()}`)
  console.log(`   «${text}»: ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  return text
}

/**
 * The app cannot reach the proxy, and Google's push still arrives: the system's HTTP proxy points
 * nowhere, which OkHttp obeys and the FCM connection does not. A new process is needed to notice.
 */
function cutProxy (cut) {
  sh('settings', 'put', 'global', 'http_proxy', cut ? '127.0.0.1:9' : ':0')
  proxyCut = cut
}
const skipped = (name, why) => { untested.push(name); console.log(`   NOT TESTED: ${why}`) }

scenario('the web user and the app are contacts', async () => {
  browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
  context = await browser.newContext({ locale: 'en-US' })
  page = await context.newPage()
  await page.goto(PWA)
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
  await closeApp()
  await noticeOf('con la app cerrada', { reload: true })
  await sleep(8_000)
  await noticeOf('y otro enseguida')
})

// ---------- the ghosts of 2026-12-24 ----------

scenario('an ack and a greeting that ring leave nothing in the tray', async () => {
  // The app writes with the web offline; closed, the web comes back, takes it from the queue and
  // acknowledges it (and greets again): none of that is for the person.
  await context.setOffline(true)
  open(); await tap((n) => n.text.startsWith(NICK), 'the chat in the app')
  await tap((n) => n.text === 'Write a message…', 'the composer')
  const text = 'ack' + NICK.slice(-4)
  sh('input', 'text', text)
  await tap((n) => n.desc === 'Send', 'the send button')
  await sleep(3_000)
  await closeApp()
  const before = notices().length
  await context.setOffline(false)
  await page.reload()
  await chat().click({ timeout: 60_000 })
  await page.getByText(text).first().waitFor({ timeout: 60_000 })
  await noGhostFor(30_000, 'an ack')
  if (notices().length > before) throw new Error(`an ack left a notice: ${said()}`)
})

scenario('a message that does not arrive: never a notice without its chat, and it comes later by itself', async () => {
  await closeApp()
  cutProxy(true)
  const text = await write('no llega', { reload: true })
  if (MARKS) {
    await waitFor(async () => notices().some((n) => n.title.startsWith(NICK) && !n.text.includes(text)), { timeoutMs: 30_000, what: 'the notice with the chat, before the message' })
    await waitFor(async () => notices().some((n) => n.title.startsWith(NICK) && n.text === 'New message. Not downloaded yet.'), { timeoutMs: 40_000, what: 'the notice saying it is missing' })
    open(); await tap((n) => n.text.startsWith(NICK), 'the chat in the app')
    await waitFor(async () => screen().some((n) => n.text.startsWith('There is a new message still to download')), { timeoutMs: 30_000, what: 'the chat saying what is missing' })
    await closeApp()
  }
  await noGhostFor(30_000, 'a message that did not arrive')
  if (!MARKS && tray().includes(text)) throw new Error('the message arrived: the cut did not work, and this proves nothing')
  cutProxy(false)
  // The retry is the system's (30 s, doubling); one already waiting is not brought forward by hand.
  await waitFor(async () => tray().includes(text), { timeoutMs: 6 * 60_000, what: 'the message, announced by the retry' })
  if (ghosts().length) throw new Error(`a ghost stays: ${said()}`)
})

scenario('another profile active: the notice says profile and chat, and tapping it opens both', async () => {
  const other = process.env.SMOKE_OTHER_PROFILE
  if (!other) return skipped('another profile', 'SMOKE_OTHER_PROFILE is not set')
  open(); await sleep(3_000); home(); await sleep(1_000)
  await noticeOf('para saber de qué perfil es')
  const mine = notices().find((n) => n.title.startsWith(NICK))?.tag
  if (!mine || mine === other) throw new Error(`which profile the contact is of is not known (${mine}); SMOKE_OTHER_PROFILE has to be the other one`)
  try {
    // In the background, running as the other one: the process changes profile and reads the message.
    open(other); await sleep(8_000); home(); await sleep(1_500)
    await noticeOf('con otro perfil detrás', { reload: true })
    // On screen as the other one: it is not taken away from the person.
    open(other); await sleep(8_000)
    const text = await write('con otro perfil a la vista', { reload: true })
    if (MARKS) await waitFor(async () => notices().some((n) => n.tag === mine && n.title.startsWith(NICK)), { timeoutMs: 30_000, what: 'the notice with profile and chat' })
    await noGhostFor(20_000, 'a ring for another profile')
    home()
    await waitFor(async () => tray().includes(text), { timeoutMs: 6 * 60_000, what: 'the message, once the other profile is put away' })
    sh('cmd', 'statusbar', 'expand-notifications'); await sleep(1_500)
    await tap((n) => n.text.includes(text), 'the notice')
    await waitFor(async () => { const all = screen(); return all.some((n) => n.text.startsWith(NICK)) && all.some((n) => n.text.includes(text)) && all.some((n) => n.desc === 'Back') }, { timeoutMs: 60_000, what: 'the chat of that profile' })
  } finally { open(mine); await sleep(3_000) }
})

scenario('already read on another device of the account: its notice goes', async () => {
  const dir = process.env.SMOKE_OWN_BROWSER
  if (!dir) return skipped('already read on another device', 'SMOKE_OWN_BROWSER is not set')
  const own = await chromium.launchPersistentContext(dir, { headless: !process.argv.includes('--headed'), locale: 'en-US' })
  try {
    const p = own.pages()[0] || await own.newPage()
    await p.goto(PWA)
    open(); await sleep(3_000); home(); await sleep(1_500)
    const text = await noticeOf('se lee en el otro aparato')
    await skipTour(p)
    await p.getByTestId('contact-item').filter({ hasText: NICK }).first().click({ timeout: 60_000 })
    await p.getByText(text).first().waitFor({ timeout: 60_000 })
    await waitFor(async () => !tray().includes(text), { timeoutMs: 30_000, what: 'the notice taken down' })
  } finally { await own.close() }
})

runScenarios().then((ok) => {
  if (untested.length) console.log(`NOT TESTED: ${untested.join(', ')}`)
  process.exitCode = ok && !untested.length ? 0 : 1
}).finally(async () => {
  if (proxyCut) cutProxy(false)   // the emulator is not left without network
  if (browser) await browser.close().catch(() => {})
  await teardown()
})
