import { GEO_AUTO_ROLLOUT_WINDOW } from '@iceslab/shared';

/** An empty field is "any time" (null); anything else has to be HH:MM-HH:MM with two different ends. */
export function windowDraft(text: string): { ok: true; value: string | null } | { ok: false } {
  const w = text.trim();
  if (w === '') return { ok: true, value: null };
  return GEO_AUTO_ROLLOUT_WINDOW.test(w) && w.slice(0, 5) !== w.slice(6) ? { ok: true, value: w } : { ok: false };
}
