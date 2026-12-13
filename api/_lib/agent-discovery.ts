/**
 * Agent discovery, compact live summary, and RFC 10008 site search for
 * Observable Lab (/api/experiment/summary and /.well-known/search).
 *
 * Public and read-only. Reads only stored public records (never secrets,
 * checkpoint paths, salts, dollar amounts, or visitor offer text) and falls
 * back gracefully when the database is unavailable so documentation search
 * still works.
 */
import { sql } from '@vercel/postgres'
import { loadGraph } from './knowledge-graph-store.js'
import { CLUSTER_LABELS, searchGraph, type KnowledgeGraph } from './knowledge-graph.js'
import { sanitizeOutput } from './sprites.js'
import { listAdapters, type TrainedAdapter } from './tinker-store.js'
import { tutorLesson, type PublicLesson } from './tinker-tutor-public.js'
import { modelDisplayName, type AgentSpecification, type ResearchMeta } from './types.js'

export const SITE_ORIGIN = 'https://observable-lab.vercel.app'
export const SEARCH_MAX_QUERY_CHARS = 200
export const SEARCH_MAX_RESULTS = 10

export interface SitePassage {
  id: string
  title: string
  section: string
  url: string
  keywords: string[]
  content: string
}

/**
 * Curated, factual reference passages for /.well-known/search. Written in
 * plain language with exact scope boundaries so external agents retrieve
 * raw context rather than hype.
 */
