import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// This diagnostic calls the real protocol without making a model request.
// It reports counts only, never document text/keys.
async function check(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || !args.every(arg => /^\d+$/.test(arg)) ||
    !Number.isSafeInteger(Number(args[0])) || Number(args[0]) < 1 || Number(args[1]) < 1 || Number(args[1]) > 999)) {
    throw new Error('Usage: npm run check:mcp [-- <course_id> <lecture_number>]');
  }
  const client = new Client({ name: 'canvas-connectivity-check', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, fileURLToPath(new URL('./index.ts', import.meta.url))], stderr: 'pipe',
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), MCP_TRANSPORT: 'stdio' } });
  // Drain routine stderr without echoing private library messages.
  transport.stderr?.on('data', () => undefined);
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    console.log(`MCP connected: ${tools.tools.length} tools available.`);
    const courses = await client.callTool({ name: 'list_courses', arguments: { refresh: true } }, { timeout: 180_000 });
    if (courses.isError) {
      const text = (courses.content as { type: string; text?: string }[]).find(part => part.type === 'text')?.text;
      throw new Error(text ?? 'Canvas course discovery failed.');
    }
    const data = courses.structuredContent as { courses: unknown[] };
    console.log(`Canvas connected: ${data.courses.length} active courses.`);
    if (args.length) {
      const result = await client.callTool({ name: 'get_lecture_material', arguments: { course_id: Number(args[0]), lecture_number: Number(args[1]) } }, { timeout: 180_000 });
      if (result.isError) throw new Error('Lecture retrieval failed. Check the course id and Canvas access.');
      const reading = result.structuredContent as { sources: { type: string; text: string }[]; readable_documents: unknown[]; has_document_text: boolean; continuation: unknown };
      console.log(`Lecture read: ${reading.readable_documents.length} documents, ${reading.sources.filter(s => s.type === 'file').length} text pages, ${reading.sources.reduce((sum, s) => sum + s.text.length, 0)} text characters; continuation ${reading.continuation ? 'available' : 'not needed'}.`);
      if (!reading.has_document_text) throw new Error('No readable lecture document was retrieved. Inspect get_lecture_material coverage notes in your MCP client.');
    }
  } finally { await client.close(); }
}

check().catch(error => { console.error(error instanceof Error ? error.message : 'MCP check failed.'); process.exitCode = 1; });
