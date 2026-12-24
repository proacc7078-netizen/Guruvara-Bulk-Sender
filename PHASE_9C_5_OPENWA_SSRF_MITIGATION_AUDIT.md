# Phase 9C.5 — OpenWA SSRF Mitigation Feasibility Audit

**Status:** Audit only — no implementation.
**Date:** 2026-12-22

---

## 1. Current Architecture

### 1.1 OpenWA role in the CMS

OpenWA (`rmyndharis/OpenWA`) is a self-hosted, unofficial WhatsApp API gateway. It is an optional, opt-in provider selected via `WHATSAPP_PROVIDER=openwa`. It is never the default; the default is `none` (unconfigured).

The CMS communicates with OpenWA outbound over HTTP to `WHATSAPP_OPENWA_BASE_URL` (default `http://localhost:2785`). OpenWA, in turn, can POST delivery-status webhooks inbound to the CMS at `/api/webhooks/whatsapp/openwa` (guarded by `WHATSAPP_OPENWA_WEBHOOK_SECRET` HMAC verification).

### 1.2 OpenWA media-fetch architecture (verified from source)

**OpenWA performs the actual media fetch server-side.** This is the critical SSRF-relevant fact:

- `OpenWAWhatsAppAdapter.sendMedia()` (`OpenWAWhatsAppAdapter.ts:285–319`) POSTs to `{baseUrl}/api/sessions/{sessionId}/messages/send-image` with body `{ chatId, url, caption? }`.
- The `url` field is an externally reachable HTTP(S) URL that **OpenWA itself fetches**.
- The CMS never reads local media bytes and never uploads them to OpenWA. A local-only `storagePath` is explicitly rejected (`resolveOpenWAMediaUrl`, `OpenWAWhatsAppAdapter.ts:539–581`).
- `types.ts:63–81` documents `MediaPayload.url` as "the provider fetches this URL itself, so it must be reachable from the provider host."

**CMS-side URL validation exists but is insufficient for SSRF** (`OpenWAWhatsAppAdapter.ts:539–581`, `isUnsafeHostname` at lines 592–614):

- Accepts only absolute `http(s)` URLs; rejects `file://`, `ftp://`, `ws://`, relative paths, malformed URLs.
- Rejects embedded credentials (`user:pass@host`).
- Rejects IP literals that resolve to loopback, private (RFC1918), link-local, multicast, unspecified, reserved, TEST-NET, and IPv6 equivalents (including IPv4-mapped IPv6).
- Rejects `localhost` and `localhost.*` hostnames.
- **Does NOT check domain names against DNS** — domain names pass through unverified (`OpenWAWhatsAppAdapter.ts:612`: "Domain name: cannot validate at CMS level (OpenWA resolves DNS)").
- Uses Node's global `fetch` (undici) with no redirect-following control (`OpenWAWhatsAppAdapter.ts:82`: `this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as OpenWAFetchFn)`).

### 1.3 Media flow

CMS stores uploaded media locally at `storage/uploads/` (`media.controller.ts:13–15`). Media is served publicly via `GET /api/media/public/:id` with signed-token verification (`media.routes.ts:9`, `media.controller.ts:122–138`, `publicMedia.service.ts:13–17`). The public media URL is built by `buildPublicMediaUrl()` (`publicMedia.service.ts:13–17`) using `MEDIA_PUBLIC_BASE_URL` and `MEDIA_PUBLIC_TOKEN_SECRET`. This URL must be reachable **from OpenWA** (`DEPLOYMENT_PREPARATION_REPORT.md:138`).

In `executionDelivery.service.ts:673–681`, the delivery path builds the media payload with `buildPublicMediaUrl(executionRecipient.execution.mediaId)` and passes it to `sendMedia()`.

---

## 2. Verified OpenWA Media-Fetch Behavior

