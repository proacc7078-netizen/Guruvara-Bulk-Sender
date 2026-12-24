# Phase 9C.3 — Provider Configuration Lifecycle Audit (F-001)

**Status:** Investigation complete — audit document only, no implementation changes made.
**Date:** 2026-12-22

---

## 1. Current Architecture

### 1.1 Canonical adapter registry (`whatsappProvider.ts`)

`apps/server/src/services/whatsapp/whatsappProvider.ts` is the single production adapter registry. Key properties:

- Module-level mutable state: `adapterInstance`, `adapterCacheKey`.
- `resolveCurrentConfig()` re-reads env vars on every call via `loadWhatsAppConfig()` (see config.ts below). Cache is keyed by a hash of the resolved config object (`provider`, masked credentials, env-derived fields).
- `getWhatsAppAdapter()`: resolves config, recomputes cache key, returns cached adapter if key matches; otherwise resets (destroys old instance) and constructs a new one for the new config.
- `resetWhatsAppAdapter()`: destroys cached adapter instance and clears cache key so the next `getWhatsAppAdapter()` builds fresh.
- Barrel `index.ts` re-exports `getWhatsAppAdapter`, `resetWhatsAppAdapter`, and `whatsappProviderRegistry`.
- `OpenWAWhatsAppAdapter` and `OfficialWhatsAppAdapter` are concrete adapters; `UnconfiguredWhatsAppAdapter` is returned for provider `'none'` / unconfigured state (Phase 9C.2 safe behavior).

### 1.2 Dead-code registry (`provider.ts`) — REMOVED (F-003)

`apps/server/src/services/whatsapp/provider.ts` was a separate module-level registry that used an import-time `whatsappConfig` constant. It was **not imported by any production module**. It was referenced by test scripts (`test-phase-i-safe-startup.mts`, `test-5-2a.cjs`, `test-7-2a-gate.cjs`, `test-7-1-openwa-provider.cjs`), which were updated to reference `whatsappProvider.ts` instead. The file was then deleted. Zero executable dependencies remain.

### 1.3 Config resolution (`config.ts`)

`apps/server/src/services/whatsapp/config.ts` exports:
- `loadWhatsAppConfig()` — reads `process.env` each call, returns `{ provider, ... }` or null.
- `resolveWhatsAppConfigState()` — returns `{ rawProvider, config, error }`.
- `isOfficialProviderConfigured(config)`, `isOpenWAProviderConfigured(config)` — guards.
- `whatsappConfig` module-level constant — **legacy import-time snapshot** computed at module init (config.ts:131–137). Should not be used by new production code; prefer `loadWhatsAppConfig()` per call.

Default `WHATSAPP_PROVIDER=none` in `.env.example`.

### 1.4 Production callers of `getWhatsAppAdapter()` / `getAdapter()`

| File:line | Call site | What follows | Notes |
|---|---|---|---|
| `executionDelivery.service.ts:673` | `whatsappProviderRegistry.getAdapter()` then `sendText`/`sendMedia` | Per-recipient delivery in queue worker | Hot path |
| `campaignProtection.service.ts:44` | `whatsappProviderRegistry.getAdapter()` then `verifyConnection()` | Campaign protection eligibility check | |
| `cooldown.service.ts:560` | `whatsappProviderRegistry.getAdapter()` then `verifyConnection()` | Provider eligibility gate | |
| `providerHealth.service.ts:158` | `whatsappProviderRegistry.getAdapter()` then `getStatus()` | Read-only health snapshot | Side-effect-free, `getStatus` only |
| `safety.controller.ts:376` | `whatsappProviderRegistry.getAdapter()` then `verifyConnection()` | Safety endpoint verification | |
| `whatsapp.controller.ts:183,199,223,234` | `createWhatsAppAdapterForConfig(config)` (not registry) | Test-send / status diagnostics | Per-request fresh adapter, not cached |

`connect()` is **not called in any production code path**. Callers use `verifyConnection()`, `getStatus()`, `sendText()`, or `sendMedia()`.

### 1.5 Config mutation / rotation

No endpoint or service mutates `WHATSAPP_PROVIDER` or credentials at runtime. Env vars are process-immutable after startup. Rotation requires:
1. Changing `.env` / environment.
2. Restarting the server process (re-imports modules, re-reads env).

`resetWhatsAppAdapter()` is exported but has no production caller. It exists purely for tests / potential admin-driven reset.

---

## 2. Identified Risks

### R1 — (Resolved by F-003) Stale-adapter-after-credential-rotation

The dead-code `provider.ts` that used import-time `whatsappConfig` and never re-read env has been removed. The canonical `whatsappProvider.ts` reads `process.env` fresh on every `getWhatsAppAdapter()` call via `loadWhatsAppConfig()`, and invalidates its cache on config-hash change. No production path serves stale configuration.

