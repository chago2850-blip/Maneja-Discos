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
// Herramientas para discos y medios extraíbles bloqueados:
//  * diagnose(): detecta solo lectura (del sistema o del hardware), disco fuera de línea,
//    política de protección contra escritura, volúmenes montados en solo lectura y
//    particiones RAW (sistema de archivos no reconocido), identificando la firma del encabezado.
//  * clearReadOnly(): quita el estado de solo lectura en Windows, Linux y macOS.
//  * repairRaw(): repara particiones RAW restaurando el sector de arranque de NTFS, FAT32 o
//    exFAT desde su copia de respaldo (guardando antes una copia para deshacer) y ejecutando
//    después la reparación del sistema de archivos.
const fs = require('fs');
const os = require('os');
const path = require('path');
const platform = require('./platform');
const rawio = require('./rawio');
const { run, powershellOk, MiB } = require('./util');
const partition = require('./partition');

const SYS = process.platform;
const NON_DATA = /reserv|recover|efi|msr|swap|lvm|raid|bios|extended|apple_boot|isc|vmfs|zfs|^system$/i;

// ------------------------------------------------------------------ firmas
function isPow2(n) { return n > 0 && (n & (n - 1)) === 0; }

function ntfsBoot(b, length) {
  if (b.length < 512 || b.toString('latin1', 3, 11) !== 'NTFS    ' || b.readUInt16LE(510) !== 0xaa55) return null;
  const bps = b.readUInt16LE(11);
  const spc = b.readUInt8(13);
  const total = Number(b.readBigUInt64LE(40));
  if (![512, 1024, 2048, 4096].includes(bps) || !spc || total <= 0) return null;
  if (length && total * bps > length) return null;
  return { fs: 'ntfs', bps, total };
}

function fat32Boot(b, length) {
  if (b.length < 512 || b.readUInt16LE(510) !== 0xaa55) return null;
  const bps = b.readUInt16LE(11);
  const spc = b.readUInt8(13);
  const total = b.readUInt32LE(32);
  const isFat32 = b.toString('latin1', 82, 90).startsWith('FAT32') || (b.readUInt16LE(22) === 0 && b.readUInt32LE(36) > 0);
  if (!isFat32 || ![512, 1024, 2048, 4096].includes(bps) || !isPow2(spc) || !total) return null;
  if (length && total * bps > length) return null;
  return { fs: 'fat32', bps, total, backupSector: b.readUInt16LE(50) || 6 };
}

function exfatBoot(b, length) {
  if (b.length < 512 || b.toString('latin1', 3, 11) !== 'EXFAT   ' || b.readUInt16LE(510) !== 0xaa55) return null;
  const shift = b.readUInt8(108);
  if (shift < 9 || shift > 12) return null;
  const bps = 1 << shift;
  const total = Number(b.readBigUInt64LE(72));
  if (length && total * bps > length) return null;
  return { fs: 'exfat', bps, total };
}

/** Suma de verificación de la región de arranque de exFAT (11 sectores). */
function exfatChecksum(region, bps) {
  let sum = 0;
  for (let i = 0; i < bps * 11; i++) {
    if (i === 106 || i === 107 || i === 112) continue;
    sum = ((sum >>> 1) | ((sum & 1) << 31)) >>> 0;
    sum = (sum + region[i]) >>> 0;
  }
  return sum;
}

/** Identifica qué hay en el encabezado de un volumen (aunque esté dañado). */
function probe(head) {
  const s = (a, b) => head.toString('latin1', a, b);
  if (ntfsBoot(head)) return 'ntfs';
  if (exfatBoot(head)) return 'exfat';
  if (fat32Boot(head)) return 'fat32';
  if (s(3, 11) === '-FVE-FS-') return 'bitlocker';
  if (s(0, 6) === 'LUKS\xba\xbe') return 'luks';
  if (head.length > 1082 && head.readUInt16LE(1080) === 0xef53) return 'ext';
  if (s(0, 4) === 'XFSB') return 'xfs';
  if (s(32, 36) === 'NXSB') return 'apfs';
  if (head.length > 1026 && (s(1024, 1026) === 'H+' || s(1024, 1026) === 'HX')) return 'hfs+';
  if (head.length > 65600 && s(65536 + 64, 65536 + 72) === '_BHRfS_M') return 'btrfs';
  if (s(3, 11) === 'NTFS    ') return 'ntfs-dañado';
  if (s(3, 11) === 'EXFAT   ') return 'exfat-dañado';
  if (s(82, 87) === 'FAT32' || s(54, 59) === 'FAT16' || s(54, 59) === 'FAT12') return 'fat-dañado';
  if (head.subarray(0, 4096).every((x) => x === 0)) return 'vacío';
  return 'desconocido';
}

