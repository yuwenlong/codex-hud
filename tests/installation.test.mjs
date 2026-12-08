import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const legacyStatusLine = [
  'model-with-reasoning', 'project-name', 'git-branch', 'context-used',
  'five-hour-limit', 'weekly-limit', 'task-progress',
]

const releasedStatusLine = [
  'model-with-reasoning', 'project-name', 'git-branch', 'codex-version', 'context-used',
  'five-hour-limit', 'weekly-limit', 'total-input-tokens', 'total-output-tokens',
  'estimated-thread-cost', 'task-progress',
]

const display = {
  status_line: [
    'thread-id', 'model-with-reasoning', 'context-used', 'task-progress', 'five-hour-limit',
    'weekly-limit', 'codex-version', 'project-name', 'git-branch', 'total-input-tokens',
    'total-output-tokens', 'estimated-thread-cost',
  ],
  terminal_title: ['thread-id'],
  alternate_screen: 'always',
}

const backupName = 'codex-hud-statusline.json'
const versionConflict = () => Object.assign(new Error('Configuration was modified since last read. Fetch latest version and retry.'), { code: -32600 })

async function fixture(t, statusLine = null) {
  const home = await mkdtemp(join(tmpdir(), 'codex-hud config with spaces '))
  t.after(() => rm(home, { force: true, recursive: true }))
  const config = { tui: { theme: 'default' } }
  if (statusLine !== null) config.tui.status_line = statusLine
  const writes = []
  const project = {}
  let version = 0
  const client = {
    async request(method, params) {
      const file = join(home, 'config.toml')
      if (method === 'config/read') {
        assert.equal(params.includeLayers, true)
        return {
          config: { tui: { alternate_screen: 'auto', ...structuredClone(config.tui), ...(params.cwd && project) } },
          layers: [{ name: { type: 'user', file }, version: String(version), config: structuredClone(config) }],
        }
      }
      writes.push({ method, params })
      assert.equal(method, 'config/batchWrite')
      assert.equal(params.filePath, file)
      if (params.expectedVersion !== String(version)) throw versionConflict()
      const { edits } = params
      for (const edit of edits) {
        assert.ok(Object.keys(display).some(key => edit.keyPath === `tui.${key}`))
        assert.equal(edit.mergeStrategy, 'replace')
      }
      version += 1
      for (const { keyPath, value } of edits) {
        const key = keyPath.slice('tui.'.length)
        if (value === null) delete config.tui[key]
        else config.tui[key] = structuredClone(value)
      }
      return { status: 'ok', filePath: file, version: String(version) }
    },
  }
  return { client, home, config, project, writes, edit: values => {
    Object.assign(config.tui, values)
    version += 1
  } }
}

async function legacyBackup(home, original, { pending } = {}) {
  const path = join(home, backupName)
  const raw = JSON.stringify({ version: 1, original, applied: legacyStatusLine, pending }, null, 2) + '\n'
  await writeFile(path, raw)
  return { path, raw }
}

function loseWriteResponse(client, { beforeWrite = false, disconnect = false } = {}) {
  const request = client.request
  let disconnected = false
  client.request = async (method, params) => {
    if (disconnected) throw new Error('connection lost')
    if (method === 'config/read') return request(method, params)
    if (!beforeWrite) await request(method, params)
    disconnected = disconnect
    throw new Error('write response lost')
  }
  return () => { client.request = request }
}

test('installs the three display settings used by shared-daemon HUD sessions', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, writes } = await fixture(t, [])
  config.tui.terminal_title = []
  config.tui.alternate_screen = 'never'
  const original = structuredClone(config.tui)

  assert.equal((await install(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  assert.deepEqual(writes, [{
    method: 'config/batchWrite',
    params: {
      filePath: join(home, 'config.toml'), expectedVersion: '0',
      edits: Object.entries(display).map(([key, value]) => ({ keyPath: `tui.${key}`, value, mergeStrategy: 'replace' })),
    },
  }])
  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, original)
  assert.equal(writes.length, 2)
  assert.equal(writes[1].method, 'config/batchWrite')
  assert.equal(writes[1].params.expectedVersion, '1')
})