| Behavior | Status | Source |
|---|---|---|
| OpenWA fetches the media URL itself | Verified | `OpenWAWhatsAppAdapter.ts:285–319` — sends `{ url }` to OpenWA send-image endpoint; docs state "OpenWA fetches the URL itself" |
| CMS never uploads local media bytes | Verified | `OpenWAWhatsAppAdapter.ts:71` — "Media is never uploaded from local storage"; `sendMedia` rejects `storagePath`-only payloads |
| CMS validates URL format before handing to OpenWA | Verified | `resolveOpenWAMediaUrl` (`OpenWAWhatsAppAdapter.ts:539–581`) |
| Domain-name DNS resolution performed by OpenWA, not CMS | Verified | `isUnsafeHostname` returns `false` for all domain names (line 613) |
| `fetch` follows HTTP redirects by default (Node undici) | Assumed | Standard Node.js undici `fetch` behavior; no redirect control in CMS code |
| OpenWA server version / build | Unavailable | No OpenWA source, Dockerfile, or version pin in this repository |
| Whether OpenWA follows redirects | Unavailable | Not documented in CMS code; OpenWA behavior is external |
| Whether OpenWA validates DNS / pins IPs | Unavailable | OpenWA behavior is external to this repository |
| Whether OpenWA can be configured to restrict outbound destinations | Unavailable | OpenWA configuration options not present in this repository |

---

## 3. Deployment and Network Boundaries

| Component | Host / Port | Exposure | Source |
|---|---|---|---|
| Express API | 127.0.0.1:3000 (loopback only) | Never public | `DEPLOYMENT_PREPARATION_REPORT.md:85` |
| OpenWA | :2785 | Internal only (same host or container network) | `DEPLOYMENT_PREPARATION_REPORT.md:86` |
| CMS → OpenWA | Outbound HTTP | Depends on `WHATSAPP_OPENWA_BASE_URL` | `openwaConfig.ts:96` |
| OpenWA → media host | Outbound HTTP(S) | Depends on `MEDIA_PUBLIC_BASE_URL` | `DEPLOYMENT_PREPARATION_REPORT.md:138` |
| OpenWA → CMS webhook | Inbound POST to `/api/webhooks/whatsapp/openwa` | Requires `WHATSAPP_OPENWA_WEBHOOK_SECRET` | `media.routes.ts`, README |

### 3.1 Deployment modes (from docs)

- **Windows + NSSM** (recommended): OpenWA runs on the same Windows host or another reachable host. `localhost:2785` works if co-located.
- **Linux + PM2**: Same model; `localhost` refers to the Linux host.
- **Docker**: Not recommended for CMS; no Dockerfile. OpenWA may run in its own container. `localhost` inside the OpenWA container does NOT refer to the CMS host; `host.docker.internal` or a shared Docker network is required (README:88).

### 3.2 What the CMS controls vs. what OpenWA controls

- **CMS controls:** Which URL string is handed to OpenWA (via `resolveOpenWAMediaUrl`), the `WHATSAPP_OPENWA_BASE_URL` it talks to, and whether OpenWA media sending is enabled at all (`WHATSAPP_PROVIDER=openwa`).
- **OpenWA controls:** DNS resolution, HTTP redirect following, TLS verification, the actual outbound TCP connection to the media host, and any outbound firewall/egress rules on the OpenWA host.

The SSRF boundary is **at OpenWA's outbound connection to the media URL**, not at the CMS. CMS-side validation happens before OpenWA receives the URL, but OpenWA performs the network fetch independently.

---

## 4. Mitigation Comparison

### Option A — OpenWA-side redirect restrictions and DNS validation

**Description:** Configure OpenWA (or patch it) to disable HTTP redirect following, validate resolved IPs against private/loopback ranges at fetch time, pin DNS results, and/or restrict outbound destinations.

| Criterion | Assessment |
|---|---|
| Security effectiveness | **High** — controls the actual outbound connection; prevents DNS rebinding and redirect-based SSRF at the point of fetch |
| Operational complexity | **High** — requires OpenWA configuration or source changes outside the CMS repository; OpenWA version/build not pinned in this repo |
| Compatibility | **Uncertain** — OpenWA behavior is external; no evidence this repo can enforce OpenWA-side settings |
| Failure modes | OpenWA may ignore settings; operator may not control OpenWA build; silent fallback to permissive behavior |

### Option B — Host/container outbound firewall or egress restrictions

**Description:** Apply egress firewall rules (host firewall, container network policy, cloud security group) on the OpenWA host to block outbound connections to private/loopback/link-local/multicast/IPv6-internal addresses and cloud metadata endpoints (e.g. `169.254.169.254`).

| Criterion | Assessment |
|---|---|
| Security effectiveness | **High** — network-layer enforcement prevents the actual outbound connection to unsafe destinations regardless of DNS or redirects |
| Operational complexity | **Medium** — requires infrastructure configuration outside the CMS application |
| Compatibility | **High** — works with any OpenWA deployment mode (Windows host, Linux, container) |
| Failure modes | Firewall misconfiguration; IPv6 gaps; OpenWA host itself compromised bypasses firewall |