// ------------------------------------------------------------------ utilidades
function readRegion(dev, offset, length) {
  // Lecturas alineadas a 4 KiB (Windows lo exige en dispositivos físicos)
  const a = Math.floor(offset / rawio.ALIGN) * rawio.ALIGN;
  const len = Math.ceil((offset - a + length) / rawio.ALIGN) * rawio.ALIGN;
  const fd = rawio.open(dev, false);
  try {
    const buf = Buffer.alloc(len);
    const n = rawio.readAt(fd, buf, len, a);
    return buf.subarray(offset - a, Math.min(n, offset - a + length));
  } finally { rawio.close(fd); }
}

function writeRegion(dev, offset, data) {
  // Lectura-modificación-escritura alineada a 4 KiB
  const a = Math.floor(offset / rawio.ALIGN) * rawio.ALIGN;
  const len = Math.ceil((offset - a + data.length) / rawio.ALIGN) * rawio.ALIGN;
  const fd = rawio.open(dev, true);
  try {
    const buf = Buffer.alloc(len);
    rawio.readAt(fd, buf, len, a);
    data.copy(buf, offset - a);
    rawio.writeAt(fd, buf, len, a);
    rawio.fsync(fd);
  } finally { rawio.close(fd); }
}

function partDevice(disk, part) {
  // En Linux cada partición tiene su propio nodo; en Windows/macOS se usa el disco con desplazamiento.
  if (SYS === 'linux' && part && part.path && part.path !== disk.rawPath) return { dev: part.path, base: 0 };
  return { dev: disk.rawPath, base: part ? part.start : 0 };
}

const isRawPart = (p) => !p.fs && !NON_DATA.test(String(p.type || '')) && p.size >= 16 * MiB;

async function findDisk(diskId) {
  const disk = (await platform.current().listDisks()).find((d) => d.id === diskId);
  if (!disk) throw new Error('El disco ya no está conectado.');
  return disk;
}

function procMounts() {
  try {
    return fs.readFileSync('/proc/mounts', 'utf8').split('\n').map((l) => l.split(' ')).filter((x) => x.length > 3)
      .map(([dev, mp, type, opts]) => ({ dev, mp: mp.replace(/\\040/g, ' '), type, ro: opts.split(',').includes('ro') }));
  } catch { return []; }
}

async function winPolicyWriteProtect() {
  try {
    const r = await powershellOk("(Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\StorageDevicePolicies' -Name WriteProtect -ErrorAction SilentlyContinue).WriteProtect");
    return r.stdout.trim() === '1';
  } catch { return false; }
}

async function darwinInfo(id) {
  const r = await run('diskutil', ['info', id]);
  const out = r.stdout || '';
  const get = (k) => { const m = out.match(new RegExp(`^\\s*${k}:\\s*(.+)$`, 'mi')); return m ? m[1].trim() : ''; };
  return { mediaRO: /^yes/i.test(get('Media Read-Only')), volumeRO: /^yes/i.test(get('Volume Read-Only')), writable: get('Writable Media') };
}

