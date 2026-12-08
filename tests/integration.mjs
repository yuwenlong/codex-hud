import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './run-cli.mjs';

function createWorkspace(t, { linkedHome = false } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'codex hud 验证 '));
  // Wait for transient Windows locks on the Codex home.
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = join(temp, 'Codex 配置');
  const cwd = join(temp, '测试 项目');
  mkdirSync(home);
  mkdirSync(cwd);
  const homePath = linkedHome ? join(temp, '配置 链接') : home;
  if (linkedHome) symlinkSync(home, homePath, process.platform === 'win32' ? 'junction' : 'dir');
  const env = { ...process.env, CODEX_HOME: homePath };
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.CODEX_AUTH_JSON;

  return {
    config: join(home, 'config.toml'),
    cwd,
    run(...args) {
      const result = runCli(temp, args, { cwd, env, timeout: 20_000 });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    },
  };
}

test('native Codex config preserves settings and restores all three HUD options in a linked Codex home', (t) => {
  const { config, run } = createWorkspace(t, { linkedHome: true });
  writeFileSync(config, '# 原有配置\r\n[tui]\r\nnotifications = false\r\nstatus_line = ["model"]\r\nterminal_title = []\r\nalternate_screen = "never"\r\n');

  run('install');
  run('install');
  const installed = readFileSync(config, 'utf8');
  const statusLine = [...installed.match(/status_line\s*=\s*\[([^\]]*)\]/)[1].matchAll(/"([^"]+)"/g)].map(([, item]) => item);
  assert.deepEqual(statusLine, [
    'thread-id', 'model-with-reasoning', 'context-used', 'task-progress', 'five-hour-limit', 'weekly-limit',
    'codex-version', 'project-name', 'git-branch', 'total-input-tokens', 'total-output-tokens', 'estimated-thread-cost',
  ]);
  assert.match(installed, /terminal_title\s*=\s*\[\s*"thread-id"\s*,?\s*\]/);
  assert.match(installed, /alternate_screen\s*=\s*"always"/);
  const doctor = run('doctor');
  assert.match(doctor, /tui\.status_line = \[[^\]]*"model-with-reasoning"/);
  assert.match(doctor, /tui\.terminal_title = \["thread-id"\]/);
  assert.match(doctor, /tui\.alternate_screen = "always"/);

  run('uninstall');
  const restored = readFileSync(config, 'utf8');
  assert.match(restored, /status_line\s*=\s*\[\s*"model"\s*,?\s*\]/);
  assert.match(restored, /terminal_title\s*=\s*\[\s*\]/);
  assert.match(restored, /alternate_screen\s*=\s*"never"/);
  assert.match(restored, /notifications\s*=\s*false/);
  assert.match(restored, /# 原有配置/);
});

test('uninstall removes HUD options introduced by Codex HUD', (t) => {
  const { config, run } = createWorkspace(t);
  writeFileSync(config, '[tui]\nnotifications = false\n');
  run('install');
  run('uninstall');
  const restored = readFileSync(config, 'utf8');
  assert.doesNotMatch(restored, /status_line|terminal_title|alternate_screen/);
  assert.match(restored, /notifications\s*=\s*false/);
});

test('redirected watch prints one snapshot for the requested workspace', (t) => {
  const { cwd, run } = createWorkspace(t);
  for (const command of ['status', 'watch']) {
    const snapshot = run(command, '--cwd', cwd);
    assert.equal(snapshot.match(/测试 项目.*没有已记录的会话/g)?.length, 1);
    assert.equal(snapshot.match(/^内存/gm)?.length, 1);
    assert.doesNotMatch(snapshot, /\u001b/);
  }
});
