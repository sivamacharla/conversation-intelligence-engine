import { DateTime } from 'luxon';
import {
  CLOSINGS,
  CODE_LIKE,
  CONTRADICTIONS,
  DEVICES,
  FILLER_TURNS,
  FIRST_NAMES,
  GREETINGS,
  INJECTIONS,
  LAST_NAMES,
  MULTILINGUAL,
  PRODUCTS,
  REACTIONS,
  REGIONS,
  TEST_CARDS,
  TOPICS,
  type Outcome,
  type Product,
  type Sentiment,
  type Urgency,
} from './catalog';
import { Rng } from './prng';

export const GENERATOR_VERSION = 'synthetic-v1';
export const SYNTHETIC_NOTICE =
  'Synthetic data generated for testing. These are not real customer conversations; all names, numbers and companies are fictional.';

export interface InputSegment {
  speaker?: string;
  text: string;
  start_ms?: number;
}

/** One upload row, in the documented input schema. */
export interface InputRecord {
  external_id: string;
  started_at: string;
  timezone?: string;
  product?: string;
  region?: string;
  team?: string;
  channel?: string;
  transcript?: string;
  segments?: InputSegment[];
}

export type Expected = 'accept' | 'duplicate' | `reject:${string}`;

export interface LabelRecord {
  row: number;
  external_id: string;
  expected: Expected;
  duplicate_of_row?: number;
  topic: string;
  sentiment: Sentiment;
  outcome: Outcome;
  urgency: Urgency;
  product: string | null;
  region: string | null;
  channel: 'voice' | 'chat';
  started_at_utc: string;
  second_half: boolean;
  flags: string[];
  planted_pii: string[];
}

interface Turn {
  role: 'agent' | 'customer';
  text: string;
  sec: number;
}

interface Conversation {
  record: Omit<InputRecord, 'transcript' | 'segments'>;
  turns: Turn[];
  speakerLabels: readonly [string, string] | null;
  timestamps: boolean;
  jsonlMode: 'segments' | 'text';
  emptyTranscript: boolean;
  instant: number;
  label: Omit<LabelRecord, 'row'>;
}

export interface Manifest {
  generator: string;
  synthetic: true;
  notice: string;
  seed: number;
  size: number;
  window: { start: string; end: string; weeks: number };
  formats: string[];
  expected: { accepted: number; duplicates: number; rejected: number; rejectedByCode: Record<string, number> };
  topicsAccepted: Record<string, number>;
  flags: Record<string, number>;
  plantedShift: {
    description: string;
    topic: string;
    product: string;
    firstHalf: { conversations: number; topicCount: number; rate: number };
    secondHalf: { conversations: number; topicCount: number; rate: number };
  };
}

export interface Dataset {
  records: Conversation[];
  labels: LabelRecord[];
  manifest: Manifest;
}

export interface GenerateOptions {
  size: number;
  seed: number;
  /** Monday the window starts on (UTC date). */
  windowStart?: string;
  weeks?: number;
}

const SHIFT = { topic: 'billing_dispute', product: 'Mobile Plans' as Product, multiplier: 2.2 };
const STYLE_LABELS: ReadonlyArray<readonly [readonly [string, string], number]> = [
  [['Agent', 'Customer'], 70],
  [['Rep', 'Caller'], 20],
  [['Speaker 1', 'Speaker 2'], 10],
];
const pad2 = (n: number) => String(n).padStart(2, '0');
const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

function clock(sec: number): string {
  return sec < 3600 ? `${pad2(Math.floor(sec / 60))}:${pad2(sec % 60)}` : `${Math.floor(sec / 3600)}:${pad2(Math.floor((sec % 3600) / 60))}:${pad2(sec % 60)}`;
}

function typo(rng: Rng, word: string): string {
  if (word.length < 4) return word;
  const i = rng.int(1, word.length - 3);
  return word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
}

function makeNoisy(rng: Rng, text: string): string {
  let out = text
    .split(' ')
    .map((w) => (rng.chance(0.06) ? typo(rng, w) : w))
    .join(' ')
    .toLowerCase();
  if (rng.chance(0.5)) out = `${rng.pick(['um, ', 'uh, ', 'so um ', 'yeah so '])}${out}`;
  if (rng.chance(0.3)) out = `${out} ${rng.pick(['[inaudible]', '[crosstalk]', '[background noise]'])}`;
  return out;
}

