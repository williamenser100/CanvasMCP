# CanvasChatter

A personal Slack assistant for KTH Canvas that runs on your own Mac.
You send it a direct message in Slack and it answers from your courses' assignments, announcements, pages, modules, calendar events, and supported course files.
Every answer links to the Canvas page it came from.

Canvas access is strictly read only.
The application can only call a fixed list of Canvas GET routes, and the model never sees the Canvas token or any way to fetch a URL.
Slack replies go only to one configured user's direct message with the bot.

## How it works

1. A sync runs at startup and every 15 minutes (`SYNC_INTERVAL_SECONDS`), or when you send `refresh`.
2. Course text is indexed locally in SQLite with full-text search; structured data such as due dates is stored as exact values.
3. A question goes to the configured model, which can call six read-only tools: list courses, get assignments, get announcements, get calendar events, search course content, and read one retrieved source.
4. The model's answer may cite only sources those tools returned; the application validates the citations and renders them as canonical Canvas links.

Deadline tools refresh assignments from Canvas before answering.
Canvas returns the due dates that apply to you after any overrides, and the bot shows them in `TIMEZONE` (Stockholm by default).
Due dates and availability (lock) dates are kept separate.

## Setup

Use Node 24 LTS or newer (`nvm use` reads `.nvmrc`).
Run `npm ci` to install the pinned dependencies.
Copy `.env.example` to `.env`, fill it in, and keep it private (`chmod 600 .env`).
Never paste tokens into a chat or a commit.

### 1. Canvas token

Open [KTH Canvas settings](https://canvas.kth.se/profile/settings) and look for **Approved Integrations** with a **New Access Token** button.
If it is there, create a token and set `CANVAS_ACCESS_TOKEN`.
Log in and complete KTH's MFA in the browser as usual; the application never needs your password or MFA codes.
If token creation is not offered on your account, a KTH-approved OAuth developer key would be required, which this version does not implement.

Run `npm run check:canvas` to verify the token.
It prints only whether the connection worked and how many active courses are visible.

### 2. Slack app

Create a Slack app from a manifest in a workspace where you can install apps, using [`slack-app-manifest.json`](slack-app-manifest.json).
The manifest enables Socket Mode, the Messages tab, the `message.im` event, and the `im:history` and `chat:write` bot scopes.
Under **Basic Information**, generate an app-level token with the `connections:write` scope and set it as `SLACK_APP_TOKEN` (starts with `xapp-`).
Install the app to the workspace and set the bot token as `SLACK_BOT_TOKEN` (starts with `xoxb-`).

Set `SLACK_ALLOWED_TEAM_ID` to your workspace ID (starts with `T`) and `SLACK_ALLOWED_USER_ID` to your own user ID (starts with `U`).
Both are found in your Slack profile under "Copy member ID" and in the workspace's About page.
Startup fails without them, and messages from anyone else, any channel, or any bot are ignored.

### 3. Model provider

Create an Anthropic API key and set `ANTHROPIC_API_KEY`.
A Claude chat subscription does not include API access; API usage is billed separately.
`MODEL_NAME` defaults to `claude-opus-5`; any current Claude model ID works.
`MODEL_PROVIDER` is `anthropic` and is the only provider implemented; the rest of the application only depends on the small interface in `src/assistant/provider.ts`.

### 4. Run

```
npm run dev
```

Then open the app's Messages tab in Slack and send `help`.
Your Mac must stay awake and the process must keep running for replies to arrive, including on your phone.
`Ctrl-C` stops it cleanly.
`npm run build && npm start` runs the compiled version instead.

## Using it

Commands are answered without the model:

- `help` lists what the bot can do.
- `courses` lists the active courses with links.
- `status` shows, per course and resource group, when the last successful sync ran, what it covered, and whether the latest attempt failed.
- `deadlines` (or `due`) lists everything due this week in Stockholm time, plus assignments without a due date.
- `refresh` starts a full sync and reports when it finishes.

Anything else is treated as a question.
Examples: "what is due this week?", "what should I prepare for the next lab in DD1337?", "summarize the latest announcements", "where does the course explain the project requirements?", "what does the lecture PDF say about recursion?".
Replies come in a thread under your message, and the last few exchanges in a thread are remembered for an hour.
If a course reference is ambiguous the bot asks which course you mean.

Search is keyword based, so a question that shares no distinctive words with the source may need rephrasing.
The model can still make mistakes; follow the link for anything that matters.

## Coverage and limits

Supported file types are PDF with selectable text, DOCX, plain text, Markdown, CSV, and HTML.
PDF citations include the page number.
Scanned PDFs, video, audio, external learning tools, and links that need a separate login are not read.
Locked, unpublished, and unsupported items are recorded and counted as gaps in `status` rather than dropped silently.
Quizzes, grades, discussions, rosters, and submissions are out of scope.

A failed sync of one resource group keeps the previous data for that group and marks it in `status`.
An answer that draws on a course with stale or missing data says so.
After a successful listing, items that disappeared from Canvas are excluded from answers.

## Recovery

- **Expired or revoked token**: replies say so explicitly, requests stop until restart, and `npm run check:canvas` confirms a replacement.
Edit `.env` and restart.
- **Wrong model key**: the reply names the problem; fix `ANTHROPIC_API_KEY` and restart.
- **Delete the local cache**: stop the process and remove the `data/` directory (or `DATABASE_PATH` and its `-wal` and `-shm` sidecars).
The cache contains course text, so treat backups of it as private.
- **Logs** contain event names, counts, and error classes only, never tokens, signed URLs, message text, or course content.
Set `LOG_LEVEL=silent` to turn them off.

## Development

```
npm run check
```

runs type checking, lint, and the test suite.
Tests use synthetic Canvas fixtures in `tests/fixtures/` and a scripted model, so no credentials or network are needed.
They cover route allowlisting, pagination, retry and token-rejection behaviour, download destination checks, sync reconciliation and partial failure, Stockholm week boundaries across daylight saving changes, Slack authorization and deduplication, tool argument validation, and citation validation.

Layout:

```
src/index.ts        startup, scheduled sync, shutdown
src/config.ts       validated configuration
src/canvas/         read-only client, approved routes, safe file download
src/ingestion/      sync orchestration and text extraction
src/storage/        SQLite schema, full-text index, sync state
src/retrieval/      course matching and deadline windows
src/assistant/      provider interface, Anthropic adapter, tools, answer loop
src/slack/          Bolt app, authorization, commands, reply formatting
scripts/            local connectivity check
tests/              node:test suites and fixtures
```

## Live validation status

Automated checks pass without credentials.
The following have not yet been run against real accounts and remain pending until you configure `.env`:

1. `npm run check:canvas` with a real KTH token (the failure path was verified live: an invalid token produces the token error without retries).
2. Installing the Slack app and sending `help`, `status`, `courses`, and `deadlines` from the allowed account.
3. Comparing a week's deadlines with what Canvas shows.
4. Asking about a passage in a known PDF and checking the linked page number.
5. Asking an ambiguous course question and observing the clarification.
6. Asking about unavailable content and observing the coverage note.

See [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) for scope, decisions, and deferred features.
