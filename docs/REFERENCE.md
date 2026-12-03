# Reference

The server gives an MCP client read-only access to Canvas courses and files, plus tools that save original files locally under your home folder.
The client's own model answers questions; the server supplies the course data and needs no model API key.

## Configuration

Settings are environment variables.
The Claude Desktop bundle and `npx kth-canvas-mcp setup` set them for you.
When running from source, a project `.env` file is also read; real environment variables take precedence.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CANVAS_ACCESS_TOKEN` | none | Personal Canvas access token. Without it the server still starts and every tool explains how to add one. |
| `CANVAS_BASE_URL` | `https://canvas.kth.se` | Canvas address. Must use https. |
| `DATABASE_PATH` | per-user data folder | Local cache. Defaults to `cache.sqlite` in `~/Library/Application Support/kth-canvas-mcp` (macOS), `%LOCALAPPDATA%\kth-canvas-mcp` (Windows) or `$XDG_DATA_HOME/kth-canvas-mcp` (Linux). A relative path is resolved against the project folder. |
| `TIMEZONE` | `Europe/Stockholm` | Time zone for deadline windows. |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http`. |
| `MCP_HOST`, `MCP_PORT` | `127.0.0.1`, `3001` | HTTP listener. |
| `MCP_AUTH_TOKEN` | none | Required for HTTP; at least 32 characters. |
| `MCP_ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` | HTTP Host header allowlist. |
| `MCP_ALLOWED_ORIGINS` | empty | Exact browser origins allowed over HTTP; empty rejects requests with an Origin header. |
| `LOG_LEVEL` | unset | `silent` turns routine logs off. |

Logs go to stderr and never contain tokens, signed URLs or course text.

## Manual client configuration

Any MCP client that launches stdio servers can run:

```json
{
  "mcpServers": {
    "kth-canvas": {
      "command": "npx",
      "args": ["-y", "kth-canvas-mcp@latest"],
      "env": { "CANVAS_ACCESS_TOKEN": "<your token>" }
    }
  }
}
```

Desktop apps often start servers with a minimal `PATH`.
If `npx` is not found, use its absolute path (`which npx`) as `command`.
On Windows, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "kth-canvas-mcp@latest"]`.

For Claude Code:

```sh
claude mcp add --scope user kth-canvas -e CANVAS_ACCESS_TOKEN=<your token> -- npx -y kth-canvas-mcp@latest
```

## Tools

Start with `list_courses` to resolve a course id.

- `list_courses`: discover active courses with a five-minute freshness window; `refresh: true` forces discovery.
- `get_course_modules`: current module titles, page slugs, file ids, and lock flags.
- `get_lecture_material`: find a numbered lecture (Swedish `Föreläsning`/`F10` or English `Lecture`/`L10`), follow its module pages, and read linked PDFs now.
- `read_file`: read a Canvas file by course/file id, with `from_page` and `page_count` (default 10, maximum 20).
- `download_file`: save original bytes using `course_id`, `file_id`, `destination_dir`, and an optional `filename`.
- `download_files`: save up to 100 distinct `file_ids` in one call, with per-file results.
- `search_course_content`: keyword search over cached course text, with stable source ids and snippets.
- `read_source`: read cached source text and continue long sources using `next_offset`.
- `get_assignments`: refresh deadlines before returning them; `from`/`to` are inclusive dates in `TIMEZONE`.
- `get_announcements` and `get_calendar_events`: cached content with freshness and coverage details.
- `get_cache_status`: sync timestamps, failures, partial coverage and unreadable-resource counts.
- `refresh_cache`: index one course with `course_id`; omit it to index every active course, which can take minutes.

There are also `canvas://courses`, `canvas://status` and `canvas://source/{source_id}` resources, and a `summarize_lecture` prompt.
Source ids persist across tool calls and client connections.
Citations include canonical Canvas URLs and PDF page numbers.

## Saving original files

