import type { Env } from './db.js';
import {
  categoriesRoute,
  categoryDocsRoute,
  docRoute,
  healthRoute,
  recentRoute,
  searchRoute,
  sourcesRoute,
} from './routes.js';

async function route(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { 'access-control-allow-methods': 'GET, HEAD', 'access-control-allow-headers': '*' },
    });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
  }

  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  if (!success) {
    return Response.json(
      { error: 'Too Many Requests' },
      { status: 429, headers: { 'retry-after': '60' } },
    );
  }

  const { pathname, searchParams } = new URL(request.url);
  const [api, name, ...rest] = pathname.split('/').slice(1).map(decodeURIComponent);
  if (api === 'api') {
    if (rest.length === 0) {
      if (name === 'search') return searchRoute(env, searchParams);
      if (name === 'sources') return sourcesRoute(env);
      if (name === 'categories') return categoriesRoute(env, searchParams);
      if (name === 'recent') return recentRoute(env, searchParams);
      if (name === 'health') return healthRoute(env);
    }
    if (name === 'doc' && rest.length === 1) return docRoute(env, rest[0], searchParams);
    if (name === 'categories' && rest.length === 2) {
      return categoryDocsRoute(env, rest[0], rest[1], searchParams);
    }
  }
  return Response.json({ error: 'Not Found' }, { status: 404 });
}

export default {
  async fetch(request, env) {
    let response: Response;
    try {
      response = await route(request, env);
    } catch (err) {
      if (err instanceof URIError) {
        response = Response.json({ error: 'Bad Request' }, { status: 400 });
      } else {
        console.error(err);
        response = Response.json({ error: 'Internal Server Error' }, { status: 500 });
      }
    }
    response.headers.set('access-control-allow-origin', '*');
    return response;
  },
} satisfies ExportedHandler<Env>;
