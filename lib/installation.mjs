import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const legacyStatusLine = [
  'model-with-reasoning', 'project-name', 'git-branch', 'context-used',
  'five-hour-limit', 'weekly-limit', 'task-progress',
];

const releasedStatusLine = [
  'model-with-reasoning',
  'project-name',
  'git-branch',
  'codex-version',
  'context-used',
  'five-hour-limit',
  'weekly-limit',
  'total-input-tokens',
  'total-output-tokens',
  'estimated-thread-cost',
  'task-progress',
];

export const STATUS_LINE = Object.freeze([
  'thread-id',
  'model-with-reasoning',
  'context-used',
  'task-progress',
  'five-hour-limit',
  'weekly-limit',
  'codex-version',
  'project-name',
  'git-branch',
  'total-input-tokens',
  'total-output-tokens',
  'estimated-thread-cost',
]);

const display = { status_line: STATUS_LINE, terminal_title: ['thread-id'], alternate_screen: 'always' };
const displayKeys = Object.keys(display);
const backupName = 'codex-hud-statusline.json';
const isStatusLine = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const isOldPreset = value => [legacyStatusLine, releasedStatusLine].some(preset => isDeepStrictEqual(value, preset));
const isDisplayValue = (key, value) => key === 'alternate_screen' ? typeof value === 'string' : isStatusLine(value);
const displayValues = tui => Object.fromEntries(displayKeys.map(key => [key, tui?.[key] ?? null]));
const beforeInstall = entry => entry.before === undefined ? entry.original : entry.before;
const hasUnconfirmedWrite = backup => backup?.version === 3 && (backup.attempted || backup.restoring);
const isCompletedUninstall = backup => backup?.version === 3 && backup.restored === true;

async function legacyEntry(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function assertNoLegacyInstallation(home) {
  const migration = path => new Error(`检测到旧版 Codex Hub 文件：${path}。请按 README 的迁移说明先卸载旧版。`);
  for (const name of [
    'codex-hub-statusline.json', '.codex-hub-transaction.json', '.codex-hub-shell.json',
  ]) {
    const path = join(home, name);
    if (await legacyEntry(path)) throw migration(path);
  }

  const runtime = join(home, 'codex-hub');
  const marker = join(runtime, '.codex-hub-managed');
  if ((await legacyEntry(runtime))?.isDirectory() && (await legacyEntry(marker))?.isFile()
    && /^codex-hub-runtime-v1\r?\n/u.test((await readFile(marker, 'utf8')).trimEnd())) {
    throw migration(marker);
  }
}

function locationKey(path) {
  const normalized = normalize(path);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function readConfig(client, home, cwd) {
  const filePath = join(home, 'config.toml');
  const { layers, config } = await client.request('config/read', { includeLayers: true, cwd });
  const user = layers?.find(layer =>
    layer.name.type === 'user' && locationKey(layer.name.file) === locationKey(filePath),
  );
  if (!user || typeof user.version !== 'string') throw new Error('Codex did not report the expected user config layer.');
  const values = displayValues(user.config?.tui);
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && !isDisplayValue(key, value)) throw new Error(`Invalid tui.${key} in the Codex user config.`);
  }
  return { filePath, version: user.version, values, effective: displayValues(config?.tui) };
}

function validDisplayBackup(backup) {
  const restoring = backup.restoring;
  return (backup.pending === undefined || backup.pending === true)
    && (backup.attempted === undefined || (backup.pending && backup.attempted === true))
    && (backup.expectedVersion === undefined || (backup.attempted && typeof backup.expectedVersion === 'string'))
    && backup.entries && typeof backup.entries === 'object' && !Array.isArray(backup.entries)
    && (backup.restored === undefined || (backup.restored === true && backup.pending === undefined
      && restoring === undefined && !Object.keys(backup.entries).length))
    && (restoring === undefined || (!backup.attempted && typeof restoring?.expectedVersion === 'string'
      && Array.isArray(restoring.keys) && Boolean(restoring.keys.length)
      && restoring.keys.every(key => typeof key === 'string' && Object.hasOwn(backup.entries, key))))
    && Object.entries(backup.entries).every(([key, entry]) => Object.hasOwn(display, key)
      && isDisplayValue(key, entry?.applied) && (entry.original === null || isDisplayValue(key, entry.original))
      && (entry.before === undefined || (backup.pending && key === 'status_line' && isOldPreset(entry.before))));
}