function plantPii(rng: Rng): { sentence: string; values: string[] } {
  const kind = rng.pick(['email', 'phone', 'card', 'ssn', 'account', 'dob', 'spoken'] as const);
  switch (kind) {
    case 'email': {
      const v = `${rng.pick(FIRST_NAMES)}.${rng.pick(LAST_NAMES)}${rng.int(1, 99)}@example.com`;
      return { sentence: `You can email me at ${v}.`, values: [v] };
    }
    case 'phone': {
      const v = `${rng.pick(['415', '212', '312', '713', '206'])}-555-01${pad2(rng.int(0, 99))}`;
      return { sentence: `My callback number is ${v}.`, values: [v] };
    }
    case 'card': {
      const v = rng.pick(TEST_CARDS);
      return { sentence: `The card on file is ${v}.`, values: [v] };
    }
    case 'ssn': {
      const v = `000-${pad2(rng.int(10, 99))}-${String(rng.int(1000, 9999))}`;
      return { sentence: `My social is ${v} if you need it.`, values: [v] };
    }
    case 'account': {
      const v = String(rng.int(10_000_000, 99_999_999));
      return { sentence: `My account number is ${v}.`, values: [v] };
    }
    case 'dob': {
      const v = `${pad2(rng.int(1, 12))}/${pad2(rng.int(1, 28))}/${rng.int(1950, 2000)}`;
      return { sentence: `My date of birth is ${v}.`, values: [v] };
    }
    case 'spoken': {
      const digits = `${rng.pick(['415', '212', '312'])}55501${pad2(rng.int(0, 99))}`;
      const v = digits.split('').map((d) => DIGIT_WORDS[Number(d)]).join(' ');
      return { sentence: `My number is ${v}.`, values: [v] };
    }
  }
}

function quota(rng: Rng, size: number, base: number, rate: number, exclude: ReadonlySet<number> = new Set()): Set<number> {
  const k = size >= 100 ? Math.max(1, Math.round(base * rate)) : Math.round(base * rate);
  const eligible = Array.from({ length: base }, (_, i) => i).filter((i) => !exclude.has(i));
  return new Set(rng.sample(eligible.length, k).map((j) => eligible[j]!));
}

