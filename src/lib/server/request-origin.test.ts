import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { allowSameOriginWithoutBody } from '../../../request-origin.js';

function contentTypeAfter(method: string, headers: Record<string, string>) {
	const req = { method, headers: { host: 'localhost:3000', ...headers } } as unknown as IncomingMessage;
	allowSameOriginWithoutBody(req);
	return req.headers['content-type'];
}

describe('allowSameOriginWithoutBody', () => {
	it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('accepts a same-origin %s without a body', (method) => {
		expect(contentTypeAfter(method, { origin: 'http://localhost:3000' })).toBe('application/json');
	});

	it('accepts a same-origin browser request behind a proxy that changes the host', () => {
		expect(contentTypeAfter('DELETE', { origin: 'https://erd.example.com', 'sec-fetch-site': 'same-origin' })).toBe('application/json');
	});

	it('accepts a tool that sends neither Origin nor Sec-Fetch-Site', () => {
		expect(contentTypeAfter('DELETE', {})).toBe('application/json');
	});

	it.each([
		['another host', { origin: 'http://evil.test' }],
		['another port', { origin: 'http://localhost:4000' }],
		['an opaque origin', { origin: 'null' }],
		['a cross-site browser request', { 'sec-fetch-site': 'cross-site' }],
		['a sibling subdomain', { origin: 'http://localhost:3000', 'sec-fetch-site': 'same-site' }],
	])('leaves %s for SvelteKit to reject', (_name, headers) => {
		expect(contentTypeAfter('DELETE', headers as Record<string, string>)).toBeUndefined();
	});

	it('keeps the content type of forms and ignores GET', () => {
		expect(contentTypeAfter('POST', { 'content-type': 'text/plain' })).toBe('text/plain');
		expect(contentTypeAfter('GET', {})).toBeUndefined();
	});
});