### R2 — Unsafe `connect()` on unconfigured adapter (low, mitigated by 9C.2)
Phase 9C.2 changed `UnconfiguredWhatsAppAdapter.connect()` to a safe no-op and `sendText`/`sendMedia` to return `SendResult { success: false, errorCode: 'WHATSAPP_PROVIDER_NOT_CONFIGURED' }` instead of throwing. Prior to 9C.2, a caller invoking `connect()` on an unconfigured adapter would throw. No production caller invokes `connect()` today, so this is defense-in-depth.

### R3 — No programmatic config reload (medium)
There is no safe way to pick up provider config changes without a full process restart. `resetWhatsAppAdapter()` clears the cache but `getWhatsAppAdapter()` re-reads env on next call anyway — so `resetWhatsAppAdapter()` only matters if an adapter instance holds stale open connections/sockets. No such instance lifecycle is exposed.

### R4 — `whatsappConfig` import-time snapshot (low, documented)

`config.ts` exports `whatsappConfig` as a module-level constant computed at import time (`config.ts:131–137`). The dead-code `provider.ts` that consumed it has been removed (F-003). All production callers now use `loadWhatsAppConfig()` / `resolveWhatsAppConfigState()` per-call. The export remains for backward compatibility but is a latent inconsistency: any new code importing it directly would see a stale snapshot.

### R5 — Registry vs. controller adapter divergence (low)
`whatsapp.controller.ts` uses `createWhatsAppAdapterForConfig(config)` (fresh per request) while the queue worker and health services use the cached `whatsappProviderRegistry.getAdapter()`. If an adapter holds mutable instance state, the two paths could observe different state. Concrete adapters appear stateless apart from connection/session handles; this is a documentation gap rather than a bug.

---

## 3. Approaches Considered

### Approach C — Restart-only config (documented contract) — IMPLEMENTED

Formally document that provider config changes require a server restart; `resetWhatsAppAdapter()` is test-only; dead-code `provider.ts` removed (F-003); `whatsappConfig` export deprecated in favor of `loadWhatsAppConfig()`.

- **Pros:** Simple, predictable, no race risk; removes latent dead code; minimal code.
- **Cons:** No zero-downtime provider rotation.

### Approach A — Do nothing beyond 9C.2 (not selected)

Would leave dead-code `provider.ts` and the `whatsappConfig` snapshot trap unaddressed.

### Approach B — Programmatic reload endpoint (not selected)

Would require a new admin endpoint, authz, audit logging, and tests; introduces mid-flight reload race risk and expands F-001 surface area. Declined.

---

## 4. Recommended Correction — IMPLEMENTED (Phase 9C.4)

**Approach C (restart-only contract) with targeted hygiene:**

1. **Removed dead-code `provider.ts`** (F-003): Deleted `apps/server/src/services/whatsapp/provider.ts`. Updated four test scripts that referenced it to point to `whatsappProvider.ts` instead.
2. **Deprecated `whatsappConfig` export** (F-001 documentation): `config.ts:131–137` remains for backward compatibility but is documented as a legacy import-time snapshot. New production code should use `loadWhatsAppConfig()` per call.
3. **Documented restart-only contract** (F-001 documentation): Provider configuration is process-lifetime configuration read from `process.env` at startup. Rotation requires a controlled server restart.
4. **Removed unused `transitionRecipient` stub** (F-004): Deleted `transitionRecipient()`, `RecipientStateContext`, `validateRecipientTransition`, and `RECIPIENT_TRANSITIONS` from `recipientStateMachine.ts` — all had zero call sites.
5. **No reload endpoint added** (F-001): Avoids expanding F-001 surface area and mid-flight race risk.
6. **`resetWhatsAppAdapter()` kept** as exported test utility; no production caller.

This keeps the system fail-closed and avoids introducing new mutable state or endpoints.

---

## 5. Required Tests

Already verified by Phase 9C.4:
- `test-phase-i-safe-startup.mts` updated to import from `whatsappProvider.ts` instead of `provider.ts`.
- `test-5-2a.cjs`, `test-7-2a-gate.cjs`, `test-7-1-openwa-provider.cjs` updated to reference `whatsappProvider.ts` instead of `provider.ts`.
- `provider.ts` deleted — zero executable references remain (only documentation mentions).
- `transitionRecipient`, `RecipientStateContext`, `validateRecipientTransition`, `RECIPIENT_TRANSITIONS` removed from `recipientStateMachine.ts` — zero call sites.
- Full test suite, `tsc --noEmit`, and production build must pass (see Phase 9C.4 verification).

