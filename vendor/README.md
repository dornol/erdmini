# Vendored packages

## xlsx-0.20.3.tgz

SheetJS Community Edition (Apache-2.0), unmodified from
<https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz>.

SheetJS no longer publishes to npm: the last version there, 0.18.5, has two
high-severity advisories (GHSA-4r6h-8v6p-xvw6, GHSA-5pgg-2g8v-p4x9). The file is
kept here so that installs do not depend on their site. `pnpm-lock.yaml` pins its hash.

`pnpm audit` and Dependabot may miss new advisories for it, so check
<https://cdn.sheetjs.com/xlsx/> from time to time. To update:

1. Download the new `xlsx-<version>.tgz` into this folder and delete the old one.
2. Run `pnpm add ./vendor/xlsx-<version>.tgz`.
3. Run `pnpm test` and the domain and dictionary E2E tests.