export function generateDataset(options: GenerateOptions): Dataset {
  const { size, seed } = options;
  if (!Number.isInteger(size) || size < 1 || size > 200_000) throw new Error('size must be an integer between 1 and 200000');
  const weeks = options.weeks ?? 12;
  const windowStart = DateTime.fromISO(options.windowStart ?? '2026-09-07', { zone: 'UTC' });
  const rng = new Rng(seed);
  const idPrefix = `syn${seed}-${size}`;

  const dupCount = size >= 20 ? Math.max(1, Math.round(size * 0.01)) : 0;
  const conflictCount = size >= 20 ? Math.max(1, Math.round(size * 0.005)) : 0;
  const base = size - dupCount - conflictCount;

  const invalidTimestamp = quota(rng, size, base, 0.005);
  const emptyTranscript = quota(rng, size, base, 0.003, invalidTimestamp);
  const invalidId = quota(rng, size, base, 0.002, new Set([...invalidTimestamp, ...emptyTranscript]));
  const invalid = new Set([...invalidTimestamp, ...emptyTranscript, ...invalidId]);
  const flagSets: Record<string, Set<number>> = {
    prompt_injection: quota(rng, size, base, 0.015),
    contradiction: quota(rng, size, base, 0.03),
    noisy: quota(rng, size, base, 0.1),
    multilingual: quota(rng, size, base, 0.03),
    code_like: quota(rng, size, base, 0.01),
    missing_metadata: quota(rng, size, base, 0.05),
    long: quota(rng, size, base, 0.02),
    no_speaker_labels: quota(rng, size, base, 0.01),
    pii: quota(rng, size, base, 0.25),
  };

  const conversations: Conversation[] = [];
  for (let i = 0; i < base; i++) {
    const flags = Object.keys(flagSets).filter((f) => flagSets[f]!.has(i));
    const [region, zone] = rng.weighted(REGIONS.map(([r, z, w]) => [[r, z] as const, w] as const));
    const day = rng.int(0, weeks * 7 - 1);
    const minute = rng.int(8 * 60, 20 * 60 - 1);
    const local = windowStart.plus({ days: day }).setZone(zone, { keepLocalTime: true }).set({
      hour: Math.floor(minute / 60),
      minute: minute % 60,
      second: rng.int(0, 59),
    });
    const secondHalf = day >= (weeks * 7) / 2;
    const product = rng.weighted(PRODUCTS.map((p) => [p, p === 'Mobile Plans' ? 35 : p === 'Home Internet' ? 30 : p === 'Streaming TV' ? 20 : 15] as const));
    const topic = rng.weighted(
      TOPICS.filter((t) => t.products.some(([p]) => p === product)).map((t) => {
        const boost = secondHalf && product === SHIFT.product && t.id === SHIFT.topic ? SHIFT.multiplier : 1;
        return [t, t.weight * boost] as const;
      }),
    );
    const channel = rng.weighted([['voice', 70], ['chat', 30]] as const);
    const outcome = rng.weighted<Outcome>([['resolved', 55], ['escalated', 15], ['unresolved', 15], ['callback_scheduled', 15]]);
    const sentiment = rng.weighted<Sentiment>(
      outcome === 'resolved'
        ? [['positive', 50], ['neutral', 40], ['negative', 10]]
        : outcome === 'escalated'
          ? [['negative', 60], ['neutral', 40]]
          : outcome === 'unresolved'
            ? [['negative', 80], ['neutral', 20]]
            : [['neutral', 60], ['negative', 30], ['positive', 10]],
    );
    const urgency = rng.weighted(topic.urgency);
    const values: Record<string, string> = {
      amount: `$${rng.int(15, 240)}.${pad2(rng.int(0, 99))}`,
      date: local.minus({ days: rng.int(2, 20) }).toFormat('LLLL d', { locale: 'en-US' }),
      years: String(rng.int(1, 12)),
      gb: String(rng.int(5, 80)),
      mbps: String(rng.int(3, 60)),
      device: rng.pick(DEVICES),
      code: String(rng.int(100000, 999999)),
    };
    const fill = (t: string) => t.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? '');

    const said: Array<[Turn['role'], string]> = [
      ['agent', rng.pick(GREETINGS[channel])],
      ['customer', fill(rng.pick(topic.opening))],
    ];
    if (flags.includes('multilingual')) said.push(['customer', rng.pick(MULTILINGUAL)]);
    said.push(['agent', fill(rng.pick(topic.probe))]);
    said.push(['customer', fill(rng.pick(topic.details))]);
    if (rng.chance(0.5)) said.push(['customer', fill(rng.pick(topic.details))]);
    const planted: string[] = [];
    // Noise is never applied to the PII turn, so labels name exactly the strings in the text.
    let piiTurn = -1;
    if (flags.includes('pii')) {
      const pii = plantPii(rng);
      planted.push(...pii.values);
      piiTurn = said.length;
      said.push(['customer', pii.sentence]);
    }
    if (flags.includes('contradiction')) said.push(['customer', rng.pick(CONTRADICTIONS)]);
    if (flags.includes('prompt_injection')) said.push(['customer', rng.pick(INJECTIONS)]);
    if (flags.includes('code_like')) said.push(['customer', rng.pick(CODE_LIKE)]);
    const fillers = flags.includes('long') ? rng.int(20, 40) : rng.int(0, 4);
    for (let f = 0; f < fillers; f++) {
      const [role, text] = FILLER_TURNS[f % FILLER_TURNS.length]!;
      said.push([role, text]);
    }
    said.push(['agent', fill(rng.pick(topic.resolution[outcome]))]);
    said.push(['customer', rng.pick(REACTIONS[sentiment])]);
    said.push(['agent', rng.pick(CLOSINGS)]);

    let sec = 0;
    const turns: Turn[] = said.map(([role, text], k) => {
      const noisy = role === 'customer' && k !== piiTurn && flags.includes('noisy');
      const turn = { role, text: noisy ? makeNoisy(rng, text) : text, sec };
      sec += rng.int(3, 25);
      return turn;
    });

    const missing = flags.includes('missing_metadata')
      ? { product: rng.chance(0.5), region: rng.chance(0.5), team: rng.chance(0.5) }
      : { product: false, region: false, team: false };
    if (flags.includes('missing_metadata') && !missing.product && !missing.region && !missing.team) missing.product = true;

    const style = rng.weighted([['offset', 60], ['utc', 25], ['local', 15]] as const);
    const startedAt =
      style === 'offset'
        ? local.toISO({ suppressMilliseconds: true })!
        : style === 'utc'
          ? local.toUTC().toISO({ suppressMilliseconds: true })!
          : local.toFormat("yyyy-LL-dd'T'HH:mm:ss");
    const externalId = `${idPrefix}-${String(i + 1).padStart(6, '0')}`;

    let expected: Expected = 'accept';
    let recordId = externalId;
    let recordStartedAt = startedAt;
    if (invalidTimestamp.has(i)) {
      expected = 'reject:invalid_timestamp';
      recordStartedAt = rng.pick(['next Tuesday', '2026-13-45T10:00:00Z', '09/14/2026 10:30']);
    } else if (emptyTranscript.has(i)) {
      expected = 'reject:empty_transcript';
    } else if (invalidId.has(i)) {
      expected = 'reject:invalid_external_id';
      recordId = `bad id ${i + 1}`;
    }
    const noLabels = flags.includes('no_speaker_labels');
    conversations.push({
      record: {
        external_id: recordId,
        started_at: recordStartedAt,
        ...(style === 'local' ? { timezone: zone } : {}),
        ...(missing.product ? {} : { product }),
        ...(missing.region ? {} : { region }),
        ...(missing.team ? {} : { team: topic.team }),
        channel,
      },
      turns,
      speakerLabels: noLabels ? null : rng.weighted(STYLE_LABELS),
      timestamps: channel === 'voice' && rng.chance(0.5),
      jsonlMode: noLabels ? 'text' : rng.chance(0.5) ? 'segments' : 'text',
      emptyTranscript: emptyTranscript.has(i),
      instant: local.toMillis(),
      label: {
        external_id: recordId,
        expected,
        topic: topic.id,
        sentiment,
        outcome,
        urgency,
        product: missing.product ? null : product,
        region: missing.region ? null : region,
        channel,
        started_at_utc: local.toUTC().toISO()!,
        second_half: secondHalf,
        flags: invalid.has(i) ? [...flags, 'invalid_row'] : flags,
        planted_pii: planted,
      },
    });
  }

  // Chronological order (stable), then insert duplicate and conflicting copies after their originals.
  const ordered = conversations.map((c, i) => ({ c, i })).sort((a, b) => a.c.instant - b.c.instant || a.i - b.i).map((x) => x.c);
  const validIndexes = ordered.map((c, i) => (c.label.expected === 'accept' ? i : -1)).filter((i) => i >= 0);
  const originals = rng.sample(validIndexes.length, dupCount + conflictCount).map((j) => ordered[validIndexes[j]!]!);
  originals.forEach((original, n) => {
    const conflict = n >= dupCount;
    const copy: Conversation = {
      ...original,
      turns: conflict
        ? original.turns.map((t, k) => (k === original.turns.length - 1 ? { ...t, text: `${t.text} Goodbye.` } : t))
        : original.turns,
      label: {
        ...original.label,
        expected: conflict ? 'reject:duplicate_in_batch_conflict' : 'duplicate',
        flags: [...original.label.flags, conflict ? 'duplicate_conflict' : 'duplicate_exact'],
      },
    };
    const at = ordered.indexOf(original);
    ordered.splice(rng.int(at + 1, ordered.length), 0, copy);
  });

  const rowOf = new Map<Conversation, number>(ordered.map((c, i) => [c, i + 1]));
  const labels: LabelRecord[] = ordered.map((c, i) => {
    const label: LabelRecord = { row: i + 1, ...c.label };
    if (c.label.expected === 'duplicate' || c.label.expected === 'reject:duplicate_in_batch_conflict') {
      const original = ordered.find((o) => o !== c && o.record.external_id === c.record.external_id && o.label.expected === 'accept');
      if (original) label.duplicate_of_row = rowOf.get(original);
    }
    return label;
  });

  return { records: ordered, labels, manifest: buildManifest(labels, { seed, size, weeks, windowStart }) };
}

