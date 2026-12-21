import type { SpeakerRole } from '@cie/contracts';
import { collapseWhitespace } from './text';

const ALIASES: Readonly<Record<string, SpeakerRole>> = {
  agent: 'agent',
  rep: 'agent',
  representative: 'agent',
  advisor: 'agent',
  associate: 'agent',
  operator: 'agent',
  support: 'agent',
  'support agent': 'agent',
  specialist: 'agent',
  customer: 'customer',
  caller: 'customer',
  client: 'customer',
  member: 'customer',
  subscriber: 'customer',
  system: 'system',
  ivr: 'system',
  bot: 'system',
  'virtual assistant': 'system',
  automated: 'system',
};

const NUMBERED = /^speaker ?\d{1,2}$/;

function key(label: string): string {
  return collapseWhitespace(label).toLowerCase();
}

/** True if a `Label:` line prefix should start a new turn. Arbitrary words like "Note:" do not. */
export function isSpeakerLabel(label: string): boolean {
  const k = key(label);
  return k in ALIASES || NUMBERED.test(k);
}

/**
 * Maps a free-form speaker label to a role. Only recognised labels are kept, because free-form
 * labels are often personal names. Anything else becomes role `unknown` with no label.
 */
export function normalizeSpeaker(label: string | null | undefined): { role: SpeakerRole; label: string | null } {
  if (!label) return { role: 'unknown', label: null };
  const k = key(label);
  const role = ALIASES[k];
  if (role) return { role, label: k };
  if (NUMBERED.test(k)) return { role: 'unknown', label: k.replace(/^speaker ?/, 'speaker ') };
  return { role: 'unknown', label: null };
}