export const SITE_PASSAGES: readonly SitePassage[] = [
  {
    id: 'overview',
    title: 'Observable Lab Overview',
    section: 'Documentation',
    url: `${SITE_ORIGIN}/`,
    keywords: ['observable lab', 'multi-agent', 'experiment', '3d room', 'plant', 'specification', 'overview', 'what is'],
    content: [
      'Observable Lab is a live public experiment in observing how frontier AI models collaborate under structured roles.',
      'Five flagship models (Gemini 4, DeepSeek V4 Pro, Claude Fable 5.2, GPT-6 Astra, and Grok 4.7) rotate through five jobs: Planner, Executor, Challenger, Reviewer, and Commentator.',
      'The browser interface shows a 3D room with five model desks around a central plant that grows from their shared agent specification.',
      'Source repositories: https://github.com/DervinEvolve/Observable-Lab, https://github.com/DervinEvolve/AI-Agent, and https://github.com/DervinEvolve/Research-Lab.',
    ].join(' '),
  },
  {
    id: 'panel-roles',
    title: 'Model Panel, Role Rotation, and Fallbacks',
    section: 'Methodology',
    url: `${SITE_ORIGIN}/llms-full.txt`,
    keywords: ['models', 'gemini', 'deepseek', 'claude', 'gpt', 'grok', 'north', 'glm', 'rotation', 'roles', 'fallback', 'planner', 'executor', 'challenger', 'reviewer', 'commentator'],
    content: [
      'Every model takes each of the five roles once in a five-epoch block.',
      'Configured Run 2 panel: google/gemini-4-hydrogen (Gemini 4), deepseek/deepseek-v4-pro-0813 (DeepSeek V4 Pro), anthropic/claude-fable-5.2 (Claude Fable 5.2), openai/gpt-6-astra (GPT-6 Astra), and x-ai/grok-4.7 (Grok 4.7).',
      'Fallback models are anthropic/claude-sonnet-5.5 and google/gemini-3.8-flash; cross-provider fallbacks are tried first and every fallback is recorded explicitly in served_by and attribution columns.',
      'Separate wildcard experiments use cohere/north-mini-code:free (North) and z-ai/glm-5.3-prime (GLM 5.3).',
    ].join(' '),
  },
  {
    id: 'classic-loop',
    title: 'Classic Loop: Agent Specification and TypeScript Code (AI-Agent)',
    section: 'Loops',
    url: 'https://github.com/DervinEvolve/AI-Agent',
    keywords: ['ai-agent', 'classic', 'typescript', 'pull request', 'ci', 'vitest', 'typecheck', 'code', 'explorer', 'subagent', 'specification'],
    content: [
      'In the Classic loop, the five models debate and mutate a shared JSON agent specification every three hours.',
      'At most one approved mutation per epoch becomes a TypeScript pull request to DervinEvolve/AI-Agent.',
      'Before writing code, the harness passes the current main SHA, core runtime files (package.json, vitest.config.ts, agent_runtime.ts, tool_registry.ts, runtime_context.ts), and up to six files requested by explorer subagents (capped at 10 files and 48,000 characters).',
      'Pull requests cannot delete test files and merge only after Reviewer approval plus passing npm run typecheck (tsc --noEmit) and vitest in GitHub Actions.',
    ].join(' '),
  },
  {
    id: 'research-loop',
    title: 'Research Loop: Autonomous GPU Training (Research-Lab)',
    section: 'Loops',
    url: 'https://github.com/DervinEvolve/Research-Lab',
    keywords: ['research-lab', 'train.py', 'val_bpb', 'gpu', 'modal', 'autoresearch', 'karpathy', 'results.tsv', 'sandbox', 'diff'],
    content: [
      'Influenced by Karpathy autoresearch, the Research loop proposes hypotheses, edits train.py, and runs 5-minute GPU training jobs in isolated Modal sandboxes with network blocked and a read-only dataset cache.',
      'Challenger and Reviewer see the unified diff between the baseline train.py and the executed train.py.',
      'Kept changes are committed to DervinEvolve/Research-Lab along with results.tsv, lab-repeats.tsv, and per-epoch pages under wiki/.',
      'Note: val_bpb is printed by model-written train.py and recorded as experiment_stdout_unverified.',
    ].join(' '),
  },
  {
    id: 'scoring-boundaries',
    title: 'How the Lab Scores Results and Confirmation Repeats',
    section: 'Scoring',
    url: `${SITE_ORIGIN}/api/experiment/scoring`,
    keywords: ['scoring', 'confirm', 'repeat', 'noise', 'margin', 'outlier', 'val_bpb', 'unverified', 'honesty', 'mai-thinking', 'held-out'],
    content: [
      'Observable Lab separates three measurement classes: (1) Self-reported and unverified: Research val_bpb and GPU or Sprite logs are printed by model code. (2) Measured by the lab: Tinker fine-tuning held-out loss is measured by lab runner code on a hidden split. (3) Counted by the lab with model-written rubrics: Tinker RL rewards and Socratic lesson pass bands.',
      'Confirm before best: when a research run beats the current best val_bpb, the lab repeats the unchanged train.py once more. The change is kept only if the two-run mean beats the old best by more than max(0.002, 2 * measured_noise), capped at 0.05.',
      'A confirmation repeat checks run-to-run variance, not script honesty. Independent lab-held evaluation is not built yet.',
    ].join(' '),
  },
  {
    id: 'socratic-lessons',
    title: 'Socratic Lessons (tinker_tutor) Adapted from Jane Street Skill',
    section: 'Tools',
    url: `${SITE_ORIGIN}/findings.html#socratic-lessons`,
    keywords: ['socratic', 'tutor', 'tinker_tutor', 'jane street', 'skill map', 'pass band', 'lesson', 'teacher', 'lora', 'guiding question'],
    content: [
      'Socratic lessons (tinker_tutor, on by default) let the Executor write a structured lesson as plain JSON data: a topic and 4 to 10 subskills, each with a rubric, 3 to 8 practice questions, and 3 to 6 held-back questions.',
      'Teacher instructions are adapted from Jane Street MIT-licensed socratic-tutor skill. Lab code tests the untrained base model twice per question, has a teacher model ask one guiding question at a time without leaking answers (hard limit of 2,000 output tokens per teacher call, reasoning included), trains one LoRA adapter with loss masked to only the final passing assistant message, and retests every question.',
      'Pass bands (0 to 5) are computed by lab code from held-back questions only, with flags for seen-only gains, token cut-offs, fixed-phrase rubrics, and shared answers.',
    ].join(' '),
  },
  {
    id: 'tinker-training-rl',
    title: 'Tinker Fine-Tuning, RL Practice, and Visitor Offers',
    section: 'Tools',
    url: `${SITE_ORIGIN}/api/experiment/trained-chat`,
    keywords: ['tinker', 'lora', 'qwen', 'inkling', 'fine-tune', 'rl', 'reinforcement learning', 'rubric', 'trained chat', 'visitor offers', 'evidence sentry'],
    content: [
      'Models can request LoRA fine-tuning (tinker_train) or rubric-scored reinforcement learning (tinker_rl) on Qwen/Qwen3.5-4B, thinkingmachines/Inkling-2-Mini, or thinkingmachines/Inkling-2-Mini-Base through Tinker.',
      'Every trained model carries a data origin label (written by the models, public dataset, or written by visitors) and appears in the visitor chat panel with side-by-side comparison against its untrained base model.',
      'In Epoch 68, GPT-6 Astra trained Qwen/Qwen3.5-4B ("Evidence Sentry", lab/e68-ae61c0dc) on 24 examples (3 held out), reducing lab-measured held-out loss from 0.1709 to 0.0724.',
    ].join(' '),
  },
  {
    id: 'run2-findings',
    title: 'Run 2 Empirical Findings and Audit (November 2026)',
    section: 'Findings',
    url: `${SITE_ORIGIN}/findings.html`,
    keywords: ['findings', 'audit', 'run 2', 'stall', 'epoch 143', '0.6609', 'sabotage', 'control 118', 'harness', 'blind spot'],
    content: [
      'A forensic audit on 27 to 28 November 2026 across Observable-Lab, AI-Agent, and Research-Lab found zero evidence of sabotage by any model. Both loops had stalled due to concrete harness blind spots.',
      'In AI-Agent, 32 consecutive Run 2 merges created disconnected files because the coding prompt listed filenames without file contents. Passing core runtime files plus explorer-requested files immediately restored multi-file TypeScript implementations.',
      'In Research-Lab, adding unified train.py diffs for Challenger and Reviewer, automatic wiki/index.md tail updates, np.random.seed(1337), and quarantining anomalous control 118 (0.7944 vs 0.6770) broke a 36-epoch stall: Epoch 143 (GPT-6 Astra) confirmed a new best val_bpb of 0.6609 (runs 0.6600 and 0.6619).',
    ].join(' '),
  },
  {
    id: 'knowledge-graph',
    title: 'Knowledge Graph Memory and Recalls',
    section: 'Architecture',
    url: `${SITE_ORIGIN}/api/experiment/graph`,
    keywords: ['knowledge graph', 'memory', 'recall', 'conflicts', 'citations', 'notebook', 'graph'],
    content: [
      'Observable Lab builds a deterministic knowledge graph solely from stored epochs, role turns, spec elements, conflicts, cited websites, notebook notes, and code contributions.',
      'Each role receives a short memory summary and may issue up to three recall questions against the graph per epoch. Visitors and external agents can query the same graph via GET /api/experiment/graph?q=<query>.',
    ].join(' '),
  },
  {
    id: 'api-guide',
    title: 'Public Read-Only APIs and Agent Endpoints',
    section: 'API',
    url: `${SITE_ORIGIN}/.well-known/openapi.json`,
    keywords: ['api', 'endpoint', 'llms.txt', 'openapi', 'search', 'summary', 'markdown', 'json', 'agents'],
    content: [
      'External AI agents should start with GET /api/experiment/summary (compact live Markdown or JSON under 8 KB) or /.well-known/search?q=<query> (RFC 10008 GET, HEAD, and QUERY returning ranked Markdown passages).',
      'Static discovery files: /llms.txt, /llms-full.txt, /.well-known/openapi.json, /robots.txt, /sitemap.xml, and /findings.html.',
      'Other public read-only JSON routes: /api/experiment/scoring, /api/experiment/graph, /api/experiment?mode=research, /api/experiment/trained-chat, /api/experiment/code-contributions, /api/experiment/activity, and /api/experiment/lesson?slug=<slug>.',
    ].join(' '),
  },
]

