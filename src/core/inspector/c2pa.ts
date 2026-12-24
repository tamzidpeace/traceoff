import type { MetadataField } from '../types';

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const latin1Decoder = new TextDecoder('latin1');

const MAX_DEPTH = 32;

const C2PA_UUID_PREFIXES = new Set([
  '63327061', // c2pa (manifest store)
  '63326d61', // c2ma (manifest)
  '6332636c', // c2cl (claim)
  '63326173', // c2as (assertions)
  '63326373', // c2cs (claim signature)
]);

const KNOWN_SIGNERS = [
  'Google LLC',
  'OpenAI',
  'Adobe',
  'Microsoft',
  'Meta',
  'ByteDance',
  'Truepic',
] as const;

interface CborBytesPlaceholder {
  __cborBytes: number;
}

function isCborBytesPlaceholder(v: unknown): v is CborBytesPlaceholder {
  return (
    typeof v === 'object' &&
    v !== null &&
    '__cborBytes' in v &&
    typeof (v as CborBytesPlaceholder).__cborBytes === 'number'
  );
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function bytesToHex(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeFloat16(half: number): number {
  const sign = (half & 0x8000) !== 0 ? -1 : 1;
  const exp = (half >> 10) & 0x1f;
  const frac = half & 0x03ff;
  if (exp === 0) {
    return sign * 2 ** -14 * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Infinity : NaN;
  }
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

/**
 * Minimal RFC 8949 CBOR decoder with strict bounds checking and recursion depth limits.
 * Byte strings decode to `{ __cborBytes: length }` placeholders to avoid copying large binary blobs.
 */
export function decodeCbor(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function readUintArg(ai: number, pos: number): [number, number] {
    if (ai < 24) return [ai, pos];
    if (ai === 24) {
      if (pos + 1 > bytes.length) throw new Error('Truncated CBOR uint8');
      return [bytes[pos]!, pos + 1];
    }
    if (ai === 25) {
      if (pos + 2 > bytes.length) throw new Error('Truncated CBOR uint16');
      return [view.getUint16(pos, false), pos + 2];
    }
    if (ai === 26) {
      if (pos + 4 > bytes.length) throw new Error('Truncated CBOR uint32');
      return [view.getUint32(pos, false), pos + 4];
    }
    if (ai === 27) {
      if (pos + 8 > bytes.length) throw new Error('Truncated CBOR uint64');
      const big = view.getBigUint64(pos, false);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        return [Number(big), pos + 8];
      }
      return [Number(big), pos + 8];
    }
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  }

  function parseItem(pos: number, depth: number): [unknown, number] {
    if (depth > MAX_DEPTH) throw new Error('CBOR max nesting depth exceeded');
    if (pos >= bytes.length) throw new Error('Unexpected end of CBOR data');

    const initial = bytes[pos++]!;
    const major = initial >> 5;
    const ai = initial & 0x1f;

    switch (major) {
      case 0: // unsigned integer
        return readUintArg(ai, pos);

      case 1: { // negative integer
        const [n, next] = readUintArg(ai, pos);
        return [-1 - n, next];
      }

      case 2: { // byte string
        if (ai === 31) {
          let total = 0;
          let cur = pos;
          while (cur < bytes.length) {
            if (bytes[cur] === 0xff) {
              return [{ __cborBytes: total } satisfies CborBytesPlaceholder, cur + 1];
            }
            const chunkInit = bytes[cur++]!;
            if (chunkInit >> 5 !== 2) throw new Error('Invalid indefinite CBOR bstr chunk');
            const chunkAi = chunkInit & 0x1f;
            if (chunkAi === 31) throw new Error('Nested indefinite CBOR bstr chunk');
            const [chunkLen, dataStart] = readUintArg(chunkAi, cur);
            if (chunkLen < 0 || dataStart + chunkLen > bytes.length) {
              throw new Error('Truncated CBOR indefinite bstr chunk');
            }
            total += chunkLen;
            cur = dataStart + chunkLen;
          }
          throw new Error('Unterminated indefinite CBOR byte string');
        }
        const [len, dataStart] = readUintArg(ai, pos);
        if (len < 0 || dataStart + len > bytes.length) {
          throw new Error('Truncated CBOR byte string');
        }
        return [{ __cborBytes: len } satisfies CborBytesPlaceholder, dataStart + len];
      }

      case 3: { // UTF-8 text string
        if (ai === 31) {
          const parts: string[] = [];
          let cur = pos;
          while (cur < bytes.length) {
            if (bytes[cur] === 0xff) {
              return [parts.join(''), cur + 1];
            }
            const chunkInit = bytes[cur++]!;
            if (chunkInit >> 5 !== 3) throw new Error('Invalid indefinite CBOR tstr chunk');
            const chunkAi = chunkInit & 0x1f;
            if (chunkAi === 31) throw new Error('Nested indefinite CBOR tstr chunk');
            const [chunkLen, dataStart] = readUintArg(chunkAi, cur);
            if (chunkLen < 0 || dataStart + chunkLen > bytes.length) {
              throw new Error('Truncated CBOR indefinite tstr chunk');
            }
            parts.push(utf8Decoder.decode(bytes.subarray(dataStart, dataStart + chunkLen)));
            cur = dataStart + chunkLen;
          }
          throw new Error('Unterminated indefinite CBOR text string');
        }
        const [len, dataStart] = readUintArg(ai, pos);
        if (len < 0 || dataStart + len > bytes.length) {
          throw new Error('Truncated CBOR text string');
        }
        return [utf8Decoder.decode(bytes.subarray(dataStart, dataStart + len)), dataStart + len];
      }

      case 4: { // array
        const arr: unknown[] = [];
        if (ai === 31) {
          let cur = pos;
          while (cur < bytes.length) {
            if (bytes[cur] === 0xff) return [arr, cur + 1];
            const [val, next] = parseItem(cur, depth + 1);
            arr.push(val);
            cur = next;
          }
          throw new Error('Unterminated indefinite CBOR array');
        }
        const [len, start] = readUintArg(ai, pos);
        let cur = start;
        for (let i = 0; i < len; i++) {
          const [val, next] = parseItem(cur, depth + 1);
          arr.push(val);
          cur = next;
        }
        return [arr, cur];
      }

      case 5: { // map
        const map: Record<string, unknown> = {};
        if (ai === 31) {
          let cur = pos;
          while (cur < bytes.length) {
            if (bytes[cur] === 0xff) return [map, cur + 1];
            const [rawKey, afterKey] = parseItem(cur, depth + 1);
            const [val, afterVal] = parseItem(afterKey, depth + 1);
            const key = isCborBytesPlaceholder(rawKey)
              ? `<bytes:${rawKey.__cborBytes}>`
              : String(rawKey);
            map[key] = val;
            cur = afterVal;
          }
          throw new Error('Unterminated indefinite CBOR map');
        }
        const [len, start] = readUintArg(ai, pos);
        let cur = start;
        for (let i = 0; i < len; i++) {
          const [rawKey, afterKey] = parseItem(cur, depth + 1);
          const [val, afterVal] = parseItem(afterKey, depth + 1);
          const key = isCborBytesPlaceholder(rawKey)
            ? `<bytes:${rawKey.__cborBytes}>`
            : String(rawKey);
          map[key] = val;
          cur = afterVal;
        }
        return [map, cur];
      }

      case 6: { // semantic tag (unwrap)
        const [, afterTag] = readUintArg(ai, pos);
        return parseItem(afterTag, depth + 1);
      }

      case 7: { // simple / float
        if (ai === 20) return [false, pos];
        if (ai === 21) return [true, pos];
        if (ai === 22) return [null, pos];
        if (ai === 23) return [undefined, pos];
        if (ai === 24) {
          if (pos + 1 > bytes.length) throw new Error('Truncated CBOR simple value');
          return [bytes[pos]!, pos + 1];
        }
        if (ai === 25) {
          if (pos + 2 > bytes.length) throw new Error('Truncated CBOR float16');
          return [decodeFloat16(view.getUint16(pos, false)), pos + 2];
        }
        if (ai === 26) {
          if (pos + 4 > bytes.length) throw new Error('Truncated CBOR float32');
          return [view.getFloat32(pos, false), pos + 4];
        }
        if (ai === 27) {
          if (pos + 8 > bytes.length) throw new Error('Truncated CBOR float64');
          return [view.getFloat64(pos, false), pos + 8];
        }
        if (ai === 31) throw new Error('Unexpected CBOR break code');
        return [ai, pos];
      }

      default:
        throw new Error(`Invalid CBOR major type: ${major}`);
    }
  }

  return parseItem(0, 0)[0];
}

/**
 * Reassemble ISO/IEC 19566-5 JPEG XT APP11 JUMBF boxes across single or multiple segments.
 * Non-JUMBF APP11 payloads (those not starting with `JP` + 6-byte En/Z header) are returned separately.
 */
export function reassembleJpegApp11Jumbf(payloads: readonly Uint8Array[]): {
  jumbfBoxes: Uint8Array[];
  otherApp11Payloads: Uint8Array[];
} {
  const groups = new Map<number, Array<{ z: number; data: Uint8Array }>>();
  const otherApp11Payloads: Uint8Array[] = [];

  for (const payload of payloads) {
    if (payload.length < 8 || payload[0] !== 0x4a || payload[1] !== 0x50) {
      otherApp11Payloads.push(payload);
      continue;
    }
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const en = dv.getUint16(2, false);
    const z = dv.getUint32(4, false);
    const list = groups.get(en);
    if (list) {
      list.push({ z, data: payload });
    } else {
      groups.set(en, [{ z, data: payload }]);
    }
  }

  const jumbfBoxes: Uint8Array[] = [];
  for (const packets of groups.values()) {
    packets.sort((a, b) => a.z - b.z);
    const parts: Uint8Array[] = [];
    for (const pkt of packets) {
      const payload = pkt.data;
      if (pkt.z <= 1) {
        parts.push(payload.subarray(8));
        continue;
      }
      // Subsequent packets (Z > 1) repeat the outer JUMBF box header per ISO/IEC 19566-5
      let bodyStart = 8;
      if (bodyStart + 8 <= payload.length) {
        const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const lbox = dv.getUint32(bodyStart, false);
        const headerLen = lbox === 1 && bodyStart + 16 <= payload.length ? 16 : 8;
        if (bodyStart + headerLen <= payload.length) {
          bodyStart += headerLen;
        }
      }
      if (bodyStart < payload.length) {
        parts.push(payload.subarray(bodyStart));
      }
    }
    if (parts.length > 0) {
      jumbfBoxes.push(concatBytes(parts));
    }
  }

  return { jumbfBoxes, otherApp11Payloads };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function formatClaimGeneratorEntry(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  const obj = asRecord(entry);
  if (!obj) return '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (name && version) return `${name} (${version})`;
  return name || version;
}

function isC2paLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return (
    lower === 'c2pa' ||
    lower.startsWith('urn:c2pa:') ||
    lower.startsWith('c2pa.')
  );
}

function extractKnownSigner(body: Uint8Array): string | null {
  const text = latin1Decoder.decode(body);
  for (const signer of KNOWN_SIGNERS) {
    if (text.includes(signer)) return signer;
  }
  return null;
}

function extractClaimFields(decoded: unknown, fields: MetadataField[]): void {
  const obj = asRecord(decoded);
  if (!obj) return;

  const genStr = typeof obj.claim_generator === 'string' ? obj.claim_generator.trim() : '';
  if (genStr) {
    fields.push({
      key: 'c2pa:claimGenerator',
      label: 'C2PA Claim Generator',
      value: genStr,
      category: 'ai',
      sensitive: true,
    });
  }

  const genInfo = obj.claim_generator_info;
  if (Array.isArray(genInfo)) {
    for (const item of genInfo) {
      const formatted = formatClaimGeneratorEntry(item);
      if (formatted) {
        fields.push({
          key: 'c2pa:claimGenerator',
          label: 'C2PA Claim Generator',
          value: formatted,
          category: 'ai',
          sensitive: true,
        });
      }
    }
  } else {
    const formatted = formatClaimGeneratorEntry(genInfo);
    if (formatted) {
      fields.push({
        key: 'c2pa:claimGenerator',
        label: 'C2PA Claim Generator',
        value: formatted,
        category: 'ai',
        sensitive: true,
      });
    }
  }

  const title =
    typeof obj['dc:title'] === 'string'
      ? obj['dc:title'].trim()
      : typeof obj.title === 'string'
        ? obj.title.trim()
        : '';
  if (title) {
    fields.push({
      key: 'c2pa:title',
      label: 'C2PA Asset Title',
      value: title,
      category: 'ai',
      sensitive: true,
    });
  }
}

function extractActionsFields(decoded: unknown, fields: MetadataField[]): void {
  const obj = asRecord(decoded);
  if (!obj || !Array.isArray(obj.actions)) return;

  for (const rawAction of obj.actions) {
    const act = asRecord(rawAction);
    if (!act) continue;

    const actionName = typeof act.action === 'string' ? act.action.trim() : '';
    const description = typeof act.description === 'string' ? act.description.trim() : '';
    const dst = typeof act.digitalSourceType === 'string' ? act.digitalSourceType.trim() : '';
    const softwareAgent = formatClaimGeneratorEntry(act.softwareAgent);

    if (dst) {
      fields.push({
        key: 'c2pa:digitalSourceType',
        label: 'C2PA Digital Source Type',
        value: dst,
        category: 'ai',
        sensitive: true,
      });
    }

    // Skip bare c2pa.opened entries that carry no description, softwareAgent, or digitalSourceType
    if (actionName === 'c2pa.opened' && !description && !softwareAgent && !dst) {
      continue;
    }

    const detail = description || softwareAgent;
    if (actionName && detail) {
      fields.push({
        key: 'c2pa:action',
        label: 'C2PA Action',
        value: `${actionName} — ${detail}`,
        category: 'ai',
        sensitive: true,
      });
    } else if (actionName && actionName !== 'c2pa.opened') {
      fields.push({
        key: 'c2pa:action',
        label: 'C2PA Action',
        value: actionName,
        category: 'ai',
        sensitive: true,
      });
    } else if (detail) {
      fields.push({
        key: 'c2pa:action',
        label: 'C2PA Action',
        value: detail,
        category: 'ai',
        sensitive: true,
      });
    }
  }
}

const JSON_PROVENANCE_KEYS = new Set([
  'digitalSourceType',
  'credit',
  'author',
  'software',
  'claim_generator',
]);

function extractJsonProvenanceFields(body: Uint8Array, fields: MetadataField[]): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(body));
  } catch {
    return;
  }

  function visit(node: unknown, depth: number): void {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = asRecord(node);
    if (!obj) return;
    for (const [k, v] of Object.entries(obj)) {
      if (JSON_PROVENANCE_KEYS.has(k) && typeof v === 'string' && v.trim()) {
        fields.push({
          key: `c2pa:${k}`,
          label: `C2PA ${k}`,
          value: v.trim(),
          category: 'ai',
          sensitive: true,
        });
      } else if (typeof v === 'object' && v !== null) {
        visit(v, depth + 1);
      }
    }
  }

  visit(parsed, 0);
}

