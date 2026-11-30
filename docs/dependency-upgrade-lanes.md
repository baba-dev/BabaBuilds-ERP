# Dependency upgrade lanes and protected version review

Supersedes the all-in-one Dependabot update #700. Keep the existing dependency
security gate enabled; a failed pin is a review requirement, not permission
to relax a minimum or remove an assertion.

## Replacement batches from #700

| Lane | Proposed changes | Required focused evidence |
| --- | --- | --- |
| Next framework | next + eslint-config-next 16.4.5 → 16.4.6 | Auth/session, route authorization, cache isolation, payment webhooks, standalone ARM64 and browser smoke |
| PWA runtime | @serwist/next + serwist 9.5.13 → 9.6.0 | Worker update, offline behavior, logout/cache isolation, TWA and scoped Zod overrides |
| Editor | six @tiptap packages 3.33 → 3.35 | Existing document round-trip, links/images, sanitized content |
| Passkeys | @simplewebauthn/server 14.0.3 → 14.1.0 | Registration/authentication, invalid origins/RP IDs, challenge replay |
| Sanitization | dompurify 3.4.17 → 3.5.0 | Stored and reflected XSS regression corpus |
| XML parser | fast-xml-parser 5.12.0 → 5.12.1 | Malformed and oversized payloads, parser limits |
| Redis | ioredis 6.0.0 → 6.1.0 | Real Redis queue and cache, reconnect, idempotency, delivery ledger |
| Localization | next-intl 4.14.9 → 4.16.2 | Locale routing, missing messages and date/number/currency formatting |
| Mail | nodemailer 10.3.1 → 10.6.1 and @types/nodemailer 8.0.0 → 8.0.2 | SMTP auth/TLS, delivery errors, retry and NextAuth adapter |
| CSV | papaparse 5.7.0 → 5.7.1 | Imports, quoted fields, malformed rows and export formula injection |
| Dashboard UI | react-hook-form 7.91 → 7.92, recharts 3.10 → 3.11 | Form validation, financial report charts, mobile and dark mode |
| Styling | shadcn 4.23.0 → 4.23.1, tailwind-merge 3.7.0 → 3.7.1, tailwindcss and @tailwindcss/postcss 4.3.4 → 4.3.5 | Build CSS, responsive/theme visual smoke |
| Test tooling | @playwright/test 1.65.0 → 1.65.1, vitest 5.1.0 → 5.1.2 | Unchanged test discovery and assertions, complete suite |
| Types | @types/node 26.6.6 → 26.6.11, @types/react 19.3.0 → 19.3.3 | Typecheck and production build |

Versions above are the original requested targets, not pre-approved future
versions. Dependabot may propose newer compatible releases after regeneration.
Major updates stay separate; security updates are not suppressed.

## Protected version approval

For the Next and PWA lanes, first review upstream release notes, relevant
security advisories and dependency/lockfile changes. Use the repository's
pinned Node 26.13.1 and npm 11.20.0. Generate each lockfile with npm (or
Dependabot); do not hand-splice shared transitive packages from #700.

In the same reviewed upgrade PR, change only the matching expected versions
in `scripts/security/check-dependency-boundaries.mjs`:

- Next lane: `next` and `eslint-config-next` together.
- PWA lane: `@serwist/next` and `serwist` together. Keep all scoped Zod
  overrides, the Zod minimum and their checks intact.
- No change to React or Prisma pins for #700. Preserve all security minimums,
  overrides, checks and the exact-version assertions.

For the protected lanes, verify installed manifest/lockfile alignment and
that no unrelated protected package or override drifted.

Run `npm ci`, `npm run check:security-boundaries`, lint, typecheck, full
unit/integration suite, production build, browser smoke, native ARM64 candidate
and CodeQL. Follow the CI workflow's disposable PostgreSQL and Redis service
configuration; never use the production database or send real provider traffic.
No change should add a migration for these dependency-only lanes.

## Rollout

1. Merge the grouping policy after CI. Regenerate version updates from the
   default branch using Dependabot's Check for updates. Supersede #700 only
   once the replacement process is established.
2. Review and merge one lane at a time against current main. Start with
   development/test tooling and then bounded application changes; run sensitive
   lane-specific evidence before merging runtime changes.
3. Rebase each remaining lane after preceding lockfile merges; let npm or
   Dependabot regenerate lockfiles. Never resolve lockfile conflicts by taking
   an entire stale file.
4. Confirm green main CI and normal immutable release promotion; do not bypass
   the PostgreSQL migration ledger or production provenance gate.
5. Verify production health and the changed surface. Roll back application
   release through the existing operator if needed. No database changes are
   expected.