async function readBackup(path) {
  const invalid = () => new Error('Codex HUD status line backup is invalid: ' + path);
  let raw;
  try {
    if (!(await lstat(path)).isFile()) throw invalid();
    raw = await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let backup;
  try {
    backup = JSON.parse(raw.toString('utf8'));
  } catch {
    throw invalid();
  }
  const supported = (backup?.version === 1 && backup.previous === undefined)
    || (backup?.version === 2 && backup.pending === true && isDeepStrictEqual(backup.previous, legacyStatusLine));
  const valid = backup?.version === 3 ? validDisplayBackup(backup)
    : supported && isStatusLine(backup.applied) && (backup.original === null || isStatusLine(backup.original));
  if (!valid) throw invalid();
  return { backup, raw };
}

async function replaceBackup(path, raw) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, raw, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function writeBackup(path, backup) {
  return replaceBackup(path, JSON.stringify(backup) + '\n');
}

async function withDirectoryLock(path, action) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // shortcut: forced interruption may leave an empty lock, remove it after any installer has exited.
    throw new Error('A Codex HUD or Codex Hub installation change is in progress. See the README for recovering an empty lock: ' + path);
  }
  try {
    return await action();
  } finally {
    await rmdir(path);
  }
}

export function withInstallationLocks(home, command, action) {
  // Keep Codex Hub’s lock names and order so either version can block a concurrent change.
  return withDirectoryLock(join(home, '.codex-hub-runtime.lock'), () =>
    withDirectoryLock(join(home, 'codex-hub-statusline.json.lock'), async () => {
      if (command === 'install') await assertNoLegacyInstallation(home);
      return action();
    }));
}

function withBackup(home, command, locksHeld, action) {
  const change = () => action(join(home, backupName));
  return locksHeld ? change() : withInstallationLocks(home, command, change);
}

function rejectedBeforeWrite(error) {
  const reason = error?.configWriteErrorCode;
  const rejected = ['configLayerReadonly', 'configRequirementReadonly', 'configVersionConflict', 'configValidationError'];
  return rejected.includes(reason) || [-32700, -32601, -32602].includes(error?.code)
    || (reason === undefined && error?.code === -32600 && typeof error.message === 'string'
      && error.message.includes('Configuration was modified since last read.'));
}

function prepareInstall(values, backup, upgrade) {
  const statusLine = values.status_line;
  const migrates = backup && isOldPreset(backup.applied)
    && (isDeepStrictEqual(statusLine, backup.applied)
      || (backup.pending === true && isDeepStrictEqual(statusLine, backup.previous ?? backup.original)));
  if ((backup || upgrade) && !migrates && !isDeepStrictEqual(statusLine, STATUS_LINE)) return null;

  const entries = {};
  for (const key of displayKeys) {
    const before = values[key];
    const applied = display[key];
    if (isDeepStrictEqual(before, applied)) continue;
    const original = key === 'status_line' && migrates ? backup.original : before;
    entries[key] = { original, applied, ...(!isDeepStrictEqual(before, original) && { before }) };
  }
  // Older uninstallers reject v3 instead of treating a multi-key record as a status-line backup.
  return { version: 3, pending: true, entries };
}

function unconfirmedWrite(path, cause) {
  const detail = cause instanceof Error ? cause.message + ' ' : '';
  return new Error(`${detail}Could not confirm the interrupted Codex HUD display write. `
    + `Review config.toml and the original values in ${path}. `
    + 'To keep the current settings, rename the backup to retain a copy and rerun uninstall. '
    + 'Run install again after uninstalling if you want to configure Codex HUD.', { cause });
}

async function writeDisplay(client, config, edits, backupPath, onRejected) {
  try {
    const response = await client.request('config/batchWrite', {
      filePath: config.filePath,
      expectedVersion: config.version,
      edits: edits.map(([key, value]) => ({ keyPath: `tui.${key}`, value, mergeStrategy: 'replace' })),
    });
    if (!['ok', 'okOverridden'].includes(response?.status)) {
      throw new Error('Codex did not confirm the display configuration change.');
    }
  } catch (error) {
    if (rejectedBeforeWrite(error)) {
      await onRejected();
      throw error;
    }
    // A later snapshot can reflect intervening edits, including a return to the original version.
    const current = await readConfig(client, dirname(config.filePath)).catch(() => null);
    if (!current || current.version === config.version
      || !edits.every(([key, value]) => isDeepStrictEqual(current.values[key], value))) {
      throw unconfirmedWrite(backupPath, error);
    }
  }
}

async function finishInstall(client, config, backupPath, backup) {
  const { values } = config;
  const footer = backup.entries.status_line;
  const compatible = isDeepStrictEqual(values.status_line, STATUS_LINE)
    || (footer && isDeepStrictEqual(values.status_line, beforeInstall(footer)));
  const changes = compatible
    ? Object.entries(backup.entries).filter(([key, entry]) => isDeepStrictEqual(values[key], beforeInstall(entry)))
    : [];
  const edits = changes.map(([key, entry]) => [key, entry.applied]);
  if (edits.length) {
    const writing = {
      version: 3, pending: true, attempted: true, expectedVersion: config.version, entries: Object.fromEntries(changes),
    };
    await writeBackup(backupPath, writing);
    await writeDisplay(client, config, edits, backupPath,
      () => writeBackup(backupPath, { ...writing, attempted: undefined, expectedVersion: undefined }));
  }
  const entries = Object.fromEntries(changes.map(([key, { original, applied }]) => [key, { original, applied }]));
  await writeBackup(backupPath, { version: 3, entries });
  return { changed: Boolean(edits.length), statusLine: Object.fromEntries(edits).status_line ?? values.status_line };
}

