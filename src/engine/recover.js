/*
 * Maneja Discos — gestor de discos libre y de código abierto
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Este programa es software libre: puede redistribuirlo y/o modificarlo bajo los
 * términos de la Licencia Pública General GNU publicada por la Free Software
 * Foundation, ya sea la versión 3 de la Licencia o (a su elección) cualquier
 * versión posterior.
 *
 * Este programa se distribuye con la esperanza de que sea útil, pero SIN NINGUNA
 * GARANTÍA; ni siquiera la garantía implícita de COMERCIABILIDAD o IDONEIDAD PARA
 * UN PROPÓSITO PARTICULAR. Consulte la Licencia Pública General GNU para más detalles.
 *
 * Debería haber recibido una copia de la Licencia Pública General GNU junto con
 * este programa (archivo LICENSE). Si no, consulte <https://www.gnu.org/licenses/>.
 */
'use strict';
// Recuperación de particiones eliminadas o perdidas: busca en el espacio sin asignar los
// sectores de arranque / superbloques de sistemas de archivos conocidos y calcula su tamaño.
// Al restaurar solo se añade la entrada a la tabla de particiones (los datos no se tocan).
const rawio = require('./rawio');
const { MiB } = require('./util');

const HEAD = 72 * 1024; // suficiente para el superbloque de Btrfs (64 KiB + cabecera)

const cstr = (b, a, n, enc = 'latin1') => b.toString(enc, a, a + n).replace(/\0.*$/s, '').trim();

/**
 * Identifica un sistema de archivos completo a partir de su encabezado.
 * Devuelve { fs, size, label } (size en bytes) o null.
 */
function identify(h) {
  if (h.length < 4096) return null;
  const s = (a, b) => h.toString('latin1', a, b);
  const sig = h.readUInt16LE(510) === 0xaa55;
  // NTFS
  if (sig && s(3, 11) === 'NTFS    ') {
    const bps = h.readUInt16LE(11);
    const total = Number(h.readBigUInt64LE(40));
    if ([512, 1024, 2048, 4096].includes(bps) && total > 0) return { fs: 'ntfs', size: (total + 1) * bps, label: '' };
  }
  // exFAT
  if (sig && s(3, 11) === 'EXFAT   ') {
    const shift = h.readUInt8(108);
    const total = Number(h.readBigUInt64LE(72));
    if (shift >= 9 && shift <= 12 && total > 0) return { fs: 'exfat', size: total * (1 << shift), label: '' };
  }
  // FAT32 / FAT16
  if (sig) {
    const bps = h.readUInt16LE(11);
    const spc = h.readUInt8(13);
    if ([512, 1024, 2048, 4096].includes(bps) && spc && (spc & (spc - 1)) === 0) {
      const t16 = h.readUInt16LE(19);
      const t32 = h.readUInt32LE(32);
      if (s(82, 87) === 'FAT32' && t32) return { fs: 'fat32', size: t32 * bps, label: cstr(h, 71, 11) === 'NO NAME' ? '' : cstr(h, 71, 11) };
      if ((s(54, 59) === 'FAT16' || s(54, 59) === 'FAT12') && (t16 || t32)) return { fs: 'fat16', size: (t16 || t32) * bps, label: cstr(h, 43, 11) === 'NO NAME' ? '' : cstr(h, 43, 11) };
    }
  }
  // ext2/3/4 (superbloque en el byte 1024)
  if (h.readUInt16LE(1024 + 56) === 0xef53) {
    const bs = 1024 << h.readUInt32LE(1024 + 24);
    let blocks = h.readUInt32LE(1024 + 4);
    const incompat = h.readUInt32LE(1024 + 96);
    if (incompat & 0x80) blocks += h.readUInt32LE(1024 + 0x150) * 2 ** 32; // 64 bits
    if (bs <= 65536 && blocks > 0) {
      const ver = (incompat & 0x40) ? 'ext4' : (h.readUInt32LE(1024 + 92) & 0x4) ? 'ext3' : 'ext2';
      return { fs: ver, size: blocks * bs, label: cstr(h, 1024 + 120, 16, 'utf8') };
    }
  }
  // XFS (big endian)
  if (s(0, 4) === 'XFSB') {
    const bs = h.readUInt32BE(4);
    const blocks = Number(h.readBigUInt64BE(8));
    if (bs && blocks) return { fs: 'xfs', size: blocks * bs, label: cstr(h, 108, 12) };
  }
  // Btrfs
  if (h.length >= 65536 + 0x200 && s(65536 + 0x40, 65536 + 0x48) === '_BHRfS_M') {
    const total = Number(h.readBigUInt64LE(65536 + 0x70));
    if (total) return { fs: 'btrfs', size: total, label: cstr(h, 65536 + 0x12b, 256, 'utf8') };
  }
  // HFS+ / HFSX (big endian, cabecera en 1024)
  if (s(1024, 1026) === 'H+' || s(1024, 1026) === 'HX') {
    const bs = h.readUInt32BE(1024 + 40);
    const blocks = h.readUInt32BE(1024 + 44);
    if (bs && blocks) return { fs: 'hfs+', size: bs * blocks, label: '' };
  }
  // Contenedor APFS
  if (s(32, 36) === 'NXSB') {
    const bs = h.readUInt32LE(36);
    const blocks = Number(h.readBigUInt64LE(40));
    if (bs && blocks) return { fs: 'apfs', size: bs * blocks, label: '' };
  }
  return null;
}

