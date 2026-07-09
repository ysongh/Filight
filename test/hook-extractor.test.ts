import { describe, expect, it } from 'vitest';
import { extractTranscriptPath } from '../src/hook-extractor.js';

describe('extractTranscriptPath', () => {
  it('returns transcript_path from valid SessionEnd JSON', () => {
    expect(extractTranscriptPath(JSON.stringify({ transcript_path: '/tmp/session.jsonl' }))).toBe(
      '/tmp/session.jsonl',
    );
  });

  it('returns an empty string for garbage or missing transcript_path', () => {
    expect(extractTranscriptPath('{bad json')).toBe('');
    expect(extractTranscriptPath(JSON.stringify({ transcript_path: 12 }))).toBe('');
    expect(extractTranscriptPath(JSON.stringify({}))).toBe('');
  });
});
