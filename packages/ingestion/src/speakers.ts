import { SPEAKER_ROLES, type SpeakerRole } from '@cie/contracts';
import { collapseWhitespace } from './text';

/**
 * Recognised speaker labels. A Map (not an object literal) so that labels such as "constructor" or
 * "__proto__" can never resolve to an inherited object property (D3).
 */
const ALIASES: ReadonlyMap<string, SpeakerRole> = new Map<string, SpeakerRole>([
  ['agent', 'agent'],
  ['rep', 'agent'],
  ['representative', 'agent'],
  ['advisor', 'agent'],
  ['associate', 'agent'],
  ['operator', 'agent'],
  ['support', 'agent'],
  ['support agent', 'agent'],
  ['specialist', 'agent'],
  ['customer', 'customer'],
  ['caller', 'customer'],
  ['client', 'customer'],
  ['member', 'customer'],
  ['subscriber', 'customer'],
  ['system', 'system'],
  ['ivr', 'system'],
  ['bot', 'system'],
  ['virtual assistant', 'system'],
  ['automated', 'system'],
]);

const NUMBERED = /^speaker ?(\d{1,2})$/;
const ROLES: ReadonlySet<string> = new Set(SPEAKER_ROLES);

function key(label: string): string {
  return collapseWhitespace(label).toLowerCase();
}

/** True for exactly the four speaker roles; anything else is rejected before it reaches storage. */
export function isSpeakerRole(value: unknown): value is SpeakerRole {
  return typeof value === 'string' && ROLES.has(value);
}

/** True if a `Label:` line prefix should start a new turn. Arbitrary words like "Note:" do not. */
export function isSpeakerLabel(label: string): boolean {
  const k = key(label);
  return ALIASES.has(k) || NUMBERED.test(k);
}

/**
 * Maps a free-form speaker label to a role. Only recognised labels are kept, because free-form
 * labels are often personal names. Anything else becomes role `unknown` with no label. Numbered
 * speakers keep their number (normalised, so "Speaker 01" and "speaker 1" are the same speaker).
 */
export function normalizeSpeaker(label: string | null | undefined): { role: SpeakerRole; label: string | null } {
  if (!label) return { role: 'unknown', label: null };
  const k = key(label);
  const role = ALIASES.get(k);
  if (role !== undefined && isSpeakerRole(role)) return { role, label: k };
  const numbered = NUMBERED.exec(k);
  if (numbered) return { role: 'unknown', label: `speaker ${Number(numbered[1])}` };
  return { role: 'unknown', label: null };
}
