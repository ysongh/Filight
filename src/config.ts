import os from 'node:os';
import path from 'node:path';

/**
 * Directory containing Claude Code session transcripts, laid out as
 * `<projectsDir>/<munged-project-dir>/<session-uuid>.jsonl`.
 * Overridable via CLAUDE_PROJECTS_DIR.
 */
export function getProjectsDir(): string {
  const fromEnv = process.env.CLAUDE_PROJECTS_DIR;
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return fromEnv;
  }
  return path.join(os.homedir(), '.claude', 'projects');
}