test('upgrades an owned 0.2.8 preset and restores the settings that predate it', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, releasedStatusLine)
  await writeFile(join(home, backupName), JSON.stringify({
    version: 1, original: ['model'], applied: releasedStatusLine,
  }))

  assert.equal((await install(client, home, { upgrade: true })).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  await uninstall(client, home)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

for (const [state, version, current, previous] of [
  ['its first write', 1, [], undefined],
  ['a legacy migration', 2, legacyStatusLine, legacyStatusLine],
  ['a legacy write already applied', 2, releasedStatusLine, legacyStatusLine],
]) {
  test(`upgrades a pending 0.2.8 installation from ${state}`, async t => {
    const { install, uninstall } = await import('../lib/installation.mjs')
    const { client, home, config } = await fixture(t, current)
    await writeFile(join(home, backupName), JSON.stringify({
      version, original: [], applied: releasedStatusLine, pending: true, previous,
    }))

    assert.equal((await install(client, home, { upgrade: true })).changed, true)
    assert.deepEqual(config.tui, { theme: 'default', ...display })
    await uninstall(client, home)
    assert.deepEqual(config.tui, { theme: 'default', status_line: [] })
  })
}

test('leaves an unowned 0.2.8 preset and its display settings alone', async t => {
  const { install } = await import('../lib/installation.mjs')
  const { client, home, config, writes } = await fixture(t, releasedStatusLine)
  config.tui.terminal_title = ['model']
  config.tui.alternate_screen = 'never'
  const original = structuredClone(config.tui)

  assert.equal((await install(client, home, { upgrade: true })).changed, false)
  assert.deepEqual(config.tui, original)
  assert.deepEqual(writes, [])
  await assert.rejects(readFile(join(home, backupName)), { code: 'ENOENT' })
})

test('a first install preserves a manually set 0.2.8 preset as the original footer', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, releasedStatusLine)

  assert.equal((await install(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  await uninstall(client, home)
  assert.deepEqual(config.tui, { theme: 'default', status_line: releasedStatusLine })
})

test('restores the original footer after repeated installs', async t => {
  const { STATUS_LINE, doctor, install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, ['model', 'context-remaining'])
  assert.equal((await doctor(client, home)).installed, false)
  assert.equal((await install(client, home)).changed, true)
  assert.deepEqual(config.tui.status_line, STATUS_LINE)
  for (const field of ['five-hour-limit', 'codex-version', 'total-input-tokens', 'total-output-tokens', 'estimated-thread-cost']) {
    assert.ok(config.tui.status_line.includes(field), `missing default field ${field}`)
  }
  assert.equal((await doctor(client, home)).installed, true)
  assert.equal((await install(client, home)).changed, false)
  config.tui.theme = 'custom'
  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'custom', status_line: ['model', 'context-remaining'] })
  assert.equal((await doctor(client, home)).installed, false)
})

test('removes a footer key that was absent before installation', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t)
  await install(client, home)
  await uninstall(client, home)
  assert.deepEqual(config.tui, { theme: 'default' })
})

test('preserves a complete manual display setup and its later changes', async t => {
  const { doctor, install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit, writes } = await fixture(t)
  edit(display)
  assert.equal((await install(client, home)).changed, false)
  assert.equal((await doctor(client, home)).installed, true)
  edit({ terminal_title: ['model-with-reasoning'] })
  assert.equal((await install(client, home)).changed, false)
  assert.equal((await uninstall(client, home)).changed, false)
  assert.deepEqual(config.tui, { theme: 'default', ...display, terminal_title: ['model-with-reasoning'] })
  assert.deepEqual(writes, [])
})

test('installs a missing display option without claiming matching manual values', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, display.status_line)
  config.tui.terminal_title = ['thread-id']
  const original = structuredClone(config.tui)

  assert.equal((await install(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  await uninstall(client, home)
  assert.deepEqual(config.tui, original)
})

test('removes an unowned setup record during runtime uninstall without starting Codex', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit } = await fixture(t)
  edit(display)
  await install(client, home)
  client.request = async () => { throw new Error('Codex unavailable') }

  assert.equal((await uninstall(client, home, { publish() {} })).changed, false)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  await assert.rejects(readFile(join(home, backupName)), { code: 'ENOENT' })
})

test('uninstall only restores options that still match after later edits', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit } = await fixture(t, ['model'])
  await install(client, home)
  const custom = { status_line: ['reasoning', 'project-name'], terminal_title: [] }
  edit(custom)
  assert.equal((await install(client, home)).changed, false)
  assert.deepEqual(config.tui, { theme: 'default', ...custom, alternate_screen: 'always' })
  const { changed, preserved } = await uninstall(client, home)
  assert.equal(changed, true)
  assert.equal(preserved, true)
  assert.deepEqual(config.tui, { theme: 'default', ...custom })
})

