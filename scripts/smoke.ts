import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Speaks MCP to an installed copy of the server, the way a client would.
// Without CANVAS_ACCESS_TOKEN it checks that the server starts and explains
// how to add a token. With one it lists real courses, and with
// SMOKE_LECTURE="<course_id> <lecture_number>" it also reads lecture PDFs,
// which exercises the PDF extractor inside the installed dependencies.
export async function smokeServer(label: string, entry: string, cwd: string, databasePath: string, node = process.execPath): Promise<void> {
  const token = process.env.CANVAS_ACCESS_TOKEN ?? '';
  const env = Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined));
  const transport = new StdioClientTransport({
    command: node, args: [entry], cwd, stderr: 'pipe',
    env: { ...env, CANVAS_ACCESS_TOKEN: token, DATABASE_PATH: databasePath },
  });
  let stderr = '';
  transport.stderr?.on('data', bytes => { stderr += String(bytes); });
  const client = new Client({ name: 'smoke', version: '1' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (tools.length !== 13) throw new Error(`Expected 13 tools, got ${tools.length}.`);
    const courses = await client.callTool({ name: 'list_courses', arguments: {} }, { timeout: 180_000 });
    const text = JSON.stringify(courses.content);
    const notes = [`${tools.length} tools`];
    if (!token) {
      if (!courses.isError || !text.includes('No Canvas access token')) throw new Error(`Expected setup steps without a token, got: ${text}`);
      notes.push('explains token setup');
    } else {
      if (courses.isError) throw new Error(`list_courses failed: ${text}`);
      notes.push(`${(courses.structuredContent as { courses: unknown[] }).courses.length} courses`);
      const lecture = process.env.SMOKE_LECTURE?.trim().split(/\s+/).map(Number);
      if (lecture?.length === 2) {
        const result = await client.callTool({ name: 'get_lecture_material', arguments: { course_id: lecture[0], lecture_number: lecture[1] } }, { timeout: 180_000 });
        const reading = result.structuredContent as { has_document_text?: boolean; sources?: { type: string }[] } | undefined;
        if (result.isError || !reading?.has_document_text) throw new Error('Lecture PDFs could not be read.');
        notes.push(`lecture read (${reading.sources?.filter(s => s.type === 'file').length ?? 0} PDF pages)`);
      }
    }
    if (/ExperimentalWarning/.test(stderr)) throw new Error(`Unexpected server output:\n${stderr}`);
    console.log(`${label} OK: ${notes.join(', ')}.`);
  } finally {
    await client.close();
  }
}