export interface SearchHit {
  title: string
  section: string
  url: string
  score: number
  excerpt: string
}

export interface SearchPayload {
  query: string
  total: number
  results: SearchHit[]
}

export interface LiveSummary {
  generated_at: string
  site: string
  classic: {
    status: string
    current_epoch: number
    capabilities: number
    constraints: number
    behaviors: number
    open_conflicts: number
    code_prs_total: number
    code_prs_merged: number
    latest_headline: string | null
  } | null
  research: {
    status: string
    current_epoch: number
    best_val_bpb: number | null
    best_epoch: number | null
    baseline_val_bpb: number | null
    measurement_note: string
  } | null
  trained_adapters: Array<{
    model_id: string
    name: string | null
    kind: string
    base_model: string
    author: string
    epoch: number
    examples: number
    holdout_loss_before: number | null
    holdout_loss_after: number | null
  }>
  socratic_lesson: {
    enabled: boolean
    status: string | null
    topic: string | null
    slug: string | null
    subskills: number
    before_passed: number | null
    before_total: number | null
    after_passed: number | null
    after_total: number | null
  } | null
  links: {
    live_room: string
    findings: string
    llms_txt: string
    llms_full_txt: string
    search: string
    openapi: string
    scoring: string
    graph: string
    repos: {
      observable_lab: string
      ai_agent: string
      research_lab: string
    }
  }
}

