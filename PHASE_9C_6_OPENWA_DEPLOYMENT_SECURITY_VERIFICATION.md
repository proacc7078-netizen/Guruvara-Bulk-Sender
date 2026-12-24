# Phase 9C.6 — OpenWA Deployment Security Verification

**Status:** Investigation only — no implementation, no firewall or network changes.
**Date:** 2026-12-22

---

## 1. Verified Deployment Architecture

### 1.1 CMS hosting model (verified from project docs)

The CMS is deployed as a **single Node.js Express process** on a persistent server/host. Key characteristics:

| Property | Value | Source |
|---|---|---|
| Process model | Exactly ONE `node.exe apps/server/dist/index.js` process | `docs/deployment/process-supervisor/README.md:9-22` |
| Process supervisor | NSSM (Windows Service) or PM2, never both | `docs/deployment/process-supervisor/README.md:25-158` |
| Bind address | `127.0.0.1` only (loopback), port 3000 | `docs/deployment/production.env.example:22`, `checklists.md:16` |
| Public entry | Reverse proxy (nginx or Caddy) terminates HTTPS on 443, proxies `/api/*` to 127.0.0.1:3000 | `docs/deployment/README.md:32-65`, `reverse-proxy/nginx.conf:71-72` |
| Static files | Express serves none; proxy serves `apps/web/dist` | `docs/deployment/README.md:150` |
| Session store | `express-session` MemoryStore (in-process, lost on restart) | `docs/deployment/README.md:149` |
| Scheduler/worker | In-process `setInterval` loops | `docs/deployment/README.md:154` |
| Horizontal scaling | NOT supported — exactly one instance | `docs/deployment/process-supervisor/README.md:9` |

**No Dockerfile, no docker-compose.yml, no systemd unit, and no Windows service file exists in this repository.** All process supervision docs are reference templates marked "not installed, run, or active" (`process-supervisor/README.md:3`, `reverse-proxy/nginx.conf:5`).

### 1.2 OpenWA hosting model (NOT verifiable from this repository)

**OpenWA is an external service, not hosted by this application.** The CMS treats it as an outbound dependency:

| Property | Value | Status |
|---|---|---|
| OpenWA base URL | `WHATSAPP_OPENWA_BASE_URL` env var, default `http://localhost:2785` | Configurable (`openwaConfig.ts:96`) |
| OpenWA host placeholder | `http://<<OPENWA_HOST>>:2785` in production template | `production.env.example:65` |
| OpenWA port | 2785 (TCP) | `DEPLOYMENT_PREPARATION_REPORT.md:86` |
| OpenWA exposure | "Internal only (same host or container network)" | `DEPLOYMENT_PREPARATION_REPORT.md:86` |
| OpenWA deployment | Self-hosted by the operator; not part of this CMS package | `README.md:64` |
| OpenWA version/build | **Not present in this repository** | Unverifiable |
| OpenWA Dockerfile/compose | **Not present in this repository** | Unverifiable |

**OpenWA can run in any of these configurations (all documented as possibilities, none confirmed):**
1. On the **same Windows host** as the CMS (`localhost:2785` works) — `README.md:87`
2. On a **separate host** reachable via network (`WHATSAPP_OPENWA_BASE_URL=http://<OPENWA_HOST>:2785`) — `production.env.example:65`
3. Inside **Docker** — requires `host.docker.internal` or shared Docker network since `localhost` inside the container refers to the container itself — `README.md:88`

### 1.3 CMS → OpenWA network path

```
CMS (Express, 127.0.0.1:3000)
   │ outbound HTTP
   ▼
OpenWA (WHATSAPP_OPENWA_BASE_URL, typically :2785)
   │ outbound HTTP(S) — fetches media URLs
   ▼
Public media host (MEDIA_PUBLIC_BASE_URL, e.g. https://cms.example.com)
```

And inbound:
```
OpenWA → CMS webhook POST /api/webhooks/whatsapp/openwa (via reverse proxy, 443)
```

---

## 2. Network Boundaries

### 2.1 Ports and exposure (verified from docs)

| Port | Protocol | Service | Exposure | Source |
|---|---|---|---|---|
| 80 | TCP | HTTP → HTTPS redirect | Public | `DEPLOYMENT_PREPARATION_REPORT.md:83` |
| 443 | TCP | HTTPS (TLS termination at proxy) | Public | `DEPLOYMENT_PREPARATION_REPORT.md:84` |
| 3000 | TCP | Express API | **127.0.0.1 ONLY** — never public | `DEPLOYMENT_PREPARATION_REPORT.md:85` |
| 2785 | TCP | OpenWA (if used) | Internal only (same host or container network) | `DEPLOYMENT_PREPARATION_REPORT.md:86` |