test('a manual upgrade from the old preset retains an originally absent status line', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, legacyStatusLine)
  await legacyBackup(home, null)

  assert.equal((await install(client, home)).changed, true)
  assert.ok(config.tui.status_line.includes('codex-version'))
  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default' })
})

test('an old backup does not grant ownership over a subsequently edited footer', async t => {
  const { install } = await import('../lib/installation.mjs')
  const custom = ['reasoning', 'project-name']
  const { client, home, config } = await fixture(t, custom)
  config.tui.terminal_title = ['model']
  config.tui.alternate_screen = 'never'
  const original = structuredClone(config.tui)
  const { path, raw } = await legacyBackup(home, ['model'])

  assert.equal((await install(client, home, { upgrade: true })).changed, false)
  assert.deepEqual(config.tui, original)
  assert.equal(await readFile(path, 'utf8'), raw)
})

test('fills in compatible display settings while keeping a user-edited footer in an old installation', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, display.status_line)
  await legacyBackup(home, ['model'])

  assert.equal((await install(client, home, { upgrade: true })).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  await uninstall(client, home)
  assert.deepEqual(config.tui, { theme: 'default', status_line: display.status_line })
})

test('uninstalls an older backup whose applied list is not a known release preset', async t => {
  const { uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, ['project-name'])
  await writeFile(join(home, backupName), JSON.stringify({
    version: 1, original: ['model'], applied: ['project-name'],
  }))

  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

test('doctor reports the effective display settings and project overrides', async t => {
  const { doctor, install } = await import('../lib/installation.mjs')
  const { client, home, project } = await fixture(t)
  assert.equal((await doctor(client, home)).overridden, false)

  await install(client, home)
  project.terminal_title = []
  project.alternate_screen = 'never'
  const result = await doctor(client, home)
  assert.deepEqual(result.statusLine, display.status_line)
  assert.deepEqual(result.terminalTitle, [])
  assert.equal(result.alternateScreen, 'never')
  assert.equal(result.installed, false)
  assert.equal(result.overridden, true)

  await writeFile(join(home, backupName), '{}')
  await assert.rejects(doctor(client, home), /backup is invalid/u)
})

test('a failed runtime publication leaves the old backup untouched', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, legacyStatusLine)
  const { path, raw } = await legacyBackup(home, ['model'])

  await assert.rejects(install(client, home, { upgrade: true, publish() { throw new Error('publication failed') } }), /publication failed/u)
  assert.deepEqual(config.tui.status_line, legacyStatusLine)
  assert.equal(await readFile(path, 'utf8'), raw)
  await uninstall(client, home)
  assert.deepEqual(config.tui.status_line, ['model'])
})

test('upgrading a pending old install preserves its earliest backup', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, ['model'])
  await legacyBackup(home, ['model'], { pending: true })

  assert.equal((await install(client, home, { upgrade: true, publish() {} })).changed, true)
  assert.ok(config.tui.status_line.includes('codex-version'))
  await uninstall(client, home)
  assert.deepEqual(config.tui.status_line, ['model'])
})

test('uninstall retains the original footer after an upgrade write times out after applying', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, legacyStatusLine)
  await legacyBackup(home, ['model'])
  const reconnect = loseWriteResponse(client)
  assert.equal((await install(client, home, { upgrade: true, publish() {} })).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  reconnect()
  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

test('retains the original footer if the first write times out after applying', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, ['model'])
  const reconnect = loseWriteResponse(client)
  assert.equal((await install(client, home)).changed, true)
  reconnect()
  await uninstall(client, home)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

test('does not reapply a display option reset to its original value after a lost write response', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit, writes } = await fixture(t, ['model'])
  edit({ terminal_title: [], alternate_screen: 'never' })
  const reconnect = loseWriteResponse(client)

  assert.equal((await install(client, home)).changed, true)
  edit({ status_line: ['model'], terminal_title: [], alternate_screen: 'never' })
  reconnect()
  assert.equal((await install(client, home)).changed, false)
  assert.equal(writes.length, 1)
  const reset = { theme: 'default', status_line: ['model'], terminal_title: [], alternate_screen: 'never' }
  assert.deepEqual(config.tui, reset)
  assert.equal((await uninstall(client, home)).changed, false)
  assert.deepEqual(config.tui, reset)
})

