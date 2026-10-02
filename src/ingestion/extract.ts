import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { load } from 'cheerio';
import mammoth from 'mammoth';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

// pdf.js needs its bundled standard fonts to lay out text in PDFs that rely
// on the base 14 fonts; without them every such page logs a warning.
const STANDARD_FONTS = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/';

// Text extraction never executes document content: PDFs are read through
// pdf.js with fonts and scripting disabled, DOCX through mammoth's raw text
// mode, and HTML through a parser that only walks the text nodes.

export const MAX_PDF_PAGES = 300;
export const MAX_TEXT_CHARS = 2_000_000;

export interface ExtractedPage {
  text: string;
  // 1-based page number for paginated formats, absent for flat documents.
  page?: number;
}

export class UnsupportedFileError extends Error {
  constructor(name: string) {
    super(`Unsupported file type: ${name}`);
    this.name = 'UnsupportedFileError';
  }
}

// Block-level boundaries become spaces so "<li>one</li><li>two</li>" reads
// as two words rather than one.
const BLOCK_ELEMENTS = 'p, div, li, h1, h2, h3, h4, h5, h6, tr, td, th, section, article, blockquote, pre, ul, ol, table, dd, dt, br, hr';

export function htmlToText(html: string): string {
  const $ = load(html);
  $('script, style, noscript, template').remove();
  $(BLOCK_ELEMENTS).after(' ');
  return collapse($.root().text());
}

export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'csv', 'tsv', 'json']);
const HTML_EXTENSIONS = new Set(['html', 'htm']);
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export async function extractText(data: Uint8Array, mime: string, name: string): Promise<ExtractedPage[]> {
  const extension = name.toLowerCase().split('.').pop() ?? '';

  if (extension === 'pdf' || mime === 'application/pdf') return extractPdf(data);

  if (extension === 'docx' || mime === DOCX_MIME) {
    const result = await mammoth.extractRawText({ buffer: Buffer.from(data) });
    return flat(result.value);
  }

  if (HTML_EXTENSIONS.has(extension) || mime === 'text/html') {
    return flat(htmlToText(decode(data)));
  }

  if (TEXT_EXTENSIONS.has(extension) || mime.startsWith('text/')) {
    return flat(decode(data));
  }

  throw new UnsupportedFileError(name);
}

async function extractPdf(data: Uint8Array): Promise<ExtractedPage[]> {
  // Downloads arrive as Node Buffers, which pdf.js explicitly rejects.
  // Copy into a plain typed array that pdf.js can transfer to its worker.
  const task = getDocument({ data: new Uint8Array(data), disableFontFace: true, useSystemFonts: false, standardFontDataUrl: STANDARD_FONTS, verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pages: ExtractedPage[] = [];
    let total = 0;
    for (let number = 1; number <= Math.min(pdf.numPages, MAX_PDF_PAGES); number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = collapse(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
      // Pages without selectable text (scans) are skipped; a document that
      // yields no pages at all is reported as scanned by the caller.
      if (text) pages.push({ text, page: number });
      total += text.length;
      if (total > MAX_TEXT_CHARS) break;
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

function flat(text: string): ExtractedPage[] {
  const cleaned = collapse(text).slice(0, MAX_TEXT_CHARS);
  return cleaned ? [{ text: cleaned }] : [];
}

function decode(data: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(data);
}

// Splits text into bounded chunks for the full-text index, preferring to cut
// at whitespace so a search term is not broken across two chunks.
export function chunkText(text: string, maxChars = 1400): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end);
      if (space > start + maxChars / 2) end = space;
    }
    chunks.push(text.slice(start, end).trim());
    start = end;
  }
  return chunks.filter(Boolean);
}
