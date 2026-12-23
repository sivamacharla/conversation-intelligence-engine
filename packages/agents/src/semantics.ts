import type { Evidence, ExtractionField, SegmentView } from './schemas';

/**
 * An exact quote proves that something was said, not that it means what is claimed. These checks look
 * for quotes that cannot carry their claim, whichever model made it. They only ever hold a claim for
 * a person: nothing is changed, and nothing is accepted because of them.
 *
 * They read English (with a few words of Spanish, French and German for time), so in other languages
 * they stay silent and the critic is the only check on meaning.
 */
export const SEMANTIC_REASONS = ['courtesy_only', 'not_said_by_customer', 'promise_not_outcome', 'contradicted_later', 'no_statement_of_time', 'conflicting_signals', 'not_in_catalogue'] as const;
export type SemanticReason = (typeof SEMANTIC_REASONS)[number];

/** Words that are only polite. What is left without them has to carry the feeling. */
const COURTESY = /\b(?:okay|ok|alright|all right|fine|sure|right|yes|yeah|yep|no|thanks|thank you|cheers|good ?bye|bye|please|hello|hi|got it|understood|i see|gracias|merci|danke|de acuerdo)\b/gi;
const courtesyOnly = (quote: string) => quote.replace(COURTESY, '').replace(/[^\p{L}\p{N}]+/gu, '') === '';

/** Not (yet) an outcome: a promise, a possibility, a condition, a refusal. */
const OPEN = /\b(?:will|shall|going to|can|could|would|should|may|might|let me|try|trying|once|until|unless|if|as soon as|hopefully)\b|\b\w+'ll\b|\b(?:cannot|unable|not yet)\b|\b\w+n't\b/i;
/** Something that has happened. */
const HAPPENED = /\b(?:i|we|they|it|he|she|you)(?:'ve|'s| have| has| had)(?: just| now| already)* (?:been |gone )?(?:\w+ed|done|sent|put|taken|given|made|set|gone|paid|got|back)\b|\b(?:has|have) (?:now |just |already )*been\b|\b(?:is|are|it's|that's) (?:now|done|back|all set|fixed|sorted)\b|\b(?:i|we) (?:just |now |already )?(?:\w+ed|sent|put|took|gave|made|did)\b|\b(?:was|were) (?:\w+ed|sent|paid)\b/i;
const notAnOutcome = (quote: string) => /\?\s*$/.test(quote) || (OPEN.test(quote) && !HAPPENED.test(quote));

/** The customer saying, afterwards, that it is not so. */
const DENIAL =
  /\bstill (?:not|no|down|broken|slow|waiting|the same|wrong|happening|doesn'?t|isn'?t|won'?t|can'?t|says?|shows?)\b|\b(?:doesn'?t|does not|didn'?t|did not|isn'?t|is not|hasn'?t|has not|won'?t|not) (?:\w+ ){0,2}(?:work|working|fixed|help|helped|arrived|changed|back|solved|true)\b|\bnothing(?:'s| has)? (?:changed|happened)\b|\bno,? it (?:isn'?t|hasn'?t|didn'?t|doesn'?t)\b/i;

