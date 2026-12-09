/**
 * Andamiaje del smoke E2E: levanta el ecosistema entero en la máquina donde corre.
 *
 * Nada de esto toca producción: el proxy es una instancia local en un puerto propio y el
 * vault vive en un directorio temporal que se borra al terminar. Por eso el smoke puede
 * correr en CI sin credenciales (regla de `dotrino-vault/docs/acta-de-perfil.md §5`).
 *
 * Piezas que sabe levantar:
 *   · el PROXY del ecosistema (`dotrino-proxy`), en `ws://localhost:<puerto>`
 *   · una BÓVEDA (`dotrino-vault`, el daemon) con su perfil recién creado
 *   · DISPOSITIVOS y AGENTES headless (terminal / ia / bot), que son identidades Node
 *     usando exactamente el mismo protocolo que los reales
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import * as atRest from '../../../dotrino-vault/src/atrest.js'

export const ROOT = path.resolve(new URL('../../..', import.meta.url).pathname)
export const PROXY_DIR = path.join(ROOT, 'dotrino-proxy')
export const VAULT_DIR = path.join(ROOT, 'dotrino-vault')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Un puerto libre de verdad (pedido al SO y devuelto). */
export function freePort () {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** Espera a que algo escuche en el puerto (o se rinde con un error legible). */
export async function waitPort (port, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const ok = await new Promise((resolve) => {
      const s = net.connect({ port, host: '127.0.0.1' })
      s.on('connect', () => { s.destroy(); resolve(true) })
      s.on('error', () => resolve(false))
    })
    if (ok) return true
    await sleep(150)
  }
  throw new Error(`nothing listening on port ${port} after ${timeoutMs} ms`)
}

const procs = []
const dirs = []

function track (child, name) {
  procs.push({ child, name })
  return child
}

export function tmpDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-' + prefix + '-'))
  dirs.push(d)
  return d
}

/** Levanta el proxy local. Devuelve `{ url, port }`. */
export async function startProxy ({ log = () => {} } = {}) {
  const port = await freePort()
  const child = track(spawn(process.execPath, ['server.js'], {
    cwd: PROXY_DIR,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  }), 'proxy')
  child.stdout.on('data', (b) => log('[proxy] ' + String(b).trim()))
  child.stderr.on('data', (b) => log('[proxy!] ' + String(b).trim()))
  await waitPort(port)
  return { url: `ws://localhost:${port}`, port }
}

/**
 * Levanta una bóveda (el daemon) con datos en un directorio temporal, apuntando al proxy
 * local. Devuelve helpers para hablarle por el mismo channel que usa la CLI: archivos de
 * petición + señales (así el smoke ejercita el camino real, no una API interna).
 */
