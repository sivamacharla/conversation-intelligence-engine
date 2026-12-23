/**
 * What each label means. The extractor, the critic and the people who label the evaluation sets
 * (docs/evaluation/ANNOTATION_GUIDE.md) all work from these texts, so a disagreement between them is
 * about a conversation and not about a word.
 */
export const DEFINITIONS = {
  topic: 'Why the customer got in touch, not everything that was mentioned. With several issues, the primary topic is the one the call is mainly about.',
  intent: 'What the customer wants done, as a short phrase starting with a verb.',
  product: 'The product the main issue is about, named or unmistakable from the description. A bill, a login or an account alone names none, and neither does the phone the customer happens to be calling on.',
  issue: 'The problem in one plain sentence. A question or a request without a problem is not an issue.',
  sentiment: {
    positive: 'the customer puts a good feeling into words, beyond politeness',
    negative: 'the customer puts a bad feeling into words, or shows it unmistakably; sarcasm means its opposite',
    mixed: 'both, each clearly expressed',
    neutral: 'the customer speaks but shows no feeling. "Okay", "fine", "thanks" and "bye" are politeness, not a feeling',
  },
  urgency: {
    high: 'the customer asks for action today or sooner, or says it cannot wait',
    medium: 'the customer names a deadline some days away',
    low: 'the customer says there is no hurry',
  },
  resolution: {
    resolved: 'what the customer asked for has been done or answered by the end of the call, and the customer does not say otherwise',
    unresolved: 'it has not been done: refused, not possible, left open, only advice to try something, or only a promise that it will be done',
    escalated: 'the open matter was handed to another team or person',
    callback_scheduled: 'a time was agreed at which someone will contact the customer about the open matter',
  },
  nextStep: 'What was agreed to happen after the call, and by whom.',
} as const;

/** Rules that decide the cases in between. */
export const DECISION_RULES = [
  'If part of the main request is still open at the end, it is not resolved: use what was agreed for the open part.',
  'If customer and agent disagree, the later first-hand account counts.',
  'Urgency is only what the customer says about time. A serious problem is not a statement of urgency, and signals that contradict each other mean not_mentioned.',
  'A guess about a cause, by either side, is not a fact.',
  'Speaker labels can be wrong: judge by what is said.',
] as const;

const values = (name: string, meanings: Readonly<Record<string, string>>) => `- ${name}: ${Object.entries(meanings).map(([value, meaning]) => `${value} = ${meaning}`).join('; ')}.`;

/** The definitions as they are written into a prompt. */
export const definitionsText = (): string =>
  [
    'Definitions:',
    `- topic: ${DEFINITIONS.topic}`,
    `- intent: ${DEFINITIONS.intent}`,
    `- product: ${DEFINITIONS.product}`,
    `- issue: ${DEFINITIONS.issue}`,
    values('sentiment', DEFINITIONS.sentiment),
    values('urgency', DEFINITIONS.urgency),
    values('resolution', DEFINITIONS.resolution),
    `- nextStep: ${DEFINITIONS.nextStep}`,
    'Rules:',
    ...DECISION_RULES.map((r) => `- ${r}`),
  ].join('\n');
