import type { ConversationView } from '@cie/agents';
import { DEFAULT_LIMITS, normalizeRecord } from '@cie/ingestion';
import { toJsonl, type Dataset, type LabelRecord } from '../synthetic/generate';

export interface LabelledConversation {
  view: ConversationView;
  label: LabelRecord;
}

/**
 * Turns accepted synthetic rows into what agents see after ingestion: normalised, redacted and
 * segmented with the production code path. Rows the generator marks as duplicates or invalid are
 * skipped, as ingestion would skip them.
 */
export function labelledViews(dataset: Dataset): LabelledConversation[] {
  const out: LabelledConversation[] = [];
  // The upload rows exactly as a user would send them; label i describes row i + 1.
  const rows = toJsonl(dataset).trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  if (rows.length !== dataset.labels.length) throw new Error('dataset rows and labels are out of step');
  rows.forEach((fields, i) => {
    const label = dataset.labels[i]!;
    if (label.row !== i + 1) throw new Error('labels are not in row order');
    if (label.expected !== 'accept') return;
    const result = normalizeRecord({ rowNumber: i + 1, fields }, DEFAULT_LIMITS);
    if (!result.ok) return;
    const c = result.value;
    out.push({
      label,
      view: {
        id: c.externalId,
        product: c.product,
        region: c.region,
        startedAt: c.startedAt.toISOString(),
        segments: c.segments.map((s) => ({ id: `${c.externalId}#${s.index}`, index: s.index, speaker: s.speaker, text: s.text })),
      },
    });
  });
  return out;
}
