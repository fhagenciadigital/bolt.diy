import { json } from '@remix-run/cloudflare';
import type { ActionFunctionArgs, LoaderFunctionArgs } from '@remix-run/cloudflare';

// Headers accepted from browser/preflight.
const ALLOW_HEADERS = [
  'accept-encoding',
  'accept-language',
  'accept',
  'access-control-allow-origin',
  'authorization',
  'cache-control',
  'connection',
  'content-length',
  'content-type',
  'dnt',
  'pragma',
  'range',
  'referer',
  'user-agent',
  'x-authorization',
  'x-http-method-override',
  'x-requested-with',
];

/*
 * Headers that are safe to forward automatically to the remote Git provider.
 *
 * IMPORTANT:
 * Do not forward the inbound "authorization" header directly.
 * When Bolt is behind Traefik Basic Auth, that header belongs to the reverse proxy,
 * not to GitHub/GitLab. Forwarding it leaks the proxy credentials to the Git remote
 * and causes clone/auth loops.
 */
const FORWARD_HEADERS = ALLOW_HEADERS.filter((header) => header !== 'authorization' && header !== 'x-authorization');

// Headers to expose from the target server's response.
const EXPOSE_HEADERS = [
  'accept-ranges',
  'age',
  'cache-control',
  'content-length',
  'content-language',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'pragma',
  'server',
  'transfer-encoding',
  'vary',
  'www-authenticate',
  'x-github-request-id',
  'x-redirected-url',
];

function getCorsOrigin(request: Request) {
  return request.headers.get('Origin') || '*';
}

function setCorsHeaders(headers: Headers, request: Request) {
  const origin = getCorsOrigin(request);

  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  headers.set('Access-Control-Allow-Headers', ALLOW_HEADERS.join(', '));
  headers.set('Access-Control-Expose-Headers', EXPOSE_HEADERS.join(', '));
  headers.set('Access-Control-Max-Age', '86400');

  if (origin !== '*') {
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.append('Vary', 'Origin');
  }
}

function redactedHeaders(headers: Headers) {
  const entries = Object.fromEntries(headers.entries());

  for (const key of Object.keys(entries)) {
    if (['authorization', 'x-authorization'].includes(key.toLowerCase())) {
      entries[key] = '***REDACTED***';
    }
  }

  return entries;
}

// Handle all HTTP methods.
export async function action({ request, params }: ActionFunctionArgs) {
  return handleProxyRequest(request, params['*']);
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  return handleProxyRequest(request, params['*']);
}

async function handleProxyRequest(request: Request, path: string | undefined) {
  try {
    if (!path) {
      return json({ error: 'Invalid proxy URL format' }, { status: 400 });
    }

    // Handle CORS preflight request.
    if (request.method === 'OPTIONS') {
      const responseHeaders = new Headers();
      setCorsHeaders(responseHeaders, request);

      return new Response(null, {
        status: 200,
        headers: responseHeaders,
      });
    }

    // Extract domain and remaining path.
    const parts = path.match(/([^/]+)\/?(.*)/);

    if (!parts) {
      return json({ error: 'Invalid path format' }, { status: 400 });
    }

    const domain = parts[1];
    const remainingPath = parts[2] || '';

    // Reconstruct the target URL with query parameters.
    const url = new URL(request.url);
    const targetURL = `https://${domain}/${remainingPath}${url.search}`;

    console.log('Git proxy target URL:', targetURL);

    // Filter and prepare headers.
    const headers = new Headers();

    // Forward only safe headers.
    for (const header of FORWARD_HEADERS) {
      if (request.headers.has(header)) {
        headers.set(header, request.headers.get(header)!);
      }
    }

    /*
     * Git authentication must be sent from the client as x-authorization.
     * The proxy then maps it to Authorization for the remote Git provider.
     * This avoids confusing reverse-proxy Basic Auth with GitHub/GitLab auth.
     */
    const gitAuthorization = request.headers.get('x-authorization');

    if (gitAuthorization) {
      headers.set('Authorization', gitAuthorization);
    }

    // Set the host header for the remote Git provider.
    headers.set('Host', domain);

    // Set Git user agent if not already present.
    if (!headers.has('user-agent') || !headers.get('user-agent')?.startsWith('git/')) {
      headers.set('User-Agent', 'git/@isomorphic-git/cors-proxy');
    }

    console.log('Git proxy request headers:', redactedHeaders(headers));

    const fetchOptions: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      redirect: 'follow',
    };

    // Add body for non-GET/HEAD requests.
    if (!['GET', 'HEAD'].includes(request.method)) {
      fetchOptions.body = request.body;
      fetchOptions.duplex = 'half';
    }

    const response = await fetch(targetURL, fetchOptions);

    console.log('Git proxy response status:', response.status);

    const responseHeaders = new Headers();
    setCorsHeaders(responseHeaders, request);

    // Copy exposed headers from the target response.
    for (const header of EXPOSE_HEADERS) {
      if (header === 'content-length') {
        continue;
      }

      if (response.headers.has(header)) {
        responseHeaders.set(header, response.headers.get(header)!);
      }
    }

    if (response.redirected) {
      responseHeaders.set('x-redirected-url', response.url);
    }

    console.log('Git proxy response headers:', redactedHeaders(responseHeaders));

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error('Git proxy error:', error);

    return json(
      {
        error: 'Proxy error',
        message: error instanceof Error ? error.message : 'Unknown error',
        url: path ? `https://${path}` : 'Invalid URL',
      },
      { status: 500 },
    );
  }
}