for (const onlyTitle of [false, true]) {
  test(`does not claim a manually matched title introduced after a dropped ${onlyTitle ? 'single-edit' : 'multi-edit'} batch`, async t => {
    const { install, uninstall } = await import('../lib/installation.mjs')
    const { client, home, config, edit, writes } = await fixture(t, ['model'])
    if (onlyTitle) edit({ status_line: display.status_line, alternate_screen: 'always' })
    const reconnect = loseWriteResponse(client, { beforeWrite: true, disconnect: true })
    await assert.rejects(install(client, home), /write response lost/u)
    reconnect()
    edit({ terminal_title: ['thread-id'] })
    const manual = structuredClone(config.tui)
    const path = join(home, backupName)
    const saved = await readFile(path)
    let published = false
    const publish = () => { published = true }

    await assert.rejects(install(client, home, { publish }), /confirm the interrupted.*rename the backup.*uninstall/u)
    await assert.rejects(uninstall(client, home, { publish }), /confirm the interrupted.*rename the backup.*uninstall/u)
    assert.equal(published, false)
    assert.deepEqual(writes, [])
    assert.deepEqual(await readFile(path), saved)
    assert.deepEqual(config.tui, manual)

    const retained = path + '.retained'
    await rename(path, retained)
    assert.equal((await uninstall(client, home)).changed, false)
    assert.deepEqual(config.tui, manual)
    assert.deepEqual(await readFile(retained), saved)
  })
}

test('does not reapply an unverifiable batch when the user reset every previously written value', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, writes } = await fixture(t, ['model'])
  const original = structuredClone(config.tui)
  const reconnect = loseWriteResponse(client, { disconnect: true })

  await assert.rejects(install(client, home), /write response lost/u)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  config.tui = original
  reconnect()
  const path = join(home, backupName)
  const saved = await readFile(path)
  await assert.rejects(install(client, home), /confirm the interrupted/u)
  await assert.rejects(uninstall(client, home), /confirm the interrupted/u)
  assert.equal(writes.length, 1)
  assert.deepEqual(await readFile(path), saved)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

test('confirms successful restoration after an uninstall response is lost', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit, writes } = await fixture(t, ['model'])
  await install(client, home)
  const reconnect = loseWriteResponse(client)

  assert.equal((await uninstall(client, home)).changed, true)
  reconnect()
  edit({ terminal_title: ['thread-id'] })
  assert.equal((await uninstall(client, home)).changed, false)
  assert.equal(writes.length, 2)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'], terminal_title: ['thread-id'] })
})

test('keeps the uninstall transaction and current user values when restoration cannot be confirmed', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit, writes } = await fixture(t, ['model'])
  await install(client, home)
  const reconnect = loseWriteResponse(client, { disconnect: true })
  let expectedBackupId
  await assert.rejects(uninstall(client, home, {
    trackBackup: true,
    publish(id) { expectedBackupId = id },
  }), /confirm the interrupted/u)
  reconnect()
  edit({ terminal_title: ['thread-id'] })
  const manual = structuredClone(config.tui)
  const path = join(home, backupName)
  const saved = await readFile(path)
  assert.equal(JSON.parse(saved).uninstallId, expectedBackupId)

  await assert.rejects(uninstall(client, home, { expectedBackupId }), /confirm the interrupted/u)
  await assert.rejects(uninstall(client, home), /confirm the interrupted/u)
  await assert.rejects(install(client, home), /confirm the interrupted/u)
  assert.equal(writes.length, 2)
  assert.deepEqual(config.tui, manual)
  assert.deepEqual(await readFile(path), saved)
})

test('a completed uninstall receipt can be cleaned up without an app-server', async t => {
  const { uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit } = await fixture(t, ['model'])
  edit({ terminal_title: ['thread-id'] })
  const path = join(home, backupName)
  await writeFile(path, JSON.stringify({ version: 3, entries: {}, restored: true }))
  client.request = async () => { throw new Error('Codex unavailable') }

  assert.equal((await uninstall(client, home)).changed, false)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'], terminal_title: ['thread-id'] })
  await assert.rejects(readFile(path), { code: 'ENOENT' })
})

