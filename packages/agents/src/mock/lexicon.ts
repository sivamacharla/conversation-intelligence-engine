/**
 * Fixed keyword rules behind the mock provider. They stand in for a model so the workflow can be
 * exercised offline and deterministically. They were written with the synthetic generator's
 * vocabulary in view, so mock-mode scores on synthetic data say the plumbing works, not that any
 * model would classify real conversations this well.
 */
export interface TopicRule {
  key: string;
  label: string;
  description: string;
  intent: string;
  pattern: RegExp;
}

export const TOPIC_RULES: readonly TopicRule[] = [
  { key: 'late_fee', label: 'Late fee', description: 'Questions about or disputes of a late-payment fee.', intent: 'Have a late fee removed', pattern: /\blate fee\b/i },
  { key: 'billing_dispute', label: 'Billing dispute', description: 'A charge or bill amount the customer believes is wrong.', intent: 'Dispute a charge on the bill', pattern: /\bcharged twice\b|\bcharge of\b|\bbill went up\b|\bdon'?t recognize\b|\bbilled me\b|\bcobraron\b|\bfactura\b/i },
  { key: 'refund_status', label: 'Refund status', description: 'Where a promised refund is.', intent: 'Find out the status of a refund', pattern: /\brefund\b/i },
  { key: 'fraud_report', label: 'Fraud report', description: 'Account activity the customer did not authorise.', intent: 'Report unauthorised account activity', pattern: /\bin my name\b|\bhacked\b|\bdid not place\b/i },
  { key: 'privacy_request', label: 'Privacy request', description: 'Requests to access or delete personal data.', intent: 'Make a personal-data request', pattern: /\bcopy of all the data\b|\bdelete my personal data\b|\bdata you hold\b/i },
  { key: 'accessibility_request', label: 'Accessibility request', description: 'Requests for accessible formats or channels.', intent: 'Get an accessible format or channel', pattern: /\blarge print\b|\bscreen reader\b|\bhard of hearing\b/i },
  { key: 'cancellation', label: 'Cancellation request', description: 'The customer wants to cancel service.', intent: 'Cancel the service', pattern: /\bcancel\b/i },
  { key: 'plan_change', label: 'Plan change', description: 'Upgrading, downgrading or adding to a plan.', intent: 'Change or add to a plan', pattern: /\bupgrade\b|\bdowngrade\b|\bmore data\b|\badd a second line\b|\bunlimited plan\b/i },
  { key: 'service_outage', label: 'Service outage', description: 'Service is down entirely.', intent: 'Get service restored after an outage', pattern: /\bdown since\b|\bno signal\b|\boutage\b|\bnothing is working\b|\bno funciona\b|\bcoupé\b/i },
  { key: 'slow_connection', label: 'Slow connection', description: 'Service works but is slow or unstable.', intent: 'Fix a slow connection', pattern: /\bslow\b|\bfreezing\b|\bfraction of that\b/i },
  { key: 'account_access', label: 'Account access', description: 'Cannot sign in or locked out.', intent: 'Regain access to the account', pattern: /\blocked out\b|\bpassword reset\b|\blog in\b/i },
  { key: 'shipping_delay', label: 'Shipping delay', description: 'An order has not arrived.', intent: 'Find out where an order is', pattern: /\bhas not arrived\b|\btracking\b|\bwould ship\b/i },
  { key: 'device_setup', label: 'Device setup', description: 'Setting up or connecting a device.', intent: 'Set up or connect a device', pattern: /\bset up\b|\bto connect\b|\bdisconnecting\b|\bverbindet sich nicht\b/i },
];

export const PRODUCT_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ['Smart Home', /\b(thermostat|doorbell|smart plug|camera)\b/i],
  ['Streaming TV', /\b(tv|streaming|channels?)\b/i],
  ['Home Internet', /\b(internet|wifi|wi-fi|router|modem|speeds?)\b/i],
  ['Mobile Plans', /\b(phone|line|mobile|data|signal)\b/i],
];

export const SENTIMENT_RULES = {
  negative: /\bfrustrat\w*|\bnot acceptable\b|\bunacceptable\b|\bvery unhappy\b|\bcalled three times\b/i,
  positive: /\bthank you so much\b|\breally helps\b|\bthanks for sorting\b|\bappreciate it\b|\bperfect\b/i,
  neutral: /^(okay|alright|fine)\b/i,
} as const;

export const URGENCY_RULES = {
  high: /\boutage\b|\bdown since\b|\bhacked\b|\bin my name\b|\bwork from home\b|\bnothing is working\b|\bno signal\b/i,
  low: /\bhow do i\b|\bcan i\b|\bwhat plans\b|\bwhere is\b|\bhas my\b/i,
} as const;

/** Checked in this order within an agent turn; turns are scanned from the end of the call. */
export const RESOLUTION_RULES: ReadonlyArray<readonly ['callback_scheduled' | 'escalated' | 'unresolved' | 'resolved', RegExp]> = [
  ['callback_scheduled', /\bcall you (back )?on\b|\bwill call you\b|\bwill contact you on\b/i],
  ['escalated', /\bescalat\w*|\btransferring you\b|\bforwarded\b|\brouted\b|\bopened (a|an) (fraud case|outage ticket)\b|\bsent this to\b|\bsend this to\b|\bsending it to\b|\basked network engineering\b|\bneed billing operations\b/i],
  ['unresolved', /\bnot able to\b|\bcannot\b|\bdo not see\b|\bnot available\b|\bstill not\b|\bfee stands\b|\bback-ordered\b|\bneed the account holder\b|\bneed you to submit\b|\bmay be your router\b/i],
  ['resolved', /\breversed\b|\bissued a credit\b|\bwaived\b|\bremoved the\b|\bdone\b|\bswitched you\b|\bunlocked\b|\brestored\b|\bpushed a configuration\b|\bpaired and online\b|\bwas sent today\b|\bshipped today\b|\benabled\b|\blocked the account\b|\brequest is submitted\b|\bcancelled effective\b|\bapplied a\b/i],
];

/** The sentence of `text` that contains offset `at`, as [start, end). */
export function sentenceAt(text: string, at: number): [number, number] {
  let start = at;
  while (start > 0 && !/[.!?]\s/.test(text.slice(start - 2, start))) start--;
  let end = at;
  // A sentence ends at . ! or ? followed by whitespace or the end, so "$42.10" stays whole.
  while (end < text.length && !(/[.!?]/.test(text[end]!) && (end + 1 === text.length || /\s/.test(text[end + 1]!)))) end++;
  if (end < text.length) end++;
  while (start < end && /\s/.test(text[start]!)) start++;
  return [start, end];
}
