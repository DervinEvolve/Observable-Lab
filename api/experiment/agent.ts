import type { VercelRequest, VercelResponse } from '@vercel/node'
import {
  buildLiveSummary,
  formatSearchMarkdown,
  formatSummaryMarkdown,
  loadActiveGraphForSearch,
  parseSearchQuery,
  searchSiteContent,
} from '../_lib/agent-discovery.js'

// Public read-only agent discovery route, serving two paths via vercel.json rewrites:
//   GET  /api/experiment/summary           compact live Markdown (or JSON) summary
//   GET  /.well-known/search?q=<query>     RFC 10008 agent search (GET, HEAD, QUERY)
//   HEAD /.well-known/search               advertises Accept-Query headers
//   QUERY /.well-known/search              RFC 10008 search with text/plain or JSON body
//
// No secrets, checkpoint paths, salts, dollar amounts, or visitor texts are
// ever returned.

function headerValue(req: VercelRequest, name: string): string {
  const v = req.headers?.[name] ?? req.headers?.[name.toLowerCase()]
  return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : ''
}

function wantsJson(req: VercelRequest): boolean {
  const fmt = typeof req.query?.format === 'string' ? req.query.format.trim().toLowerCase() : ''
  if (fmt === 'json') return true
  if (fmt === 'markdown' || fmt === 'md') return false
  const accept = headerValue(req, 'accept').toLowerCase()
  if (!accept || accept.includes('text/markdown') || accept.includes('*/*')) return false
  return accept.includes('application/json')
}

function sendText(res: VercelResponse, code: number, contentType: string, body: string) {
  res.setHeader('Content-Type', contentType)
  const r = res as VercelResponse & { send?: (payload: string) => unknown }
  if (typeof r.send === 'function') return r.status(code).send(body)
  return res.status(code).json({ markdown: body })
}

function sendEmpty(res: VercelResponse, code: number) {
  const r = res as VercelResponse & { end?: () => unknown }
  if (typeof r.end === 'function') return r.status(code).end()
  return res.status(code).json({})
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const method = (req.method || 'GET').toUpperCase()
  const action = typeof req.query?.action === 'string' ? req.query.action.trim().toLowerCase() : 'summary'

  if (action === 'search') {
    if (method !== 'GET' && method !== 'HEAD' && method !== 'QUERY') {
      res.setHeader('Allow', 'GET, HEAD, QUERY')
      res.setHeader('Cache-Control', 'no-store')
      return res.status(405).json({ error: 'Method not allowed' })
    }
    res.setHeader('Accept-Query', 'text/plain, application/json')
    res.setHeader('Vary', 'Accept')
    if (method === 'HEAD') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8')
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=120')
      return sendEmpty(res, 200)
    }
    const query = parseSearchQuery({
      method,
      queryParam: req.query?.q,
      body: req.body,
      contentType: headerValue(req, 'content-type'),
    })
    if (!query) {
      res.setHeader('Cache-Control', 'no-store')
      if (wantsJson(req)) return res.status(400).json({ error: 'Query parameter q (or QUERY body) is required' })
      return sendText(res, 400, 'text/plain; charset=utf-8', 'Bad Request: provide a non-empty query via ?q=<query> or an HTTP QUERY body.\n')
    }
    try {
      const graph = await loadActiveGraphForSearch()
      const payload = searchSiteContent(query, graph)
      res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=30, stale-while-revalidate=60')
      if (wantsJson(req)) return res.status(200).json(payload)
      return sendText(res, 200, 'text/markdown; charset=utf-8', formatSearchMarkdown(payload))
    } catch (error) {
      console.error('[agent-discovery] search failed:', error instanceof Error ? error.message : error)
      res.setHeader('Cache-Control', 'no-store')
      return res.status(500).json({ error: 'Search failed' })
    }
  }

  // Default action: live experiment summary (/api/experiment/summary).
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    res.setHeader('Cache-Control', 'no-store')
    return res.status(405).json({ error: 'Method not allowed' })
  }
  res.setHeader('Vary', 'Accept')
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=120')
  if (method === 'HEAD') {
    res.setHeader('Content-Type', wantsJson(req) ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8')
    return sendEmpty(res, 200)
  }
  try {
    const summary = await buildLiveSummary()
    if (wantsJson(req)) return res.status(200).json(summary)
    return sendText(res, 200, 'text/markdown; charset=utf-8', formatSummaryMarkdown(summary))
  } catch (error) {
    console.error('[agent-discovery] summary failed:', error instanceof Error ? error.message : error)
    res.setHeader('Cache-Control', 'no-store')
    return res.status(500).json({ error: 'Summary failed' })
  }
}