### Option C — CMS-side media download followed by direct byte upload to OpenWA

**Description:** CMS downloads the media itself (with full SSRF protection), then uploads bytes to OpenWA via a binary endpoint.

| Criterion | Assessment |
|---|---|
| Security effectiveness | **N/A** — not supported by OpenWA's API |
| Operational complexity | **N/A** |
| Compatibility | **Incompatible** — OpenWA's `send-image` endpoint accepts only a `url` field; there is no binary-upload endpoint in the documented OpenWA REST API used by this adapter (`OpenWAWhatsAppAdapter.ts:55–60`, `sendMedia:310–318` sends only `{ chatId, url, caption? }`) |
| Failure modes | N/A — cannot be implemented without OpenWA API changes |

### Option D — Strict public media-host allowlisting

**Description:** CMS maintains an allowlist of approved media hostnames/IPs; `resolveOpenWAMediaUrl` rejects any URL whose hostname is not on the list.

| Criterion | Assessment |
|---|---|
| Security effectiveness | **Medium–High** for known hosts — prevents arbitrary URL SSRF; **does NOT prevent** DNS rebinding to an allowlisted domain that resolves to private IPs at fetch time, nor redirects from an allowlisted host to an unsafe destination |
| Operational complexity | **Medium** — requires maintaining and updating an allowlist; breaks legitimate sends to new/changed CDN hosts |
| Compatibility | **High** — implemented entirely in CMS |
| Failure modes | Allowlist bypass via DNS rebinding or open redirect on an allowlisted host; operational friction when media host changes |

---

## 5. Recommended Solution

**No single CMS-only control can fully prevent SSRF** because OpenWA performs the actual outbound media fetch. CMS-side URL validation (`resolveOpenWAMediaUrl` + `isUnsafeHostname`) stops direct IP-based and credential-embedded attacks but cannot prevent:

1. **DNS rebinding** — hostname resolves to public IP at CMS validation time, private IP at OpenWA fetch time.
2. **Redirect-based bypass** — URL points to an allowlisted/public host that redirects (HTTP 3xx) to a private/internal destination.
3. **IPv6 internal access** — covered only if IPv6 literals are used; domain-based IPv6 resolution is invisible to CMS.

### Recommended defense-in-depth (smallest effective set)

Since this is an audit (no implementation), the recommendation is:

| Layer | Control | Responsibility |
|---|---|---|
| **L1 — CMS** | Keep existing `resolveOpenWAMediaUrl` + `isUnsafeHostname` validation (already implemented, Phase 9C.1). | CMS code |
| **L2 — OpenWA host** | Egress firewall / network policy blocking outbound to private (RFC1918), loopback (127.0.0.0/8, ::1), link-local (169.254.0.0/16, fe80::/10), multicast, and cloud metadata (`169.254.169.254`) on the OpenWA host. | Infrastructure |
| **L3 — OpenWA** | Disable HTTP redirect following in OpenWA (if OpenWA supports it); validate resolved IPs at OpenWA fetch time. | OpenWA operator / OpenWA project |
| **L4 — CMS (optional)** | Strict public media-host allowlist for `MEDIA_PUBLIC_BASE_URL`-derived URLs (defense in depth, operational cost acknowledged). | CMS code + operator |

**Requirement from the task:** "Do not claim a solution is effective unless it controls the destination of the actual outbound connection." Only L2 (host/container egress firewall) and L3 (OpenWA-side redirect/DNS controls) control the actual outbound connection. L1 (CMS validation) does not, because the fetch happens at OpenWA. L4 (allowlist) does not fully, due to DNS rebinding and redirect bypass.

**Therefore: The only controls that genuinely prevent SSRF against the actual outbound connection are L2 and L3.** CMS-only changes cannot achieve the stated goal.

---

## 6. Implementation Steps (if approved)

These are documented for future implementation; none are executed in this phase.

1. **Host/container egress firewall (L2):** On the OpenWA host, configure outbound rules to deny traffic to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `127.0.0.0/8`, `169.254.0.0/16`, `100.64.0.0/10`, `224.0.0.0/4`, `240.0.0.0/4`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, and cloud metadata endpoints (e.g. `169.254.169.254`). Allow only outbound to required public media hosts.

2. **OpenWA redirect/DNS controls (L3):** Confirm whether OpenWA supports disabling redirect following and IP validation at fetch time; configure or patch accordingly.

