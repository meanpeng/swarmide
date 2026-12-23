import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexHome } from '../src/adapters/codex-home';

test('Codex keeps private config and imports only the requested legacy session once', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'swarmide-codex-'));
  try {
    const source = path.join(root, 'desktop');
    const directory = path.join(root, 'swarmide');
    const date = 'sessions/2026/12/04';
    const id = '00000000-0000-4000-8000-000000000001';
    const rollout = `${date}/rollout-2026-12-04T12-00-00-${id}.jsonl`;
    mkdirSync(path.join(source, date), { recursive: true });
    writeFileSync(path.join(source, 'config.toml'), 'desktop config');
    writeFileSync(path.join(source, rollout), 'legacy history');
    writeFileSync(path.join(source, date, 'other.jsonl'), 'other history');

    const home = new CodexHome(directory, { CODEX_HOME: source });
    home.prepare();
    assert.equal(readFileSync(path.join(directory, 'config.toml'), 'utf8'), 'desktop config');
    assert.equal(existsSync(path.join(directory, 'sessions')), false);
    home.importSession(id);
    assert.equal(readFileSync(path.join(directory, rollout), 'utf8'), 'legacy history');
    assert.equal(existsSync(path.join(directory, date, 'other.jsonl')), false);

    writeFileSync(path.join(directory, rollout), 'continued history');
    writeFileSync(path.join(source, 'auth.json'), 'late auth');
    writeFileSync(path.join(directory, 'auth.json'), 'private auth');
    const missing = path.join(source, 'gone.json');
    writeFileSync(path.join(source, 'config.toml'), `model = "new"\nmodel_catalog_json = "${missing}"\nkeep = true\n`);
    const reopened = new CodexHome(directory, { CODEX_HOME: source });
    reopened.prepare();
    reopened.importSession(id);
    assert.equal(readFileSync(path.join(directory, rollout), 'utf8'), 'continued history');
    assert.equal(readFileSync(path.join(directory, 'config.toml'), 'utf8'), 'model = "new"\nkeep = true\n');
    assert.equal(readFileSync(path.join(directory, 'auth.json'), 'utf8'), 'late auth');
    writeFileSync(path.join(source, 'auth.json'), 'switched account');
    assert.equal(readFileSync(path.join(directory, 'auth.json'), 'utf8'), 'switched account');
    writeFileSync(missing, '{}');
    reopened.prepare();
    assert.match(readFileSync(path.join(directory, 'config.toml'), 'utf8'), /model_catalog_json/);
    assert.equal(readFileSync(path.join(source, rollout), 'utf8'), 'legacy history');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
