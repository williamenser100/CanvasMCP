import { rmSync } from 'node:fs';
import { URL } from 'node:url';

// Rebuilding must not leave JavaScript for source files that were removed.
rmSync(new URL('../dist/', import.meta.url), { recursive: true, force: true });
