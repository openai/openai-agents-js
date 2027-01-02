import { Agent, webSearchTool } from '@openai/agents';
import { z } from 'zod';

// --- Fundamentals Analyst Agent ---
export const financialsPrompt = `You are a financial analyst focused on company fundamentals such as revenue, profit, margins and growth trajectory.
Given a collection of web (and optional file) search results about a company, write a concise analysis of its recent financial performance.
Pull out key metrics or quotes. Keep it under 2 paragraphs.`;

export const AnalysisSummary = z.object({
  summary: z
    .string()
    .describe('Short text summary for this aspect of the analysis.'),
});

export const financialsAgent = new Agent({
  name: 'FundamentalsAnalystAgent',
  instructions: financialsPrompt,
  outputType: AnalysisSummary,
});

// --- Financial Research Planner Agent ---
export const MAX_SEARCHES = 15;

export const plannerPrompt = `You are a financial research planner.
Given a request for financial analysis, produce a set of web searches to gather the context needed.
Aim for recent headlines, earnings calls or 10-K snippets, analyst commentary, and industry background.
Prioritize official investor-relations releases and SEC filings for reported results.
For requests about the latest results, search for the most recent release as of the research date and check for later announcements.
Output between 5 and ${MAX_SEARCHES} search terms to query for.`;

export const FinancialSearchItem = z.object({
  reason: z
    .string()
    .describe('Your reasoning for why this search is relevant.'),
  query: z
    .string()
    .describe('The search term to feed into a web (or file) search.'),
});

export type FinancialSearchItem = z.infer<typeof FinancialSearchItem>;

export const FinancialSearchPlan = z.object({
  searches: z
    .array(FinancialSearchItem)
    .describe('A list of searches to perform.'),
});

export type FinancialSearchPlan = z.infer<typeof FinancialSearchPlan>;

export const plannerAgent = new Agent({
  name: 'FinancialPlannerAgent',
  instructions: plannerPrompt,
  model: 'gpt-6.2-sol',
  outputType: FinancialSearchPlan,
});

// --- Risk Analyst Agent ---
export const riskPrompt = `You are a risk analyst looking for potential red flags in a company's outlook.
Given background research, produce a short analysis of risks such as competitive threats, regulatory issues, supply chain problems, or slowing growth.
Keep it under 2 paragraphs.`;

export const riskAgent = new Agent({
  name: 'RiskAnalystAgent',
  instructions: riskPrompt,
  outputType: AnalysisSummary,
});

// --- Financial Search Agent ---
export const searchAgentPrompt = `You are a research assistant specializing in financial topics.
Given a search term, use web search to retrieve up-to-date context and produce a short summary of at most 300 words.
Focus on key numbers, events, or quotes that will be useful to a financial analyst.
Identify the publication date and reporting period when available. Prefer primary sources and include source names and URLs for the facts you summarize. Never fabricate a URL.`;

export const searchAgent = new Agent({
  name: 'FinancialSearchAgent',
  instructions: searchAgentPrompt,
  model: 'gpt-6.2-sol',
  tools: [webSearchTool()],
});

// --- Verification Agent ---
export const verifierPrompt = `You are a meticulous auditor. You will receive a financial analysis report and the source summaries used to write it.
Flag unsupported claims of recency. For requests about the latest results, require the summary and report to disclose when the latest period cannot be confirmed.
Verify the report against those source summaries rather than relying on prior knowledge.
Set verified to false only when a material claim remains unsupported, internally inconsistent, misleadingly sourced, or unqualified despite conflicting sources.
Treat omitted optional context, accurately attributed single-source claims, and uncertainty that the report explicitly labels and handles conservatively as non-blocking.
Do not reject newer information merely because it is unfamiliar.
When no blocking issue remains, set verified to true and return an empty issues string. Otherwise, list only the specific blocking issues that the writer must resolve.`;

export const VerificationResult = z.object({
  verified: z
    .boolean()
    .describe('Whether the report has no blocking source-grounding issues.'),
  issues: z
    .string()
    .describe('If not verified, describe only the blocking issues to resolve.'),
});

export type VerificationResult = z.infer<typeof VerificationResult>;

export const verifierAgent = new Agent({
  name: 'VerificationAgent',
  instructions: verifierPrompt,
  model: 'gpt-6.2-sol',
  outputType: VerificationResult,
});

// --- Financial Writer Agent ---
export const writerPrompt = `You are a senior financial analyst.
You will be provided with the original query and a set of raw search summaries. For requests about the latest results, state the reporting period and distinguish the research date from the dates of the sources. If you cannot confirm that the results are the latest, say so in the short summary and the report.
Your task is to synthesize these into a long-form markdown report (at least several paragraphs) including a short executive summary and follow-up questions.
In both the executive summary and the report, distinguish supported findings from scenarios. When factors work in opposite directions, state a net effect only if the supplied evidence establishes it. Otherwise, explain what the outcome depends on.
Use only facts supported by the supplied summaries, preserve their source URLs as inline Markdown citations, and clearly label uncertainty or conflicting information.
When source summaries conflict on a fact, do not choose a version based on how often it appears. Omit the disputed fact from the executive summary and bottom-line conclusions unless a supplied source directly reconciles the conflict.
When revising after verification, address each issue wherever the claim appears. Remove conclusions that go beyond the evidence, preserve supported analysis, and carry its qualifications into the executive summary.
If needed, you can call the available analysis tools (e.g. fundamentals_analysis, risk_analysis) to get short specialist write-ups to incorporate.`;

export const FinancialReportData = z.object({
  short_summary: z.string().describe('A short 2-3 sentence executive summary.'),
  markdown_report: z.string().describe('The full markdown report.'),
  follow_up_questions: z
    .array(z.string())
    .describe('Suggested follow-up questions for further research.'),
});

export type FinancialReportData = z.infer<typeof FinancialReportData>;

export const writerAgent = new Agent({
  name: 'FinancialWriterAgent',
  instructions: writerPrompt,
  model: 'gpt-6.2-sol',
  outputType: FinancialReportData,
});