export async function startVault ({ proxyUrl, name = 'vault', log = () => {}, dir: givenDir = null, docker = null } = {}) {
  const dir = givenDir || tmpDir(name)
  const lines = []
  // El proceso se guarda en una caja para poder REEMPLAZARLO: `restart()` levanta otro
  // sobre los mismos datos, que es como se prueba lo que la bóveda hace AL ARRANCAR.
  let child = null
  let container = null
  let launchedAt = 0
  const launch = () => {
    launchedAt = Date.now()
    if (docker) {
      // EN UN CONTENEDOR, con `docker = { machineId }`: el archivo que se monta como
      // `/etc/machine-id`. Es lo que hace que los datos abran en un contenedor NUEVO: sin
      // él, el material de máquina cae al hostname, que es el id del contenedor
      // (`dotrino-vault/lib/src/kek.js`, `assertSameMachine`). `docker run` reenvía las
      // señales, así que SIGUSR1/SIGUSR2 al proceso del CLI llegan a la bóveda.
      container = `smoke-${name}-${Date.now().toString(36)}`
      child = track(spawn('docker', ['run', '--rm', '--name', container, '--network', docker.network || 'host',
        '--user', `${process.getuid()}:${process.getgid()}`,
        '-v', `${ROOT}:/eco:ro`, '-v', `${dir}:/data`, '-v', `${docker.machineId}:/etc/machine-id:ro`,
        // Las dos rutas que lee la bóveda (`atrest.js`), como en un Debian con dbus: así el
        // material es el mismo que en el host y el harness puede leer su canal cifrado.
        '-v', `${docker.machineId}:/var/lib/dbus/machine-id:ro`,
        '-e', 'HOME=/data', '-e', 'DOTRINO_VAULT_DIR=/data', '-e', `PROXY_URL=${proxyUrl}`,
        '-w', '/eco/dotrino-vault', docker.image || 'node:22-bookworm-slim', 'node', 'bin/dotrino-vaultd.js'
      ], { stdio: ['ignore', 'pipe', 'pipe'] }), name)
      containers.push(container)
    } else {
      child = track(spawn(process.execPath, ['bin/dotrino-vaultd.js'], {
        cwd: VAULT_DIR,
        env: { ...process.env, DOTRINO_VAULT_DIR: dir, PROXY_URL: proxyUrl },
        stdio: ['ignore', 'pipe', 'pipe']
      }), name)
    }
    child.stdout.on('data', (b) => { lines.push(String(b)); log(`[${name}] ` + String(b).trim()) })
    child.stderr.on('data', (b) => { lines.push(String(b)); log(`[${name}!] ` + String(b).trim()) })
  }
  launch()

  const stateFile = path.join(dir, 'state.json')
  // EL CANAL LOCAL VA CIFRADO EN REPOSO (dotrino-vault `src/ipc.js`, desde 0.89): por él
  // pasan la contraseña del perfil y los valores, así que dejó de escribirse en claro. El
  // harness es un cliente más de ese channel y usa el MISMO códec — si esto se quedara
  // leyendo JSON pelado, todos los smokes se caerían sin que nada estuviera roto.
  const channel = atRest.atRestFor(dir)
  const readJson = (f) => { try { return JSON.parse(channel.decrypt(fs.readFileSync(f, 'utf8'))) } catch { return null } }
  const until = Date.now() + 20000
  let state = null
  let asked = false
  while (Date.now() < until) {
    state = readJson(stateFile)
    // Sobre un directorio que ya tenía datos (una copia restaurada), el `state.json` que hay
    // es el de la bóveda ANTERIOR: solo vale el que escribió esta, que arranca después.
    const fresh = state && Date.parse(state.startedAt || 0) >= launchedAt - 2000
    if (state?.iss && fresh) break
    // DESDE vaultd 0.198.0 UNA BÓVEDA NUEVA NACE SIN CUENTAS (la primera pantalla elige crear o
    // unirse): sin perfil no hay `iss`. Se le pide uno, como `dotrino-vault profile add`.
    if (fresh && !state.iss && !asked && child.exitCode == null) {
      asked = true
      fs.writeFileSync(path.join(dir, 'profile-request.json'), channel.encrypt(JSON.stringify({ op: 'add', name: 'smoke' })), { mode: 0o600 })
      process.kill(child.pid, 'SIGUSR2')
    }
    if (child.exitCode != null) break
    state = null
    await sleep(200)
  }
  // El daemon escribe `state.json` ANTES de abrir la clave del disco: si esa clave no abre
  // (`kek-*`), sale con código 3 justo después. Un momento de gracia para no tomarlo por vivo.
  if (state?.iss) {
    const t = Date.now() + 1500
    while (Date.now() < t && child.exitCode == null) await sleep(100)
    if (child.exitCode != null) state = null
  }
  if (!state?.iss) {
    if (container) spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
    throw Object.assign(new Error(`vault ${name} did not start:\n` + lines.join('')), { lines })
  }

  const writeReq = (file, obj) => fs.writeFileSync(path.join(dir, file), channel.encrypt(JSON.stringify(obj)), { mode: 0o600 })
  const signal = (sig) => process.kill(child.pid, sig)

  return {
    dir, pid: child.pid, iss: state.iss, state, lines,
    /**
     * Apaga la bóveda y espera a que salga, sin volver a levantarla: así su directorio queda
     * quieto y se puede COPIAR entero (la copia de la que restaura la demo).
     */
    async stop (timeoutMs = 10000) {
      try { child.kill('SIGTERM') } catch (_) {}
      const t = Date.now() + timeoutMs
      while (Date.now() < t && child.exitCode == null && child.signalCode == null) await sleep(100)
      if (container) spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
      else try { child.kill('SIGKILL') } catch (_) {}
    },
    /**
     * Apaga la bóveda y levanta otra sobre los MISMOS datos. Es lo que hace falta para
     * probar lo que solo pasa al arrancar (migraciones, por ejemplo). Espera a que el
     * candado se suelte: dos bóvedas sobre un directorio no arrancan, y con razón.
     */
    async restart (timeoutMs = 25000) {
      const old = child
      try { old.kill('SIGTERM') } catch (_) {}
      const t0 = Date.now() + 8000
      while (Date.now() < t0 && old.exitCode == null && old.signalCode == null) await sleep(100)
      try { old.kill('SIGKILL') } catch (_) {}
      await sleep(600)
      launch()
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const s = readJson(stateFile)
        if (s?.iss && s.pid === child.pid) return s
        await sleep(200)
      }
      throw new Error(`vault ${name} did not restart:\n` + lines.join(''))
    },
    /**
     * `dotrino-vault pair` → devuelve el QR. Con `service` es `pair --service <ns>`: el cert
     * sale limitado a `vault:secrets:<ns>` y en el acta entra como SERVICIO con ese CN.
     * Con `caps` es `pair --scope <permisos>` (nombres del acta: `sign`, `read`…): entran al
     * acta con ellos, igual que la CLI (`src/ctl.js`, `cmdPair`), y el cajón va en `scope`.
     */
    async pair ({ service, label, caps } = {}) {
      try { fs.rmSync(path.join(dir, 'pair.json'), { force: true }) } catch (_) {}
      const scope = caps?.length && service ? ['vault:secrets:' + service] : null
      writeReq('pair-request.json', { ...(label ? { label } : {}), ...(service ? { service } : {}), ...(scope ? { scope } : {}), ...(caps?.length ? { caps } : {}) })
      signal('SIGUSR1')
      const t = Date.now() + 8000
      while (Date.now() < t) {
        const p = readJson(path.join(dir, 'pair.json'))
        if (p?.qr) return p.qr
        if (p?.error) throw Object.assign(new Error('the vault refused the pairing: ' + p.error), { code: p.code })
        await sleep(120)
      }
      throw new Error('the vault did not publish the pairing')
    },
    /** Espera a que un dispositivo pida enrolarse y devuelve su deviceId. */
    async waitPending (timeoutMs = 15000) {
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const p = readJson(path.join(dir, 'pending-enroll.json'))
        if (p?.deviceId) return p.deviceId
        await sleep(150)
      }
      throw new Error('no device asked to enroll')
    },
    /** `dotrino-vault approve <código>`. */
    approve (code) { writeReq('approve-request.json', { code: String(code) }); signal('SIGUSR2') },
    /**
     * Una operación de PERFIL, por el mismo canal que usa la CLI (`profile-request.json`).
     * Es lo que deja poner una contraseña sin un terminal de por medio: la CLI la pide con
     * un prompt, pero lo que llega al daemon es esto.
     */
    async profileOp (op, extra = {}, timeoutMs = 15000) {
      const outFile = path.join(dir, 'profiles-list.json')
      try { fs.rmSync(outFile, { force: true }) } catch (_) {}
      writeReq('profile-request.json', { op, ...extra })
      signal('SIGUSR2')
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const d = readJson(outFile)
        if (d?.at) return d
        await sleep(120)
      }
      throw new Error(`the vault did not answer the profile operation «${op}»`)
    },

    /** `dotrino-vault reject <deviceId>`. */
    reject (deviceId) { writeReq('reject-request.json', { deviceId }); signal('SIGUSR2') },
    /** `dotrino-vault revoke <nonce>` — retira UN certificado (el aparato sigue en el acta). */
    revoke (nonce) { writeReq('revoke-request.json', { nonce }); signal('SIGUSR2') },
    /**
     * QUITA EL APARATO entero (por su llave): sale del acta y se le retiran todos sus
     * papeles. Es lo que hacen la TUI y la consola; `revoke(nonce)` retira un papel y deja
     * al miembro dentro, que es otra cosa.
     */
    removeDevice (sub) { writeReq('revoke-request.json', { sub }); signal('SIGUSR2') },
    /** `dotrino-vault members` → el acta tal y como la ve la CLI. */
    async members (timeoutMs = 8000) {
      const f = path.join(dir, 'acta.json')
      try { fs.rmSync(f, { force: true }) } catch (_) {}
      writeReq('dump-request.json', {})
      signal('SIGUSR2')
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const d = readJson(f)
        if (d?.at) return d
        await sleep(150)
      }
      throw new Error('the vault did not dump its record')
    },
    /** `dotrino-vault caps <ID> …` → cambia permisos de un miembro. */
    async caps (pub, caps) {
      writeReq('caps-request.json', { pub, caps })
      signal('SIGUSR2')
      await sleep(600)
    },
    /**
     * `dotrino-vault logins add <usuario> [nombre] [±permiso …]`: un aparato que se abre con
     * usuario y contraseña. Mismos pasos que la CLI (`src/ctl.js`, `cmdLogins`): el registro
     * OPAQUE se termina aquí con la contraseña, y las llaves del aparato nacen aquí y viajan
     * ya cerradas. Devuelve `{ address, deviceId, caps, pub }`.
     */
    /** Una orden de `dotrino-vault logins` por su canal: `list`, `close`, `remove`… */
    async logins (op, extra = {}) {
      const outFile = path.join(dir, 'logins-list.json')
      try { fs.rmSync(outFile, { force: true }) } catch (_) {}
      const id = `smoke-${op}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      writeReq('logins-request.json', { op, id, ...extra })
      signal('SIGUSR2')
      const t = Date.now() + 15000
      while (Date.now() < t) {
        const d = readJson(outFile)
        if (d?.at && (!d.req || d.req === id)) {
          if (d.ok === false) throw Object.assign(new Error(`logins ${op}: ${d.error}`), { code: d.code })
          return d
        }
        await sleep(100)
      }
      throw new Error(`the vault did not answer «logins ${op}»`)
    },
    async loginsAdd (user, password, { label = 'equipo prestado', caps = ['sign', 'read', 'store'] } = {}) {
      const ask = (op, extra) => this.logins(op, extra)
      const { client: opaque } = await import(path.join(VAULT_DIR, 'node_modules/@dotrino/opaque/src/index.js'))
      const { makeDeviceKey, makeDeviceEncKey } = await import(path.join(VAULT_DIR, 'node_modules/@dotrino/identity/vault/capabilities.js'))
      const { sealDeviceKeys, loginAddress } = await import(path.join(VAULT_DIR, 'lib/src/passwordLogins.js'))
      const start = opaque.registrationStart({ password })
      const begun = await ask('register-begin', { user, request: start.request })
      const fin = opaque.registrationFinish({ state: start.state, response: begun.response, password })
      const device = await makeDeviceKey({ label })
      const enc = await makeDeviceEncKey()
      const blob = await sealDeviceKeys(fin.exportKey, { sign: device.privateJwk, enc: enc.privateJwk })
      const r = await ask('register-finish', { user, upload: fin.upload, pub: device.publickey, encPub: enc.publickey, label, blob, caps })
      return { address: loginAddress(user, r.fingerprint), deviceId: r.deviceId, caps: r.caps, pub: device.publickey }
    },
    /** `dotrino-vault secret set <ns> <CLAVE> <valor> [--public]`. */
    async setSecret (ns, key, value, isPublic) {
      writeReq('secret-request.json', { op: 'set', ns, key, value, ...(isPublic === undefined ? {} : { public: isPublic }) })
      signal('SIGUSR2')
      await sleep(600)
    },
    /** `dotrino-vault secret rm <ns> <CLAVE>`. */
    async rmSecret (ns, key) {
      writeReq('secret-request.json', { op: 'rm', ns, key })
      signal('SIGUSR2')
      await sleep(600)
    },
    /**
     * ¿ESTE APARATO SE LLEVA LAS CLAVES PRIVADAS SOLO? Es el permiso `unattended` del acta.
     *
     * Está AL REVÉS de lo que había antes, y por eso no es un simple renombre: hasta 0.79.0
     * era una marca local de «este pide permiso», así que un aparato nuevo nacía pudiendo
     * llevárselas y nadie elegía eso. Ahora, SIN el permiso se pide aprobación —que es lo
     * que hay que hacer cuando no se sabe— y llevárselas solo se concede a propósito.
     *
     * El `op: 'approval'` del daemon ya no existe; esto va por `caps`, como cualquier otro
     * permiso, y por eso lo respeta cualquier bóveda de la cuenta.
     */
    async unattended (pub, on = true) {
      const acta = await this.members()
      const m = (acta.members || []).find((x) => x.pub === pub)
      const caps = new Set(m?.caps || [])
      if (on) caps.add('unattended'); else caps.delete('unattended')
      await this.caps(pub, [...caps])
    },
    /**
     * Las operaciones de PERFIL del daemon: `password-set`, `lock`, `unlock`…
     *
     * Mismo camino que usa la CLI (`profile-request.json` + SIGUSR2), así que lo que se
     * prueba es el del usuario y no un atajo. Hace falta para probar la bóveda CERRADA, que
     * es su estado normal: el candado es justamente para vivir cerrada.
     */
    async profile (op, extra = {}, timeoutMs = 12000) {
      // `profiles-list.json`, no `profiles.json`: el segundo es el REGISTRO de perfiles
      // (cifrado en reposo) y el primero es donde el daemon deja su respuesta.
      const f = path.join(dir, 'profiles-list.json')
      const before = readJson(f)?.at || 0
      writeReq('profile-request.json', { op, ...extra })
      signal('SIGUSR2')
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const d = readJson(f)
        if (d?.at && d.at !== before) return d
        await sleep(120)
      }
      throw new Error(`the daemon did not answer «${op}»`)
    },
    /** `dotrino-vault devices` → volcado de delegaciones. */
    async devices (timeoutMs = 8000) {
      try { fs.rmSync(path.join(dir, 'devices.json'), { force: true }) } catch (_) {}
      writeReq('dump-request.json', {})
      signal('SIGUSR2')
      const t = Date.now() + timeoutMs
      while (Date.now() < t) {
        const d = readJson(path.join(dir, 'devices.json'))
        if (d?.at) return d
        await sleep(150)
      }
      throw new Error('the vault did not dump its devices')
    },
    /**
     * El acta que la bóveda guarda en su disco. El archivo va CIFRADO EN REPOSO y ligado a
     * esta máquina, así que se descifra con el mismo módulo del vault — que es exactamente
     * lo que puede hacer quien esté sentado en esta máquina, y nadie más.
     */
    acta () {
      const pdir = path.join(dir, 'p', fs.readdirSync(path.join(dir, 'p'))[0])
      const raw = fs.readFileSync(path.join(pdir, 'identity.json'), 'utf8')
      const id = JSON.parse(atRest.isEncrypted(raw) ? atRest.decryptText(raw, atRest.machineKey(pdir)) : raw)
      const key = Object.keys(id || {}).find((k) => k.endsWith('.acta'))
      return key ? JSON.parse(id[key]) : null
    },
    /**
     * EL CAJÓN DE SECRETOS TAL CUAL ESTÁ EN EL DISCO, sin pasar por la bóveda.
     *
     * Es la única forma de comprobar que un dato privado **no está en claro**: preguntarle
     * a la bóveda te devuelve lo que ella decide enseñar, y aquí lo que hace falta ver es
     * lo que quedaría si alguien se llevara el disco. Va cifrado en reposo y atado a esta
     * máquina, así que se abre con el mismo módulo del vault — que es exactamente lo que
     * puede hacer quien esté sentado aquí, y nadie más.
     */
    secrets () {
      const pdir = path.join(dir, 'p', fs.readdirSync(path.join(dir, 'p'))[0])
      const f = path.join(pdir, 'secrets.json')
      if (!fs.existsSync(f)) return null
      const raw = fs.readFileSync(f, 'utf8')
      return JSON.parse(atRest.isEncrypted(raw) ? atRest.decryptText(raw, atRest.machineKey(pdir)) : raw)
    },
    /** Los hilos del almacén de la bóveda (`threads.json`, cifrado en reposo), ya abiertos. */
    threads () {
      const pdir = path.join(dir, 'p', fs.readdirSync(path.join(dir, 'p'))[0])
      const f = path.join(pdir, 'threads.json')
      if (!fs.existsSync(f)) return null
      const raw = fs.readFileSync(f, 'utf8')
      return JSON.parse(atRest.isEncrypted(raw) ? atRest.decryptText(raw, atRest.machineKey(pdir)) : raw)
    },
    /** El archivo del cajón EN CRUDO (cifrado). Para buscar si un valor se coló tal cual. */
    rawSecrets () {
      const pdir = path.join(dir, 'p', fs.readdirSync(path.join(dir, 'p'))[0])
      const f = path.join(pdir, 'secrets.json')
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
    },
    log: () => lines.join('')
  }
}

/**
 * Servidor estático mínimo, para servir en local la consola y el iframe de identidad y
 * poder probarlos con un navegador de verdad sin salir de la máquina. Sin dependencias:
 * son cuatro tipos de archivo y una regla de respaldo para las rutas de la SPA.
 */
export async function serveStatic (root, { spa = false } = {}) {
  const http = await import('node:http')
  const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json'
  }
  const port = await freePort()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    let f = path.join(root, decodeURIComponent(url.pathname))
    if (!f.startsWith(root)) { res.writeHead(403).end(); return }
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html')
    if (!fs.existsSync(f) && spa) f = path.join(root, 'index.html')
    if (!fs.existsSync(f)) { res.writeHead(404).end('not found'); return }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' })
    fs.createReadStream(f).pipe(res)
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  servers.push(server)
  return { url: `http://127.0.0.1:${port}`, port, server }
}