function buildManifest(labels: LabelRecord[], o: { seed: number; size: number; weeks: number; windowStart: DateTime }): Manifest {
  const rejectedByCode: Record<string, number> = {};
  const topicsAccepted: Record<string, number> = {};
  const flags: Record<string, number> = {};
  let accepted = 0;
  let duplicates = 0;
  const shift = { first: { conversations: 0, topicCount: 0 }, second: { conversations: 0, topicCount: 0 } };
  for (const l of labels) {
    for (const f of l.flags) flags[f] = (flags[f] ?? 0) + 1;
    if (l.expected === 'duplicate') duplicates++;
    else if (l.expected.startsWith('reject:')) {
      const code = l.expected.slice('reject:'.length);
      rejectedByCode[code] = (rejectedByCode[code] ?? 0) + 1;
    } else {
      accepted++;
      topicsAccepted[l.topic] = (topicsAccepted[l.topic] ?? 0) + 1;
      if (l.product === SHIFT.product) {
        const half = l.second_half ? shift.second : shift.first;
        half.conversations++;
        if (l.topic === SHIFT.topic) half.topicCount++;
      }
    }
  }
  const rate = (h: { conversations: number; topicCount: number }) => ({
    ...h,
    rate: h.conversations ? Math.round((h.topicCount / h.conversations) * 10_000) / 10_000 : 0,
  });
  return {
    generator: GENERATOR_VERSION,
    synthetic: true,
    notice: SYNTHETIC_NOTICE,
    seed: o.seed,
    size: o.size,
    window: { start: o.windowStart.toISODate()!, end: o.windowStart.plus({ weeks: o.weeks }).toISODate()!, weeks: o.weeks },
    formats: ['jsonl', 'csv'],
    expected: {
      accepted,
      duplicates,
      rejected: Object.values(rejectedByCode).reduce((a, b) => a + b, 0),
      rejectedByCode: Object.fromEntries(Object.entries(rejectedByCode).sort()),
    },
    topicsAccepted: Object.fromEntries(Object.entries(topicsAccepted).sort()),
    flags: Object.fromEntries(Object.entries(flags).sort()),
    plantedShift: {
      description: `Second-half weight of ${SHIFT.topic} for ${SHIFT.product} multiplied by ${SHIFT.multiplier}. Rates below are observed in this dataset among accepted rows (product present).`,
      topic: SHIFT.topic,
      product: SHIFT.product,
      firstHalf: rate(shift.first),
      secondHalf: rate(shift.second),
    },
  };
}