### 2.2 Firewall configuration

**No firewall exists in this repository.** The deployment docs reference firewall rules only as operator responsibilities:

| Reference | Content | Status |
|---|---|---|
| `checklists.md:73` | "Firewall: only 80/443 open; 3000 is loopback-only" | Checklist item, not implemented |
| `DEPLOYMENT_PREPARATION_REPORT.md:85-86` | Port exposure table | Documentation only |

No Windows firewall rules, no iptables/nftables rules, no cloud security group configs, no container network policies exist in the repository.

### 2.3 What OpenWA accesses for normal operation

OpenWA must reach:
1. **WhatsApp/Meta servers** — to send/receive WhatsApp messages (the core function of OpenWA)
2. **Media URLs** — to fetch images for `send-image` (the SSRF-relevant path)
3. **CMS webhook endpoint** — to POST delivery-status events back to the CMS

OpenWA does **not** need to access:
- The CMS database (SQLite) directly
- The CMS Express API (except the webhook endpoint)
- Internal services on the CMS host (other than the webhook)

### 2.4 CMS and OpenWA co-location (unverified)

The docs describe multiple possibilities but confirm none:

| Scenario | Supported per docs | Verified |
|---|---|---|
| OpenWA on same host as CMS (localhost:2785) | Yes, dev default | No — no deployment exists |
| OpenWA on separate host | Yes, via WHATSAPP_OPENWA_BASE_URL | No |
| OpenWA in Docker, CMS on host | Yes, via host.docker.internal | No |
| Both in Docker, shared network | Yes | No |

---

## 3. Existing Firewall Configuration

**None exists in this repository.** The following firewall-related items are documented only as operator checklists:

- `checklists.md:73` — "Firewall: only 80/443 open; 3000 is loopback-only"
- `DEPLOYMENT_PREPARATION_REPORT.md:86` — Port 2785 marked "Internal only"

No firewall rules, security groups, network ACLs, or egress policies are present as code, configuration, or scripts. Any egress restriction must be configured manually by the operator on the OpenWA host.

---

## 4. Required Outbound Connectivity

### 4.1 CMS outbound (verified)

| Destination | Port | Purpose | Can be restricted? |
|---|---|---|---|
| OpenWA host (`WHATSAPP_OPENWA_BASE_URL`) | 2785 (HTTP) | WhatsApp message delivery via OpenWA API | Yes — this is the only CMS→OpenWA path |
| Google Apps Script (`GOOGLE_APPS_SCRIPT_URL`) | 443 (HTTPS) | Sheets sync bridge | Yes — specific Google URL |
| (No other outbound) | — | — | — |

The CMS does **not** make outbound connections to arbitrary media hosts. Media URLs are passed to OpenWA, which fetches them itself (`OpenWAWhatsAppAdapter.ts:285–319`, `sendMedia`).

### 4.2 OpenWA outbound (unverified — OpenWA behavior is external)

| Destination | Port | Purpose | Can be restricted without breaking WhatsApp? |
|---|---|---|---|
| WhatsApp/Meta servers | 443 (HTTPS) | Send/receive WhatsApp messages | **No** — required for core function |
| Public media hosts (`MEDIA_PUBLIC_BASE_URL`-derived URLs) | 80/443 (HTTP/S) | Fetch images for `send-image` | **Yes** — only specific media hosts needed |
| CMS webhook endpoint | 443 (HTTPS) | POST delivery status back to CMS | Yes — single CMS host |

### 4.3 Cloud metadata endpoints

| Endpoint | Port | Required for WhatsApp? | Can be blocked? |
|---|---|---|---|
| `169.254.169.254` (AWS/IMDS) | 80 | No | **Yes** |
| Azure IMDS `169.254.169.254` | 80 | No | **Yes** |
| GCP metadata `169.254.169.254` | 80 | No | **Yes** |

None of the deployment docs mention cloud metadata endpoints. Blocking them would not affect WhatsApp connectivity.

---

## 5. SSRF Exposure

### 5.1 SSRF attack surface

The SSRF-relevant flow is:

```
CMS validates media URL → passes URL to OpenWA → OpenWA fetches URL from its own network
```

