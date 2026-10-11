import { link, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_FILE_BYTES } from '../canvas/download.js';

export class LocalFileError extends Error {}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`));
}

export function validateFilename(filename: string): string {
  if (!filename.trim() || filename === '.' || filename === '..' || /[/\\\p{Cc}]/u.test(filename) || Buffer.byteLength(filename) > 255) {
    throw new LocalFileError('Use a single filename of at most 255 bytes, without path separators or control characters.');
  }
  return filename;
}

// Resolve every directory component before creating the next one so an
// existing symlink cannot cause even intermediate folders outside home.
export class HomeFileWriter {
  constructor(private readonly home = homedir()) {}

  async directory(destination: string): Promise<string> {
    if (!destination || /\p{Cc}/u.test(destination) || (!isAbsolute(destination) && destination !== '~' && !destination.startsWith('~/'))) {
      throw new LocalFileError('destination_dir must be an absolute path or ~/ path under your home folder.');
    }
    try {
      const home = resolve(this.home);
      const root = await realpath(home);
      const requested = resolve(destination === '~' ? home : destination.startsWith('~/') ? join(home, destination.slice(2)) : destination);
      const base = inside(home, requested) ? home : root;
      if (!inside(base, requested)) throw new LocalFileError('destination_dir must stay under your home folder.');
      let current = root;
      const suffix = relative(base, requested);
      for (const component of suffix ? suffix.split(sep) : []) {
        const next = join(current, component);
        try { await mkdir(next, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        current = await realpath(next);
        if (!inside(root, current)) throw new LocalFileError('destination_dir resolves outside your home folder through a symlink.');
      }
      if (!(await stat(current)).isDirectory()) throw new LocalFileError('destination_dir must be a folder.');
      return current;
    } catch (error) {
      if (error instanceof LocalFileError) throw error;
      throw new LocalFileError('Cannot create or access destination_dir. Check that it is a writable folder.');
    }
  }

  async save(directory: string, filename: string, bytes: Uint8Array): Promise<{ path: string; size: number }> {
    validateFilename(filename);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new LocalFileError('File exceeds the 20 MB download size limit.');
    // Recheck after the network request in case a directory was changed.
    const destination = await this.directory(directory);
    const path = join(destination, filename);
    let staging: string | undefined;
    try {
      staging = await mkdtemp(join(destination, '.canvas-download-'));
      const staged = join(staging, 'file');
      await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 });
      // Publish complete bytes atomically. Unlike rename, link never replaces
      // an existing file, directory, symlink, or another concurrent download.
      await link(staged, path);
      return { path, size: bytes.byteLength };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new LocalFileError('A file with that name already exists. Choose another filename or destination_dir; existing files are never overwritten.');
      }
      throw new LocalFileError('Cannot save the download. Check folder permissions and available disk space.');
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  }
}
