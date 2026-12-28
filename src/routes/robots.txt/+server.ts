import { PUBLIC_SITE_URL } from '$app/env/public';

export const prerender = true;

export function GET() {
	const siteUrl = PUBLIC_SITE_URL || 'https://erdmini.dornol.dev';
	const body = `User-agent: *
Disallow:

Sitemap: ${siteUrl}/sitemap.xml
`;
	return new Response(body, {
		headers: { 'Content-Type': 'text/plain' }
	});
}