export async function install(client, home, { publish, upgrade = false, locksHeld = false } = {}) {
  return withBackup(home, 'install', locksHeld, async backupPath => {
    const saved = await readBackup(backupPath);
    const restored = isCompletedUninstall(saved?.backup);
    const backup = restored ? undefined : saved?.backup;
    if (hasUnconfirmedWrite(backup)) throw unconfirmedWrite(backupPath);
    if (backup?.version === 3 && !backup.pending) {
      await publish?.();
      return { changed: false };
    }

    const config = await readConfig(client, home);
    if (backup?.version === 3) {
      await publish?.();
      return finishInstall(client, config, backupPath, backup);
    }

    const next = prepareInstall(config.values, backup, upgrade && !restored);
    if (!next) {
      await publish?.();
      return { changed: false, statusLine: config.values.status_line, ...(!backup && { preservedWithoutBackup: true }) };
    }
    await writeBackup(backupPath, next);
    try {
      await publish?.();
    } catch (error) {
      if (saved) await replaceBackup(backupPath, saved.raw);
      else await rm(backupPath);
      throw error;
    }
    return finishInstall(client, config, backupPath, next);
  });
}

function restoreDisplay(values, backup) {
  if (backup.version !== 3) {
    const owns = isDeepStrictEqual(values.status_line, backup.applied)
      || (backup.previous !== undefined && isDeepStrictEqual(values.status_line, backup.previous));
    return { edits: owns ? [['status_line', backup.original]] : [], preserved: !owns };
  }

  const managed = Object.entries(backup.entries);
  // Before a migration writes, the previous preset still belongs to the old installation.
  const restorable = managed.filter(([key, entry]) => {
    const applied = backup.pending ? entry.before : entry.applied;
    return applied !== undefined && isDeepStrictEqual(values[key], applied);
  });
  return {
    edits: restorable.map(([key, entry]) => [key, entry.original]),
    preserved: restorable.length < managed.length,
  };
}

export async function uninstall(client, home, { publish, trackBackup = false, expectedBackupId, locksHeld = false } = {}) {
  return withBackup(home, 'uninstall', locksHeld, async backupPath => {
    if (expectedBackupId === null) return { changed: false };
    const saved = await readBackup(backupPath);
    const backup = saved?.backup;
    if (expectedBackupId !== undefined && backup?.uninstallId !== expectedBackupId) return { changed: false };
    if (hasUnconfirmedWrite(backup)) throw unconfirmedWrite(backupPath);
    const restored = isCompletedUninstall(backup);
    const hasManagedValues = backup && (backup.version !== 3 || Object.keys(backup.entries).length);
    const config = !restored && (hasManagedValues || !publish) ? await readConfig(client, home) : null;
    const { edits, preserved } = backup && config ? restoreDisplay(config.values, backup) : { edits: [] };
    // Legacy installers replace the backup without this marker, even when its footer values are identical.
    const uninstallId = trackBackup && backup ? randomUUID() : null;
    const id = uninstallId ?? backup?.uninstallId;
    if (uninstallId) await writeBackup(backupPath, { ...backup, uninstallId });
    const restoreBackup = async () => {
      if (!id || (await readBackup(backupPath))?.backup.uninstallId === id) {
        await replaceBackup(backupPath, saved.raw);
      }
    };
    try {
      await publish?.(uninstallId);
      if (edits.length) {
        const entries = backup.version === 3 ? backup.entries : {
          status_line: { original: backup.original, applied: backup.applied, before: backup.previous },
        };
        await writeBackup(backupPath, {
          version: 3, entries, uninstallId: id, pending: backup.pending === true || undefined,
          restoring: { expectedVersion: config.version, keys: edits.map(([key]) => key) },
        });
      }
    } catch (error) {
      if (uninstallId) await restoreBackup();
      throw error;
    }
    if (!backup) return { changed: false, statusLine: config?.values.status_line };

    if (edits.length) {
      await writeDisplay(client, config, edits, backupPath, restoreBackup);
    }
    if (!restored) await writeBackup(backupPath, { version: 3, entries: {}, restored: true, uninstallId: id });
    await rm(backupPath);
    return {
      changed: Boolean(edits.length),
      statusLine: { ...config?.values, ...Object.fromEntries(edits) }.status_line,
      ...(preserved && { preserved: true }),
    };
  });
}

export async function doctor(client, home) {
  const { values, effective } = await readConfig(client, home, process.cwd());
  await readBackup(join(home, backupName));
  const alternateScreen = effective.alternate_screen ?? 'auto';
  return {
    statusLine: effective.status_line,
    terminalTitle: effective.terminal_title,
    alternateScreen,
    installed: isDeepStrictEqual(effective, display),
    overridden: !isDeepStrictEqual(effective.status_line, values.status_line)
      || !isDeepStrictEqual(effective.terminal_title, values.terminal_title)
      || alternateScreen !== (values.alternate_screen ?? 'auto'),
  };
}
