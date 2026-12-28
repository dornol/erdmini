import { beforeEach, describe, it, expect, vi } from 'vitest';

const ldap = vi.hoisted(() => ({ filters: [] as string[], groups: (() => []) as () => { dn: string }[] }));
vi.mock('#lib/server/db.ts', () => ({ default: {} }));
vi.mock('ldapts', () => ({
  Client: class {
    async bind() {}
    async unbind() {}
    async search(base: string, options: { filter: string }) {
      ldap.filters.push(options.filter);
      return { searchEntries: base === 'ou=groups' ? ldap.groups() : [{ dn: 'cn=Kim (Dev),ou=people', mail: 'k@example.test', cn: 'Kim' }] };
    }
  },
}));

import type { LdapProviderRow } from '#lib/types/auth.ts';
import { authenticateLdap, fillFilter, _escapeLdapFilter_for_testing as escapeLdapFilter, parseAllowedLdapGroupDns } from './ldap';

describe('escapeLdapFilter', () => {
  it('escapes backslash', () => {
    expect(escapeLdapFilter('a\\b')).toBe('a\\5cb');
  });

  it('escapes asterisk', () => {
    expect(escapeLdapFilter('a*b')).toBe('a\\2ab');
  });

  it('escapes parentheses', () => {
    expect(escapeLdapFilter('a(b)c')).toBe('a\\28b\\29c');
  });

  it('escapes NUL character', () => {
    expect(escapeLdapFilter('a\0b')).toBe('a\\00b');
  });

  it('escapes multiple special characters', () => {
    expect(escapeLdapFilter('admin*()\\')).toBe('admin\\2a\\28\\29\\5c');
  });

  it('leaves normal strings unchanged', () => {
    expect(escapeLdapFilter('johndoe')).toBe('johndoe');
    expect(escapeLdapFilter('user@example.com')).toBe('user@example.com');
  });

  it('handles injection attempt', () => {
    expect(escapeLdapFilter('*)(uid=*))(|(uid=*')).toBe('\\2a\\29\\28uid=\\2a\\29\\29\\28|\\28uid=\\2a');
  });

  it('handles empty string', () => {
    expect(escapeLdapFilter('')).toBe('');
  });
});


describe('allowed LDAP group DN boundaries', () => {
  it('preserves every comma in a complete distinguished name', () => {
    expect(parseAllowedLdapGroupDns('cn=allowed,ou=groups,dc=example,dc=test')).toEqual(['cn=allowed,ou=groups,dc=example,dc=test']);
  });
  it('accepts separate complete DNs on lines with CRLF and surrounding whitespace', () => {
    expect(parseAllowedLdapGroupDns(' cn=a,dc=example \r\n\r\n cn=b,dc=example \n')).toEqual(['cn=a,dc=example', 'cn=b,dc=example']);
  });
  it('preserves escaped commas and nested CN components instead of inventing group entries', () => {
    const dn = String.raw`cn=team\, west,cn=parent,dc=example`;
    expect(parseAllowedLdapGroupDns(dn)).toEqual([dn]);
    expect(parseAllowedLdapGroupDns(dn)).not.toContain('cn=parent,dc=example');
  });
  it('does not turn a comma-separated DN suffix into an independently permitted group', () => {
    expect(parseAllowedLdapGroupDns('cn=team,dc=example')).not.toContain('dc=example');
  });
});

describe('LDAP group lookup', () => {
  const provider = {
    server_url: 'ldap://directory.test', bind_dn: 'cn=svc', bind_password: 'x', start_tls: 0,
    user_search_base: 'ou=people', user_search_filter: '(uid={{username}})', email_attribute: 'mail', display_name_attribute: 'cn',
    group_search_base: 'ou=groups', group_search_filter: '(member={{userDn}})', admin_group_dn: 'cn=admins,ou=groups', allowed_group_dns: null, sync_groups: 1,
  } as unknown as LdapProviderRow;

  beforeEach(() => {
    ldap.filters.length = 0;
    ldap.groups = () => [{ dn: 'cn=admins,ou=groups' }];
  });

  it('escapes the user DN in the group filter and keeps $ patterns literal', async () => {
    const result = await authenticateLdap(provider, 'kim', 'pw');
    expect(ldap.filters[1]).toBe('(member=cn=Kim \\28Dev\\29,ou=people)');
    expect(result).toMatchObject({ isAdmin: true, groups: ['cn=admins,ou=groups'] });
    expect(fillFilter('(uid={{username}})', 'username', '$&')).toBe('(uid=$&)');
  });

  it('distinguishes no groups from a failed lookup', async () => {
    ldap.groups = () => [];
    expect((await authenticateLdap(provider, 'kim', 'pw'))?.groups).toEqual([]);
    ldap.groups = () => { throw new Error('directory unavailable'); };
    expect(await authenticateLdap(provider, 'kim', 'pw')).toMatchObject({ isAdmin: false, groups: null });
  });

  it('still denies login when a required group cannot be checked', async () => {
    ldap.groups = () => { throw new Error('directory unavailable'); };
    expect(await authenticateLdap({ ...provider, allowed_group_dns: 'cn=staff,ou=groups' }, 'kim', 'pw')).toBeNull();
  });
});