const cleanLine = (value: unknown, max = 320): string =>
  sanitizeOutput(typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim().slice(0, max)

const tokenize = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, ' ')
    .split(/\s+/)
    .filter(token => token.length >= 2)

/** Extracts a bounded search query from GET ?q= or RFC 10008 QUERY body (plain text or JSON {"q": "..."}). */
export function parseSearchQuery(input: {
  method: string
  queryParam?: unknown
  body?: unknown
  contentType?: string
}): string {
  const fromParam = typeof input.queryParam === 'string' ? input.queryParam : ''
  let raw = fromParam
  if (!raw && input.method.toUpperCase() === 'QUERY') {
    const body = input.body
    if (typeof body === 'string') {
      const trimmed = body.trim()
      if ((input.contentType ?? '').toLowerCase().includes('application/json') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as { q?: unknown; query?: unknown }
          raw = typeof parsed.q === 'string' ? parsed.q : typeof parsed.query === 'string' ? parsed.query : ''
        } catch {
          raw = trimmed
        }
      } else {
        raw = trimmed
      }
    } else if (body && typeof body === 'object' && !Array.isArray(body)) {
      const obj = body as { q?: unknown; query?: unknown }
      raw = typeof obj.q === 'string' ? obj.q : typeof obj.query === 'string' ? obj.query : ''
    }
  }
  return cleanLine(raw, SEARCH_MAX_QUERY_CHARS)
}

/** Scores static documentation passages and optional live knowledge-graph hits for a query. */
export function searchSiteContent(
  query: string,
  graph: KnowledgeGraph | null = null,
  limit = SEARCH_MAX_RESULTS,
): SearchPayload {
  const cleaned = cleanLine(query, SEARCH_MAX_QUERY_CHARS)
  if (!cleaned) return { query: '', total: 0, results: [] }
  const needle = cleaned.toLowerCase()
  const terms = [...new Set(tokenize(cleaned))]
  const hits: SearchHit[] = []

  for (const passage of SITE_PASSAGES) {
    const titleLower = passage.title.toLowerCase()
    const kwLower = passage.keywords.join(' ').toLowerCase()
    const bodyLower = passage.content.toLowerCase()
    let score = 0
    if (titleLower.includes(needle)) score += 10
    if (kwLower.includes(needle)) score += 8
    if (bodyLower.includes(needle)) score += 6
    for (const term of terms) {
      if (titleLower.includes(term)) score += 3.5
      if (kwLower.includes(term)) score += 3
      if (bodyLower.includes(term)) score += 1.5
    }
    if (score > 0) {
      hits.push({
        title: passage.title,
        section: passage.section,
        url: passage.url,
        score: Math.round(score * 10) / 10,
        excerpt: passage.content,
      })
    }
  }

  if (graph && graph.nodes.length > 0) {
    for (const hit of searchGraph(graph, cleaned, 6)) {
      const cluster = CLUSTER_LABELS[hit.node.type] ?? hit.node.type
      const epochSuffix = hit.node.epoch !== null ? ` (Epoch ${hit.node.epoch})` : ''
      const detail = cleanLine(hit.node.detail, 420)
      hits.push({
        title: `${cleanLine(hit.node.label, 120)}${epochSuffix}`,
        section: `Live Knowledge Graph: ${cluster}`,
        url: `${SITE_ORIGIN}/api/experiment/graph?focus=${encodeURIComponent(hit.node.id)}`,
        score: Math.round(hit.score * 10) / 10,
        excerpt: detail || `${cluster} node ${hit.node.id} in the live Classic experiment graph.`,
      })
    }
  }

  hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  const capped = hits.slice(0, Math.max(1, Math.min(SEARCH_MAX_RESULTS, limit)))
  return { query: cleaned, total: hits.length, results: capped }
}