// ------------------------------------------------------------------ diagnóstico
async function diagnose(diskId, emit) {
  const disk = await findDisk(diskId);
  emit({ type: 'progress', pct: 10, message: `Analizando ${disk.model}…` });
  const r = { disk: { id: disk.id, model: disk.model, size: disk.size, removable: disk.removable, isSystem: disk.isSystem, partitionStyle: disk.partitionStyle },
    readOnly: !!disk.readOnly, offline: !!disk.offline, policy: false, hardware: false, mountedRO: [], partitions: [], rawDisk: false, notes: [] };
  if (SYS === 'win32') r.policy = await winPolicyWriteProtect();
  if (SYS === 'linux') {
    const name = path.basename(disk.rawPath);
    const ro = (() => { try { return fs.readFileSync(`/sys/block/${name}/ro`, 'utf8').trim() === '1'; } catch { return false; } })();
    r.readOnly = r.readOnly || ro;
    const mounts = procMounts();
    for (const p of disk.partitions) {
      const m = mounts.find((x) => x.dev === p.path);
      if (m && m.ro) r.mountedRO.push({ id: p.id, label: p.label || p.id, mountpoint: m.mp, fs: m.type });
    }
  }
  if (SYS === 'darwin') {
    const id = path.basename(disk.rawPath).replace(/^r/, '');
    const info = await darwinInfo(id).catch(() => ({}));
    if (info.mediaRO || disk.readOnly) { r.readOnly = true; r.hardware = true; }
    for (const p of disk.partitions) {
      if (!p.mountpoint) continue;
      const pi = await darwinInfo(p.id).catch(() => ({}));
      if (pi.volumeRO) r.mountedRO.push({ id: p.id, label: p.label || p.id, mountpoint: p.mountpoint, fs: p.fs });
    }
  }
  emit({ type: 'progress', pct: 40, message: 'Leyendo encabezados de las particiones…' });
  const targets = disk.partitions.length ? disk.partitions.filter(isRawPart) : [];
  if (!disk.partitions.length) {
    r.rawDisk = true;
    let sig = 'desconocido';
    try { sig = probe(readRegion(disk.rawPath, 0, 72 * 1024)); } catch (e) { sig = `ilegible (${e.message})`; }
    r.notes.push(`El disco no tiene tabla de particiones (estado RAW). Encabezado: ${sig}.`);
    r.diskSignature = sig;
  }
  for (const p of targets) {
    const { dev, base } = partDevice(disk, p);
    let sig = 'desconocido'; let fix = null;
    try {
      sig = probe(readRegion(dev, base, 72 * 1024));
      fix = findBackup(dev, base, p.size, readRegion(dev, base, 4096));
    } catch (e) { sig = `ilegible (${e.message})`; }
    r.partitions.push({ id: p.id, start: p.start, size: p.size, label: p.label || p.id, signature: sig, restorable: fix ? fix.fs : null, encrypted: ['bitlocker', 'luks'].includes(sig) });
  }
  emit({ type: 'progress', pct: 100, message: 'Diagnóstico terminado' });
  return r;
}