const servers = []
const containers = []

/** Mata todo lo levantado y borra los directorios temporales. */
export async function teardown () {
  for (const { child } of procs) { try { child.kill('SIGTERM') } catch (_) {} }
  await sleep(400)
  for (const { child } of procs) { try { child.kill('SIGKILL') } catch (_) {} }
  procs.length = 0
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch (_) {} }
  dirs.length = 0
  for (const s of servers.splice(0)) { try { s.close() } catch (_) {} }
  for (const c of containers.splice(0)) spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' })
}

// ----- runner mínimo (sin dependencias: esto tiene que correr en cualquier lado) -----

const cases = []
export const scenario = (name, fn) => cases.push({ name, fn })

export async function runScenarios () {
  let ok = 0; const failures = []
  for (const c of cases) {
    const t0 = Date.now()
    try {
      await c.fn()
      ok++
      console.log(`  ✔ ${c.name} (${Date.now() - t0} ms)`)
    } catch (e) {
      failures.push({ name: c.name, error: e })
      console.log(`  ✖ ${c.name}\n      ${e?.message || e}`)
    }
  }
  console.log(`\n  ${ok}/${cases.length} scenarios`)
  if (failures.length) {
    console.log('\nDetails:')
    for (const f of failures) console.log(`\n[${f.name}]\n`, f.error?.stack || f.error)
  }
  return failures.length === 0
}