/** Formats search results as clean, token-efficient Markdown chunks with source URLs and scores. */
export function formatSearchMarkdown(payload: SearchPayload): string {
  const lines = [
    `# Observable Lab Search Results`,
    '',
    `Query: \`${payload.query}\``,
    `Matches shown: ${payload.results.length} of ${payload.total}`,
    '',
  ]
  if (!payload.results.length) {
    lines.push('No matching passages or knowledge graph nodes were found.')
    lines.push('')
    lines.push(`Browse the full directory at ${SITE_ORIGIN}/llms.txt or live state at ${SITE_ORIGIN}/api/experiment/summary.`)
    return lines.join('\n')
  }
  for (const [i, item] of payload.results.entries()) {
    lines.push(`## ${i + 1}. ${item.title}`)
    lines.push(`- Source: ${item.url}`)
    lines.push(`- Section: ${item.section}`)
    lines.push(`- Score: ${item.score}`)
    lines.push('')
    lines.push(item.excerpt)
    lines.push('')
  }
  return lines.join('\n').trimEnd() + '\n'
}

/** Reads active Classic, Research, Tinker adapter, and Socratic lesson records from Postgres. */
export async function buildLiveSummary(now: Date = new Date()): Promise<LiveSummary> {
  const summary: LiveSummary = {
    generated_at: now.toISOString(),
    site: `${SITE_ORIGIN}/`,
    classic: null,
    research: null,
    trained_adapters: [],
    socratic_lesson: null,
    links: {
      live_room: `${SITE_ORIGIN}/`,
      findings: `${SITE_ORIGIN}/findings.html`,
      llms_txt: `${SITE_ORIGIN}/llms.txt`,
      llms_full_txt: `${SITE_ORIGIN}/llms-full.txt`,
      search: `${SITE_ORIGIN}/.well-known/search?q={query}`,
      openapi: `${SITE_ORIGIN}/.well-known/openapi.json`,
      scoring: `${SITE_ORIGIN}/api/experiment/scoring`,
      graph: `${SITE_ORIGIN}/api/experiment/graph`,
      repos: {
        observable_lab: 'https://github.com/DervinEvolve/Observable-Lab',
        ai_agent: 'https://github.com/DervinEvolve/AI-Agent',
        research_lab: 'https://github.com/DervinEvolve/Research-Lab',
      },
    },
  }

  // 1. Active Classic experiment + latest commentary + code contribution counts.
  try {
    const expRow = (await sql`
      SELECT id, status, current_epoch, current_spec
      FROM experiments
      WHERE status <> 'archived'
        AND jsonb_typeof(current_spec->'meta'->'research') IS DISTINCT FROM 'object'
      ORDER BY created_at DESC
      LIMIT 1
    `).rows[0]
    if (expRow) {
      const spec = (expRow.current_spec ?? {}) as Partial<AgentSpecification>
      const caps = Array.isArray(spec.capabilities) ? spec.capabilities.filter(c => c.status !== 'pruned').length : 0
      const cons = Array.isArray(spec.constraints) ? spec.constraints.length : 0
      const behs = Array.isArray(spec.behaviors) ? spec.behaviors.length : 0
      const openConflicts = Array.isArray(spec.conflicts) ? spec.conflicts.filter(c => c.resolved !== true).length : 0
      let totalPrs = 0
      let mergedPrs = 0
      try {
        const contrib = (await sql`
          SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE merged = TRUE) AS merged
          FROM code_contributions
          WHERE experiment_id = ${expRow.id}
        `).rows[0]
        totalPrs = Number(contrib?.total) || 0
        mergedPrs = Number(contrib?.merged) || 0
      } catch {
        // code_contributions table may not exist in a fresh lab
      }
      let headline: string | null = null
      try {
        const ep = (await sql`
          SELECT commentator_output
          FROM epochs
          WHERE experiment_id = ${expRow.id}
          ORDER BY epoch_number DESC
          LIMIT 1
        `).rows[0]
        const comm = (ep?.commentator_output ?? {}) as { headline?: unknown; summary?: unknown }
        const text = cleanLine(comm.headline ?? comm.summary, 220)
        headline = text || null
      } catch {
        // non-fatal
      }
      summary.classic = {
        status: String(expRow.status ?? 'unknown'),
        current_epoch: Number(expRow.current_epoch) || 0,
        capabilities: caps,
        constraints: cons,
        behaviors: behs,
        open_conflicts: openConflicts,
        code_prs_total: totalPrs,
        code_prs_merged: mergedPrs,
        latest_headline: headline,
      }
    }
  } catch {
    // Database unavailable; keep classic null.
  }

  // 2. Active Research experiment.
  try {
    const resRow = (await sql`
      SELECT status, current_epoch, current_spec
      FROM experiments
      WHERE status <> 'archived'
        AND jsonb_typeof(current_spec->'meta'->'research') = 'object'
      ORDER BY created_at DESC
      LIMIT 1
    `).rows[0]
    if (resRow) {
      const meta = ((resRow.current_spec as AgentSpecification | null)?.meta?.research ?? {}) as Partial<ResearchMeta>
      summary.research = {
        status: String(resRow.status ?? 'unknown'),
        current_epoch: Number(resRow.current_epoch) || 0,
        best_val_bpb: typeof meta.best_bpb === 'number' && Number.isFinite(meta.best_bpb) ? meta.best_bpb : null,
        best_epoch: typeof meta.best_epoch === 'number' && Number.isFinite(meta.best_epoch) ? meta.best_epoch : null,
        baseline_val_bpb: typeof meta.baseline_bpb === 'number' && Number.isFinite(meta.baseline_bpb) ? meta.baseline_bpb : null,
        measurement_note: 'val_bpb is printed by model-written train.py (experiment_stdout_unverified); kept improvements require a confirmation repeat above the measured noise margin',
      }
    }
  } catch {
    // Database unavailable; keep research null.
  }

  // 3. Live Tinker adapters (never includes sampler_path or secrets).
  try {
    const live = await listAdapters(now, 10)
    summary.trained_adapters = live.map((item): LiveSummary['trained_adapters'][number] => {
      const a: TrainedAdapter = item.adapter
      return {
        model_id: a.model_id,
        name: a.name ?? null,
        kind: a.kind ?? 'train',
        base_model: a.base_model,
        author: a.author_name || modelDisplayName(a.author_model) || a.author_model,
        epoch: a.epoch,
        examples: a.examples,
        holdout_loss_before: a.holdout_loss_before,
        holdout_loss_after: a.holdout_loss_after,
      }
    })
  } catch {
    // Tinker tables may not exist yet.
  }

  // 4. Latest Socratic lesson summary.
  try {
    const tutor = await tutorLesson(now)
    if (tutor) {
      const l: PublicLesson | null = tutor.lesson
      summary.socratic_lesson = {
        enabled: tutor.enabled,
        status: l ? l.status : null,
        topic: l ? l.topic : null,
        slug: l ? l.slug : null,
        subskills: l ? l.subskills.length : 0,
        before_passed: l?.overall.before?.passed ?? null,
        before_total: l?.overall.before?.total ?? null,
        after_passed: l?.overall.after?.passed ?? null,
        after_total: l?.overall.after?.total ?? null,
      }
    }
  } catch {
    // Non-fatal.
  }

  return summary
}

