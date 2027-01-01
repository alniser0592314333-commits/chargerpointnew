import type { SyncEngineRecoveryArchive } from '../localDb/localDb';

type ZipEntry = { name: string; bytes: Uint8Array };

const encoder = new TextEncoder();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function write16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}

function write32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

function createStoredZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length > 0xffff) throw new Error('SYNC_RECOVERY_ZIP_TOO_MANY_FILES');
  const encoded = entries.map(entry => {
    const name = encoder.encode(entry.name);
    if (name.length > 0xffff || entry.bytes.byteLength > 0xffffffff) {
      throw new Error('SYNC_RECOVERY_ZIP_ENTRY_TOO_LARGE');
    }
    return { name, bytes: entry.bytes, crc: crc32(entry.bytes) };
  });
  const localSize = encoded.reduce((sum, entry) => sum + 30 + entry.name.length + entry.bytes.length, 0);
  const centralSize = encoded.reduce((sum, entry) => sum + 46 + entry.name.length, 0);
  const totalSize = localSize + centralSize + 22;
  if (totalSize > 0xffffffff) throw new Error('SYNC_RECOVERY_ZIP_TOO_LARGE');

  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer);
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((Math.max(1980, Math.min(2107, now.getFullYear())) - 1980) << 9) |
    ((now.getMonth() + 1) << 5) | now.getDate();
  let offset = 0;
  const centralEntries: Array<{ entry: typeof encoded[number]; offset: number }> = [];

  for (const entry of encoded) {
    const localOffset = offset;
    write32(view, offset, 0x04034b50);
    write16(view, offset + 4, 20);
    write16(view, offset + 6, 0x0800); // UTF-8 filenames
    write16(view, offset + 8, 0); // STORE; no compression
    write16(view, offset + 10, dosTime);
    write16(view, offset + 12, dosDate);
    write32(view, offset + 14, entry.crc);
    write32(view, offset + 18, entry.bytes.length);
    write32(view, offset + 22, entry.bytes.length);
    write16(view, offset + 26, entry.name.length);
    write16(view, offset + 28, 0);
    output.set(entry.name, offset + 30);
    output.set(entry.bytes, offset + 30 + entry.name.length);
    offset += 30 + entry.name.length + entry.bytes.length;
    centralEntries.push({ entry, offset: localOffset });
  }

  const centralOffset = offset;
  for (const item of centralEntries) {
    const { entry } = item;
    write32(view, offset, 0x02014b50);
    write16(view, offset + 4, 20);
    write16(view, offset + 6, 20);
    write16(view, offset + 8, 0x0800);
    write16(view, offset + 10, 0);
    write16(view, offset + 12, dosTime);
    write16(view, offset + 14, dosDate);
    write32(view, offset + 16, entry.crc);
    write32(view, offset + 20, entry.bytes.length);
    write32(view, offset + 24, entry.bytes.length);
    write16(view, offset + 28, entry.name.length);
    write16(view, offset + 30, 0);
    write16(view, offset + 32, 0);
    write16(view, offset + 34, 0);
    write16(view, offset + 36, 0);
    write32(view, offset + 38, 0);
    write32(view, offset + 42, item.offset);
    output.set(entry.name, offset + 46);
    offset += 46 + entry.name.length;
  }

  const centralLength = offset - centralOffset;
  write32(view, offset, 0x06054b50);
  write16(view, offset + 4, 0);
  write16(view, offset + 6, 0);
  write16(view, offset + 8, encoded.length);
  write16(view, offset + 10, encoded.length);
  write32(view, offset + 12, centralLength);
  write32(view, offset + 16, centralOffset);
  write16(view, offset + 20, 0);
  return output;
}

function jsonEntry(name: string, value: unknown): ZipEntry {
  return { name, bytes: encoder.encode(JSON.stringify(value, null, 2) + '\n') };
}

export function createSyncRecoveryZip(archive: SyncEngineRecoveryArchive): Blob {
  const manifest = {
    format: 'ChargerPoint Sync Engine Recovery Archive',
    schemaVersion: archive.schemaVersion,
    archiveId: archive.archiveId,
    createdAt: archive.createdAt,
    counts: archive.counts,
    note: 'Forensic backup only. Commands in this archive are not automatically replayed.',
  };
  const entries: ZipEntry[] = [
    jsonEntry('manifest.json', manifest),
    jsonEntry('outbox.json', archive.outbox),
    jsonEntry('sync-history.json', archive.syncHistory),
    jsonEntry('sync-state-checkpoints.json', archive.syncState),
    jsonEntry('mutation-snapshots.json', archive.mutationSnapshots),
    jsonEntry('optimistic-overlays.json', archive.optimisticOverlays),
    jsonEntry('customer-repair-queue.json', archive.customerRepairQueue),
    jsonEntry('diagnostic-journal.json', archive.diagnosticJournal),
  ];
  const bytes = createStoredZip(entries);
  // Verify every local header, filename, payload length and CRC before offering
  // the file to the browser download manager.
  let offset = 0;
  for (const entry of entries) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(offset, true) !== 0x04034b50) throw new Error('SYNC_RECOVERY_ZIP_LOCAL_HEADER_INVALID');
    const expectedCrc = view.getUint32(offset + 14, true);
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    const payloadStart = offset + 30 + nameLength + extraLength;
    const payload = bytes.subarray(payloadStart, payloadStart + size);
    if (name !== entry.name || size !== entry.bytes.length || crc32(payload) !== expectedCrc) {
      throw new Error('SYNC_RECOVERY_ZIP_READBACK_MISMATCH');
    }
    offset = payloadStart + size;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const centralOffset = offset;
  for (const entry of entries) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('SYNC_RECOVERY_ZIP_CENTRAL_DIRECTORY_INVALID');
    }
    const crc = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (name !== entry.name || crc !== crc32(entry.bytes) ||
        compressedSize !== entry.bytes.length || uncompressedSize !== entry.bytes.length ||
        localHeaderOffset < 0 || localHeaderOffset >= centralOffset) {
      throw new Error('SYNC_RECOVERY_ZIP_CENTRAL_DIRECTORY_MISMATCH');
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  const centralLength = offset - centralOffset;
  const eocdOffset = bytes.length - 22;
  if (offset !== eocdOffset || view.getUint32(eocdOffset, true) !== 0x06054b50 ||
      view.getUint16(eocdOffset + 8, true) !== entries.length ||
      view.getUint16(eocdOffset + 10, true) !== entries.length ||
      view.getUint32(eocdOffset + 12, true) !== centralLength ||
      view.getUint32(eocdOffset + 16, true) !== centralOffset) {
    throw new Error('SYNC_RECOVERY_ZIP_END_RECORD_INVALID');
  }
  const blobBuffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(blobBuffer).set(bytes);
  return new Blob([blobBuffer], { type: 'application/zip' });
}

export function downloadSyncRecoveryZip(blob: Blob, createdAt: string): string {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('SYNC_RECOVERY_DOWNLOAD_UNAVAILABLE');
  }
  const safeDate = createdAt.replace(/[:.]/g, '-');
  const filename = `chargerpoint-sync-recovery-${safeDate}.zip`;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return filename;
}
