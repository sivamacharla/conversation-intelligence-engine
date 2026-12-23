export { criticAgent, CRITIC_VERSION, CriticInput, type CriticReason, type Verdicts } from './agents/critic';
export { DISCOVERY_CHARS_PER_CONVERSATION, DISCOVERY_VERSION, discoveryAgent, DiscoveryInput, discoveryView, mergeProposals, type DiscoveryResult, type ProposedTopic } from './agents/discovery';
export { EXTRACTION_VERSION, extractionAgent, ExtractionInput, MAX_PRODUCTS, type ExtractionDraft, type FieldResult, type FieldReview, type TopicClaim } from './agents/extraction';
export { aggregate, MIN_TREND_WINDOW_MS, type AggregateRecord, type AnalysisSummary, type ConversationMeta, type TopicSummary } from './aggregate';
export { extractWithCritic, primaryTopic, type ExtractionRecord, type TopicAssignment } from './loop';
export { mockHandlers } from './mock/handlers';
export { promptRegistry, type PromptVersion } from './registry-info';
export { ACTION_PLAN_VERSION, ActionPlan, actionPlannerAgent, PlannerInsight, validateProposal, type ValidatedProposal } from './actions';
export { CHAT_ANSWER_VERSION, CHAT_PLAN_VERSION, ChatAnswer, ChatPlan, composerAgent, MAX_TOOL_CALLS, plannerAgent, type PlannedCall } from './chat/agents';
export { answerQuestion, DECLINED_ANSWER, groundedAnswer, groundedStatements, type ChatOutcome, type ChatStatus } from './chat/pipeline';
export { comparable, compareText, factText, percent, rankText, renderAnswer, renderStatement, scopeText, supportedClaims, trendText, verifyClaim, type ClaimProblem } from './chat/statements';
export { CHAT_DIMENSIONS, CHAT_FIELDS, CHAT_METRICS, TOOL_DESCRIPTIONS, TOOL_NAMES, ToolArgs, type ChatToolBackend, type EvidenceItem, type ToolName, type ToolOutput, type ToolResult } from './chat/tools';
export { checkAnswer, INSUFFICIENT_INTRO, NO_RESULT_ANSWER, verifyClaims, type AnswerCheck, type ClaimCheck } from './chat/verify';
export { buildMessages, serialiseData, UNTRUSTED_NOTICE } from './prompts';
export { AgentInputError, repairNote, runAgent, type AgentContext, type AgentDefinition, type AgentOutcome } from './runtime/agent';
export { AgentRegistry } from './runtime/registry';
export { DECISION_RULES, DEFINITIONS, definitionsText } from './definitions';
export { inCatalogue, SEMANTIC_REASONS, semanticProblems, type MeaningInput, type SemanticReason } from './semantics';
export { seededRandom, stratifiedSample, type StratumReport } from './sampling';
export * from './schemas';
export { checkEvidence, looksLikeInjection, normalizeForDetection, sanitizeFreeText, sliceGraphemes, suspectedInjectionSegmentIds, truncateSafely, type EvidenceCheck, type Problem } from './validators';
export { analyzeConversations, discoverTaxonomy, DISCOVERY_CHUNK, EXTRACTION_MAX_CHARS, fitConversation, mapLimit, proposeTaxonomy, stratumOf, type AnalysisOptions, type AnalysisResult, type DiscoveryOutcome } from './workflow';

import { criticAgent } from './agents/critic';
import { discoveryAgent } from './agents/discovery';
import { extractionAgent } from './agents/extraction';
import { AgentRegistry } from './runtime/registry';

/** The only agents this system runs. */
export function defaultRegistry(): AgentRegistry {
  return new AgentRegistry().register(discoveryAgent).register(extractionAgent).register(criticAgent);
}
