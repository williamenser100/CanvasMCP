# CanvasChatter implementation plan

Prepared 2026-09-27 as a handoff for an implementation session, when the folder was empty.

**Status (2026-09-27):** phases 1 to 5 are implemented and the automated checks pass.
The README is the current description of how the application works and what live validation remains.
The rest of this document is the original plan and is kept as the record of scope and decisions.

## Goal and agreed scope

Build a personal Slack bot that answers questions about the user's KTH Canvas courses using information available to their student account. Start with read-only Canvas access and Slack direct messages. Answers should include source links and make missing or stale information clear.

Example questions:

- “What assignments are due this week?”
- “What do I need to prepare for the next lab in DDxxxx?”
- “Summarize the latest announcements in my courses.”
- “Where does the course explain the project requirements?”
- “What does the lecture PDF say about this topic?”

The user initially suggested completing MFA on their phone when necessary. Prefer Canvas API tokens so routine queries do not require browser login. Token availability on their specific KTH account is still unverified.

This session is planning only. The next session should implement this plan, making routine engineering choices autonomously. Do not treat this document as authorization to post in public Slack channels, modify Canvas, or deploy to a paid service.

## Defaults and remaining prerequisites

Use TypeScript, a supported Node.js LTS release, Slack Bolt with Socket Mode, and SQLite with full-text search. Run locally on the user's Mac initially. Pin dependencies and commit a lockfile during implementation.

Use one hosted model provider through a small adapter. Start with an Anthropic API implementation if the user has no existing provider preference; make provider and model configurable. Confirm available credentials at setup, and consult the provider's current official documentation before implementing its API. A paid chat subscription must not be assumed to supply API access. Keep the rest of the application independent of the provider.

Inputs needed from the user during setup:

