// Vercel Routing Middleware scoped strictly to `/`.
// Runs before the static filesystem so `Accept: text/markdown` on `/` serves
// the live Markdown summary while browsers (`Accept: text/html`) get index.html.
export const config = {
  matcher: '/',
}

export default function middleware(request) {
  const accept = (request.headers.get('accept') || '').toLowerCase()
  if (accept.includes('text/markdown')) {
    const url = new URL('/api/experiment/agent?action=summary', request.url)
    return new Response(null, {
      headers: { 'x-middleware-rewrite': url.toString() },
    })
  }
  return new Response(null, {
    headers: { 'x-middleware-next': '1' },
  })
}