/** Formats the live summary as compact Markdown (< 8 KB) for AI agents and crawlers. */
export function formatSummaryMarkdown(s: LiveSummary): string {
  const lines = [
    '# Observable Lab: Live Experiment Summary',
    '',
    `Generated: ${s.generated_at}`,
    `Live 3D Room: ${s.links.live_room}`,
    `Findings Report: ${s.links.findings}`,
    `Agent Search: ${s.links.search}`,
    '',
    'Observable Lab is a public experiment where five frontier AI models (Gemini 4, DeepSeek V4 Pro, Claude Fable 5.2, GPT-6 Astra, and Grok 4.7) rotate through Planner, Executor, Challenger, Reviewer, and Commentator roles.',
    '',
    '## Classic Loop (AI-Agent)',
  ]

  if (s.classic) {
    lines.push(`- Status: ${s.classic.status}`)
    lines.push(`- Current epoch: ${s.classic.current_epoch}`)
    lines.push(`- Active specification: ${s.classic.capabilities} capabilities, ${s.classic.constraints} constraints, ${s.classic.behaviors} behaviors, ${s.classic.open_conflicts} open conflicts`)
    lines.push(`- Code contributions to AI-Agent: ${s.classic.code_prs_merged} merged of ${s.classic.code_prs_total} recorded attempts`)
    if (s.classic.latest_headline) lines.push(`- Latest epoch note: ${s.classic.latest_headline}`)
  } else {
    lines.push('- No active Classic experiment record was returned right now.')
  }

  lines.push('', '## Research Loop (Research-Lab)')
  if (s.research) {
    lines.push(`- Status: ${s.research.status}`)
    lines.push(`- Current epoch: ${s.research.current_epoch}`)
    if (s.research.best_val_bpb !== null) {
      const at = s.research.best_epoch !== null ? ` (Epoch ${s.research.best_epoch})` : ''
      lines.push(`- Best confirmed val_bpb: ${s.research.best_val_bpb.toFixed(4)}${at}`)
    }
    if (s.research.baseline_val_bpb !== null) {
      lines.push(`- Baseline val_bpb: ${s.research.baseline_val_bpb.toFixed(4)}`)
    }
    lines.push(`- Measurement note: ${s.research.measurement_note}.`)
  } else {
    lines.push('- No active Research experiment record was returned right now.')
  }

  lines.push('', '## Small-Model Training (Tinker) and Socratic Lessons')
  if (s.trained_adapters.length > 0) {
    for (const a of s.trained_adapters) {
      const label = a.name ? `"${a.name}" (${a.model_id})` : a.model_id
      const loss = a.holdout_loss_before !== null && a.holdout_loss_after !== null
        ? `, held-out loss ${a.holdout_loss_before.toFixed(4)} to ${a.holdout_loss_after.toFixed(4)}`
        : ''
      lines.push(`- ${label}: ${a.kind} on ${a.base_model} by ${a.author} (Epoch ${a.epoch}, ${a.examples} examples${loss})`)
    }
  } else {
    lines.push('- No live fine-tuned Tinker adapters are currently active.')
  }

  if (s.socratic_lesson) {
    if (s.socratic_lesson.slug && s.socratic_lesson.topic) {
      const counts = s.socratic_lesson.before_passed !== null && s.socratic_lesson.after_passed !== null
        ? `, held-back passes ${s.socratic_lesson.before_passed}/${s.socratic_lesson.before_total} before to ${s.socratic_lesson.after_passed}/${s.socratic_lesson.after_total} after`
        : ''
      lines.push(`- Latest Socratic lesson: "${s.socratic_lesson.topic}" (lab/${s.socratic_lesson.slug}, status ${s.socratic_lesson.status}, ${s.socratic_lesson.subskills} subskills${counts})`)
    } else {
      lines.push(`- Socratic lessons (tinker_tutor): ${s.socratic_lesson.enabled ? 'enabled, no lesson taught yet' : 'disabled'}`)
    }
  }

  lines.push(
    '',
    '## Links and Drill-Down Endpoints',
    `- LLM directory: ${s.links.llms_txt}`,
    `- Full plain-Markdown reference: ${s.links.llms_full_txt}`,
    `- OpenAPI 3.1 spec: ${s.links.openapi}`,
    `- Scoring and confirmation status: ${s.links.scoring}`,
    `- Knowledge graph search: ${s.links.graph}?q=runtime`,
    `- Repositories: ${s.links.repos.observable_lab} | ${s.links.repos.ai_agent} | ${s.links.repos.research_lab}`,
    '',
  )
  return lines.join('\n')
}

