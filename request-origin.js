const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Whether the request is known not to come from another site. Browsers always send
 * Origin (or Sec-Fetch-Site) with a cross-site POST, PUT, PATCH or DELETE, so a
 * request with neither comes from a script or tool.
 * @param {import('node:http').IncomingHttpHeaders} headers
 */
function isSameOrigin(headers) {
  const site = headers['sec-fetch-site'];
  if (site) return site === 'same-origin';
  if (!headers.origin) return true;
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

/**
 * SvelteKit answers 403 to a mutating request without a Content-Type unless its Origin
 * equals the server's URL. Without ORIGIN that URL is assumed to be https, so deleting
 * and signing out would fail on http://localhost. Requests that are not cross-site get
 * a Content-Type here; all others are left for SvelteKit to reject.
 * @param {import('node:http').IncomingMessage} req
 */
export function allowSameOriginWithoutBody(req) {
  if (!MUTATING_METHODS.has(req.method ?? '') || req.headers['content-type']) return;
  if (isSameOrigin(req.headers)) req.headers['content-type'] = 'application/json';
}