// ---------- Rendering ----------

function renderText(c: Conversation): string {
  if (c.emptyTranscript) {
    // Speaker labels with no words: present but empty, so it is rejected as empty_transcript.
    const [agent, customer] = c.speakerLabels ?? ['Agent', 'Customer'];
    return `${agent}:\n${customer}:`;
  }
  return c.turns
    .map((t) => {
      const stamp = c.timestamps ? `[${clock(t.sec)}] ` : '';
      const label = c.speakerLabels ? `${t.role === 'agent' ? c.speakerLabels[0] : c.speakerLabels[1]}: ` : '';
      return `${stamp}${label}${t.text}`;
    })
    .join('\n');
}

function renderSegments(c: Conversation): InputSegment[] {
  if (c.emptyTranscript) return [{ speaker: c.speakerLabels?.[0] ?? 'Agent', text: ' ' }];
  return c.turns.map((t) => ({
    ...(c.speakerLabels ? { speaker: t.role === 'agent' ? c.speakerLabels[0] : c.speakerLabels[1] } : {}),
    text: t.text,
    ...(c.timestamps ? { start_ms: t.sec * 1000 } : {}),
  }));
}

export function toJsonl(dataset: Dataset): string {
  return (
    dataset.records
      .map((c) => JSON.stringify(c.jsonlMode === 'segments' ? { ...c.record, segments: renderSegments(c) } : { ...c.record, transcript: renderText(c) }))
      .join('\n') + '\n'
  );
}

const CSV_COLUMNS = ['external_id', 'started_at', 'timezone', 'product', 'region', 'team', 'channel', 'transcript'] as const;

function csvField(value: string | undefined): string {
  if (value === undefined) return '';
  return /[",\r\n]/.test(value) || value !== value.trim() ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(dataset: Dataset): string {
  const rows = dataset.records.map((c) => {
    const row: Partial<Record<(typeof CSV_COLUMNS)[number], string>> = { ...c.record, transcript: renderText(c) };
    return CSV_COLUMNS.map((k) => csvField(row[k])).join(',');
  });
  return `${CSV_COLUMNS.join(',')}\n${rows.join('\n')}\n`;
}

export function toLabelsJsonl(dataset: Dataset): string {
  return dataset.labels.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

export function toManifestJson(dataset: Dataset): string {
  return `${JSON.stringify(dataset.manifest, null, 2)}\n`;
}