Call `download_file` with a course id, file id and a destination such as `~/Desktop/KTH/Reglerteknik/Gamla tentor`.
Omit `filename` to keep Canvas's filename, or give a single filename without path separators.
For a batch, pass `file_ids` to `download_files` and use a longer client tool timeout.

Destinations must be absolute paths or `~/` paths inside the home folder of the computer running the server.
Missing folders are created; symlinks leading outside home are refused.
Existing files, including symlinks, are never overwritten, and name collisions are reported as errors.
Files are written with private permissions and appear only once all bytes are written.
Each download rechecks course and file access and allows at most 20 MB.
Downloads save original bytes, so scanned PDFs and other binary files work, but they do not update the search index.
Batch results keep successful downloads when individual files fail; a rejected token stops further requests.

Canvas stays read-only, but these two tools advertise `readOnlyHint: false` because they write local files.

## Retrieval and cache

There is no full sync on startup.
Course discovery refreshes a stale course list; lecture and file reads fetch their material immediately.
Use `refresh_cache` with a `course_id` to prepare a course for keyword search.

Some courses deny page or file listings while individual module-linked resources remain readable.
Discovery follows Canvas links in the syllabus, assignments, announcements, module items and readable pages.
It rechecks known resources when listings are unavailable and reports partial coverage.
Missing search results do not prove that material is absent from Canvas.

File reads check current metadata and access before reusing unchanged extracted text.
PDF pages are indexed separately and keep their page numbers.
Failed refreshes keep earlier data with explicit freshness notes.
Removed or newly locked resources are excluded from readable content, and courses that leave the course list cannot be read from the cache.

## Reading and access limits

Supported documents: PDFs with selectable text, DOCX, plain text, Markdown, CSV, JSON and HTML.
Scanned PDFs need OCR, which is not implemented.
PDF extraction stops at 300 pages and about two million characters; blank pages are skipped.
`total_pages` is the highest page with text, not necessarily the document's physical page count.

A file or lecture response holds at most 60,000 characters.
When truncated, continue with `read_source` using `continuation.source_id` and `continuation.offset`, then `read_file` for later PDF pages.
A source response holds at most 8,000 characters and supplies `next_offset`.
Lecture discovery follows at most 12 pages and 12 files and reports gaps.

Canvas access uses a fixed allowlist of GET routes.
Tools accept validated ids, keywords and dates, never arbitrary URLs.
Grades, quizzes, submissions and external tools that need another login are out of scope.
Video and audio files can be downloaded but are not transcribed.

## Authenticated Streamable HTTP

For an HTTP-capable client or a gateway, set a separate `MCP_AUTH_TOKEN` of at least 32 characters, for example from `openssl rand -hex 32`.
Then start the server with `MCP_TRANSPORT=http`.
From source, `npm run mcp:http` does this.

The endpoint defaults to `http://127.0.0.1:3001/mcp`.
Every request needs `Authorization: Bearer <MCP_AUTH_TOKEN>`; query-string tokens are refused.
This token is unrelated to the Canvas token, which never leaves the server.
HTTP mode refuses to start without it.

For a reverse proxy, add its hostname to `MCP_ALLOWED_HOSTS` and terminate HTTPS at the proxy.
This is static bearer authentication, not OAuth.
Hosted clients that require OAuth account linking need an OAuth gateway, and hosted clients also need a reachable HTTPS endpoint or a supported private tunnel.
Nothing is published automatically.

## ChatGPT via a private tunnel

OpenAI's Secure MCP Tunnel can forward to this stdio server without publishing it.
It needs an OpenAI Platform tunnel, a runtime API key, tunnel permissions and ChatGPT developer mode.
Use `npx -y kth-canvas-mcp@latest` (or an absolute Node path and `dist/src/cli.js` from a source checkout) as the tunnel's MCP command.
Follow the [Secure MCP Tunnel setup](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), then connect it in [ChatGPT developer mode](https://developers.openai.com/plugins/deploy/connect-chatgpt).
