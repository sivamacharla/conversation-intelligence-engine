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
  { key: 'late_fee', label: 'Late fee', description: 'Questions about or disputes of a late-payment fee.', intent: 'Have a late fee removed', pattern: /\blate(?:-| )?(?:payment )?(?:fee|charge|penalty)\b|\bpenalty for (?:paying )?late\b/i },
  { key: 'billing_dispute', label: 'Billing dispute', description: 'A charge or bill amount the customer believes is wrong.', intent: 'Dispute a charge on the bill', pattern: /\b(?:over|double[- ]?)charged\b|\b(?:charged|billed) (?:me |us )?(?:twice|double|for)\b|\bcharge(?:s)? (?:of|on my|for|that|i)\b|\b(?:wrong|extra|surprise|unknown|this) charge\b|\bbill (?:went up|is (?:wrong|higher|\w+ (?:dollars|euros|pounds) higher))\b|\bdon'?t recogni[sz]e\b|\bbilled me\b|\bcobraron\b|\bfactura\b/i },
  { key: 'refund_status', label: 'Refund status', description: 'Where a promised refund is.', intent: 'Find out the status of a refund', pattern: /\brefund(?:s|ed)?\b|\breembolso\b/i },
  { key: 'fraud_report', label: 'Fraud report', description: 'Account activity the customer did not authorise.', intent: 'Report unauthorised account activity', pattern: /\b(?:in|using) my name\b|\bhacked\b|\b(?:did not|didn'?t|never) (?:place|make|made|authori[sz]e)\b|\bcharges? .{0,30}\bi didn'?t make\b|\busing my card\b/i },
  { key: 'privacy_request', label: 'Privacy request', description: 'Requests to access or delete personal data.', intent: 'Make a personal-data request', pattern: /\bcopy of (?:all )?the (?:data|information)\b|\bdelete my personal data\b|\b(?:data|information) you (?:hold|keep|have) (?:on|about)\b|\bdata you hold\b/i },
  { key: 'accessibility_request', label: 'Accessibility request', description: 'Requests for accessible formats or channels.', intent: 'Get an accessible format or channel', pattern: /\blarge print\b|\bscreen reader\b|\bhard of hearing\b|\bbraille\b/i },
  { key: 'cancellation', label: 'Cancellation request', description: 'The customer wants to cancel service.', intent: 'Cancel the service', pattern: /\bcancel(?:l?ing|l?ation)?\b|\b(?:close|end|terminate) my (?:account|contract|service|subscription)\b|\bannuler\b|\bcancelar\b/i },
  { key: 'plan_change', label: 'Plan change', description: 'Upgrading, downgrading or adding to a plan.', intent: 'Change or add to a plan', pattern: /\bupgrade\b|\bdowngrade\b|\bmore data\b|\b(?:add|adding) a second line\b|\bunlimited (?:plan|one)\b|\b(?:change|switch|move) (?:my |to )?.{0,30}\bplan\b|\b(?:cheaper|bigger|smaller|gigabyte)\b.{0,20}\bplan\b/i },
  { key: 'service_outage', label: 'Service outage', description: 'Service is down entirely.', intent: 'Get service restored after an outage', pattern: /\bdown (?:since|again|all day|for)\b|\bbeen (?:down|out)\b|\bwent down\b|\bno (?:signal|service|connection)\b|\boutage\b|\bnothing (?:is working|works)\b|\bno funciona\b|\bcoup[ée]\b|\baver[íi]a\b/i },
  { key: 'slow_connection', label: 'Slow connection', description: 'Service works but is slow or unstable.', intent: 'Fix a slow connection', pattern: /\b(?:slow|slowly|crawls?|crawling|buffering|laggy|freezing)\b|\bfraction of that\b|\b(?:va|muy) (?:muy )?lento\b/i },
  { key: 'account_access', label: 'Account access', description: 'Cannot sign in or locked out.', intent: 'Regain access to the account', pattern: /\blocked out\b|\bpassword\b|\b(?:log|sign|get back)(?:ged)? in(?:to)?\b|\bcannot access\b/i },
  { key: 'shipping_delay', label: 'Shipping delay', description: 'An order has not arrived.', intent: 'Find out where an order is', pattern: /\b(?:has not|hasn'?t|not) (?:arrived|come|shipped)\b|\btracking\b|\bwould ship\b|\b(?:package|parcel|delivery)\b/i },
  { key: 'device_setup', label: 'Device setup', description: 'Setting up or connecting a device.', intent: 'Set up or connect a device', pattern: /\bset(?:ting)?[- ]?up\b|\bto (?:connect|pair)\b|\bdisconnecting\b|\bpair(?:ing)?\b|\bverbindet sich nicht\b|\badd a second (?:thermostat|camera|device)\b/i },
];

export const PRODUCT_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ['Smart Home', /\b(thermostat|doorbell|smart plug|camera)\b/i],
  ['Streaming TV', /\b(tv|streaming|channels?)\b/i],
  ['Home Internet', /\b(internet|wifi|wi-fi|router|modem|speeds?)\b/i],
  ['Mobile Plans', /\b(phone|line|mobile|data|signal)\b/i],
];

/**
 * General-vocabulary cues. Word lists do not understand sarcasm, and are not meant to: a sarcastic
 * "wonderful" is read literally, which the evaluation reports as an error.
 */
export const SENTIMENT_RULES = {
  negative:
    /\b(?:frustrat\w*|annoy\w*|angry|furious|upset|disappoint\w*|ridiculous|terrible|awful|dreadful|horrible|useless|unacceptable|unbelievable|disgrace\w*|fed up|sick of|impatient|hate|losing patience|had enough|frightened|dissatisfied|appalling|poor service|really poor|molest[oa]|enojad[oa])\b|\bnot (?:acceptable|good enough|happy)\b|\bvery unhappy\b|\bcalled three times\b/i,
  positive: /\bthank(?:s| you) (?:so|very) much\b|\bthanks a lot\b|\bmany thanks\b|\breally helps\b|\bthanks for sorting\b|\bappreciate it\b|\b(?:perfect|great|excellent|brilliant|fantastic|amazing|lovely|wonderful|delighted|happy with)\b|\bmuchas gracias\b|\bmerci beaucoup\b|\bno complaints\b/i,
  neutral: /^(?:okay|ok|alright|all right|fine|sure|right)\b|^(?:thanks|thank you)[.!]?$|\bde acuerdo\b/i,
} as const;

/**
 * Urgency is what the customer says about time, not what the issue suggests: an outage is not
 * urgent until someone says so. "medium" needs its own cue (a stated, moderate deadline); it is not
 * a default. Cues that point both ways mean the urgency is not stated.
 */
export const URGENCY_RULES = {
  high: /\burgent(?:ly)?\b|\bimmediate(?:ly)?\b|\bright (?:away|now)\b|\bas soon as possible\b|\basap\b|\bstraight away\b|\bneed (?:it|this|that|them)?\b.{0,30}\b(?:today|tonight|now)\b|\bin (?:an hour|\d+ min(?:utes)?)\b|\bemergency\b/i,
  medium: /\b(?:within|in) (?:a|the next)? ?(?:few|couple of|next few) days\b|\bby (?:the weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|the end of the week)\b/i,
  low: /\b(?:not|isn'?t|no|nothing) (?:that |very |at all )?(?:urgent|pressing)\b|\bno (?:rush|hurry)\b|\bwhenever (?:you|it|suits)\b|\bsome day\b|\btake your time\b/i,
} as const;

/** Checked in this order within an agent turn; turns are scanned from the end of the call. */
export const RESOLUTION_RULES: ReadonlyArray<readonly ['callback_scheduled' | 'escalated' | 'unresolved' | 'resolved', RegExp]> = [
  ['callback_scheduled', /\bcall you (?:back )?(?:on|tomorrow|at)\b|\bwill (?:call|ring|phone) you\b|\bwill contact you on\b|\ble llam(?:o|ar[áa])\b/i],
  ['escalated', /\bescalat\w*|\btransferring you\b|\b(?:forwarded|routed|referred|raised it|passed (?:it|this))\b|\bopened (?:a|an) (?:fraud case|outage ticket|case|investigation)\b|\bsent this to\b|\bsend this to\b|\bsending it to\b|\basked network engineering\b|\bneed billing operations\b/i],
  ['unresolved', /\bnot able to\b|\bcannot\b|\bcan'?t\b|\bcould not\b|\bdo not (?:see|have)\b|\bnot available\b|\bstill (?:not|at|open|in transit)\b|\b(?:has|have) not (?:been|left)\b|\bnothing has been\b|\bno (?:fix|repair|eta)\b|\btry (?:it )?again\b|\bfee stands\b|\bback-ordered\b|\bneed the account holder\b|\bneed you to submit\b|\byou'?ll need to\b|\bmay be your router\b/i],
  ['resolved', /\b(?:reversed|refunded|waived|unlocked|restored|enabled|repaired|reset)\b|\bissued a credit\b|\bremoved the\b|\btaken it off\b|\bput it back\b|\bdone\b|\b(?:switched|moved) you\b|\bpushed a configuration\b|\bpaired and online\b|\b(?:was sent|shipped) today\b|\blocked the account\b|\b(?:is|have) submitted\b|\bcancelled (?:effective|the|from)\b|\b(?:is|are) (?:now )?(?:active|closed|cancelled|on)\b|\b(?:active|added|closed) now\b|\bya est[áa] reparada\b|\bapplied a\b/i],
];

/** A cue directly after a negation says the opposite ("not upset", "don't want to cancel"). */
const NEGATED = /\b(?:not|never|no longer|don'?t|do not|didn'?t|isn'?t|aren'?t|wasn'?t|without|neither|nor)\b(?:\s+(?:really|very|at all|actually|want(?:ing)? to|going to|asking(?: for| to)?|trying to|here to))*\s*$/i;

export const isNegated = (text: string, at: number): boolean => NEGATED.test(text.slice(Math.max(0, at - 50), at));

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