If further hygiene is later adopted:
- Test that `loadWhatsAppConfig()` reflects current `process.env` (not import-time snapshot).
- Arch-unit test that `provider.ts` is not imported by any production module.
- Test `UnconfiguredWhatsAppAdapter.connect()` no-op + `sendText`/`sendMedia` safe `SendResult` (already covered by `unconfiguredAdapter.test.ts`, 11 tests).

---

## 6. F-001 Documentation — Provider Configuration Lifecycle Contract

### 6.1 Provider configuration is process-lifetime configuration

Provider configuration (`WHATSAPP_PROVIDER`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_API_VERSION`, `WHATSAPP_API_BASE_URL`, OpenWA credentials, etc.) is read exclusively from `process.env` via `loadWhatsAppConfig()` (`config.ts:77–120`). Environment variables are populated at process start (via `dotenv.config()` in `index.ts`) and are immutable for the lifetime of the Node.js process. No service or endpoint mutates `process.env` at runtime.

### 6.2 Provider credential/configuration rotation requires a controlled server restart

Because `process.env` cannot change within a running process, provider configuration cannot be rotated without restarting the server. The canonical registry (`whatsappProvider.ts`) validates this:

- `getWhatsAppAdapter()` (`whatsappProvider.ts:97–105`) calls `resolveCurrentConfig()` → `loadWhatsAppConfig()` → `process.env` on every call.
- The cache key is recomputed from fresh env values each call (`resolveAdapterCacheKey`, `whatsappProvider.ts:34–52`).
- Within a process, the cache key is stable, so the same `adapterInstance` is returned for the process lifetime.
- `resetWhatsAppAdapter()` (`whatsappProvider.ts:112–115`) clears the cache but has no production caller; it does not pick up env changes unless `getWhatsAppAdapter()` is called afterward (which re-reads env anyway).

A controlled server restart re-imports all modules, re-reads `.env`/environment, and constructs fresh adapters from the current configuration. Restart is both necessary and sufficient for consistent provider configuration.

### 6.3 `whatsappConfig` is a legacy import-time snapshot

`config.ts` exports `whatsappConfig` (`config.ts:131–137`) as a module-level constant computed once at module init by calling `loadWhatsAppConfig()` and catching errors. It captures a snapshot of `process.env` at import time and never updates. The dead-code `provider.ts` that consumed it has been removed (F-003). All production callers use `loadWhatsAppConfig()` / `resolveWhatsAppConfigState()` per-call. **New production code must not import or use `whatsappConfig`**; use `loadWhatsAppConfig()` instead.

### 6.4 No reload endpoint or automatic adapter refresh

No programmatic configuration reload endpoint was added, and no automatic adapter refresh mechanism was implemented. This avoids expanding the F-001 review surface and eliminates mid-flight delivery race risk. Configuration changes require a controlled restart.

---

## 7. Phase 9C.4 Summary — Files Removed or Modified

### Files removed

| File | Reason |
|---|---|
| `apps/server/src/services/whatsapp/provider.ts` | Duplicate provider registry (F-003); dead code, not imported by any production module |

### Files modified

| File | Change |
|---|---|
| `apps/server/tests/safety/test-phase-i-safe-startup.mts:172` | Import path changed from `provider.ts` to `whatsappProvider.ts` |
| `test-5-2a.cjs:19` | `PROVIDER_PATH` changed from `provider.ts` to `whatsappProvider.ts` |
| `test-7-2a-gate.cjs:40` | `SRC_PROVIDER2` path changed from `provider.ts` to `whatsappProvider.ts` |
| `test-7-1-openwa-provider.cjs:164` | Source path changed from `provider.ts` to `whatsappProvider.ts` |
| `apps/server/src/utils/recipientStateMachine.ts` | Removed `transitionRecipient()`, `RecipientStateContext`, `validateRecipientTransition`, `RECIPIENT_TRANSITIONS` (F-004) |
| `PHASE_9C_3_PROVIDER_LIFECYCLE_AUDIT.md` | Updated with F-003 completion and F-001 documentation |

### Reference-search findings

- **Production imports of `provider.ts`:** Zero. Confirmed via repository-wide grep.
- **Test/script references to `provider.ts`:** Four (all updated to `whatsappProvider.ts`).
- **Call sites of `transitionRecipient`:** Zero in production and test code.
- **Canonical registry:** `whatsappProvider.ts` remains the single production adapter registry. No changes made to it.

---

## 8. Phase 9C.4 Boundary

Phase 9C.4 is complete: dead-code cleanup for F-003 and F-004 implemented, F-001 documentation recorded. No Prisma schema or migration changes, no database writes, no production server startup, no deployment, no commit or push. Stop after Phase 9C.4.
