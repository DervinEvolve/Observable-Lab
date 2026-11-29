import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const compiledDir = mkdtempSync(join(tmpdir(), 'observable-agent-discovery-test-'))
symlinkSync(join(root, 'node_modules'), join(compiledDir, 'node_modules'))
writeFileSync(join(compiledDir, 'package.json'), '{"type":"module"}')
after(() => rmSync(compiledDir, { recursive: true, force: true }))

function compileApi(directory = 'api') {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const rel = join(directory, entry.name)
    if (entry.isDirectory()) compileApi(rel)
    else if (rel.endsWith('.ts')) {
      const output = ts.transpileModule(readFileSync(join(root, rel), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText
      const destination = join(compiledDir, rel.replace(/\.ts$/, '.js'))
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, output)
    }
  }
}

compileApi()

const load = rel => import(pathToFileURL(join(compiledDir, rel)).href)
const discovery = await load('api/_lib/agent-discovery.js')
const { default: agentHandler } = await load('api/experiment/agent.js')

function mockRes() {
  return {
    code: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(key, value) { this.headers[key] = value },
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
    send(body) { this.body = body; return this },
    end() { this.ended = true; return this },
  }
}

test('parseSearchQuery reads GET ?q=, QUERY text/plain, and QUERY application/json bodies', () => {
  assert.equal(discovery.parseSearchQuery({ method: 'GET', queryParam: '  socratic   tutor  ' }), 'socratic tutor')
  assert.equal(discovery.parseSearchQuery({ method: 'QUERY', body: 'How does confirm before best work?', contentType: 'text/plain' }), 'How does confirm before best work?')
  assert.equal(discovery.parseSearchQuery({ method: 'QUERY', body: '{"q":"val_bpb noise"}', contentType: 'application/json' }), 'val_bpb noise')
  assert.equal(discovery.parseSearchQuery({ method: 'QUERY', body: { q: 'tinker_tutor' }, contentType: 'application/json' }), 'tinker_tutor')
  assert.equal(discovery.parseSearchQuery({ method: 'GET', queryParam: '' }), '')
  assert.equal(discovery.parseSearchQuery({ method: 'GET', queryParam: 'a'.repeat(500) }).length, discovery.SEARCH_MAX_QUERY_CHARS)
})