/**
 * Inspect ISO BMFF / JUMBF bytes (e.g. from JPEG APP11, PNG caBX, or WebP C2PA/JUMB/caBX)
 * for C2PA Content Credentials and return normalized MetadataFields. Never throws.
 */
export function inspectJumbfBytes(
  bytes: Uint8Array,
  sourceLabel: string
): MetadataField[] {
  if (bytes.length < 8) return [];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasJumbBox = false;
  let hasC2pa = false;
  let manifestCount = 0;
  let hasSignature = false;
  let signerName: string | null = null;
  const detailFields: MetadataField[] = [];

  function walk(start: number, end: number, depth: number, inheritedLabel: string): void {
    if (depth > MAX_DEPTH) return;
    let pos = start;
    let siblingLabel = inheritedLabel;

    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = latin1Decoder.decode(bytes.subarray(pos + 4, pos + 8));
      let hdrLen = 8;

      if (size === 1) {
        if (pos + 16 > end) break;
        const bigSize = view.getBigUint64(pos + 8, false);
        if (bigSize > BigInt(end - pos)) break;
        size = Number(bigSize);
        hdrLen = 16;
      } else if (size === 0) {
        size = end - pos;
      }

      if (size < hdrLen || pos + size > end) break;

      const contentStart = pos + hdrLen;
      const contentEnd = pos + size;

      if (type === 'jumb') {
        hasJumbBox = true;
        walk(contentStart, contentEnd, depth + 1, '');
      } else if (type === 'jumd') {
        if (contentEnd - contentStart >= 17) {
          const uuidHex = bytesToHex(bytes, contentStart, contentStart + 16);
          const uuidPrefix = uuidHex.slice(0, 8);
          const toggles = bytes[contentStart + 16] ?? 0;
          let label = '';
          if ((toggles & 0x02) !== 0 && contentStart + 17 < contentEnd) {
            let nul = contentStart + 17;
            while (nul < contentEnd && bytes[nul] !== 0) nul++;
            label = utf8Decoder.decode(bytes.subarray(contentStart + 17, nul)).trim();
          }
          siblingLabel = label;

          if (C2PA_UUID_PREFIXES.has(uuidPrefix) || isC2paLabel(label)) {
            hasC2pa = true;
          }
          if (uuidPrefix === '63326d61' || label.toLowerCase().startsWith('urn:c2pa:')) {
            manifestCount++;
          }
          if (uuidPrefix === '63326373' || label.toLowerCase() === 'c2pa.signature') {
            hasSignature = true;
          }
        }
      } else if (type === 'cbor') {
        const lowerLabel = siblingLabel.toLowerCase();
        const isClaim = lowerLabel.startsWith('c2pa.claim');
        const isActions = lowerLabel.startsWith('c2pa.actions');
        const isSig = lowerLabel === 'c2pa.signature';

        if (isSig) {
          hasC2pa = true;
          hasSignature = true;
          if (!signerName) {
            signerName = extractKnownSigner(bytes.subarray(contentStart, contentEnd));
          }
        } else if (isClaim || isActions) {
          hasC2pa = true;
          try {
            const decoded = decodeCbor(bytes.subarray(contentStart, contentEnd));
            if (isClaim) {
              extractClaimFields(decoded, detailFields);
            } else {
              extractActionsFields(decoded, detailFields);
            }
          } catch {
            // Leave outer c2pa:manifest field as fallback when a CBOR box cannot be decoded
          }
        }
      } else if (type === 'json' && hasC2pa) {
        extractJsonProvenanceFields(bytes.subarray(contentStart, contentEnd), detailFields);
      }

      pos += size;
    }
  }

  walk(0, bytes.length, 0, '');

  if (hasC2pa) {
    const manifestLabel =
      manifestCount > 0
        ? `${manifestCount} ${manifestCount === 1 ? 'manifest' : 'manifests'}`
        : 'Manifest store';
    const fields: MetadataField[] = [
      {
        key: 'c2pa:manifest',
        label: 'C2PA Content Credentials',
        value: `${manifestLabel} (${formatByteSize(bytes.length)}) in ${sourceLabel}`,
        category: 'ai',
        sensitive: true,
      },
      ...detailFields,
    ];
    if (hasSignature) {
      fields.push({
        key: 'c2pa:signature',
        label: 'C2PA Cryptographic Signature',
        value: signerName
          ? `Signed by ${signerName} (COSE)`
          : 'Present (COSE signature)',
        category: 'ai',
        sensitive: true,
      });
    }
    return fields;
  }

  if (hasJumbBox) {
    return [
      {
        key: 'jumbf:box',
        label: 'JUMBF Metadata Box',
        value: `${formatByteSize(bytes.length)} in ${sourceLabel}`,
        category: 'other',
        sensitive: true,
      },
    ];
  }

  return [];
}
