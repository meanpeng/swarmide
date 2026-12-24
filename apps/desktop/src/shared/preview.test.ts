import { expect, it } from 'vitest';
import { artifactKind, isLoopbackUrl, normalizeAddress } from './preview';

it('recognises servers on this machine and nothing that merely looks like one', () => {
  for (const url of [
    'http://localhost:5173/',
    'https://127.0.0.1',
    'http://[::1]:80/',
    'http://0.0.0.0:8000',
    'http://app.localhost:3000/a',
  ])
    expect(isLoopbackUrl(url), url).toBe(true);
  for (const url of [
    'https://localhost.evil.com/',
    'https://a.com/?localhost',
    'http://localhost@evil.com',
    'http://192.168.1.2',
    'file:///localhost',
    'localhost',
  ])
    expect(isLoopbackUrl(url), url).toBe(false);
});

it('normalises what the user types and refuses other schemes', () => {
  const cases: [string, string | null][] = [
    ['localhost:5173', 'http://localhost:5173/'],
    ['127.0.0.1:8080/a?b=1', 'http://127.0.0.1:8080/a?b=1'],
    ['http://0.0.0.0:8000/', 'http://127.0.0.1:8000/'],
    ['example.com', 'https://example.com/'],
    [' https://example.com/x ', 'https://example.com/x'],
    ['file:///etc/hosts', null],
    ['swarm-preview://token/a.html', null],
    ['javascript:alert(1)', null],
    ['two words', null],
    ['', null],
  ];
  for (const [input, want] of cases) expect(normalizeAddress(input), input).toBe(want);
});

it('classifies artifacts by extension', () => {
  const kinds = ['a/i.HTML', 'x.svg', 'v.mp4', 's.mp3', 'd.pdf', 'a.ts', 'README', 'p.png'].map(artifactKind);
  expect(kinds).toEqual(['page', 'page', 'media', 'media', 'pdf', null, null, null]);
});