test('searchSiteContent ranks documentation passages and live knowledge graph hits cleanly', () => {
  const staticOnly = discovery.searchSiteContent('socratic tutor jane street')
  assert.ok(staticOnly.results.length >= 1)
  assert.equal(staticOnly.results[0].title, 'Socratic Lessons (tinker_tutor) Adapted from Jane Street Skill')
  const md = discovery.formatSearchMarkdown(staticOnly)
  assert.match(md, /^# Observable Lab Search Results/)
  assert.ok(md.includes('https://observable-lab.vercel.app/findings.html#socratic-lessons'))

  const fakeGraph = {
    epochs: 84,
    clusters: [],
    edges: [],
    nodes: [
      {
        id: 'el:cap_runtime_1',
        type: 'capability',
        label: 'Tool Registry Termination',
        detail: 'Ensures ToolRegistry marks finished tool calls with termination_confirmed.',
        epoch: 80,
        degree: 5,
        meta: {},
      },
    ],
  }
  const combined = discovery.searchSiteContent('termination_confirmed', fakeGraph)
  assert.ok(combined.results.some(r => r.url.includes('/api/experiment/graph?focus=el%3Acap_runtime_1')))
})

test('agent route serves RFC 10008 /.well-known/search (GET, HEAD, QUERY) and refuses unsupported methods', async () => {
  // HEAD advertises Accept-Query
  const headRes = mockRes()
  await agentHandler({ method: 'HEAD', headers: {}, query: { action: 'search' } }, headRes)
  assert.equal(headRes.code, 200)
  assert.equal(headRes.headers['Accept-Query'], 'text/plain, application/json')
  assert.equal(headRes.ended, true)

  // Missing query -> 400
  const emptyRes = mockRes()
  await agentHandler({ method: 'GET', headers: {}, query: { action: 'search' } }, emptyRes)
  assert.equal(emptyRes.code, 400)
  assert.equal(emptyRes.headers['Cache-Control'], 'no-store')

  // GET ?q= returns Markdown by default (even without Postgres)
  const getRes = mockRes()
  await agentHandler({ method: 'GET', headers: {}, query: { action: 'search', q: 'scoring repeat margin' } }, getRes)
  assert.equal(getRes.code, 200)
  assert.equal(getRes.headers['Accept-Query'], 'text/plain, application/json')
  assert.match(String(getRes.headers['Content-Type']), /^text\/markdown/)
  assert.ok(String(getRes.body).includes('How the Lab Scores Results'))

  // QUERY with JSON body + Accept: application/json returns JSON payload
  const queryRes = mockRes()
  await agentHandler({
    method: 'QUERY',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    query: { action: 'search' },
    body: '{"q":"socratic"}',
  }, queryRes)
  assert.equal(queryRes.code, 200)
  assert.equal(queryRes.body.query, 'socratic')
  assert.ok(Array.isArray(queryRes.body.results) && queryRes.body.results.length >= 1)

  // POST -> 405 with Allow header
  const postRes = mockRes()
  await agentHandler({ method: 'POST', headers: {}, query: { action: 'search' } }, postRes)
  assert.equal(postRes.code, 405)
  assert.equal(postRes.headers['Allow'], 'GET, HEAD, QUERY')
  assert.equal(postRes.headers['Cache-Control'], 'no-store')
})

test('agent route serves compact /api/experiment/summary in Markdown and JSON and degrades cleanly without Postgres', async () => {
  const mdRes = mockRes()
  await agentHandler({ method: 'GET', headers: {}, query: { action: 'summary' } }, mdRes)
  assert.equal(mdRes.code, 200)
  assert.match(String(mdRes.headers['Content-Type']), /^text\/markdown/)
  assert.ok(String(mdRes.body).includes('# Observable Lab: Live Experiment Summary'))
  assert.ok(Buffer.byteLength(String(mdRes.body), 'utf8') < 8192)

  const jsonRes = mockRes()
  await agentHandler({ method: 'GET', headers: {}, query: { action: 'summary', format: 'json' } }, jsonRes)
  assert.equal(jsonRes.code, 200)
  assert.equal(jsonRes.body.site, 'https://observable-lab.vercel.app/')
  assert.equal(jsonRes.body.links.llms_txt, 'https://observable-lab.vercel.app/llms.txt')

  const postRes = mockRes()
  await agentHandler({ method: 'POST', headers: {}, query: { action: 'summary' } }, postRes)
  assert.equal(postRes.code, 405)
  assert.equal(postRes.headers['Allow'], 'GET, HEAD')
})

test('static discovery files, index.html, findings.html, and vercel.json are valid and free of em-dashes', () => {
  const required = [
    'index.html',
    'public/og-preview.jpg',
    'public/robots.txt',
    'public/sitemap.xml',
    'public/llms.txt',
    'public/llms-full.txt',
    'public/.well-known/openapi.json',
    'public/findings.html',
  ]
  for (const rel of required) {
    assert.ok(existsSync(join(root, rel)), `missing ${rel}`)
  }

  const indexHtml = readFileSync(join(root, 'index.html'), 'utf8')
  assert.ok(indexHtml.includes('application/ld+json'))
  assert.ok(indexHtml.includes('og:image'))
  assert.ok(indexHtml.includes('name="agent:endpoint"'))
  assert.ok(indexHtml.includes('<noscript>'))
  assert.doesNotMatch(indexHtml, /[\u2014\u2013]/, 'index.html should not contain em/en dashes')

  const findingsHtml = readFileSync(join(root, 'public/findings.html'), 'utf8')
  assert.ok(findingsHtml.includes('application/ld+json'))
  assert.ok(findingsHtml.includes('rel="canonical"'))
  assert.doesNotMatch(findingsHtml, /[\u2014\u2013]/, 'findings.html should not contain em/en dashes')

  for (const textFile of ['public/llms.txt', 'public/llms-full.txt', 'public/robots.txt', 'api/_lib/agent-discovery.ts']) {
    const content = readFileSync(join(root, textFile), 'utf8')
    assert.doesNotMatch(content, /[\u2014\u2013]/, `${textFile} should not contain em/en dashes`)
  }

  const openapi = JSON.parse(readFileSync(join(root, 'public/.well-known/openapi.json'), 'utf8'))
  assert.equal(openapi.openapi, '3.1.0')
  assert.ok('/.well-known/search' in openapi.paths)
  assert.ok('/api/experiment/summary' in openapi.paths)

  const vercel = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8'))
  assert.ok(vercel.rewrites.some(r => r.source === '/.well-known/search' && r.destination === '/api/experiment/agent?action=search'))
  assert.ok(vercel.rewrites.some(r => r.source === '/api/experiment/summary' && r.destination === '/api/experiment/agent?action=summary'))
  assert.ok(vercel.headers.some(h => h.source === '/' && h.headers.some(x => x.key === 'Link' && x.value.includes('/llms.txt'))))
})
