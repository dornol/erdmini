import { resolve } from '$app/paths';

// resolve('') is '/' without a base path and '/erd/' with BASE_PATH=/erd; absolute because paths.relative is off.
const base = resolve('').replace(/\/$/, '');

export function appPath(path = '/'): string {
	const normalized = path.startsWith('/') ? path : `/${path}`;
	return `${base}${normalized}` || '/';
}

export function cookiePath(): string {
	return base || '/';
}

export function routePath(pathname: string): string {
	if (base && (pathname === base || pathname.startsWith(`${base}/`))) {
		return pathname.slice(base.length) || '/';
	}
	return pathname;
}