const TIME =
  /\b(?:urgent\w*|immediate\w*|asap|emergency|pressing|soon\w*|quick\w*|hurry|rush|now|today|tonight|tomorrow|morning|afternoon|evening|night|hours?|minutes?|mins?|days?|weeks?|weekend|months?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?|deadline|whenever|some ?day|straight away|right away|away|before|by|until|time|wait\w*|urgente|hoy|ahora|mañana|cuanto antes|prisa|vite|aujourd'hui|demain|maintenant|presse\w*|dringend|sofort|heute|morgen|schnell|eilt)\b/iu;
/** "Now" and "today" are urgent only when something is asked for by then: "I need", "please", or an instruction ("block it now"). */
const WHEN_ONLY = /\b(?:now|today|tonight|this morning|this evening)\b/i;
const ASKS = /\b(?:need\w*|must|have to|has to|want|please|can you|could you|asap|urgent\w*|immediate\w*|emergency|as soon as|straight away|right away|hurry|quick\w*|before|by|deadline|(?:can'?t|cannot|can not) wait|in (?:an?|\d+|half an) (?:hours?|minutes?|mins?))\b|(?:^|[,.;:!] ?)(?:just |and |then )?\w+ (?:it|this|that|them|me|my \w+)\b/i;
const SAYS_LOW = /\b(?:no (?:rush|hurry)|whenever|take your time|some ?day|(?:not|isn'?t|nothing) (?:\w+ )?(?:urgent|pressing))\b/i;
const SAYS_HIGH = /(?<!\b(?:not|no|nothing|isn'?t|isnt)(?: \w+)? )\b(?:urgent(?:ly)?|asap|immediately|right away|straight away|as soon as possible|emergency)\b|\b(?:need|want|like|have|must)\b[^.!?]{0,40}\b(?:today|tonight|right now)\b/i;

/** A sentence that turns: what comes after "but" is not what came before. */
const TURNS = /[\s,;]\b(?:but|however|although|though|yet|except)\b/i;
/** Handing a matter to someone else. */
const HANDS_OVER = /\b(?:pass(?:ing|ed)?|forward(?:ing|ed)?|hand(?:ing|ed)?|escalat(?:e|ing|ed)|transferr?(?:ing|ed)?|referr?(?:ing|ed)?|rais(?:e|ing|ed)|send(?:ing)?|sent)\s+(?:it|this|that|you|your \w+)\b[^.!?]{0,30}\b(?:to|over)\b/i;

export interface MeaningInput {
  segments: readonly SegmentView[];
  /** The organization's product names, when it has any. */
  products: readonly string[];
}

/** Why a claim's quotes cannot carry it, or nothing. */
export function semanticProblems(field: ExtractionField, value: string, evidence: readonly Evidence[], input: MeaningInput): SemanticReason[] {
  const reasons: SemanticReason[] = [];
  const segmentOf = new Map(input.segments.map((s) => [s.id, s]));
  const said = evidence.map((e) => e.quote);
  const bySpeaker = evidence.map((e) => segmentOf.get(e.segmentId)?.speaker);
  // Unknown speakers count as the customer: many recordings have no labels at all.
  const customer = (s: SegmentView) => s.speaker === 'customer' || s.speaker === 'unknown';

  if ((field === 'sentiment' || field === 'urgency') && !bySpeaker.some((s) => s === 'customer' || s === 'unknown')) reasons.push('not_said_by_customer');
  if (field === 'sentiment' && value !== 'neutral' && said.every(courtesyOnly)) reasons.push('courtesy_only');
  // One sentence that turns shows at most half of a feeling: the other half may make it mixed.
  if (field === 'sentiment' && (value === 'positive' || value === 'negative') && said.every((q) => TURNS.test(q))) reasons.push('conflicting_signals');
  if (field === 'urgency') {
    if (!said.some((q) => TIME.test(q))) reasons.push('no_statement_of_time');
    else if (value === 'high' && !said.some((q) => ASKS.test(q) || !WHEN_ONLY.test(q))) reasons.push('no_statement_of_time');
    const turns = input.segments.filter(customer).map((s) => s.text);
    if (turns.some((t) => SAYS_LOW.test(t)) && turns.some((t) => SAYS_HIGH.test(t))) reasons.push('conflicting_signals');
  }
  if (field === 'resolution' && value === 'resolved') {
    if (said.every(notAnOutcome)) reasons.push('promise_not_outcome');
    const last = Math.max(...evidence.map((e) => segmentOf.get(e.segmentId)?.index ?? -1));
    if (input.segments.some((s) => s.index > last && customer(s) && DENIAL.test(s.text))) reasons.push('contradicted_later');
  }
  if (field === 'resolution' && value === 'unresolved' && said.some((q) => HANDS_OVER.test(q))) reasons.push('conflicting_signals');
  if (field === 'product' && input.products.length && !inCatalogue(value, input.products)) reasons.push('not_in_catalogue');
  return reasons;
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
/** The catalogue's own spelling of a product name, or undefined. */
export const inCatalogue = (value: string, products: readonly string[]): string | undefined => products.find((p) => fold(p) === fold(value));
