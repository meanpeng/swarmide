import { it, expect, vi, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimInstance, createActivity, contextItems, restoreWindow } from './shell';
import { captureLogs } from './kernelLogs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shell-'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const power = { start: vi.fn(() => 0), stop: vi.fn() };
  const badge = vi.fn();
  return { power, badge, ...createActivity(power, badge) };
}

it('confirms only active quits and bypasses an open prompt on shutdown', async () => {
  const app = setup(),
    confirm = vi.fn(async (_n: number, _signal: AbortSignal) => false),
    proceed = vi.fn();
  app.requestQuit(false, confirm, proceed);
  expect(proceed).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
  app.report(3, 0);
  app.requestQuit(false, confirm, proceed);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(proceed).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]?.[0]).toBe(3);
  confirm.mockResolvedValue(true);
  app.requestQuit(false, confirm, proceed);
  app.requestQuit(false, confirm, proceed);
  app.requestQuit(true, confirm, proceed);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(confirm.mock.calls[1]?.[1].aborted).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(proceed).toHaveBeenCalledTimes(2);
});
it('prevents suspension once until idle or kernel exit', () => {
  const app = setup();
  app.report(2, 0);
  app.report(1, 0);
  expect(app.power.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension');
  app.report(0, 0);
  expect(app.power.stop).toHaveBeenCalledWith(0);
  app.report(2, 0);
  app.reset();
  expect(app.power.stop).toHaveBeenCalledTimes(2);
});
it('rejects malformed counts and clears the Dock badge', () => {
  const app = setup();
  app.report(2, 7);
  app.report('1', 1);
  app.report(-1, 0);
  app.report(1, Infinity);
  app.report(0, 0);
  expect(app.badge.mock.calls).toEqual([['7'], ['']]);
});
it('restores normal bounds and maximization, fitting missing displays and damaged state', () => {
  const dir = tmp();
  dirs.push(dir);
  const file = path.join(dir, 'state');
  const area = { x: 0, y: 0, width: 1500, height: 900 };
  const secondary = { ...area, x: -1500 };
  const saved = { x: -1300, y: 12, width: 1200, height: 800, maximized: true };
  fs.writeFileSync(file, JSON.stringify(saved));
  expect(restoreWindow(file, [area, secondary])).toMatchObject({ maximized: true, options: { x: -1300, y: 12, width: 1200 } });
  expect(restoreWindow(file, [area]).options.x).toBe(0);
  // Center point stays on secondary display even when left/top edges protrude slightly
  fs.writeFileSync(file, JSON.stringify({ x: -1540, y: -20, width: 1200, height: 800, maximized: false }));
  expect(restoreWindow(file, [area, secondary])).toMatchObject({
    maximized: false,
    options: { x: -1500, y: 0, width: 1200, height: 800 },
  });
  fs.writeFileSync(file, '{');
  expect(restoreWindow(file, [area])).toMatchObject({ maximized: false, options: { x: 60, width: 1380 } });
});
it('provides edit roles, selection and image actions only where applicable', () => {
  const p = {
    isEditable: false,
    selectionText: '',
    mediaType: 'none' as const,
    editFlags: {
      canUndo: true,
      canRedo: false,
      canCopy: true,
      canCut: true,
      canPaste: true,
      canDelete: true,
      canSelectAll: true,
      canEditRichly: false,
    },
  };
  expect(contextItems(p, vi.fn())).toEqual([]);
  expect(contextItems({ ...p, isEditable: true }, vi.fn()).map((i) => i.role)).toEqual([
    'undo',
    'redo',
    undefined,
    'cut',
    'copy',
    'paste',
    'selectAll',
  ]);
  expect(contextItems({ ...p, selectionText: 'a' }, vi.fn())[0]?.role).toBe('copy');
  const copy = vi.fn();
  expect(contextItems({ ...p, mediaType: 'image' }, copy)[0]?.click).toBe(copy);
});
it('only starts the lock owner and focuses it on second launch', () => {
  const app = { requestSingleInstanceLock: vi.fn(() => false), on: vi.fn(), quit: vi.fn() },
    focus = vi.fn();
  expect(claimInstance(app, focus)).toBe(false);
  expect(app.quit).toHaveBeenCalledOnce();
  app.requestSingleInstanceLock.mockReturnValue(true);
  expect(claimInstance(app, focus)).toBe(true);
  expect(app.on).toHaveBeenCalledWith('second-instance', focus);
});
it('preserves diagnostics and stacks while redacting credentials across chunks, truncating and rotating with 0600 mode', async () => {
  const dir = tmp();
  dirs.push(dir);
  const stream = new PassThrough();
  captureLogs(dir, stream, 'stderr', 64 * 1024);

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const secrets = [
    'super-bearer-val',
    'dXNlcjpwYXNzd29yZA==',
    'sk-ant-api03-secretvalue1234567890',
    'sk-proj-openai9876543210abcdef',
    'ghp_1234567890abcdefghij',
    'gho_abcdef1234567890ghij',
    'github_pat_11ABCDEF_0123456789abcdef',
    'xoxb-1234567890-abcdefghij',
    'AIzaSyD-1234567890abcdefGHIJKLMN',
    jwt,
    'k_api_key_val',
    'k_apikey_val',
    'k_api_hyphen_val',
    'k_access_val',
    'k_refresh_val',
    'k_id_tok_val',
    'k_auth_tok_val',
    'k_plain_tok_val',
    'k_secret_val',
    'k_client_sec_val',
    'k_pass_val',
    'k_passwd_val',
    'sid=cookie_secret_val',
    'setcookie_secret_val',
    'x_api_key_hdr_val',
    'alice:url_secret_pass',
    'MIIE_PRIVATE_KEY_BODY_LINE_1',
    'MIIE_PRIVATE_KEY_BODY_LINE_2',
    'INLINE_KEY_BODY_SECRET',
  ];

  // Chunk boundary splits a Bearer credential and a stack trace
  stream.write('TypeError: Cannot read properties of undefined (reading "foo")\n');
  stream.write('    at runTurn (/app/packages/kernel/src/orchestrator/turns.ts:42:15)\n');
  stream.write('Authorization: Bear');
  stream.write('er super-bearer-val\n');
  stream.write('Basic dXNlcjpwYXNzd29yZA==\n');
  stream.write(
    'tokens: sk-ant-api03-secretvalue1234567890 sk-proj-openai9876543210abcdef ghp_1234567890abcdefghij gho_abcdef1234567890ghij github_pat_11ABCDEF_0123456789abcdef xoxb-1234567890-abcdefghij AIzaSyD-1234567890abcdefGHIJKLMN ' +
      jwt +
      '\n',
  );
  stream.write(
    JSON.stringify({
      api_key: 'k_api_key_val',
      apiKey: 'k_apikey_val',
      'api-key': 'k_api_hyphen_val',
      access_token: 'k_access_val',
      refresh_token: 'k_refresh_val',
      id_token: 'k_id_tok_val',
      auth_token: 'k_auth_tok_val',
      token: 'k_plain_tok_val',
      secret: 'k_secret_val',
      client_secret: 'k_client_sec_val',
      password: 'k_pass_val',
      passwd: 'k_passwd_val',
    }) + '\n',
  );
  stream.write('Cookie: sid=cookie_secret_val; theme=dark\n');
  stream.write('Set-Cookie: session=setcookie_secret_val; HttpOnly\n');
  stream.write('X-Api-Key: x_api_key_hdr_val\n');
  stream.write('clone https://alice:url_secret_pass@example.com/org/repo.git ok https://example.com/public\n');
  stream.write(
    'key: -----BEGIN RSA PRIVATE KEY-----\nMIIE_PRIVATE_KEY_BODY_LINE_1\nMIIE_PRIVATE_KEY_BODY_LINE_2\n-----END RSA PRIVATE KEY----- after-key\n',
  );
  stream.write('inline -----BEGIN PRIVATE KEY-----INLINE_KEY_BODY_SECRET-----END PRIVATE KEY----- done\n');
  stream.end('L'.repeat(4500) + '\n');
  await once(stream, 'end');

  const logFile = path.join(dir, 'kernel.log');
  const content = fs.readFileSync(logFile, 'utf8');
  expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
  // Real diagnostics & stack frames are preserved
  expect(content).toContain('TypeError: Cannot read properties of undefined (reading "foo")');
  expect(content).toContain('at runTurn (/app/packages/kernel/src/orchestrator/turns.ts:42:15)');
  expect(content).toContain('https://[REDACTED]@example.com/org/repo.git');
  expect(content).toContain('https://example.com/public');
  expect(content).toContain('after-key');
  expect(content).toContain('inline [REDACTED] done');
  expect(content).not.toContain('[已隐藏]');
  // All sensitive values are redacted
  for (const s of secrets) expect(content).not.toContain(s);
  // Overlong line is truncated with marker (not chopped at 128)
  const longLine = content.split('\n').find((l) => l.includes('LLLLLLLLLL'));
  expect(longLine).toBeDefined();
  expect(longLine).toContain('...[truncated]');
  expect(longLine!.length).toBeGreaterThan(4096);
  expect(longLine!.length).toBeLessThan(4200);

  // Rotation across stdout/stderr keeps at most 4 files, all 0600
  const rotDir = tmp();
  dirs.push(rotDir);
  for (const name of ['stdout', 'stderr'] as const) {
    const s = new PassThrough();
    captureLogs(rotDir, s, name, 150);
    s.end('diagnostic line\n'.repeat(12));
    await once(s, 'end');
  }
  const files = fs.readdirSync(rotDir);
  expect(files).toHaveLength(4);
  for (const f of files) expect(fs.statSync(path.join(rotDir, f)).mode & 0o777).toBe(0o600);
});