3. **CMS allowlist (L4, optional):** Extend `resolveOpenWAMediaUrl` to check the media URL hostname against an operator-configured allowlist (env var `WHATSAPP_OPENWA_MEDIA_HOST_ALLOWLIST`). Reject non-listed hosts. Document that this does not prevent DNS rebinding or redirect bypass — it is defense in depth only.

4. **Tests:** Add integration tests confirming `resolveOpenWAMediaUrl` rejects private IP literals (already covered), and document that redirect/DNS-rebinding tests must target OpenWA behavior (outside CMS test scope).

---

## 7. Tests and Verification Requirements

### 7.1 Already covered (CMS-level, verified)

- `openwaMediaUrl.test.ts` (81 tests) — `resolveOpenWAMediaUrl` and `isUnsafeHostname` reject: `file://`, `ftp://`, `ws://`, relative paths, malformed URLs, embedded credentials, all private/loopback/link-local/multicast/reserved IPv4 and IPv6 literals, `localhost` hostnames; accept public URLs and public IP literals.
- `test-7-1-openwa-media.cjs` — confirms local `storagePath` is rejected, local files are never read/uploaded, only documented body fields are sent to OpenWA.

### 7.2 Not coverable by CMS tests (OpenWA-side)

The following SSRF threats require OpenWA-side or infrastructure verification and **cannot** be tested from the CMS:

| Threat | Why CMS tests cannot cover | Where to verify |
|---|---|---|
| DNS rebinding | OpenWA resolves DNS independently; CMS never performs DNS lookup | OpenWA host / OpenWA config |
| HTTP redirect to unsafe destination | OpenWA follows redirects; CMS never initiates the fetch to the media URL | OpenWA host / OpenWA config |
| IPv6 internal via domain name | CMS `isUnsafeHostname` returns `false` for all domain names | OpenWA host / network |
| Cloud metadata access (`169.254.169.254`) | Connection originates from OpenWA host, not CMS | OpenWA host egress firewall |

### 7.3 Required verification (infrastructure)

Before enabling `WHATSAPP_PROVIDER=openwa` in production:

1. Confirm OpenWA host egress firewall blocks private/loopback/link-local/multicast and cloud metadata destinations.
2. Confirm OpenWA does not follow HTTP redirects to unsafe destinations (or that firewall blocks the redirect target).
3. Confirm `MEDIA_PUBLIC_BASE_URL` resolves to a public host reachable from OpenWA but not to an internal address.
4. Confirm OpenWA version/build and its redirect/DNS behavior.

---

## 8. Remaining Risks

| Risk | Severity | Mitigation status |
|---|---|---|
| DNS rebinding via media URL | High | Not mitigated at CMS level; requires OpenWA-side DNS pinning or host egress firewall (L2/L3) |
| Redirect to private/internal destination | High | Not mitigated at CMS level; requires OpenWA redirect disable or host egress firewall (L2/L3) |
| IPv6 internal access via domain name | Medium | Not mitigated at CMS level (domain names pass `isUnsafeHostname` unchecked); requires host/network control |
| Cloud metadata endpoint access (`169.254.169.254`) | High | `isUnsafeHostname` rejects the IP literal, but DNS rebinding to a domain resolving to `169.254.169.254` bypasses CMS check; requires host egress firewall (L2) |
| OpenWA version unknown; OpenWA SSRF behavior unverified | Medium | Cannot verify from CMS repository; OpenWA operator must confirm |
| `MEDIA_PUBLIC_BASE_URL` misconfigured to internal host | Medium | CMS `isUnsafeHostname` rejects the IP literal if configured as IP; domain-based misconfig bypasses CMS check |

---

## 9. Boundary of This Audit

This is an **audit only**. No code changes, firewall changes, database changes, deployments, commits, or pushes were made. No real OpenWA, WhatsApp, or Meta calls were made. No internal IPs or cloud metadata endpoints were probed.

**Unverifiable items (explicitly reported, not guessed):**
- OpenWA server version and build configuration.
- Whether OpenWA follows HTTP redirects.
- Whether OpenWA validates resolved IPs or pins DNS.
- OpenWA outbound firewall/egress configuration.
- Whether OpenWA supports binary media upload (no such endpoint in the documented API used by this adapter).

These must be confirmed by the OpenWA operator/infrastructure team before `WHATSAPP_PROVIDER=openwa` is used in production with media sending enabled.
