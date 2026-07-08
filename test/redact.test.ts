import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redact, type RedactionRule } from '../src/redact.js';

function sha12(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function redactedText(input: string) {
  const result = redact(Buffer.from(input));
  return { ...result, text: result.output.toString('utf8') };
}

function expectSingleRedaction(input: string, rule: RedactionRule, secret: string): void {
  const result = redactedText(input);
  const shortHash = sha12(secret);

  expect(result.text).toContain(`[FILIGHT-REDACTED:${rule}:${shortHash}]`);
  expect(result.text).not.toContain(secret);
  expect(result.redactions).toEqual([{ rule, count: 1 }]);
  expect(result.matches).toEqual([{ rule, shortHash }]);
}

describe('redact rule vectors', () => {
  it('redacts an evm-private-key shape', () => {
    const secret = `0x${'a'.repeat(64)}`;
    expectSingleRedaction(`wallet=${secret}`, 'evm-private-key', secret);
  });

  it('does not redact bare 64-hex values', () => {
    const digestLike = 'b'.repeat(64);
    const result = redactedText(`sha256=${digestLike}`);

    expect(result.text).toBe(`sha256=${digestLike}`);
    expect(result.redactions).toEqual([]);
  });

  it('redacts only the value in an env-assignment shape', () => {
    const secret = 'testnet-secret-value';
    const result = redactedText(`FILIGHT_PRIVATE_KEY=${secret}`);

    expect(result.text).toMatch(/^FILIGHT_PRIVATE_KEY=\[FILIGHT-REDACTED:env-assignment:[0-9a-f]{12}\]$/);
    expect(result.text).not.toContain(secret);
    expect(result.redactions).toEqual([{ rule: 'env-assignment', count: 1 }]);
  });

  it('does not redact short env-assignment values', () => {
    const result = redactedText('API_TOKEN=short');

    expect(result.text).toBe('API_TOKEN=short');
    expect(result.redactions).toEqual([]);
  });

  it('redacts a quoted env-assignment value while keeping the name visible', () => {
    const secret = 'quoted-secret-value';
    const result = redactedText(`"API_TOKEN":"${secret}"`);

    expect(result.text).toMatch(/^"API_TOKEN":"\[FILIGHT-REDACTED:env-assignment:[0-9a-f]{12}\]"$/);
    expect(result.text).not.toContain(secret);
  });

  it('redacts an aws-access-key-id shape', () => {
    const secret = `AKIA${'A'.repeat(16)}`;
    expectSingleRedaction(`aws ${secret}`, 'aws-access-key-id', secret);
  });

  it('does not redact non-AKIA access-key-looking identifiers', () => {
    const value = `AIDA${'A'.repeat(16)}`;
    const result = redactedText(value);

    expect(result.text).toBe(value);
    expect(result.redactions).toEqual([]);
  });

  it('redacts a github-token shape', () => {
    const secret = `ghp_${'A'.repeat(36)}`;
    expectSingleRedaction(`token ${secret}`, 'github-token', secret);
  });

  it('does not redact too-short github-token shapes', () => {
    const value = `ghp_${'A'.repeat(35)}`;
    const result = redactedText(value);

    expect(result.text).toBe(value);
    expect(result.redactions).toEqual([]);
  });

  it.each([
    ['anthropic', `sk-ant-${'A'.repeat(20)}`],
    ['generic', `sk-${'A'.repeat(20)}`],
    ['stripe live', `sk_live_${'A'.repeat(16)}`],
    ['slack bot', `xoxb-${'A'.repeat(10)}`],
  ])('redacts an api-key-prefixes shape for %s keys', (_name, secret) => {
    expectSingleRedaction(`api ${secret}`, 'api-key-prefixes', secret);
  });

  it('does not redact short api-key-prefixes shapes', () => {
    const result = redactedText('sk-short');

    expect(result.text).toBe('sk-short');
    expect(result.redactions).toEqual([]);
  });

  it('redacts a jwt shape', () => {
    const secret = `eyJ${'A'.repeat(8)}.eyJ${'B'.repeat(8)}.${'C'.repeat(12)}`;
    expectSingleRedaction(`jwt ${secret}`, 'jwt', secret);
  });

  it('does not redact jwt-looking text without two periods', () => {
    const value = `eyJ${'A'.repeat(8)}-eyJ${'B'.repeat(8)}.${'C'.repeat(12)}`;
    const result = redactedText(value);

    expect(result.text).toBe(value);
    expect(result.redactions).toEqual([]);
  });

  it('redacts an escaped-newline pem-block shape', () => {
    const secret = `-----BEGIN PRIVATE KEY-----\\n${'A'.repeat(80)}\\n-----END PRIVATE KEY-----`;
    expectSingleRedaction(`pem ${secret}`, 'pem-block', secret);
  });

  it('does not redact public key pem blocks', () => {
    const value = `-----BEGIN PUBLIC KEY-----\\n${'A'.repeat(80)}\\n-----END PUBLIC KEY-----`;
    const result = redactedText(value);

    expect(result.text).toBe(value);
    expect(result.redactions).toEqual([]);
  });
});

describe('redact tokens', () => {
  it('emits deterministic JSON-string-safe replacement tokens', () => {
    const secret = `0x${'c'.repeat(64)}`;
    const result = redactedText(secret);
    const token = result.text;

    expect(token).toBe(`[FILIGHT-REDACTED:evm-private-key:${sha12(secret)}]`);
    expect(token).toMatch(/^[A-Za-z0-9:[\]-]+$/);
    expect(JSON.parse(JSON.stringify({ token })).token).toBe(token);
  });

  it('records duplicate matches as counts and short hashes only', () => {
    const secret = `gho_${'D'.repeat(36)}`;
    const result = redactedText(`${secret}\n${secret}`);

    expect(result.redactions).toEqual([{ rule: 'github-token', count: 2 }]);
    expect(result.matches).toEqual([
      { rule: 'github-token', shortHash: sha12(secret) },
      { rule: 'github-token', shortHash: sha12(secret) },
    ]);
  });
});
