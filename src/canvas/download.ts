import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { CanvasError } from './client.js';
import type { FileInfo } from './types.js';

export const MAX_FILE_BYTES = 20_000_000;
const MAX_REDIRECTS = 4;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export interface FileDownloader {
  download(file: FileInfo): Promise<Uint8Array>;
}

// Downloads course files through the URL Canvas supplies for them. Canvas
// answers those with a redirect to a storage host, so the fetch is done hop by
// hop: each destination must be https on a public address, the bearer token is
// sent only to the Canvas origin itself, and the resolved address is pinned
// for the connection so a DNS answer cannot change between check and use.
export class SafeFileDownloader implements FileDownloader {
  constructor(
    private readonly canvasOrigin: string,
    private readonly token: string,
  ) {}

  async download(file: FileInfo): Promise<Uint8Array> {
    if (!file.url) throw new CanvasError('invalid', 'Canvas supplied no download URL');
    if ((file.size ?? 0) > MAX_FILE_BYTES) throw new CanvasError('invalid', 'File exceeds the download size limit');

    let url = new URL(file.url);
    if (url.origin !== this.canvasOrigin) throw new CanvasError('invalid', 'Download URL is not on the Canvas origin');

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const address = await resolvePublicAddress(url);
      const sameOrigin = url.origin === this.canvasOrigin;
      const dispatcher = new Agent({
        connect: { lookup: pinnedLookup(address) },
      });
      try {
        const response = await undiciFetch(url, {
          method: 'GET',
          headers: sameOrigin ? { Authorization: `Bearer ${this.token}` } : {},
          redirect: 'manual',
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
          dispatcher,
        });
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          await response.body?.cancel();
          if (!location) throw new CanvasError('invalid', 'Download redirect had no destination');
          url = new URL(location, url);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new CanvasError('network', `Download failed with HTTP ${response.status}`);
        }
        return await readBounded(response.body);
      } finally {
        await dispatcher.close();
      }
    }
    throw new CanvasError('invalid', 'Download followed too many redirects');
  }
}

// Node's automatic address-family selection requests all lookup results.
// Preserve the validated, pinned address while honoring both callback shapes.
export function pinnedLookup(address: LookupAddress): LookupFunction {
  return (_host, options, callback) => {
    if (options.all) callback(null, [address]);
    else callback(null, address.address, address.family);
  };
}

async function resolvePublicAddress(url: URL): Promise<{ address: string; family: number }> {
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new CanvasError('invalid', 'Download destination must be a plain https URL');
  }
  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(url.hostname, { all: true });
  } catch {
    throw new CanvasError('network', 'Download host could not be resolved');
  }
  // Every answer must be public: if any record points at a private, loopback,
  // or link-local range the host is refused outright.
  const unsafe = addresses.some((entry) => !isPublicAddress(entry.address));
  if (!addresses.length || unsafe) throw new CanvasError('invalid', 'Download destination is not a public host');
  return addresses[0]!;
}

export function isPublicAddress(address: string): boolean {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    }
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

async function readBounded(body: AsyncIterable<Uint8Array> | null): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) throw new CanvasError('invalid', 'File exceeds the download size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
