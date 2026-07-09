export function extractTranscriptPath(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return '';
    const path = (parsed as { transcript_path?: unknown }).transcript_path;
    return typeof path === 'string' ? path : '';
  } catch {
    return '';
  }
}
