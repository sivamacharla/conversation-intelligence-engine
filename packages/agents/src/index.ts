export { criticAgent, CRITIC_VERSION, CriticInput, type CriticReason, type Verdicts } from './agents/critic';
export { DISCOVERY_CHARS_PER_CONVERSATION, DISCOVERY_VERSION, discoveryAgent, DiscoveryInput, discoveryView, mergeProposals, type DiscoveryResult, type ProposedTopic } from './agents/discovery';
export { EXTRACTION_VERSION, extractionAgent, ExtractionInput, type ExtractionDraft, type FieldResult, type FieldReview } from './agents/extraction';
export { aggregate, type AggregateRecord, type AnalysisSummary, type ConversationMeta, type TopicSummary } from './aggregate';
export { extractWithCritic, type ExtractionRecord } from './loop';
export { mockHandlers } from './mock/handlers';
export { buildMessages, serialiseData, UNTRUSTED_NOTICE } from './prompts';
export { AgentInputError, repairNote, runAgent, type AgentContext, type AgentDefinition, type AgentOutcome } from './runtime/agent';
export { AgentRegistry } from './runtime/registry';
export { seededRandom, stratifiedSample, type StratumReport } from './sampling';
export * from './schemas';
export { checkEvidence, looksLikeInjection, sanitizeFreeText, type EvidenceCheck, type Problem } from './validators';
export { analyzeConversations, discoverTaxonomy, DISCOVERY_CHUNK, EXTRACTION_MAX_CHARS, fitConversation, mapLimit, proposeTaxonomy, stratumOf, type AnalysisOptions, type AnalysisResult, type DiscoveryOutcome } from './workflow';

import { criticAgent } from './agents/critic';
import { discoveryAgent } from './agents/discovery';
import { extractionAgent } from './agents/extraction';
import { AgentRegistry } from './runtime/registry';

/** The only agents this system runs. */
export function defaultRegistry(): AgentRegistry {
  return new AgentRegistry().register(discoveryAgent).register(extractionAgent).register(criticAgent);
}
