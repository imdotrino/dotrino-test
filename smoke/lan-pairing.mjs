#!/usr/bin/env node
/**
 * EMPAREJAR EN LA RED LOCAL SIN EL PROXIO (dueño, 2026-12-09: «emparejado local no debe llegar
 * nunca al proxy, sino si cae el proxy nunca se podría ni emparejar»).
 *
 * Una bóveda y un aparato, cada uno en su caja, en una red Docker propia. El proxio apunta a una
 * dirección que no existe: nada de lo que pase puede ir por él. El aparato tiene la invitación
 * (`dotrino-vault pair`), la bóveda la abre y el humano teclea el código. Si el alta termina con
 * el certificado, se emparejó entero por la red local (proxy-client `openLocalPairing`).
 *
 *   npm run smoke:lan-pairing
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scenario, runScenarios, startVault, teardown, tmpDir } from './lib/harness.js'
import { sleep } from './lib/wait.js'

const VERBOSE = process.argv.includes('--verbose')
const log = (...a) => { if (VERBOSE) console.log(...a) }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const IMAGE = 'node:22-bookworm-slim'
const NET = `smoke-lanpair-${Date.now().toString(36)}`
// Una dirección que no contesta nunca: el proxio no existe para ninguno de los dos.
const DEAD_PROXY = 'ws://10.254.254.254:9'
const docker = (args) => spawnSync('docker', args, { encoding: 'utf8' })

const DEVICE = `
import { enrollWithVault } from '/eco/dotrino-vault/lib/src/service.js'
const t0 = Date.now()
try {
  const r = await enrollWithVault({ qr: process.argv[2], label: 'caja', approveTimeoutMs: 60000,
    onCode: ({ code }) => console.log('CODE=' + code) })
  console.log('ENROLLED=' + JSON.stringify({ iss: r.iss, hasCert: !!r.cert, ms: Date.now() - t0 }))
} catch (e) { console.log('FAILED=' + (e.code || '') + ' ' + e.message) }
process.exit(0)
`

const ids = tmpDir('machine-id')
const MACHINE_ID = path.join(ids, 'fixed')
fs.copyFileSync('/etc/machine-id', MACHINE_ID)

const boxes = []
function box (name) {
  const id = `smoke-${name}-${Date.now().toString(36)}`
  const r = docker(['run', '-d', '--rm', '--network', NET, '-v', `${ROOT}:/eco:ro`,
    '--tmpfs', '/data:exec,mode=0777', '-w', '/eco', '--name', id, IMAGE, 'sleep', 'infinity'])
  if (r.status !== 0) throw new Error(`could not create box ${name}: ${r.stderr}`)
  const b = {
    id, name, output: /** @type {string[]} */ ([]),
    write (file, text) { spawnSync('docker', ['exec', '-i', id, 'sh', '-c', `cat > ${file}`], { input: text }) },
    launch (args) {
      const p = spawn('docker', ['exec', '-e', 'HOME=/data', id, 'node', '/data/node.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let buf = ''
      const feed = (d) => { buf += String(d); let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); b.output.push(l); log(`[${name}] ${l}`) } }
      p.stdout.on('data', feed); p.stderr.on('data', feed)
    }
  }
  b.write('/data/node.mjs', DEVICE)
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
  throw new Error(`timed out waiting for ${what}\n    ${b.output.slice(-15).join('\n    ')}`)
}

scenario('with no proxy at all, a device on the same network pairs with the vault (the whole enrollment over the local network)', async () => {
  assert.equal(docker(['network', 'create', NET]).status, 0)
  const vault = await startVault({ proxyUrl: DEAD_PROXY, name: 'lanpair-vault', log, docker: { machineId: MACHINE_ID, network: NET } })
  const qr = await vault.pair({ label: 'caja' })
  assert.ok(qr, 'the vault opened the invitation without a proxy')
  const dev = box('lanpair-device')
  dev.launch([typeof qr === 'string' ? qr : JSON.stringify(qr)])
  const code = (await line(dev, /^CODE=(\w+)$/, 'the device to show its code', 45000))[1]
  vault.approve(code)
  const done = await line(dev, /^(ENROLLED|FAILED)=(.*)$/, 'the enrollment to finish', 60000)
  assert.equal(done[1], 'ENROLLED', done[2])
  const r = JSON.parse(done[2])
  assert.equal(r.iss, vault.iss, 'the certificate comes from this vault')
  assert.ok(r.hasCert)
})

await runScenarios()
for (const b of boxes) docker(['rm', '-f', b.id])
await teardown()
docker(['network', 'rm', NET])
