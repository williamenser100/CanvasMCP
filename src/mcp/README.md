# Canvas MCP server

The server gives an MCP host direct, read-only access to your Canvas courses and course files, plus tools to save original files locally under your home folder.
The host's own model answers questions; the server supplies the course data.

## Start locally

From the project root:

```sh
npm ci
npm run mcp
```

Only `CANVAS_ACCESS_TOKEN` is required in the existing project `.env`.
`CANVAS_BASE_URL` defaults to `https://canvas.kth.se`; `TIMEZONE` defaults to Stockholm.
No model API key is required.
Environment variables override `.env`.

The default transport is stdio: a client launches the process and communicates through stdin/stdout.
A terminal waiting after “Canvas MCP ready on stdio” is expected.
All logs go to stderr so they cannot corrupt the protocol.
`Ctrl-C` stops a manually started process.

To test the protocol and Canvas connection without configuring a chat client:

```sh
npm run check:mcp
# Optional: also retrieve a lecture (replace these with the actual ids).
npm run check:mcp -- 64209 10
```

The check prints tool/course/document counts without printing credentials or course text.

The server loads the project's `.env` and resolves a relative `DATABASE_PATH` against the project root even if a desktop client uses another working directory.
It uses the existing SQLite cache by default.
There is no automatic full sync on startup: course discovery is lightweight, lecture/file reads work on demand, and `refresh_cache` indexes a selected course.
Unchanged documents reuse extracted text after checking current file metadata and permissions.

For a compiled deployment:

```sh
npm run build
npm run start:mcp
```

## Claude Desktop / local MCP clients

A local client can launch the compiled server directly.
For Claude Desktop, merge this entry into `mcpServers` in `~/Library/Application Support/Claude/claude_desktop_config.json`, then restart Claude:

```json
{
  "mcpServers": {
    "canvas": {
      "command": "/absolute/path/to/node",
      "args": ["/Users/williamenser/CanvasMCP/dist/src/mcp/index.js"],
      "env": { "MCP_TRANSPORT": "stdio" }
    }
  }
}
```

Run `node -p 'process.execPath'` to find the absolute Node executable and replace the command above.
Run `npm run build` first, and adjust the project path if it moves.
Credentials stay in the project `.env`.
Let the client launch the process; a separate terminal instance is unnecessary.
Claude's local Desktop mechanism is separate from its remote web/mobile connectors. [Claude connector documentation](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

## ChatGPT via a private tunnel