test('a failed reinstall publication keeps its completed uninstall receipt and the current configuration', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, writes } = await fixture(t, ['model'])
  const path = join(home, backupName)
  const oldId = '3b6de539-f583-4702-a2af-a784a2069ef3'
  const receipt = JSON.stringify({ version: 3, entries: {}, restored: true, uninstallId: oldId }, null, 2)
  await writeFile(path, receipt)

  await assert.rejects(install(client, home, { upgrade: true, publish() { throw new Error('publication failed') } }), /publication failed/u)
  assert.equal(await readFile(path, 'utf8'), receipt)
  assert.deepEqual(writes, [])
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })

  assert.equal((await install(client, home, { upgrade: true })).changed, true)
  assert.equal((await uninstall(client, home, { expectedBackupId: oldId })).changed, false)
  assert.deepEqual(config.tui, { theme: 'default', ...display })
  assert.equal((await uninstall(client, home)).changed, true)
  assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'] })
})

test('retries with the fresh user layer version and leaves manual changes to a conflicted batch', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config, edit, writes } = await fixture(t, ['model'])

  await assert.rejects(install(client, home, { publish() {
    edit({ terminal_title: ['thread-id'], alternate_screen: 'never' })
  } }), /modified since last read/u)
  assert.deepEqual(config.tui, {
    theme: 'default', status_line: ['model'], terminal_title: ['thread-id'], alternate_screen: 'never',
  })
  assert.equal((await install(client, home)).changed, true)
  assert.deepEqual(writes.map(({ params }) => params.expectedVersion), ['0', '1'])
  assert.deepEqual(config.tui, { theme: 'default', ...display, alternate_screen: 'never' })
  await uninstall(client, home)
  assert.deepEqual(config.tui, {
    theme: 'default', status_line: ['model'], terminal_title: ['thread-id'], alternate_screen: 'never',
  })
})

for (const code of [-32601, -32602]) {
  test(`retries without taking ownership of later hand-set values after RPC rejection ${code}`, async t => {
    const { install, uninstall } = await import('../lib/installation.mjs')
    const { client, home, config, edit } = await fixture(t, ['model'])
    const request = client.request
    client.request = async (method, params) => {
      if (method === 'config/batchWrite') throw Object.assign(new Error('rejected'), { code })
      return request(method, params)
    }

    await assert.rejects(install(client, home), { code })
    edit({ terminal_title: ['thread-id'] })
    client.request = request
    assert.equal((await install(client, home)).changed, true)
    assert.deepEqual(config.tui, { theme: 'default', ...display })
    await uninstall(client, home)
    assert.deepEqual(config.tui, { theme: 'default', status_line: ['model'], terminal_title: ['thread-id'] })
  })
}

for (const code of ['configVersionConflict', 'configValidationError']) {
  test(`uninstall preserves user settings after the batch is rejected with ${code}`, async t => {
    const { install, uninstall } = await import('../lib/installation.mjs')
    const { client, home, config, edit } = await fixture(t, releasedStatusLine)
    await writeFile(join(home, backupName), JSON.stringify({ version: 1, original: ['model'], applied: releasedStatusLine }))
    const request = client.request
    client.request = async (method, params) => {
      if (method !== 'config/read') throw Object.assign(new Error('rejected'), { code: -32600, configWriteErrorCode: code })
      return request(method, params)
    }

    await assert.rejects(install(client, home, { upgrade: true }), /rejected/u)
    edit({ terminal_title: ['thread-id'], alternate_screen: 'always' })
    client.request = request
    assert.equal((await uninstall(client, home)).changed, true)
    assert.deepEqual(config.tui, {
      theme: 'default', status_line: ['model'], terminal_title: ['thread-id'], alternate_screen: 'always',
    })
  })
}

test('prevents uninstall from clearing the backup during install', async t => {
  const { install, uninstall } = await import('../lib/installation.mjs')
  const { client, home, config } = await fixture(t, ['model'])
  const writing = Promise.withResolvers()
  const release = Promise.withResolvers()
  const request = client.request
  client.request = async (method, params) => {
    if (method !== 'config/read') {
      writing.resolve()
      await release.promise
    }
    return request(method, params)
  }
  const installation = install(client, home)
  await writing.promise
  try {
    await assert.rejects(uninstall(client, home), /in progress/u)
    for (const name of ['.codex-hub-runtime.lock', 'codex-hub-statusline.json.lock']) {
      await assert.rejects(mkdir(join(home, name)), { code: 'EEXIST' })
    }
  } finally {
    release.resolve()
    await installation
  }
  await uninstall(client, home)
  assert.deepEqual(config.tui.status_line, ['model'])
})
