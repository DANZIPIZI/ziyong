/**
 * Zero-dependency pure-JS PKZIP archive builder (STORE method, full UTF-8 filename flag + CRC-32).
 *
 * Ideal for bundling already-compressed JPEG/PDF courseware files at maximum speed and
 * with clean Chinese filename support across Windows, macOS, 7-Zip, and WinRAR.
 */

const textEncoder = new TextEncoder();

// Precompute standard IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosDate =
    ((year - 1980) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate();
  const dosTime =
    (date.getHours() << 11) |
    (date.getMinutes() << 5) |
    (date.getSeconds() >> 1);
  return { dosDate, dosTime };
}

/**
 * Ensure unique filenames within a ZIP archive.
 */
function deduplicateEntryName(name, seen) {
  const normalized = String(name || 'file.pdf').replace(/^\/+/, '');
  if (!seen.has(normalized.toLowerCase())) {
    seen.add(normalized.toLowerCase());
    return normalized;
  }
  const dotIdx = normalized.lastIndexOf('.');
  const stem = dotIdx > 0 ? normalized.slice(0, dotIdx) : normalized;
  const ext = dotIdx > 0 ? normalized.slice(dotIdx) : '';
  let counter = 2;
  while (seen.has(`${stem}_${counter}${ext}`.toLowerCase())) {
    counter += 1;
  }
  const unique = `${stem}_${counter}${ext}`;
  seen.add(unique.toLowerCase());
  return unique;
}

/**
 * Create a PKZIP archive Uint8Array from an array of `{ name: string, data: Uint8Array }`.
 *
 * @param {Array<{name: string, data: Uint8Array}>} entries
 * @returns {Uint8Array}
 */
export function buildZip(entries) {
  const now = new Date();
  const { dosDate, dosTime } = dosDateTime(now);
  const seenNames = new Set();

  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let centralSize = 0;

  for (const entry of entries) {
    const safeName = deduplicateEntryName(entry.name, seenNames);
    const nameBytes = textEncoder.encode(safeName);
    const dataBytes =
      entry.data instanceof Uint8Array ? entry.data : new Uint8Array(entry.data);
    const checksum = crc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true); // Local header signature
    ldv.setUint16(4, 20, true);         // Version needed (2.0)
    ldv.setUint16(6, 0x0800, true);     // UTF-8 filename flag (bit 11)
    ldv.setUint16(8, 0, true);          // Compression method: 0 = STORE
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, checksum, true);
    ldv.setUint32(18, size, true);      // Compressed size
    ldv.setUint32(22, size, true);      // Uncompressed size
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);         // Extra field length
    lh.set(nameBytes, 30);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true); // Central header signature
    cdv.setUint16(4, 20, true);         // Version made by
    cdv.setUint16(6, 20, true);         // Version needed
    cdv.setUint16(8, 0x0800, true);     // UTF-8 filename flag
    cdv.setUint16(10, 0, true);         // Method: STORE
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, checksum, true);
    cdv.setUint32(20, size, true);
    cdv.setUint32(24, size, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);         // Extra length
    cdv.setUint16(32, 0, true);         // Comment length
    cdv.setUint16(34, 0, true);         // Disk number start
    cdv.setUint16(36, 0, true);         // Internal file attrs
    cdv.setUint32(38, 0, true);         // External file attrs
    cdv.setUint32(42, localOffset, true);
    ch.set(nameBytes, 46);

    localParts.push(lh, dataBytes);
    centralParts.push(ch);
    localOffset += lh.length + dataBytes.length;
    centralSize += ch.length;
  }

  // End of Central Directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, localOffset, true);
  edv.setUint16(20, 0, true);

  const totalLen = localOffset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.length;
  }
  out.set(eocd, pos);
  return out;
}
