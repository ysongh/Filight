import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listSessions } from '../src/sessions.js';
import { getProjectsDir } from '../src/config.js';

let fixtureDir: string;
let emptyDir: string;

// Fixture layout (never touches the real ~/.claude):
//   <tmp>/projects/
//     -Users-test-Desktop-Alpha/
//       aaaaaaaa-....jsonl   (oldest)
//       bbbbbbbb-....jsonl   (newest)
//       notes.txt            (decoy — must be excluded)
//     -Users-test-Desktop-Beta/
//       cccccccc-....jsonl   (middle)
const SESSION_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const SESSION_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const SESSION_C = 'cccccccc-0000-0000-0000-000000000003';

beforeAll(async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'flight-recorder-test-'));
  fixtureDir = path.join(base, 'projects');
  emptyDir = path.join(base, 'empty');
  await mkdir(emptyDir, { recursive: true });

  const alpha = path.join(fixtureDir, '-Users-test-Desktop-Alpha');
  const beta = path.join(fixtureDir, '-Users-test-Desktop-Beta');
  await mkdir(alpha, { recursive: true });
  await mkdir(beta, { recursive: true });

  await writeFile(path.join(alpha, `${SESSION_A}.jsonl`), 'line-a\n');
  await writeFile(path.join(alpha, `${SESSION_B}.jsonl`), 'line-b1\nline-b2\n');
  await writeFile(path.join(beta, `${SESSION_C}.jsonl`), 'line-c\n');
  await writeFile(path.join(alpha, 'notes.txt'), 'decoy\n');

  // Distinct mtimes: A oldest, C middle, B newest.
  await utimes(path.join(alpha, `${SESSION_A}.jsonl`), new Date(), new Date('2026-01-01T00:00:00Z'));
  await utimes(path.join(beta, `${SESSION_C}.jsonl`), new Date(), new Date('2026-02-01T00:00:00Z'));
  await utimes(path.join(alpha, `${SESSION_B}.jsonl`), new Date(), new Date('2026-03-01T00:00:00Z'));
});

afterAll(async () => {
  await rm(path.dirname(fixtureDir), { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.CLAUDE_PROJECTS_DIR;
});

describe('listSessions', () => {
  it('collects only .jsonl files and excludes decoys', async () => {
    const result = await listSessions({ projectsDir: fixtureDir });
    expect(result.total).toBe(3);
    expect(result.sessions).toHaveLength(3);
    expect(result.sessions.every((s) => s.path.endsWith('.jsonl'))).toBe(true);
    expect(result.sessions.some((s) => s.sessionId === 'notes')).toBe(false);
  });

  it('sorts by mtime descending', async () => {
    const result = await listSessions({ projectsDir: fixtureDir });
    expect(result.sessions.map((s) => s.sessionId)).toEqual([SESSION_B, SESSION_C, SESSION_A]);
  });

  it('returns full metadata for each session', async () => {
    const result = await listSessions({ projectsDir: fixtureDir });
    const newest = result.sessions[0]!;
    expect(newest.sessionId).toBe(SESSION_B);
    expect(newest.projectDir).toBe('-Users-test-Desktop-Alpha');
    expect(path.isAbsolute(newest.path)).toBe(true);
    expect(newest.sizeBytes).toBe('line-b1\nline-b2\n'.length);
    expect(newest.modifiedAt).toBe('2026-03-01T00:00:00.000Z');
  });

  it('applies limit while total reflects the pre-limit match count', async () => {
    const result = await listSessions({ projectsDir: fixtureDir, limit: 2 });
    expect(result.total).toBe(3);
    expect(result.sessions).toHaveLength(2);
    expect(result.sessions.map((s) => s.sessionId)).toEqual([SESSION_B, SESSION_C]);
  });

  it('clamps limit to the 1-100 range', async () => {
    const low = await listSessions({ projectsDir: fixtureDir, limit: 0 });
    expect(low.sessions).toHaveLength(1);
    expect(low.total).toBe(3);

    const high = await listSessions({ projectsDir: fixtureDir, limit: 5000 });
    expect(high.sessions).toHaveLength(3);
  });

  it('filters by case-insensitive substring on projectDir', async () => {
    const result = await listSessions({ projectsDir: fixtureDir, project: 'desktop-beta' });
    expect(result.total).toBe(1);
    expect(result.sessions[0]!.sessionId).toBe(SESSION_C);
  });

  it('returns empty results for an empty projects directory', async () => {
    const result = await listSessions({ projectsDir: emptyDir });
    expect(result).toEqual({ total: 0, sessions: [] });
  });

  it('returns empty results for a missing projects directory without throwing', async () => {
    const result = await listSessions({ projectsDir: path.join(emptyDir, 'does-not-exist') });
    expect(result).toEqual({ total: 0, sessions: [] });
  });

  it('resolves the scan root from CLAUDE_PROJECTS_DIR when no override is given', async () => {
    process.env.CLAUDE_PROJECTS_DIR = fixtureDir;
    expect(getProjectsDir()).toBe(fixtureDir);
    const result = await listSessions({});
    expect(result.total).toBe(3);
  });
});