/** Loads the active Classic knowledge graph for live search, returning null if DB is unavailable. */
export async function loadActiveGraphForSearch(): Promise<KnowledgeGraph | null> {
  try {
    const exp = (await sql`
      SELECT id FROM experiments
      WHERE status <> 'archived'
      ORDER BY (jsonb_typeof(current_spec->'meta'->'research') IS NOT DISTINCT FROM 'object'), created_at DESC
      LIMIT 1
    `).rows[0]
    if (!exp?.id) return null
    return await loadGraph(String(exp.id))
  } catch {
    return null
  }
}

/** Markdown error body for HTTP 404 responses requested with Accept: text/markdown. */
export function formatNotFoundMarkdown(rawPath: unknown): string {
  const path = cleanLine(typeof rawPath === 'string' ? rawPath : '', 180)
  const shown = path ? (path.startsWith('/') ? path : `/${path}`) : 'the requested path'
  return [
    '# 404 Not Found',
    '',
    `The page \`${shown}\` does not exist on Observable Lab.`,
    '',
    '## Useful Links',
    `- Live Experiment Summary (Markdown): ${SITE_ORIGIN}/api/experiment/summary`,
    `- Agent Directory (llms.txt): ${SITE_ORIGIN}/llms.txt`,
    `- Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
    `- Agent Search (GET, HEAD, QUERY): ${SITE_ORIGIN}/.well-known/search?q=overview`,
    `- Run 2 Findings: ${SITE_ORIGIN}/findings`,
    `- About Observable Lab: ${SITE_ORIGIN}/about`,
    `- OpenAPI 3.1 Spec: ${SITE_ORIGIN}/.well-known/openapi.json`,
    '',
  ].join('\n')
}

export const MCP_TOOLS = [
  {
    name: 'get_experiment_summary',
    description: 'Return a compact live Markdown summary of Observable Lab Classic (AI-Agent), Research-Lab GPU runs, Tinker adapters, and Socratic lessons.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'search_lab',
    description: 'Search Observable Lab documentation, Run 2 findings, scoring boundaries, and the live knowledge graph.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or natural-language question (1 to 200 characters).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'query_knowledge_graph',
    description: 'Search nodes in the live Classic experiment knowledge graph (epochs, role turns, spec elements, conflicts, citations, and code contributions).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (1 to 120 characters).' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum matches to return (default 6).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
] as const

export interface McpRpcResponse {
  status: number
  body: Record<string, unknown> | null
}

/** Read-only Streamable HTTP JSON-RPC 2.0 handler for /mcp. */
export async function handleMcpRpc(rawBody: unknown): Promise<McpRpcResponse> {
  let msg: unknown = rawBody
  if (typeof msg === 'string') {
    try {
      msg = JSON.parse(msg)
    } catch {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } } }
    }
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } } }
  }
  const req = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
  const id = req.id === undefined ? null : req.id
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return { status: 400, body: { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } } }
  }

  if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
    return { status: 202, body: null }
  }
  if (req.method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } }
  }
  if (req.method === 'initialize') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'observable-lab', version: '2.0.0' },
          instructions: 'Read-only MCP server for Observable Lab. Use get_experiment_summary for live status, search_lab for docs and findings, and query_knowledge_graph for live epoch records.',
        },
      },
    }
  }
  if (req.method === 'tools/list') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } } }
  }
  if (req.method === 'tools/call') {
    const params = req.params && typeof req.params === 'object' && !Array.isArray(req.params)
      ? req.params as { name?: unknown; arguments?: unknown }
      : {}
    const name = typeof params.name === 'string' ? params.name : ''
    const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments as Record<string, unknown>
      : {}

    if (name === 'get_experiment_summary') {
      const summary = await buildLiveSummary()
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: formatSummaryMarkdown(summary) }] } },
      }
    }
    if (name === 'search_lab') {
      const q = cleanLine(args.query, SEARCH_MAX_QUERY_CHARS)
      if (!q) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: query' }] } },
        }
      }
      const graph = await loadActiveGraphForSearch()
      const payload = searchSiteContent(q, graph)
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: formatSearchMarkdown(payload) }] } },
      }
    }
    if (name === 'query_knowledge_graph') {
      const q = cleanLine(args.query, 120)
      if (!q) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'Missing required argument: query' }] } },
        }
      }
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(10, args.limit)) : 6
      const graph = await loadActiveGraphForSearch()
      if (!graph) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'The live knowledge graph is currently unavailable. Try search_lab for documentation and findings.' }] } },
        }
      }
      const hits = searchGraph(graph, q, limit).map(h => ({
        id: h.node.id,
        type: h.node.type,
        label: cleanLine(h.node.label, 120),
        epoch: h.node.epoch,
        score: Math.round(h.score * 10) / 10,
        detail: cleanLine(h.node.detail, 360),
        url: `${SITE_ORIGIN}/api/experiment/graph?focus=${encodeURIComponent(h.node.id)}`,
      }))
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ query: q, matches: hits }, null, 2) }] } },
      }
    }
    return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${cleanLine(name, 60)}` } } }
  }

  return { status: 200, body: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${cleanLine(req.method, 60)}` } } }
}