/** Copia de seguridad del sector de arranque NTFS al final de un volumen borrado. */
function identifyNtfsBackup(sector) {
  if (sector.length < 512 || sector.readUInt16LE(510) !== 0xaa55 || sector.toString('latin1', 3, 11) !== 'NTFS    ') return null;
  const bps = sector.readUInt16LE(11);
  const total = Number(sector.readBigUInt64LE(40));
  if (![512, 1024, 2048, 4096].includes(bps) || !total) return null;
  return { fs: 'ntfs', size: (total + 1) * bps, bps };
}

function readAligned(fd, offset, length) {
  const A = rawio.ALIGN;
  const a = Math.floor(offset / A) * A;
  const len = Math.ceil((offset - a + length) / A) * A;
  const buf = Buffer.alloc(len);
  const n = rawio.readAt(fd, buf, len, a);
  return buf.subarray(offset - a, Math.max(0, Math.min(n, offset - a + length)));
}

/**
 * Busca particiones en las regiones libres del disco.
 * regions: [{ start, size }] en bytes. mode: 'quick' | 'deep'.
 */
function scan(devPath, regions, { mode = 'quick', diskSize = Infinity, onProgress = () => {}, cancelled = () => false } = {}) {
  const found = [];
  const seen = new Set();
  const add = (start, info, how) => {
    if (start < 0 || !info || info.size < MiB) return;
    const key = `${start}`;
    if (seen.has(key)) return;
    seen.add(key);
    const region = regions.find((r) => start >= r.start - 4096 && start < r.start + r.size);
    const end = start + info.size;
    const fits = region ? end <= region.start + region.size + MiB : false;
    found.push({ start, size: info.size, fs: info.fs, label: info.label || '', how, fits: fits && end <= diskSize, regionStart: region ? region.start : null });
  };
  const fd = rawio.open(devPath, false);
  try {
    const total = regions.reduce((a, r) => a + r.size, 0) || 1;
    let doneBytes = 0;
    for (const r of regions) {
      if (cancelled()) break;
      // Candidatos rápidos: inicio de la región, alineaciones típicas y copia NTFS al final
      const cands = new Set([r.start, Math.ceil(r.start / MiB) * MiB, r.start + 63 * 512, Math.ceil(r.start / MiB) * MiB + 63 * 512, r.start + 2048 * 512]);
      for (const c of cands) {
        if (c >= r.start + r.size) continue;
        try { add(c, identify(readAligned(fd, c, HEAD)), 'inicio'); } catch { /* sector ilegible */ }
      }
      for (const bps of [512, 4096]) {
        try {
          const end = r.start + r.size;
          const b = identifyNtfsBackup(readAligned(fd, end - bps, 512));
          if (b) add(end - b.size, { fs: 'ntfs', size: b.size, label: '' }, 'copia NTFS al final');
        } catch { /* */ }
      }
      if (mode === 'deep') {
        // Barrido secuencial: cada 4 KiB (los sistemas modernos se alinean a 4 KiB o más)
        const CH = 4 * MiB;
        const step = 4096;
        for (let off = Math.floor(r.start / step) * step; off < r.start + r.size; off += CH) {
          if (cancelled()) break;
          const len = Math.min(CH + HEAD, r.start + r.size - off + HEAD);
          let buf;
          try { buf = readAligned(fd, off, len); } catch { doneBytes += CH; continue; }
          for (let k = 0; k < Math.min(CH, buf.length); k += step) {
            const b0 = buf[k + 510] === 0x55 && buf[k + 511] === 0xaa;
            const ext = buf.length > k + 1082 && buf.readUInt16LE(k + 1024 + 56) === 0xef53;
            const xfs = buf[k] === 0x58 && buf[k + 1] === 0x46 && buf[k + 2] === 0x53 && buf[k + 3] === 0x42;
            const hfs = buf[k + 1024] === 0x48 && (buf[k + 1025] === 0x2b || buf[k + 1025] === 0x58);
            const apfs = buf[k + 32] === 0x4e && buf[k + 33] === 0x58 && buf[k + 34] === 0x53 && buf[k + 35] === 0x42;
            if (!(b0 || ext || xfs || hfs || apfs)) continue;
            const head = buf.length >= k + HEAD ? buf.subarray(k, k + HEAD) : readAligned(fd, off + k, HEAD);
            const id = identify(head);
            if (id) add(off + k, id, 'barrido profundo');
          }
          doneBytes += Math.min(CH, r.start + r.size - off);
          onProgress(doneBytes, total, found.length);
        }
      } else {
        doneBytes += r.size;
        onProgress(doneBytes, total, found.length);
      }
    }
  } finally { rawio.close(fd); }
  // Eliminar hallazgos contenidos dentro de otro mayor que empieza antes (p. ej. copias internas)
  found.sort((a, b) => a.start - b.start);
  const out = [];
  for (const f of found) {
    const inside = out.find((o) => f.start > o.start && f.start < o.start + o.size && o.fits);
    if (!inside) out.push(f);
  }
  return out;
}

module.exports = { identify, identifyNtfsBackup, scan };
