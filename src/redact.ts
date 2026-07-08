import { createHash } from 'node:crypto';

export const REDACTION_TOKEN_PREFIX = '[FILIGHT-REDACTED:';
export const REDACTION_TOKEN_SUFFIX = ']';
export const SHORT_HASH_LENGTH = 12;

export type RedactionRule =
  | 'pem-block'
  | 'env-assignment'
  | 'evm-private-key'
  | 'aws-access-key-id'
  | 'github-token'
  | 'api-key-prefixes'
  | 'jwt';

export interface RedactionSummary {
  rule: RedactionRule;
  count: number;
}

export interface RedactionMatch {
  rule: RedactionRule;
  shortHash: string;
}

export interface RedactOutcome {
  output: Buffer;
  redactions: RedactionSummary[];
  matches: RedactionMatch[];
}

interface RedactionState {
  counts: Map<RedactionRule, number>;
  matches: RedactionMatch[];
}

interface WholeMatchRule {
  rule: RedactionRule;
  pattern: RegExp;
}

const WHOLE_MATCH_RULES: WholeMatchRule[] = [
  {
    rule: 'pem-block',
    pattern:
      /-----BEGIN ([A-Z0-9 ]{0,100}PRIVATE KEY)-----[\s\S]{0,10000}?-----END \1-----/g,
  },
  {
    rule: 'evm-private-key',
    pattern: /0x[0-9a-fA-F]{64}/g,
  },
  {
    rule: 'aws-access-key-id',
    pattern: /AKIA[0-9A-Z]{16}/g,
  },
  {
    rule: 'github-token',
    pattern: /gh[pousr]_[A-Za-z0-9]{36,255}/g,
  },
  {
    rule: 'api-key-prefixes',
    pattern:
      /sk-ant-[A-Za-z0-9-]{20,}|sk-[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}/g,
  },
  {
    rule: 'jwt',
    pattern: /eyJ[A-Za-z0-9_-]*\.eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+/g,
  },
];

const ENV_ASSIGNMENT_PATTERN =
  /(["']?)([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*)(\1\s*[:=]\s*)(["']?)([^\s"',}\\\]]{8,})(\4)/g;

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, SHORT_HASH_LENGTH);
}

function tokenFor(rule: RedactionRule, value: string, state: RedactionState): string {
  const matchHash = shortHash(value);
  state.matches.push({ rule, shortHash: matchHash });
  state.counts.set(rule, (state.counts.get(rule) ?? 0) + 1);
  return `${REDACTION_TOKEN_PREFIX}${rule}:${matchHash}${REDACTION_TOKEN_SUFFIX}`;
}

function applyEnvAssignmentRule(text: string, state: RedactionState): string {
  return text.replace(
    ENV_ASSIGNMENT_PATTERN,
    (
      _match,
      nameQuote: string,
      name: string,
      separator: string,
      valueQuote: string,
      value: string,
      valueClose: string,
    ) =>
      `${nameQuote}${name}${separator}${valueQuote}${tokenFor(
        'env-assignment',
        value,
        state,
      )}${valueClose}`,
  );
}

function applyWholeMatchRule(text: string, { rule, pattern }: WholeMatchRule, state: RedactionState): string {
  return text.replace(pattern, (match) => tokenFor(rule, match, state));
}

function summarize(state: RedactionState): RedactionSummary[] {
  return Array.from(state.counts.entries()).map(([rule, count]) => ({ rule, count }));
}

/**
 * Pattern-scan transcript bytes for secret-shaped values and replace matches.
 * Raw matches never leave this module; callers receive only counts and short
 * hashes used in deterministic replacement tokens.
 */
export function redact(bytes: Buffer): RedactOutcome {
  const state: RedactionState = { counts: new Map(), matches: [] };
  let text = bytes.toString('utf8');

  text = applyEnvAssignmentRule(text, state);
  for (const rule of WHOLE_MATCH_RULES) {
    text = applyWholeMatchRule(text, rule, state);
  }

  return {
    output: Buffer.from(text, 'utf8'),
    redactions: summarize(state),
    matches: state.matches,
  };
}
