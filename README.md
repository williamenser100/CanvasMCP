# CanvasChatter

A read-only MCP server for KTH Canvas that runs on your Mac.
Connect an MCP client to read course information, search cached material, retrieve lecture PDFs with page citations, and save original course files to your Mac.
The client's model answers questions using the tools; the server does not require a model API key.

## Setup

Use Node 24 or newer (`nvm use` reads `.nvmrc`).
Install the pinned dependencies:

```sh
npm ci
```

### Set up your `.env` file

The `.env` file stores your Canvas access token and local settings.
For the default local setup, only `CANVAS_ACCESS_TOKEN` needs to be filled in.

1. In a terminal, open the project folder and create your local configuration:

   ```sh
   cp -n .env.example .env
   chmod 600 .env
   ```

   `cp -n` preserves an existing `.env` when upgrading.

2. Open [KTH Canvas settings](https://canvas.kth.se/profile/settings), find **Approved Integrations**, and choose **New Access Token** if your account offers that option.
   Give the token a name such as `CanvasMCP`, set an expiration date, generate it, and copy it.

3. Open `.env` in a text editor:

   ```sh
   nano .env
   ```

   Paste the token directly after `CANVAS_ACCESS_TOKEN=`:

   ```dotenv
   CANVAS_BASE_URL=https://canvas.kth.se
   CANVAS_ACCESS_TOKEN=paste_your_canvas_token_here
   DATABASE_PATH=./data/canvaschatter.sqlite
   TIMEZONE=Europe/Stockholm
   MCP_TRANSPORT=stdio
   ```

   Replace `paste_your_canvas_token_here` with your actual token and keep the other settings from `.env.example`.
   In nano, press **Ctrl+O**, then **Enter** to save, and **Ctrl+X** to exit.

You can leave `MCP_AUTH_TOKEN` and `MCP_ALLOWED_ORIGINS` empty for the default `stdio` setup.
For HTTP connections, follow the [HTTP setup instructions](src/mcp/README.md).
Keep your `.env` private; Git ignores it, so it will not be uploaded to GitHub.
Restart the server or MCP client after changing it.

### Check your setup

Verify connectivity:

```sh
npm run check:canvas
npm run check:mcp
```

The checks print connection status and counts without printing credentials or course text.
To test a specific lecture, supply the course id from `list_courses` and the lecture number:

```sh
npm run check:mcp -- 64209 10
```

## Run

For a local stdio MCP connection:

```sh
npm run mcp
```

`npm run dev` starts the same MCP entrypoint.
A manually launched server waits for an MCP client on stdin/stdout; routine logs go to stderr.
Desktop clients normally launch the server themselves.

For the compiled server:

```sh
npm run build
npm start
```

`npm run start:mcp` remains an alias for the same compiled entrypoint.
The build removes old generated files before compiling.
Existing client configurations pointing to `dist/src/mcp/index.js` continue to work.
See [MCP setup and client configuration](src/mcp/README.md) for local client configuration, a private tunnel, and authenticated HTTP.

## Tools

- `list_courses`: discover active courses without downloading every course file.
- `get_course_modules`: read current modules and their page slugs, file ids, and lock flags.
- `get_lecture_material`: find a numbered lecture and read its linked documents on demand.
- `read_file`: read a Canvas file directly, with PDF page ranges and citations.
- `download_file`: save an original Canvas file under your home folder, optionally using a custom filename.
- `download_files`: save up to 100 files in one call, with individual paths, sizes, and errors.
- `search_course_content`: search the local SQLite full-text index.
- `read_source`: read a cached source, with continuation offsets for long text.
- `get_assignments`: refresh assignment deadlines before returning them.
- `get_announcements`: read recent cached announcements.
- `get_calendar_events`: read cached course calendar events.
- `get_cache_status`: inspect freshness, failures, and coverage gaps.
- `refresh_cache`: index one selected course or all active courses.

There are also course, cache-status, and source resources, plus a `summarize_lecture` prompt.
Source ids remain stable across requests and client connections.

### Download original files

Use `download_file(course_id, file_id, destination_dir, filename?)` to save original bytes, including scanned PDFs and other files that cannot be extracted as text.
For example:

```json
{
  "course_id": 64209,
  "file_id": 123456,
  "destination_dir": "~/Desktop/KTH/Reglerteknik/Gamla tentor",
  "filename": "tenta.pdf"
}
```

Replace the ids with actual values from your course material.
Omit `filename` to use Canvas's filename.
For a batch, call `download_files` with `course_id`, `file_ids` (up to 100 distinct ids), and `destination_dir`.
Use a longer client tool timeout for large batches.
The batch returns `downloaded_count`, `failed_count`, and a result for every requested file, preserving successful downloads when another file fails.

Destinations must be absolute paths or `~/` paths under the home folder of the computer running the server.
Missing folders are created, and symlinks leading outside home are refused.
Existing files are never overwritten; name collisions are reported as errors.
Use a different folder or retry `download_file` with another filename when a name is already taken.
Each download rechecks course/file access, uses the shared safe downloader, and allows at most 20 MB per file.
Responses include the absolute saved path and actual size in bytes without exposing signed download URLs or credentials.
Downloads do not extract text or update the search index.

After upgrading, run `npm run build` and restart your MCP client (for example, Claude Desktop) to load the new tools.

## Retrieval and cache

The server loads `.env` from the project root even when a client chooses another working directory.
It preserves the existing cache path, `./data/canvaschatter.sqlite`, unless `DATABASE_PATH` specifies another location.
There is no full sync on startup.
Course discovery refreshes a stale course list; lecture and file reads fetch their specific material immediately.
Use `refresh_cache` with a `course_id` to prepare that course for keyword searches.

Some courses deny page or file listings while individual module-linked resources remain readable.
Discovery follows Canvas links in the syllabus, assignments, announcements, module items, and readable pages.
It rechecks known resources when listings are unavailable and reports partial coverage.
Missing search results do not establish that material is absent from Canvas.

File reads check current metadata and access before reusing unchanged extracted text.
PDF pages are indexed separately and retain page numbers for citations.
Failed refreshes preserve earlier data with explicit freshness notes; successfully removed or newly locked resources are excluded from readable content.

## Access and reading limits

Canvas access uses a fixed allowlist of GET routes.
Tools accept validated ids, keywords, and dates rather than arbitrary URLs.
The download tools additionally accept local destinations restricted to the server user's home folder and write new local files.
The Canvas token stays in the server.
HTTP mode requires a separate MCP access token and validates host and browser-origin headers.

Supported documents include selectable-text PDFs, DOCX, plain text, Markdown, CSV, JSON, and HTML.
Scanned PDFs require OCR, which is not implemented.
Grades, quizzes, submissions, and external tools that require another login are outside the server's scope.
Video/audio files can be downloaded, but their contents are not extracted or transcribed.

Lecture discovery follows at most 12 linked pages and 12 files.
File and lecture responses return at most 60,000 text characters and supply continuation information when truncated.
Source reads return at most 8,000 characters at a time.
The extractor processes at most 300 PDF pages and approximately two million text characters.
See the [reading limits](src/mcp/README.md#reading-and-access-limits) for pagination details.

If Canvas rejects the token, replace `CANVAS_ACCESS_TOKEN` and restart the server or client connection.
The cache contains private course text, so protect its backups as well as `.env`.

## Development

```sh
npm run check
npm run build
```

Checks cover type checking, lint, and synthetic Canvas/MCP tests without real credentials.
Protocol tests exercise local stdio and authenticated HTTP, alongside pagination, denied-listing fallbacks, cache reconciliation, permission changes, deadline timezone boundaries, input validation, and PDF citations.

```text
src/config.ts       shared Canvas configuration
src/canvas/         read-only API client and safe downloads
src/ingestion/      discovery, sync orchestration, document extraction
src/storage/        SQLite cache, full-text index, sync state
src/retrieval/      deadline windows and lecture matching
src/mcp/            MCP tools, resources, startup, stdio/HTTP
scripts/            Canvas connectivity check and build cleanup
tests/             synthetic fixtures and regression tests
```

## License

[MIT](LICENSE)
