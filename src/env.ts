import { defineEnvVars } from '@sveltejs/kit/env';

// Every variable is optional; the code that reads one supplies the default.
const optional = { schema: (value: string | undefined) => value };

export const variables = defineEnvVars({
	PUBLIC_STORAGE_MODE: { ...optional, public: true, description: '`local` (default) or `server`' },
	PUBLIC_SITE_URL: { ...optional, public: true, description: 'Canonical URL for SEO' },
	PUBLIC_APP_URL: { ...optional, public: true, description: 'App URL for OIDC redirect URIs' },
	DB_PATH: { ...optional, description: 'SQLite file path (server mode)' },
	ADMIN_USERNAME: { ...optional, description: 'Initial admin username' },
	ADMIN_PASSWORD: { ...optional, description: 'Initial admin password' },
	SESSION_MAX_AGE_DAYS: { ...optional, description: 'Session cookie expiry in days' },
	AUDIT_RETENTION_DAYS: { ...optional, description: 'Audit log retention period in days' },
	AUDIT_CLEANUP_HOUR: { ...optional, description: 'Hour (0-23) for daily audit log cleanup' },
});