| SSRF vector | CMS can prevent? | OpenWA can prevent? | Network can prevent? |
|---|---|---|---|
| Direct private IP in URL | ✅ Yes (`isUnsafeHostname` rejects IP literals) | — | ✅ Yes (egress firewall) |
| `localhost` hostname | ✅ Yes (rejected by name) | — | ✅ Yes (egress firewall) |
| DNS rebinding (public→private IP) | ❌ No (OpenWA resolves DNS independently) | ⚠️ Possibly (DNS pinning) | ✅ Yes (egress firewall) |
| HTTP redirect to private IP | ❌ No (CMS doesn't fetch) | ⚠️ Possibly (disable redirect following) | ✅ Yes (egress firewall) |
| IPv6 internal via domain | ❌ No (domain names pass unchecked) | ⚠️ Possibly (IP validation at fetch) | ✅ Yes (egress firewall) |
| Cloud metadata (`169.254.169.254`) | ✅ Yes (IP literal rejected) | ⚠️ Possibly | ✅ Yes (egress firewall) |

**Critical finding:** CMS-side validation (`resolveOpenWAMediaUrl` + `isUnsafeHostname`) runs at the CMS, but the actual outbound connection to the media URL is made by OpenWA. CMS validation cannot prevent DNS rebinding, redirect-based bypass, or IPv6-internal access via domain names.

### 5.2 What the CMS controls vs. OpenWA controls

| Control | Owner | Can prevent SSRF at the fetch point? |
|---|---|---|
| URL format validation (http(s) only, no credentials) | CMS | Partial — stops obvious bad URLs |
| Hostname IP-literal validation | CMS | Partial — stops IP-literal SSRF |
| DNS resolution | OpenWA | No — OpenWA resolves independently |
| HTTP redirect following | OpenWA | No — CMS has no control |
| Outbound connection destination | Network / OpenWA host | **Yes** — this is where SSRF must be stopped |
| Cloud metadata access | Network / OpenWA host | **Yes** — egress firewall blocks it |

---

## 6. Recommended Egress Policy

The egress policy must be applied on the **OpenWA host**, not the CMS. It should restrict OpenWA's outbound connections while preserving WhatsApp functionality.

### 6.1 Required outbound (must ALLOW)

| Destination | Port | Protocol | Reason |
|---|---|---|---|
| WhatsApp/Meta servers (OpenWA's WhatsApp connection) | 443 | HTTPS | Core WhatsApp send/receive |
| CMS webhook endpoint (the CMS hostname) | 443 | HTTPS | OpenWA posts delivery status back |
| Approved public media hosts (`MEDIA_PUBLIC_BASE_URL`-derived) | 80/443 | HTTP/S | OpenWA fetches media images |

### 6.2 Blocked outbound (must DENY)

| Destination | Port | Protocol | Reason |
|---|---|---|---|
| `10.0.0.0/8` | All | All | RFC1918 private |
| `172.16.0.0/12` | All | All | RFC1918 private |
| `192.168.0.0/16` | All | All | RFC1918 private |
| `127.0.0.0/8` | All | All | Loopback |
| `169.254.0.0/16` | All | All | Link-local + cloud metadata (`169.254.169.254`) |
| `100.64.0.0/10` | All | All | Carrier-grade NAT |
| `224.0.0.0/4` | All | All | Multicast |
| `240.0.0.0/4` | All | All | Reserved |
| `::1` | All | All | IPv6 loopback |
| `fc00::/7` | All | All | IPv6 unique local |
| `fe80::/10` | All | All | IPv6 link-local |
| `ff00::/8` | All | All | IPv6 multicast |

### 6.3 What this prevents and what it doesn't

| Threat | Prevented by egress policy? | Notes |
|---|---|---|
| Direct private IP SSRF | ✅ Yes | Blocked at network layer |
| DNS rebinding to private IP | ✅ Yes | Connection blocked regardless of DNS result |
| Redirect to private IP | ✅ Yes | Redirect target blocked at network layer |
| IPv6 internal access | ✅ Yes | IPv6 private ranges blocked |
| Cloud metadata (`169.254.169.254`) | ✅ Yes | Explicitly in deny list |
| OpenWA compromise exfiltrating data | ⚠️ Partially | Only to allowed destinations |

---

## 7. Safe Implementation Plan

If the operator decides to implement egress restrictions on the OpenWA host:

### Phase 1 — Discovery (read-only, no changes)

1. Identify the OpenWA host OS (Windows Server, Linux, container host)
2. Identify the existing firewall mechanism (Windows Firewall, iptables/nftables, cloud security groups, container network policy)
3. Confirm OpenWA's actual outbound WhatsApp server destinations (may be dynamic IP ranges)
4. Confirm `MEDIA_PUBLIC_BASE_URL` resolves to a public host

### Phase 2 — Test (staging only)

1. Apply egress policy to a **staging** OpenWA instance first
2. Verify WhatsApp message sending still works (text + media)
3. Verify OpenWA webhook delivery status still reaches the CMS
4. Confirm attempts to reach private IPs from OpenWA are blocked

### Phase 3 — Production (maintenance window)

1. Take a backup of the existing firewall configuration
2. Apply the egress policy to the production OpenWA host
3. Verify WhatsApp connectivity immediately after applying
4. Monitor for blocked-connection logs

### Phase 4 — Validation

1. Confirm OpenWA can still send WhatsApp messages
2. Confirm media fetches from approved public hosts succeed
3. Confirm private IP access attempts are logged/blocked

---

## 8. Rollback Plan

1. **Immediate rollback:** Remove all newly added egress deny rules from the OpenWA host firewall, restoring the previous configuration.
2. **Verify:** Confirm WhatsApp message sending and media fetch work after rollback.
3. **Document:** Record what was attempted, what failed, and why rollback was necessary.
4. **Re-assess:** Determine whether a narrower policy (e.g., allowlisting only required destinations instead of denylisting) would work better.

Rollback does **not** affect the CMS itself — no CMS code or configuration changes are part of this plan. The CMS continues to operate with or without OpenWA egress restrictions (media sends simply fail if OpenWA cannot reach the media host).

---

## 9. Items Requiring OpenWA Operator Confirmation

The following cannot be verified from this CMS repository and must be confirmed by the team operating OpenWA:

| Item | Why it matters | How to confirm |
|---|---|---|
| OpenWA host OS and firewall mechanism | Determines how egress policy is applied | Inspect the OpenWA host |
| OpenWA's WhatsApp server destinations | Must not be blocked by egress policy | Check OpenWA docs or observe traffic |
| Whether OpenWA follows HTTP redirects | Affects redirect-based SSRF risk | Review OpenWA source/config |
| Whether OpenWA validates DNS results at fetch time | Affects DNS rebinding risk | Review OpenWA source/config |
| Whether OpenWA runs in Docker or on bare host | Determines network boundary for egress policy | Inspect deployment |
| Whether `MEDIA_PUBLIC_BASE_URL` is reachable from OpenWA's network | Affects media delivery | Test from OpenWA host |
| OpenWA version/build | Determines available security features | Check OpenWA installation |

---

## 10. Boundary of This Audit

This is an **investigation only**. No firewall modifications, no network configuration changes, no external network probing, no requests to private IPs or metadata endpoints, no real WhatsApp or Meta calls, no database changes, no production service restarts, no deployment, no commit, and no push were performed.

**Unverifiable items (explicitly reported, not guessed):**
- OpenWA server version and build
- OpenWA host OS and firewall mechanism
- Whether OpenWA runs in Docker or on bare host
- OpenWA's actual WhatsApp server IP destinations
- Whether OpenWA follows HTTP redirects
- Whether OpenWA validates DNS or pins IPs
- Whether any egress policy already exists on the OpenWA host
- Whether `MEDIA_PUBLIC_BASE_URL` is reachable from OpenWA's network

These require manual inspection of the OpenWA deployment environment by the OpenWA operator.

---

## Summary

| Question | Answer |
|---|---|
| Where is OpenWA hosted? | External to this CMS; operator self-hosts; location unknown |
| Is it running in Docker or on the host? | **Unverifiable** — docs describe both as possibilities |
| Does it have independent outbound network access? | **Assumed yes** — OpenWA must reach WhatsApp servers and media hosts |
| Can outbound traffic be restricted without affecting WhatsApp? | **Yes** — only WhatsApp servers, CMS webhook, and approved media hosts need outbound access |
| What destinations/ports must remain accessible? | WhatsApp (443), CMS webhook (443), media hosts (80/443) |
| Can cloud metadata endpoints be blocked? | **Yes** — `169.254.169.254` is not required for WhatsApp |
| Can IPv4 and IPv6 restrictions be enforced? | **Yes** — at the OpenWA host firewall level |
| Operational risks of egress policy? | Blocking WhatsApp server IPs, blocking media hosts, blocking CMS webhook (inbound from OpenWA's perspective) |

**Bottom line:** SSRF protection for OpenWA media fetching **must be enforced at the OpenWA host/network layer**, because OpenWA performs the actual outbound fetch. CMS-side validation is necessary but insufficient. The CMS repository contains no firewall, Docker, or network configuration — all egress controls must be implemented by the OpenWA operator on the OpenWA host.
