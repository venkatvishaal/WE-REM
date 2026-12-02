# Google OAuth & CASA Verification Console Runbook (§34)

Execute in strict sequence in Google Cloud Console and with the third-party CASA assessor. Each stage gates the next.

1. **Brand Verification (2–3 business days)**
   - Upload verified domain ownership, app logo, homepage (`/`), and support email in Google Cloud Console → OAuth consent screen.
   - Wait for Brand Verification approval before submitting restricted scope justification.

2. **Public Privacy Policy URL (§7.5)**
   - Verify `/privacy` is publicly accessible without login and explicitly lists every persisted field: email `subject`, `sender`, server `internalDate`, `thread_id`, bounded head+tail `body slices` (2 KB + 2 KB), extracted portal URLs, application state/timeline/notes, AES-256-GCM encrypted credentials, hashed extension device tokens, and optional Telegram chat ID, plus Limited Use compliance and the 100-lifetime-user testing cap.

3. **Verification Demo Video**
   - Record an unlisted YouTube walkthrough showing: (a) OAuth consent screen with visible client ID and requested `gmail.readonly` scope, (b) live inbox sync populating an application timeline, and (c) Settings → Disconnect Gmail / Delete Account wiping user data immediately.

4. **CASA Security Assessment Vendor Brief**
   - Provide architecture overview ([ARCHITECTURE.md](ARCHITECTURE.md)), encryption (`v2:<key_id>` AES-256-GCM + TLS), tenancy isolation (`tenancy.selfcheck.ts`), and `gmail.readonly` minimal-scope rationale to a Google-empanelled CASA Tier 2/3 lab; confirm scope & quote prior to kickoff.

5. **Book Annual Reassessment Upon LOA**
   - Immediately upon receiving the **Letter of Assessment (LOA)** from the CASA assessor, schedule the mandatory 12-month annual reassessment reminder from the LOA issuance date so restricted scope authorization never lapses.
