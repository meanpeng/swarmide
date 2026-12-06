import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets, sanitizeExperienceText, stripPrivate } from '../src/util/redact';

test('stripPrivate: strips closed, multiline, case-insensitive, and unclosed <private> tags', () => {
  assert.equal(stripPrivate('hello <private>secret</private> world'), 'hello [REDACTED] world');
  assert.equal(stripPrivate('a <PRIVATE>\nline1\nline2\n</PRIVATE> b'), 'a [REDACTED] b');
  assert.equal(
    stripPrivate('first <private>s1</private> mid <private>s2</private> end'),
    'first [REDACTED] mid [REDACTED] end',
  );
  assert.equal(stripPrivate('before <private>unclosed tail secret'), 'before [REDACTED]');
  assert.equal(
    stripPrivate('a <private>one</private> b <private>unclosed'),
    'a [REDACTED] b [REDACTED]',
  );
  assert.equal(stripPrivate('plain text without private tags'), 'plain text without private tags');
  // Nested <private> tags must redact the entire outer block, not stop at the inner </private>
  assert.equal(
    stripPrivate('<private>外层 <private>内层</private> 外层保密内容</private> 可公开'),
    '[REDACTED] 可公开',
  );
  // Tag-name boundary: <private-note> is NOT <private>
  assert.equal(
    stripPrivate('<private-note>正常说明</private-note> 后续正文'),
    '<private-note>正常说明</private-note> 后续正文',
  );
  // Quoted `>` inside attribute must not prematurely close the opening tag
  assert.equal(
    stripPrivate('<private title="a > </private> b">real secret</private> visible'),
    '[REDACTED] visible',
  );
});

test('redactSecrets: redacts private keys, URL credentials, Bearer, JWT, provider tokens, and credential assignments', () => {
  const pem = [
    'key:',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEpAIBAAKCAQEA1234567890abcdef',
    '-----END RSA PRIVATE KEY-----',
    'done',
  ].join('\n');
  assert.equal(redactSecrets(pem), 'key:\n[REDACTED:PRIVATE_KEY]\ndone');

  const unclosedPem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=';
  assert.equal(redactSecrets(unclosedPem), '[REDACTED:PRIVATE_KEY]');

  assert.equal(
    redactSecrets('connect postgres://admin:Sup3rS3cr3t@db.internal:5432/app'),
    'connect postgres://[REDACTED:URL_CREDENTIALS]@db.internal:5432/app',
  );

  assert.equal(
    redactSecrets('Authorization: Bearer live_token_9876543210abcdef, next'),
    'Authorization: Bearer [REDACTED:BEARER_TOKEN], next',
  );

  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  assert.equal(redactSecrets(`jwt=${jwt}`), 'jwt=[REDACTED:JWT]');

  assert.equal(redactSecrets('use sk-proj-abc123def456ghi789jkl012 here'), 'use [REDACTED:API_KEY] here');
  assert.equal(redactSecrets('key AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'), 'key [REDACTED:GOOGLE_API_KEY]');
  assert.equal(redactSecrets('gh ghp_1234567890abcdef1234567890abcdef1234'), 'gh [REDACTED:GITHUB_TOKEN]');
  assert.equal(redactSecrets('pat github_pat_11AAAAAA0_abcdefghijklmnopqrstuvwxyz1234'), 'pat [REDACTED:GITHUB_TOKEN]');
  assert.equal(redactSecrets('slack xoxb-1234567890-1234567890-abcdefghijklmnop'), 'slack [REDACTED:SLACK_TOKEN]');
  assert.equal(redactSecrets('aws AKIAIOSFODNN7EXAMPLE and ASIAIOSFODNN7EXAMPLE'), 'aws [REDACTED:AWS_KEY] and [REDACTED:AWS_KEY]');

  assert.equal(redactSecrets('API_KEY=realKey_987654321'), 'API_KEY=[REDACTED:CREDENTIAL]');
  assert.equal(redactSecrets('password: "MyRealPassword!99"'), 'password: "[REDACTED:CREDENTIAL]"');
  assert.equal(redactSecrets("CLIENT_SECRET='sec_live_abcdef12345'"), "CLIENT_SECRET='[REDACTED:CREDENTIAL]'");
  assert.equal(redactSecrets('OPENAI_API_KEY=sk-1234567890abcdef1234'), 'OPENAI_API_KEY=[REDACTED:API_KEY]');
  // Quoted JSON keys, escaped quotes, quoted numeric/CJK passwords & Markdown backtick-wrapped values
  assert.equal(
    redactSecrets(JSON.stringify({ api_key: 'fixtureValue1234', token: 'plainTok9876' })),
    '{"api_key":"[REDACTED:CREDENTIAL]","token":"[REDACTED:CREDENTIAL]"}',
  );
  assert.equal(
    redactSecrets(JSON.stringify({ password: 'seed"suffix9876' })),
    '{"password":"[REDACTED:CREDENTIAL]"}',
  );
  assert.equal(redactSecrets('password: "123456"'), 'password: "[REDACTED:CREDENTIAL]"');
  assert.equal(redactSecrets('password: "口令Pass123"'), 'password: "[REDACTED:CREDENTIAL]"');
  assert.equal(redactSecrets('export PASSWORD=258194'), 'export PASSWORD=[REDACTED:CREDENTIAL]');
  assert.equal(redactSecrets('配置 API_KEY=`realSecret1234` 即可'), '配置 API_KEY=`[REDACTED:CREDENTIAL]` 即可');
  assert.equal(redactSecrets('API_KEY=realSecret1234.'), 'API_KEY=[REDACTED:CREDENTIAL].');
});

test('redactSecrets: does not falsely redact obvious placeholders or normal prose', () => {
  const safeCases = [
    'API_KEY=your-api-key',
    'API_KEY=your-api-key.',
    'API_KEY=`your-api-key`',
    'TOKEN=<token>',
    'TOKEN=<token>,',
    'SECRET=${ENV}',
    'API_KEY=${ENV}.',
    'PASSWORD=***',
    'PASSWORD=***.',
    'ACCESS_TOKEN=$GITHUB_TOKEN',
    'API_KEY={{api_key}}',
    'Authorization: Bearer <token>',
    'Authorization: Bearer ${API_TOKEN}',
    'Authorization: Bearer your-api-key',
    'https://user:<password>@example.com/api',
    'https://user:${DB_PASS}@example.com/api',
    'https://user:***@example.com/api',
    'sk-your-api-key-placeholder',
    'token: 4096',
    'max_token: 8192',
    'password: true',
    'token: 过期后自动刷新',
  ];
  for (const sample of safeCases) {
    assert.equal(redactSecrets(sample), sample, `should not redact placeholder: ${sample}`);
  }
});

test('sanitizeExperienceText: combines stripPrivate and redactSecrets', () => {
  const input = '调试 <private>内部密码 123</private> 时不要硬编码 API_KEY=realSecret999，示例用 API_KEY=your-api-key';
  assert.equal(
    sanitizeExperienceText(input),
    '调试 [REDACTED] 时不要硬编码 API_KEY=[REDACTED:CREDENTIAL]，示例用 API_KEY=your-api-key',
  );
});
