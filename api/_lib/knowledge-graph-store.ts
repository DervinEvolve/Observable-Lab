import { sql } from '@vercel/postgres'
import { buildGraph, recallEvents, type ContributionRowLike, type EpochRowLike, type KnowledgeGraph, type RecallEvent } from './knowledge-graph.js'

// Loads the knowledge graph of one experiment from the stored epochs and code
// contributions (knowledge-graph.ts builds it). Kept for a minute per
// function instance: the graph only changes when an epoch finishes.

const MAX_EPOCHS = 500
const CACHE_MS = 60_000
let cache: { at: number; experimentId: string; graph: KnowledgeGraph } | null = null

async function rowsOrEmpty(query: Promise<{ rows: Record<string, any>[] }>): Promise<Record<string, any>[]> {
  try {
    return (await query).rows
  } catch {
    return [] // the table doesn't exist yet in this database
  }
}

export async function loadGraph(experimentId: string, fresh = false): Promise<KnowledgeGraph> {
  if (!fresh && cache && cache.experimentId === experimentId && Date.now() - cache.at < CACHE_MS) return cache.graph
  // Omit spec_after and executor_output.tools across historical epochs: buildGraph only reads
  // spec_after from the single latest epoch, and pulling 100+ full spec copies blows past
  // Vercel Postgres / Neon response limits.
  const epochs = (await sql`
    SELECT epoch_number, role_assignments, planner_output,
      CASE WHEN executor_output IS NOT NULL THEN executor_output - 'tools' ELSE NULL END AS executor_output,
      challenger_output, executor_rebuttal, reviewer_output, commentator_output
    FROM epochs WHERE experiment_id = ${experimentId} AND epoch_number > 0 AND completed_at IS NOT NULL
    ORDER BY epoch_number ASC LIMIT ${MAX_EPOCHS}
  `).rows as unknown as EpochRowLike[]
  if (epochs.length > 0) {
    const latestSpec = (await rowsOrEmpty(sql`
      SELECT spec_after FROM epochs
      WHERE experiment_id = ${experimentId} AND epoch_number > 0 AND completed_at IS NOT NULL AND spec_after IS NOT NULL
      ORDER BY epoch_number DESC LIMIT 1
    `))[0]?.spec_after
    if (latestSpec) epochs[epochs.length - 1] = { ...epochs[epochs.length - 1], spec_after: latestSpec }
  }
  // The error column arrived later (code-contributions-store.ts adds it); read without it on an older table.
  let contributions = await rowsOrEmpty(sql`
    SELECT epoch_number, model_id, author_name, branch, pr_url, merged, ci_passed, error
    FROM code_contributions WHERE experiment_id = ${experimentId} ORDER BY created_at ASC
  `) as unknown as ContributionRowLike[]
  if (!contributions.length) {
    contributions = await rowsOrEmpty(sql`
      SELECT epoch_number, model_id, author_name, branch, pr_url, merged, ci_passed
      FROM code_contributions WHERE experiment_id = ${experimentId} ORDER BY created_at ASC
    `) as unknown as ContributionRowLike[]
  }
  const graph = buildGraph({ epochs, contributions })
  cache = { at: Date.now(), experimentId, graph }
  return graph
}

/** The models' recent recall questions and the nodes they landed on, for the graph view's replay. */
export async function loadRecalls(experimentId: string, graph: KnowledgeGraph): Promise<RecallEvent[]> {
  const rows = await rowsOrEmpty(sql`
    SELECT epoch, model, request_summary, detail, created_at FROM tool_runs
    WHERE experiment_id = ${experimentId} AND tool = 'recall' AND status = 'ok'
    ORDER BY created_at DESC LIMIT 30
  `)
  return recallEvents(graph, rows)
}
