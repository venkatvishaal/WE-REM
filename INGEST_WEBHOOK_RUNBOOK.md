# Forwarding webhook (`POST /api/ingest/forward`) — runbook

## Payload the relay must send

| Field | Required | Notes |
|---|---|---|
| `token` or `to` | yes | Forwarding token, or the `applications+<token>@…` address. |
| `rawBase64` | strongly preferred | The full original message, base64 of the exact bytes. Wins over `raw` when both are sent. |
| `raw` | fallback | Full message as a JSON string. Lossy for 8-bit non-UTF-8 bodies (e.g. ISO-8859-1): DKIM then fails and the mail lands at `lowest`. **Best-effort above ~700 KB**: JSON escaping inflates it and the 2.4 MB envelope can reject it before the 1 MB check runs. |
| `senderIp` | optional | IP of the MTA that delivered to the relay. Used for SPF only. |
| `subject`, `from`, `text`, `html`, `messageId`, `receivedAt` | optional | Display and parsing; never used for trust. |

Header `X-Ingest-Secret` must match `INGEST_WEBHOOK_SECRET` when that env var is set. Set it in production.

## Limits

- Raw message: 1,000,000 bytes, measured on the decoded bytes for both `rawBase64` and `raw`, else `413`. Checked before the token lookup.
- Whole JSON envelope: 2,400,000 bytes (this route's own `express.json`; every other route keeps the 100 KB default), else `413`.
- `rawBase64` must be strict RFC 4648: standard alphabet only (no `-`/`_`), 4-char groups, correct padding, and canonical pad bits (`QR==` is rejected even though it decodes). CR/LF/tab/space between groups are allowed. Anything else is a `400`; it is never silently truncated. An empty value means "no raw message".

## Trust tiers (webhook)

- `medium`: a verified DKIM signature (none failed, none capped), **or** trusted ARC: allowlisted sealer, `cv=pass` (`none` only at `i=1`), `oda=1`, no `sealErrors`. Trusted ARC wins even when the original DKIM failed or was capped.
- `lowest`: everything else, including no raw message at all (`unverified_claim`).
- Terminal verdicts from the webhook always go to review, whatever the tier.

## Open items (not done yet)

1. **Which payload format our inbound provider actually sends is unconfirmed.** Until checked, assume it may send neither `raw` nor `rawBase64`, in which case every forwarded mail is `lowest`.
2. **No relay sends `senderIp` yet.** Until one does, the stored SPF result is decorative: it comes from the newest `Received` header (written by whoever touched the message last), or is `null` with `spfIpSource: "none"`. `senderIp`, when it arrives, is unauthenticated relay input and is stored as `spfIpSource: "relay-unverified"`. When mailauth had no IP at all it reports `temperror`; that is stored as `spf: null, spfIpSource: "none"`, never as a result. SPF and DMARC are recorded, never enforced. Do not start enforcing them without authenticating the relay's IP claim.