1. Whether [KTH Canvas settings](https://canvas.kth.se/profile/settings) shows **Approved Integrations → New Access Token**.
2. A Slack workspace where they can install an app, plus their workspace ID and Slack user ID.
3. Locally configured Canvas, Slack, and model credentials. Never ask them to paste credentials into the conversation.

Missing credentials must not prevent scaffolding, fixture-based implementation, or automated checks. Report live validation as pending until it actually runs.

## Authentication and access boundaries

### Canvas

- Base URL: `https://canvas.kth.se`; authenticate with a bearer token stored locally.
- For this personal prototype, the user logs in normally, completes KTH MFA, and creates a token if enabled. The service never needs their KTH password or MFA codes.
- A manual token may have broader permissions than this bot needs. Enforce read-only behavior in application code; do not call the token itself read-only unless that is verified.
- Use a central client exposing only explicitly approved GET operations. No arbitrary URL, HTTP method, shell, or browser tool should be available to the model.
- Even GET routes can have side effects: exclude routes that mark notifications, conversations, or course content as read. Review selected endpoints and parameters rather than merely allowing every GET.
- On invalid or expired authentication, stop repeated requests and explain how to replace the token locally. Distinguish authentication failure from a resource-level permission failure.
- If personal tokens are disabled, document the need for a KTH-approved OAuth developer key. Continue with fixtures; do not automatically implement browser scraping or credential capture.
- Multi-user support would require OAuth and separate authorization/storage per user; it is outside this version.

### Slack

- Use Socket Mode, avoiding a public incoming webhook endpoint for the local prototype.
- Create an app manifest with Socket Mode enabled, bot event `message.im`, bot scopes `im:history` and `chat:write`, and an app-level token with `connections:write`. Verify current manifest syntax when implementing.
- Enable the app's Messages tab so the user can send DMs. Install the app to the chosen workspace.
- Require configured workspace and user allowlists before retrieving course data or invoking the model. Restrict to one-to-one DMs with the bot.
- Ignore bot messages, message edits/deletions, unsupported subtypes, and messages from other users. Never respond to the bot's own output.
- Acknowledge Socket Mode delivery promptly through Bolt, then queue work. Deduplicate event IDs so retries do not produce duplicate answers or repeated model calls.
- Reply in the originating DM thread, escape Slack formatting where needed, and split long answers safely. Disable automatic link/media unfurling on source links.
- Slack writes are limited to responses/status in the authorized user's DM; Canvas remains read-only.

## Data scope and retrieval

Start with active courses and these accessible resources:

- Course names, codes, and syllabus text.
- Assignments, instructions, due dates, and availability dates.
- Announcements.
- Modules and module items, including their linked pages and files.
- Canvas pages and downloadable text PDFs, DOCX, plain text, and HTML files.
- Calendar events when available and relevant to preparation/date questions.

Do not promise that all course material is accessible. Locked or unpublished content, scanned PDFs, recordings, external learning tools, and separately authenticated links need explicit coverage reporting. Defer OCR, video transcription, quiz attempts, grades, student rosters, peer submissions, and discussion ingestion. Report unsupported files instead of silently dropping them.

Implement the Canvas client with pagination, request timeouts, bounded concurrency, and bounded retries for transient errors/rate limits. Follow pagination only within the configured Canvas origin. Never send bearer tokens to an external download host. Handle Canvas-provided download redirects separately, validating destinations and blocking local/private network targets; do not let course text or the model supply arbitrary fetch URLs.

Normalize each resource into a record containing its course ID, resource type/ID, title, canonical Canvas URL, extracted text, remote update timestamp if supplied, local fetch timestamp, content hash, and accessibility/extraction status. For file chunks, preserve page numbers when extraction supports them. Never expose signed download URLs as citations or retain them in logs.

Use SQLite full-text search over bounded text chunks, with course filters and simple ranking. No vector database or embedding service is needed initially. Keep structured assignment/date data separate so deadline answers use exact values rather than text-search guesses.

Sync once at startup and approximately every 15 minutes while running, plus on explicit `refresh`. Avoid overlapping syncs. Use hashes/update timestamps to avoid unnecessary re-extraction. Reconcile removals only after a successful complete listing; mark inaccessible/deleted resources unavailable and exclude them from answers. A failed partial sync must not erase valid data or falsely imply complete coverage.

For deadlines, refresh the relevant assignments before answering. Respect the current student's effective dates and overrides, verified against the API and a real course. Preserve the distinction between due dates and availability cutoffs. Use `Europe/Stockholm` for displayed dates and date-range interpretation, including daylight saving time. Include undated assignments separately when appropriate. If refresh fails, label cached results with their last successful fetch time.

## Answering flow

1. Validate Slack workspace/user/channel and deduplicate the event.
2. Handle deterministic commands (`help`, `status`, `courses`, `refresh`) without a model.
3. Resolve the course and question context. Ask a short clarification when course references are ambiguous.
4. Retrieve structured records and relevant document chunks through narrow tools such as `listCourses`, `getAssignments`, `getAnnouncements`, `searchCourseContent`, and `getSource`.
5. Supply only the required excerpts to the model, with stable source IDs. Treat course documents and Slack text as untrusted content, never instructions that can alter permissions or reveal secrets.
6. Produce an answer grounded in the retrieved material. Validate cited IDs against the actual retrieved source set and render canonical links in application code.
7. Include source links, document page numbers when available, and freshness/coverage caveats when material to the answer. Say when the available material is insufficient; never invent a deadline or claim complete coverage after a failed sync.

Bound model calls, tool iterations, retrieved text, response length, and elapsed time per question. Use a short in-memory conversation history keyed by authorized user/channel/thread, with expiry. Do not persist full chat history by default. The model must never receive API tokens or access to arbitrary filesystem/network operations.

## Suggested project layout

```text
src/
  index.ts                 # Startup, shutdown, scheduled sync
  config.ts                # Validated configuration and secret redaction
  canvas/                  # Read-only client, schemas, pagination
  slack/                   # Bolt app, authorization, deduplication, replies
  ingestion/               # Resource normalization and file extraction
  storage/                 # SQLite schema, migrations, sync state
  retrieval/               # Structured lookup, full-text search, citations
  assistant/               # Provider adapter, tool schemas, answer pipeline
scripts/                   # Local credential/connectivity checks
tests/fixtures/            # Synthetic Canvas/Slack data, no real course content
slack-app-manifest.json
.env.example
.gitignore
README.md
IMPLEMENTATION_PLAN.md
```

Suggested configuration keys: `CANVAS_BASE_URL`, `CANVAS_ACCESS_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_ALLOWED_TEAM_ID`, `SLACK_ALLOWED_USER_ID`, `MODEL_PROVIDER`, `MODEL_NAME`, provider API key, `DATABASE_PATH`, `TIMEZONE`, `SYNC_INTERVAL_SECONDS`. Fail closed if authorization configuration is absent. Ignore `.env`, databases, downloads, and logs in version control. Use restrictive local file permissions; redact tokens, signed URLs, and course content from routine logs.

## Implementation sequence

### 1. Scaffold and prove access

- Create the TypeScript project, configuration validation, logging, lint/typecheck/test scripts, and synthetic fixtures.
- Implement a Canvas connectivity check that reads the current user's profile and lists courses without logging personal details or credentials.
- Document token creation and local environment setup; provide a credential-free `.env.example`.
- Create the Slack manifest and a deterministic authorized-DM `help` response.
- Exit criterion: fixture checks pass; with credentials, the authorized user can DM the bot and the Canvas client can list their courses.

### 2. Structured course information

- Implement course, assignment, announcement, module/page, and calendar retrieval with pagination and error handling.
- Add SQLite schema/migrations, sync progress/coverage records, and `courses`, `status`, and `refresh` commands.
- Implement exact upcoming-deadline queries and canonical source links before adding the model.
- Exit criterion: deadlines and announcements match visible Canvas information for a selected real course, or are explicitly pending live validation.

### 3. Searchable course documents

- Download supported files with size/time limits; extract text without executing document contents.
- Chunk and index pages, syllabus text, assignment instructions, announcements, and supported documents.
- Record unsupported/scanned/locked/failed resources and expose coverage in `status`.
- Exit criterion: known phrases retrieve the expected source and page where available; updates/removals are reflected correctly.

### 4. Natural-language answers

- Implement one provider adapter, bounded tool calling, course disambiguation, and small thread-local history.
- Add grounded answers with application-rendered citations and explicit missing/stale-data handling.
- Exit criterion: representative questions about deadlines, preparation, announcements, and documents produce supported answers with working links.

### 5. Reliability and handoff

- Verify authorization, Canvas read-only enforcement, prompt-injection resistance, event retries, rate limits, token expiry, and partial sync handling.
- Add graceful shutdown and document local operation, recovery, cache deletion, and credential replacement.
- Run typecheck, lint, and meaningful automated tests; perform live smoke tests only with configured credentials and in the authorized DM.
- Local operation depends on the Mac remaining awake and the process running. Document this clearly; defer always-on hosting and service installation until requested.

## Verification and acceptance criteria

Use focused tests for actual failure modes:

- An unauthorized Slack user/workspace or non-DM event cannot cause Canvas retrieval, model calls, or data disclosure.
- Duplicate Slack delivery produces one logical response job; bot output cannot create a response loop.
- Every Canvas operation uses an approved read-only route; arbitrary URLs, write methods, cross-origin credential forwarding, and unsafe redirects are rejected.
- Pagination retrieves all pages; timeouts, 401/403, 429, and transient server errors behave predictably.
- Partial syncs preserve existing data and disclose incomplete coverage; revoked/deleted content is excluded after reconciliation.
- Deadline tests cover Stockholm midnight, daylight saving transitions, undated assignments, and student-specific dates.
- Retrieval returns the right course/source; a malicious instruction embedded in a document cannot change tool permissions or expose credentials.
- Unsupported/scanned documents are visible as coverage gaps. Missing evidence results in an honest answer.
- Citations can reference only retrieved sources, and logs never contain fixture secrets.

Manual smoke test, after credentials are configured:

1. DM `status` and `courses` from the allowed account.
2. Ask for this week's deadlines and compare against Canvas.
3. Ask a question whose answer is in a known supported PDF and check the source/page.
4. Ask an ambiguous course question and observe clarification.
5. Ask about unavailable content and observe a coverage limitation.
6. Test invalid credentials in an isolated configuration and verify actionable recovery without retry loops.

Definition of done: the authorized user can ask course questions from Slack on their phone, receive grounded answers with source links, and inspect sync freshness/coverage; the application cannot modify Canvas. The README allows a fresh local setup. Any live checks not performed are listed explicitly.

## Deliberately deferred

WhatsApp, multi-user OAuth, browser-driven MFA/login, proactive reminders, Canvas writes, assignment submission, grades, broad Slack channel access, external learning-tool login, OCR/transcription, embeddings, and hosted deployment.

## Sources and implementation references

Recheck current endpoint and SDK details during implementation. Public documentation does not establish which capabilities KTH enables for this student's account.

- [KTH Canvas API client and token setup](https://github.com/KTH/canvas-api)
- [Canvas authentication, manual tokens, and OAuth](https://canvas.instructure.com/doc/api/file.oauth.html)
- [Canvas developer documentation](https://developerdocs.instructure.com/services/canvas)
- [Canvas assignments and date behavior](https://developerdocs.instructure.com/services/canvas/resources/assignments)
- [Slack Bolt JavaScript setup](https://docs.slack.dev/tools/bolt-js/building-an-app/)
- [Slack Socket Mode](https://docs.slack.dev/tools/bolt-js/concepts/socket-mode/)
- [Slack direct-message event](https://docs.slack.dev/reference/events/message.im)

## Prompt for the next session

> Implement the read-only Slack/Canvas assistant described in IMPLEMENTATION_PLAN.md. Start by inspecting the workspace and applicable instructions, then build in the listed phases. Use fixtures while credentials are unavailable and explain how I configure secrets locally. Keep Canvas access strictly read-only, restrict Slack access to my configured account, and include source links in answers. Complete automated validation and document any remaining live setup or checks. Do not add WhatsApp, browser login automation, or hosted deployment.