// ------------------------------------------------------------------ quitar solo lectura
async function clearReadOnly(diskId, emit) {
  const disk = await findDisk(diskId);
  const notes = [];
  const step = (s) => partition.execStep(s, emit);
  const soft = async (s) => partition.execStep({ ...s, ignoreError: true }, emit).catch((e) => emit({ type: 'log', message: e.message }));
  emit({ type: 'progress', pct: 10, message: 'Quitando el estado de solo lectura…' });
  if (SYS === 'win32') {
    const n = disk.number;
    if (await winPolicyWriteProtect()) {
      await step({ ps: "Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\StorageDevicePolicies' -Name WriteProtect -Value 0 -Type DWord" });
      notes.push('Se desactivó la directiva de Windows que protegía contra escritura las unidades (StorageDevicePolicies). Desconecta y vuelve a conectar la unidad.');
    }
    await soft({ ps: `Set-Disk -Number ${n} -IsOffline $false` });
    await soft({ ps: `Set-Disk -Number ${n} -IsReadOnly $false` });
    const lines = [`select disk ${n}`, 'online disk noerr', 'attributes disk clear readonly noerr'];
    for (const p of disk.partitions) lines.push(`select partition ${p.number}`, 'attributes volume clear readonly hidden shadowcopy nodefaultdriveletter noerr');
    lines.push('rescan', 'exit');
    await soft({ cmd: 'diskpart', args: [], input: lines.join('\r\n') + '\r\n', okCodes: [0, 1, 2, 3, 4, 5] });
    await soft({ ps: 'Update-HostStorageCache' });
  } else if (SYS === 'linux') {
    await soft({ cmd: 'blockdev', args: ['--setrw', disk.rawPath] });
    await soft({ cmd: 'hdparm', args: ['-r0', disk.rawPath] });
    for (const p of disk.partitions) await soft({ cmd: 'blockdev', args: ['--setrw', p.path] });
    for (const m of procMounts().filter((x) => x.ro && disk.partitions.some((p) => p.path === x.dev))) {
      const r = await run('mount', ['-o', 'remount,rw', m.mp]);
      if (r.code === 0) { emit({ type: 'log', message: `✓ ${m.mp} montado en lectura y escritura` }); continue; }
      if (/ntfs/.test(m.type)) {
        // NTFS queda en solo lectura si Windows lo dejó hibernado o «sucio»: limpiar y volver a montar
        emit({ type: 'log', message: `${m.mp}: NTFS marcado como sucio o hibernado; se limpia con ntfsfix` });
        await soft({ cmd: 'umount', args: [m.dev] });
        await soft({ cmd: 'ntfsfix', args: ['-d', m.dev], okCodes: [0, 1] });
        const again = await run('mount', [m.dev, m.mp]);
        notes.push(again.code === 0 ? `${m.mp} se volvió a montar en lectura y escritura.` : `${m.dev} quedó desmontado; vuelve a conectarlo para montarlo. Si viene de Windows, apágalo con «Apagar» (sin inicio rápido).`);
      } else {
        notes.push(`${m.mp} no se pudo volver a montar en escritura: el sistema de archivos tiene errores. Usa «Comprobar y reparar».`);
      }
    }
  } else if (SYS === 'darwin') {
    for (const p of disk.partitions.filter((x) => x.mountpoint)) {
      if (p.fs === 'ntfs') { notes.push(`${p.label || p.id}: macOS solo puede leer NTFS. Para escribir, formatea en exFAT (compatible con Windows y Mac) o usa un controlador NTFS.`); continue; }
      const r = await run('mount', ['-u', '-w', p.mountpoint]);
      if (r.code !== 0) {
        await soft({ cmd: 'diskutil', args: ['unmount', p.id] });
        await soft({ cmd: 'diskutil', args: ['mount', p.id] });
      }
    }
  } else {
    throw new Error('Sistema operativo no compatible.');
  }
  emit({ type: 'progress', pct: 80, message: 'Comprobando el resultado…' });
  const after = await diagnose(diskId, () => {});
  const stillRO = after.readOnly || after.policy;
  if (stillRO) {
    notes.push(disk.removable
      ? 'La unidad sigue en solo lectura: el bloqueo está en el propio dispositivo. Revisa el interruptor de bloqueo (tarjetas SD y algunas memorias USB). Si no tiene, la memoria flash puede haber entrado en modo de protección por desgaste y no admite más escrituras; copia tus datos cuanto antes.'
      : 'El disco sigue en solo lectura a nivel de hardware o controlador (firmware, RAID o fallo del disco). Copia tus datos y revisa su salud.');
  }
  emit({ type: 'progress', pct: 100, message: stillRO ? 'Sigue en solo lectura' : 'Solo lectura quitado' });
  return { ok: !stillRO, readOnly: stillRO, mountedRO: after.mountedRO, notes };
}

// ------------------------------------------------------------------ reparar RAW
/** Busca una copia válida del sector de arranque. Devuelve qué copiar y adónde. */
function findBackup(dev, base, length, primary) {
  if (ntfsBoot(primary, length) || fat32Boot(primary, length) || exfatBoot(primary, length)) return null; // el principal está bien
  // NTFS: la copia está en el último sector del volumen
  for (const bps of [512, 4096, 1024, 2048]) {
    if (length < bps * 2) continue;
    const b = readRegion(dev, base + length - bps, bps);
    const n = ntfsBoot(b, length);
    if (n && n.bps === bps) return { fs: 'ntfs', from: base + length - bps, to: base, size: bps, bps };
    // Algunos formatos dejan la copia en el sector «total», no en el último
  }
  // FAT32: copia en el sector 6 (región de 3 sectores)
  for (const bps of [512, 4096, 1024, 2048]) {
    const b = readRegion(dev, base + 6 * bps, bps);
    const f = fat32Boot(b, length);
    if (f && f.bps === bps) return { fs: 'fat32', from: base + 6 * bps, to: base, size: 3 * bps, bps };
  }
  // exFAT: región de respaldo de 12 sectores a partir del sector 12, con suma de verificación
  for (const shift of [9, 12, 10, 11]) {
    const bps = 1 << shift;
    const region = readRegion(dev, base + 12 * bps, 12 * bps);
    const e = exfatBoot(region.subarray(0, bps), length);
    if (!e || e.bps !== bps) continue;
    const sum = exfatChecksum(region, bps);
    if (region.readUInt32LE(11 * bps) === sum) return { fs: 'exfat', from: base + 12 * bps, to: base, size: 12 * bps, bps };
  }
  return null;
}