For ChatGPT in the browser, OpenAI's Secure MCP Tunnel can forward to this stdio server without publishing it.
It requires an OpenAI Platform tunnel, a runtime API key, tunnel permissions, and ChatGPT developer-mode access.
After building, use the absolute Node executable and compiled server path as the tunnel's MCP command.
Follow the [Secure MCP Tunnel setup](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), then connect the tunnel in [ChatGPT developer mode](https://developers.openai.com/plugins/deploy/connect-chatgpt).
Account/workspace permissions determine availability.

The tunnel and ChatGPT connection are not provisioned by this repository.
The implementation is ready to be launched by a local client or tunnel.

## Authenticated Streamable HTTP

For an HTTP-capable client or a gateway, set a separate `MCP_AUTH_TOKEN` in `.env` (at least 32 characters).
Generate one with `openssl rand -hex 32`; keep it private.
Start:

```sh
npm run mcp:http
```

The endpoint defaults to `http://127.0.0.1:3001/mcp`.
Every request requires `Authorization: Bearer <MCP_AUTH_TOKEN>`.
This token is different from the Canvas token; only the server uses the Canvas token.
HTTP mode refuses to start without an MCP token.

`MCP_HOST` and `MCP_PORT` control the listener.
`MCP_ALLOWED_HOSTS` is a comma-separated hostname allowlist (without ports), defaulting to `localhost,127.0.0.1,[::1]`.
`MCP_ALLOWED_ORIGINS` allows exact browser origins; an empty value rejects requests with an Origin header.
Clients without an Origin header are supported.
For a reverse proxy, add its hostname to the allowlist and terminate HTTPS at the proxy.
Query-string tokens are not accepted.

This mode provides static bearer authentication, not OAuth discovery/login.
Clients that require OAuth, including hosted connectors with an account-linking flow, need an OAuth gateway.
Hosted clients also need a reachable HTTPS endpoint or a supported private tunnel; merely running localhost HTTP does not connect ChatGPT or Claude web.
Nothing is published automatically.

## Tools and a first test

Start with `list_courses` and choose the actual course id.
Then ask the host:

> Summarize lecture 10 in reglerteknik. Use get_lecture_material to read the PDFs and cite their page numbers.

The server exposes:

- `list_courses`: discover active courses with a five-minute freshness window; `refresh: true` forces discovery.
- `get_course_modules`: current module titles, page slugs, file ids, and lock flags.
- `get_lecture_material`: find a numbered lecture, follow its module pages, and read linked PDFs now.
- `read_file`: read a Canvas file by course/file id, with `from_page` and `page_count` (default 10, maximum 20).
- `download_file`: save original bytes using `course_id`, `file_id`, `destination_dir`, and an optional `filename`; returns an absolute `path`, `filename`, `size` in bytes, and a Canvas citation.
- `download_files`: save up to 100 distinct `file_ids` in one call; returns `downloaded_count`, `failed_count`, and per-file results with paths/sizes or errors.
- `search_course_content`: keyword search over cached course text with stable source ids and snippets.
- `read_source`: read cached source text and continue long sources using `next_offset`.
- `get_assignments`: refresh deadlines before returning them; `from`/`to` are inclusive dates in `TIMEZONE`.
- `get_announcements` and `get_calendar_events`: cached content with freshness/coverage details.
- `get_cache_status`: sync timestamps, failures, partial coverage and unreadable-resource counts.
- `refresh_cache`: refresh one course with `course_id`; omit it for a full sync, which can take minutes.

Use a longer client tool timeout for `refresh_cache`, particularly a full sync.
There are also `canvas://courses`, `canvas://status`, and `canvas://source/{source_id}` resources, and a `summarize_lecture` prompt.
Source ids persist across tool calls and client connections; citations include canonical Canvas URLs and PDF page numbers.

## Saving original files

For example, call `download_file` with actual course/file ids and `destination_dir: "~/Desktop/KTH/Reglerteknik/Gamla tentor"`.
Omit `filename` to preserve Canvas's filename, or provide a single filename without path separators.
For a batch, pass `file_ids` to `download_files` and use a longer client tool timeout.
Downloads run sequentially, with at most one file buffered at a time and the existing 20 MB limit per file.
Original bytes are saved without text extraction, so scanned PDFs and other binary files can be downloaded.
They do not populate the text cache.

Paths refer to the server computer's filesystem, including when called through HTTP or a tunnel.
Only absolute paths and `~/` paths inside that computer's user home folder are accepted.
Missing folders are created, but symlinks outside home and filenames containing paths are refused.
Downloaded files have private permissions and are published only after all bytes have been written.
Existing files, including symlinks, are never overwritten.
If filenames collide, choose another destination or retry `download_file` with a custom filename.
Batch results retain successful paths when individual files fail; a rejected token stops further network requests and reports the remaining files as failed.

Canvas remains read-only, but these two tools advertise `readOnlyHint: false` because they write local files.
Run `npm run build` and fully quit and reopen Claude Desktop after updating a compiled installation so it discovers the new tools.

## Reading and access limits

PDFs with selectable text, DOCX, text/Markdown/CSV/JSON and HTML use the shared extractor.
Scanned PDFs require OCR, which is not implemented.
PDF extraction is limited to 300 pages and approximately two million characters; blank/scanned pages are skipped.
`total_pages` is the highest extracted text page, not a guarantee about the physical document's total pages.

A file/lecture response contains at most 60,000 text characters.
If it is truncated, use `continuation.source_id` and `continuation.offset` with `read_source`, then `read_file` for later PDF pages.
A source response contains at most 8,000 characters and supplies `next_offset`.
Lecture discovery follows at most 12 pages and 12 files and reports gaps.

Canvas page/file listings may be denied while individual module-linked resources remain readable.
The server uses the existing course-scoped metadata, link discovery and safe downloader to read those resources.
Partial indexing is reported explicitly.
Locked/inaccessible files are not treated as readable lecture text.
Cached `read_source` results are labeled as cached; `read_file` rechecks current file access.
Courses removed from a successful course listing cannot be read from the cache.

Tools accept validated ids, keywords and dates.
They do not accept arbitrary URLs; download destinations are restricted to the server user's home folder.
Canvas writes, grades, submissions and external tools that require another login are outside this server's scope.
Video/audio files can be saved with the download tools, but their contents are not extracted or transcribed.
Restart after replacing a rejected Canvas token.
