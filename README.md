# KTH Canvas MCP

Ask Claude about your KTH Canvas courses.
It can check what is due, read announcements, summarize lecture PDFs with page citations, search course material, and save course files to your computer.

> "What is due this week?"
> "Summarize lecture 10 in Reglerteknik and cite the slides."
> "Download all old exams from the Mekanik course to ~/Desktop/KTH/Mekanik."

Everything runs on your own computer.
Canvas is only read, never changed.
This is a student project and is not affiliated with or endorsed by KTH.

## Install

### Claude Desktop (easiest)

1. Download `kth-canvas-mcp-<version>.mcpb` from the [latest release](https://github.com/williamenser100/KTH-Canvas-MCP/releases/latest).
2. Double-click the file. Claude Desktop opens and asks to install **KTH Canvas MCP**.
3. Paste your [Canvas access token](#get-a-canvas-access-token) when asked, and turn the extension on.

That's it: nothing else to install.
Claude Desktop stores the token in your system keychain.

### Claude Code, Cursor and other apps

You need [Node.js 24 or newer](https://nodejs.org/).
Then run this in a terminal and follow the steps:

```sh
npx kth-canvas-mcp setup
```

The setup asks for your token, checks it with Canvas, and adds the server to Claude Desktop and Claude Code for you.
For other MCP apps it prints the settings to paste in.

## Get a Canvas access token

1. Open [canvas.kth.se/profile/settings](https://canvas.kth.se/profile/settings) (Account > Settings).
2. Scroll to **Approved integrations** and choose **+ New access token**.
3. Write `Claude` as the purpose, pick an expiry date, and choose **Generate token**.
4. Copy the token right away: Canvas shows it only once.

The token gives read access to everything you can see in Canvas, so treat it like a password.
You can delete it on the same page at any time.

## Try it

Start a new chat and ask:

- "Which courses do I have on Canvas?"
- "What is due in the next two weeks?"
- "Summarize lecture 3 in my programming course."
- "Search my courses for 'Laplace transform'."
- "Save the lab instructions from course X to ~/Documents/KTH."

## Troubleshooting

**"Canvas rejected the access token"**: the token expired or was deleted.
Create a new one (see above).
In Claude Desktop, go to Settings > Extensions > KTH Canvas MCP > Configure and paste it.
Otherwise run `npx kth-canvas-mcp setup` again.
Then restart the app.

**Claude does not use the tools**: check that the extension is turned on (Claude Desktop: Settings > Extensions), then quit and reopen the app.
Asking about "Canvas" or a course by name helps Claude pick the right tool.

**Your account has no "New access token" button**: some accounts cannot create tokens.
Ask KTH IT support whether personal access tokens can be enabled for you.

**A search finds nothing**: search uses a local index.
Ask Claude to "refresh the cache for course X" first, or ask about a specific lecture, which is always read directly from Canvas.

## What it can and cannot do

It reads courses, modules, pages, assignments and deadlines, announcements, calendar events, and files (PDF, Word, text and HTML).
PDF answers cite page numbers.
Files can be downloaded into folders inside your home folder; existing files are never overwritten.

It cannot see grades, quizzes or submissions, or tools that need a separate login.
It cannot read scanned PDFs (no OCR) or transcribe video.
See the [reference](docs/REFERENCE.md) for details and limits.

## Privacy

Your token and course content stay on your computer.
Course text is cached locally so searches are fast: in `~/Library/Application Support/kth-canvas-mcp` on macOS and `%LOCALAPPDATA%\kth-canvas-mcp` on Windows.
Delete that folder to clear the cache.
What you ask Claude, and the course material Claude reads to answer, is sent to Claude like any other chat.

## For developers

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for running from source, tests, building the bundle, and releasing.
[docs/REFERENCE.md](docs/REFERENCE.md) covers every tool, configuration variable, and the authenticated HTTP mode.

## License

[MIT](LICENSE)