async function repairRaw(diskId, partStart, undoDir, emit) {
  const plat = platform.current();
  let disk = await findDisk(diskId);
  const parts = partStart == null ? disk.partitions.filter(isRawPart) : disk.partitions.filter((p) => Math.abs(p.start - partStart) < MiB);
  if (!parts.length) {
    if (!disk.partitions.length) return { ok: false, results: [], noTable: true, notes: ['El disco no tiene tabla de particiones. Si tenía datos, recupéralos primero con una herramienta de recuperación (por ejemplo RecuperaDatos-MX); después puedes inicializarlo y darle formato.'] };
    return { ok: true, results: [], notes: ['No se encontraron particiones RAW en este disco.'] };
  }
  if (disk.readOnly) throw new Error('El disco está en solo lectura. Quita primero el estado de solo lectura.');
  const results = [];
  const dir = undoDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const name = p.label || p.id;
    emit({ type: 'progress', pct: (i / parts.length) * 100, message: `Analizando ${name}…`, done: i, total: parts.length });
    if (p.flags?.system) { results.push({ id: p.id, label: name, ok: false, message: 'Es la partición del sistema en uso; no se modifica.' }); continue; }
    const { dev, base } = partDevice(disk, p);
    const head = readRegion(dev, base, 72 * 1024);
    const sig = probe(head);
    if (sig === 'bitlocker' || sig === 'luks') { results.push({ id: p.id, label: name, ok: false, signature: sig, message: `Está cifrada (${sig === 'bitlocker' ? 'BitLocker' : 'LUKS'}): no es RAW. Desbloquéala con su contraseña o clave de recuperación.` }); continue; }
    const fix = findBackup(dev, base, p.size, head.subarray(0, 4096));
    if (!fix) {
      results.push({ id: p.id, label: name, ok: false, signature: sig, start: p.start, message: `No hay una copia válida del sector de arranque (encabezado: ${sig}). Recupera los datos con una herramienta de recuperación y después formatea la partición.` });
      continue;
    }
    // Copia para deshacer: los sectores que se van a sobrescribir
    const undo = path.join(dir, `arranque-${String(p.id).replace(/[^\w.-]+/g, '_')}-${Date.now()}.bin`);
    fs.writeFileSync(undo, readRegion(dev, fix.to, fix.size));
    emit({ type: 'log', message: `Copia de seguridad del sector de arranque original: ${undo}` });
    const backup = readRegion(dev, fix.from, fix.size);
    if (SYS !== 'linux') await plat.prepareRawWrite(disk, { offset: p.start, length: p.size });
    try {
      writeRegion(dev, fix.to, backup);
      emit({ type: 'log', message: `✓ ${name}: sector de arranque ${fix.fs.toUpperCase()} restaurado desde su copia de respaldo` });
    } finally {
      if (SYS !== 'linux') await plat.afterRawWrite(disk, { wholeDisk: false }).catch(() => {});
    }
    if (SYS === 'linux') await run('partprobe', [disk.rawPath]).catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    // Reparación del sistema de archivos ya reconocido
    disk = await findDisk(diskId);
    const fresh = disk.partitions.find((x) => Math.abs(x.start - p.start) < MiB);
    let check = null;
    if (fresh && fresh.fs) {
      emit({ type: 'progress', pct: ((i + 0.6) / parts.length) * 100, message: `Reparando ${name} (${fresh.fs})…` });
      check = await partition.fsCheck(diskId, fresh.start, true, emit).catch((e) => ({ ok: false, output: e.message }));
    }
    results.push({ id: p.id, label: name, ok: true, fs: fix.fs, undo, checked: !!check, checkOk: check ? check.ok : null,
      message: `Sistema de archivos ${fix.fs.toUpperCase()} recuperado${check ? (check.ok ? ' y reparado' : '; la reparación informó avisos') : ''}.` });
  }
  emit({ type: 'progress', pct: 100, message: 'Reparación terminada', done: parts.length, total: parts.length });
  return { ok: results.length > 0 && results.every((x) => x.ok), results, notes: [] };
}

module.exports = { diagnose, clearReadOnly, repairRaw, probe, findBackup, isRawPart, _ntfsBoot: ntfsBoot, _fat32Boot: fat32Boot, _exfatBoot: exfatBoot, _exfatChecksum: exfatChecksum };
