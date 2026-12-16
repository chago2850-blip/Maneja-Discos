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
// Herramientas avanzadas de particiones:
//  * win11Check(): requisitos de Windows 11 (TPM 2.0, UEFI, arranque seguro, CPU, RAM, disco GPT).
//  * bootRepair(): reconstruye el arranque de una instalación de Windows con bcdboot.
//  * convertFs(): cambia el sistema de archivos sin perder datos (convert.exe para FAT→NTFS en
//    Windows; en los demás casos copia temporal verificada, formateo y copia de vuelta).
//  * merge(): combina una partición con la siguiente (copia sus archivos a una carpeta de la
//    primera, la elimina y amplía la primera).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, powershell, powershellOk, MiB } = require('./util');
const platform = require('./platform');
const partition = require('./partition');

const SYS = process.platform;
const GiB = 1024 ** 3;

// ------------------------------------------------------------------ Windows 11
function cpuVerdict(name) {
  const n = String(name || '');
  let m;
  if (/Snapdragon|Microsoft SQ/i.test(n)) return { ok: true, note: 'Procesador ARM compatible' };
  if (/Core\(TM\) Ultra|Core Ultra/i.test(n)) return { ok: true, note: 'Intel Core Ultra' };
  if ((m = n.match(/i[3579]-(\d{4,5})/i))) {
    const num = m[1];
    const gen = num.length === 5 ? +num.slice(0, 2) : +num[0];
    return gen >= 8 ? { ok: true, note: `Intel Core de ${gen}.ª generación` } : { ok: false, note: `Intel Core de ${gen}.ª generación (Windows 11 pide 8.ª o posterior)` };
  }
  if ((m = n.match(/Ryzen\s+(?:Threadripper\s+)?\d\s+(?:PRO\s+)?(\d)(\d{3})/i)) || (m = n.match(/Ryzen.*?(\d)(\d{3})[A-Z]*/i))) {
    const series = +m[1];
    if (series >= 3) return { ok: true, note: `AMD Ryzen serie ${series}000` };
    if (series === 2 && !/2[24]00G/i.test(n)) return { ok: true, note: 'AMD Ryzen serie 2000 (Zen+)' };
    return { ok: false, note: 'AMD Ryzen de primera generación o APU 2200G/2400G (no están en la lista de Microsoft)' };
  }
  if (/Xeon|EPYC|Pentium|Celeron|Athlon/i.test(n)) return { ok: null, note: 'Comprueba el modelo en la lista de procesadores de Microsoft' };
  return { ok: null, note: 'No se pudo identificar el procesador' };
}

async function win11Check(_opts, emit) {
  emit({ type: 'progress', pct: 20, message: 'Comprobando el equipo…' });
  const checks = [];
  const add = (id, name, ok, detail) => checks.push({ id, name, ok, detail });
  const ramGb = os.totalmem() / GiB;
  let cpuName = (os.cpus()[0] || {}).model || '';
  const cores = os.cpus().length;
  if (SYS === 'win32') {
    const ps = `$ErrorActionPreference='SilentlyContinue'
$t = Get-CimInstance -Namespace root\\cimv2\\security\\microsofttpm -ClassName Win32_Tpm
$sb = $null; try { $sb = Confirm-SecureBootUEFI } catch { $sb = $null }
$c = Get-CimInstance Win32_Processor | Select-Object -First 1
$sys = Get-Partition -DriveLetter ($env:SystemDrive.Substring(0,1)) | Get-Disk
[pscustomobject]@{ tpm=[bool]$t; tpmVer=[string]$t.SpecVersion; tpmOn=$t.IsEnabled_InitialValue; fw=$env:firmware_type; sb=$sb;
  cpu=$c.Name; cores=$c.NumberOfCores; mhz=$c.MaxClockSpeed; bits=$c.AddressWidth; style=[string]$sys.PartitionStyle; size=$sys.Size;
  os=(Get-CimInstance Win32_OperatingSystem).Caption } | ConvertTo-Json -Compress`;
    const r = await powershell(ps);
    let j = {};
    try { j = JSON.parse(r.stdout.trim()); } catch { /* */ }
    cpuName = j.cpu || cpuName;
    const tv = parseFloat(String(j.tpmVer || '').split(',')[0]);
    add('tpm', 'TPM 2.0', j.tpm ? tv >= 2 : false, j.tpm ? `Versión ${tv || 'desconocida'}${j.tpmOn === false ? ' (desactivado en el firmware)' : ''}` : 'No se encontró un TPM. Puede estar desactivado en el firmware (fTPM / PTT).');
    add('uefi', 'Firmware UEFI', /UEFI/i.test(j.fw || ''), j.fw ? `Modo de arranque: ${j.fw}` : 'No se pudo determinar');
    add('secureboot', 'Arranque seguro', j.sb === true ? true : j.sb === false ? false : null, j.sb === true ? 'Activado' : j.sb === false ? 'Compatible pero desactivado: actívalo en el firmware' : 'No disponible (arranque heredado/BIOS)');
    add('disk', 'Disco del sistema GPT', /GPT/i.test(j.style || ''), `Tabla ${j.style || 'desconocida'}${/MBR/i.test(j.style || '') ? ' — conviértelo a GPT sin perder datos con «Convertir a GPT»' : ''}`);
    add('storage', 'Almacenamiento ≥ 64 GB', j.size ? j.size >= 64e9 : null, j.size ? `${(j.size / 1e9).toFixed(0)} GB` : '');
    add('bits', 'Procesador de 64 bits', j.bits ? j.bits === 64 : null, j.bits ? `${j.bits} bits` : '');
    add('cores', 'Al menos 2 núcleos a 1 GHz', (j.cores || cores) >= 2 && (j.mhz || 1000) >= 1000, `${j.cores || cores} núcleos, ${j.mhz || '?'} MHz`);
    checks.unshift({ id: 'os', name: 'Sistema actual', ok: null, detail: j.os || 'Windows', info: true });
  } else if (SYS === 'linux') {
    const tpmV = (() => { try { return fs.readFileSync('/sys/class/tpm/tpm0/tpm_version_major', 'utf8').trim(); } catch { return fs.existsSync('/sys/class/tpm/tpm0') ? '1' : null; } })();
    const uefi = fs.existsSync('/sys/firmware/efi');
    let sb = null;
    try {
      const f = fs.readdirSync('/sys/firmware/efi/efivars').find((x) => x.startsWith('SecureBoot-'));
      if (f) sb = fs.readFileSync(path.join('/sys/firmware/efi/efivars', f))[4] === 1;
    } catch { /* */ }
    add('tpm', 'TPM 2.0', tpmV === '2', tpmV ? `TPM versión ${tpmV}` : 'No se encontró un TPM (puede estar desactivado en el firmware)');
    add('uefi', 'Firmware UEFI', uefi, uefi ? 'Arranque UEFI' : 'Arranque heredado (BIOS)');
    add('secureboot', 'Arranque seguro', sb, sb === true ? 'Activado' : sb === false ? 'Desactivado: actívalo en el firmware' : 'No disponible');
    const sys = (await platform.current().listDisks()).find((d) => d.isSystem);
    if (sys) {
      add('disk', 'Disco del sistema GPT', sys.partitionStyle === 'gpt', `Tabla ${String(sys.partitionStyle).toUpperCase()}`);
      add('storage', 'Almacenamiento ≥ 64 GB', sys.size >= 64e9, `${(sys.size / 1e9).toFixed(0)} GB`);
    }
    add('bits', 'Procesador de 64 bits', /64/.test(os.arch()), os.arch());
    add('cores', 'Al menos 2 núcleos a 1 GHz', cores >= 2, `${cores} núcleos`);
  } else {
    const apple = os.arch() === 'arm64';
    checks.push({ id: 'mac', name: 'Mac', ok: apple ? null : null, detail: apple ? 'Los Mac con Apple Silicon solo ejecutan Windows 11 para ARM en una máquina virtual.' : 'Los Mac con Intel no tienen TPM 2.0; Boot Camp solo admite Windows 10.', info: true });
    add('bits', 'Procesador de 64 bits', true, os.arch());
    add('cores', 'Al menos 2 núcleos', cores >= 2, `${cores} núcleos`);
  }
  const cv = cpuVerdict(cpuName);
  add('cpu', 'Procesador en la lista de Microsoft', cv.ok, `${cpuName.trim()} — ${cv.note}`);
  add('ram', 'Memoria ≥ 4 GB', ramGb >= 3.8, `${ramGb.toFixed(1)} GB`);
  emit({ type: 'progress', pct: 100, message: 'Comprobación terminada' });
  const real = checks.filter((c) => !c.info);
  const fails = real.filter((c) => c.ok === false);
  return { checks, compatible: fails.length === 0 && real.every((c) => c.ok !== null) ? true : fails.length ? false : null, failures: fails.map((c) => c.name) };
}

// ------------------------------------------------------------------ Reparar el arranque de Windows
async function freeLetter() {
  const r = await powershell("$u = (Get-PSDrive -PSProvider FileSystem).Name; ([char[]](83..90) + [char[]](70..82)) | Where-Object { $u -notcontains [string]$_ } | Select-Object -First 1");
  const l = r.stdout.trim();
  if (!/^[A-Z]$/.test(l)) throw new Error('No hay letras de unidad libres.');
  return l;
}

async function bootRepair({ diskId, partStart }, emit) {
  if (SYS !== 'win32') throw new Error('La reparación del arranque de Windows se hace desde Windows (o desde su medio de instalación).');
  const disk = (await platform.current().listDisks()).find((d) => d.id === diskId);
  if (!disk) throw new Error('El disco ya no está conectado.');
  const win = disk.partitions.find((p) => Math.abs(p.start - partStart) < MiB);
  if (!win || !win.letter) throw new Error('Elige la partición que contiene Windows (debe tener letra de unidad).');
  const winDir = `${win.letter}:\\Windows`;
  if (!fs.existsSync(path.join(winDir, 'System32', 'winload.exe')) && !fs.existsSync(path.join(winDir, 'System32', 'winload.efi'))) {
    throw new Error(`No se encontró una instalación de Windows en ${win.letter}:.`);
  }
  const step = (s) => partition.execStep(s, emit);
  emit({ type: 'progress', pct: 15, message: 'Localizando la partición de arranque…' });
  if (disk.partitionStyle === 'gpt') {
    const esp = disk.partitions.find((p) => /efi|^system$/i.test(String(p.type || '').trim()));
    if (!esp) throw new Error('El disco GPT no tiene partición de sistema EFI. Crea una de 100–300 MB en FAT32 (tipo EFI) y vuelve a intentarlo.');
    const L = await freeLetter();
    await step({ ps: `Add-PartitionAccessPath -DiskNumber ${disk.number} -PartitionNumber ${esp.number} -AccessPath '${L}:\\'` });
    try {
      emit({ type: 'progress', pct: 50, message: 'Reconstruyendo los archivos de arranque UEFI (bcdboot)…' });
      await step({ cmd: 'bcdboot.exe', args: [winDir, '/s', `${L}:`, '/f', 'UEFI'] });
    } finally {
      await step({ ps: `Remove-PartitionAccessPath -DiskNumber ${disk.number} -PartitionNumber ${esp.number} -AccessPath '${L}:\\'`, ignoreError: true }).catch(() => {});
    }
  } else {
    const active = disk.partitions.find((p) => p.flags && p.flags.active) || win;
    let L = active.letter; let added = false;
    if (!L) { L = await freeLetter(); await step({ ps: `Add-PartitionAccessPath -DiskNumber ${disk.number} -PartitionNumber ${active.number} -AccessPath '${L}:\\'` }); added = true; }
    try {
      emit({ type: 'progress', pct: 50, message: 'Reconstruyendo los archivos de arranque BIOS (bcdboot)…' });
      await step({ cmd: 'bcdboot.exe', args: [winDir, '/s', `${L}:`, '/f', 'BIOS'] });
      await step({ ps: `Set-Partition -DiskNumber ${disk.number} -PartitionNumber ${active.number} -IsActive $true`, ignoreError: true }).catch(() => {});
    } finally {
      if (added) await step({ ps: `Remove-PartitionAccessPath -DiskNumber ${disk.number} -PartitionNumber ${active.number} -AccessPath '${L}:\\'`, ignoreError: true }).catch(() => {});
    }
  }
  emit({ type: 'progress', pct: 100, message: 'Arranque reparado' });
  return { ok: true, style: disk.partitionStyle, windows: winDir };
}

// ------------------------------------------------------------------ Copia verificada de árboles de archivos
function treeStats(root) {
  let files = 0; let bytes = 0; const big = [];
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of es) {
      const p = path.join(d, e.name);
      if (/^(System Volume Information|\$RECYCLE\.BIN|lost\+found|\.Trashes|\.Spotlight-V100|\.fseventsd)$/i.test(e.name) && d === root) continue;
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { let st; try { st = fs.statSync(p); } catch { continue; } files++; bytes += st.size; if (st.size >= 4 * GiB) big.push(p); }
    }
  }
  return { files, bytes, big };
}

async function copyTree(src, dst, emit, label) {
  const total = treeStats(src);
  let done = 0; let n = 0; let last = 0;
  const stack = [[src, dst]];
  fs.mkdirSync(dst, { recursive: true });
  while (stack.length) {
    const [s, d] = stack.pop();
    let es; try { es = fs.readdirSync(s, { withFileTypes: true }); } catch (e) { throw new Error(`No se pudo leer ${s}: ${e.message}`); }
    for (const e of es) {
      if (s === src && /^(System Volume Information|\$RECYCLE\.BIN|lost\+found|\.Trashes|\.Spotlight-V100|\.fseventsd)$/i.test(e.name)) continue;
      const sp = path.join(s, e.name); const dp = path.join(d, e.name);
      if (e.isDirectory()) { fs.mkdirSync(dp, { recursive: true }); stack.push([sp, dp]); continue; }
      if (!e.isFile()) continue;
      await fs.promises.copyFile(sp, dp);
      const st = fs.statSync(sp);
      try { fs.utimesSync(dp, st.atime, st.mtime); } catch { /* */ }
      if (fs.statSync(dp).size !== st.size) throw new Error(`La copia de ${sp} no coincide en tamaño.`);
      done += st.size; n++;
      const now = Date.now();
      if (now - last > 400) { last = now; emit({ type: 'progress', pct: total.bytes ? (100 * done) / total.bytes : null, done, total: total.bytes, message: `${label}… ${n.toLocaleString('es')} de ${total.files.toLocaleString('es')} archivos` }); }
    }
  }
  const check = treeStats(dst);
  if (check.files < total.files || check.bytes < total.bytes) throw new Error(`La verificación falló: se copiaron ${check.files} de ${total.files} archivos.`);
  return total;
}

function rmTree(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* */ } }

async function mountedRoot(diskId, start) {
  const d = (await platform.current().listDisks()).find((x) => x.id === diskId);
  const p = d && d.partitions.find((x) => Math.abs(x.start - start) < MiB);
  if (!p) throw new Error('La partición ya no existe.');
  if (SYS === 'win32') return { disk: d, part: p, root: p.letter ? `${p.letter}:\\` : null };
  return { disk: d, part: p, root: p.mountpoint || null };
}

async function ensureMounted(diskId, start, emit) {
  let m = await mountedRoot(diskId, start);
  if (m.root) return { ...m, temp: null };
  if (SYS === 'linux') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mnt-'));
    await partition.execStep({ cmd: 'mount', args: [m.part.path, dir] }, emit);
    return { ...m, root: dir, temp: dir };
  }
  if (SYS === 'darwin') {
    await partition.execStep({ cmd: 'diskutil', args: ['mount', m.part.id] }, emit);
    m = await mountedRoot(diskId, start);
    if (m.root) return { ...m, temp: null };
  }
  throw new Error('La partición no está montada (en Windows asígnale una letra de unidad).');
}

async function unmountTemp(m, emit) {
  if (m && m.temp) { await partition.execStep({ cmd: 'umount', args: [m.temp], ignoreError: true }, emit).catch(() => {}); try { fs.rmdirSync(m.temp); } catch { /* */ } }
}

// ------------------------------------------------------------------ Convertir el sistema de archivos
async function convertFs({ diskId, partStart, fs: target, tempDir }, emit) {
  const m = await ensureMounted(diskId, partStart, emit);
  const { disk, part } = m;
  if (part.flags && part.flags.system) throw new Error('No se puede convertir la partición del sistema en uso.');
  if (part.fs === target) throw new Error(`La partición ya es ${target.toUpperCase()}.`);
  const label = part.label || '';
  // Conversión nativa sin copia: FAT/FAT32 → NTFS en Windows
  if (SYS === 'win32' && /^fat/.test(part.fs) && target === 'ntfs') {
    emit({ type: 'progress', pct: null, message: 'Convirtiendo FAT32 → NTFS en el sitio (convert.exe)…' });
    await partition.execStep({ cmd: 'convert.exe', args: [`${part.letter}:`, '/FS:NTFS', '/X', '/NoSecurity'], input: `${label}\r\nS\r\nY\r\n` }, emit);
    emit({ type: 'progress', pct: 100, message: 'Conversión terminada' });
    return { ok: true, method: 'convert.exe', from: part.fs, to: target };
  }
  if (!tempDir) throw new Error('Elige una carpeta temporal en otra unidad con espacio suficiente para guardar los archivos mientras se convierte.');
  const st = treeStats(m.root);
  if (target === 'fat32' && st.big.length) {
    throw new Error(`FAT32 no admite archivos de 4 GB o más. Mueve primero estos archivos: ${st.big.slice(0, 5).join(', ')}${st.big.length > 5 ? '…' : ''}`);
  }
  if (target === 'fat32' && part.size > 2 * 1024 ** 4) throw new Error('FAT32 no admite volúmenes de más de 2 TB.');
  const tdev = fs.statSync(tempDir).dev;
  if (SYS !== 'win32' && tdev === fs.statSync(m.root).dev) throw new Error('La carpeta temporal debe estar en otra unidad.');
  if (SYS === 'win32' && path.parse(path.resolve(tempDir)).root.toUpperCase() === m.root.toUpperCase()) throw new Error('La carpeta temporal debe estar en otra unidad.');
  const free = fs.statfsSync ? (() => { const s = fs.statfsSync(tempDir); return s.bavail * s.bsize; })() : Infinity;
  if (free < st.bytes + 256 * MiB) throw new Error(`No hay espacio suficiente en la carpeta temporal: hacen falta ${(st.bytes / 1e9).toFixed(1)} GB.`);
  const stash = path.join(tempDir, `MD-conversion-${Date.now()}`);
  emit({ type: 'log', message: `Copia temporal de seguridad: ${stash}` });
  await copyTree(m.root, stash, emit, '1/3 Copiando los archivos a la carpeta temporal');
  await unmountTemp(m, emit);
  // Formatear con el nuevo sistema de archivos conservando la etiqueta
  emit({ type: 'progress', pct: null, message: `2/3 Formateando en ${target.toUpperCase()}…` });
  const fresh = (await platform.current().listDisks()).find((d) => d.id === disk.id);
  const fp = fresh.partitions.find((x) => Math.abs(x.start - part.start) < MiB);
  const fmtLabel = target === 'fat32' ? label.toUpperCase().slice(0, 11) : label;
  for (const s of platform.current().plan({ kind: 'format', diskId: disk.id, partition: fp, fs: target, label: fmtLabel }, fresh)) await partition.execStep(s, emit);
  if (SYS === 'linux') await run('udevadm', ['settle']);
  const m2 = await ensureMounted(disk.id, part.start, emit);
  try {
    await copyTree(stash, m2.root, emit, '3/3 Devolviendo los archivos a la partición');
  } catch (e) {
    throw new Error(`${e.message}\nTus archivos siguen a salvo en ${stash}.`);
  } finally {
    await unmountTemp(m2, emit);
  }
  rmTree(stash);
  emit({ type: 'progress', pct: 100, message: 'Conversión terminada' });
  return { ok: true, method: 'copia', from: part.fs, to: target, files: st.files, bytes: st.bytes };
}

// ------------------------------------------------------------------ Combinar particiones
async function merge({ diskId, aStart, bStart }, emit) {
  const disks = await platform.current().listDisks();
  const disk = disks.find((d) => d.id === diskId);
  if (!disk) throw new Error('El disco ya no está conectado.');
  const A = disk.partitions.find((p) => Math.abs(p.start - aStart) < MiB);
  const B = disk.partitions.find((p) => Math.abs(p.start - bStart) < MiB);
  if (!A || !B) throw new Error('Las particiones ya no existen.');
  if (B.start < A.start) throw new Error('La segunda partición debe estar a la derecha de la primera.');
  if (disk.partitions.some((p) => p !== A && p !== B && p.start > A.start && p.start < B.start)) throw new Error('Las particiones deben ser contiguas (sin otra partición entre ellas).');
  if (B.flags && (B.flags.system || B.flags.boot)) throw new Error('No se puede combinar la partición del sistema o de arranque.');
  const okFs = SYS === 'win32' ? ['ntfs', 'refs'] : SYS === 'linux' ? ['ext2', 'ext3', 'ext4', 'ntfs'] : ['apfs', 'hfs+', 'hfs'];
  if (!okFs.includes(A.fs)) throw new Error(`Para combinar, la primera partición debe poder ampliarse (${okFs.join(', ').toUpperCase()} en este sistema).`);
  const mA = await ensureMounted(diskId, A.start, emit);
  const mB = await ensureMounted(diskId, B.start, emit);
  try {
    const stB = treeStats(mB.root);
    const s = fs.statfsSync(mA.root);
    const margin = Math.min(512 * MiB, Math.max(8 * MiB, Math.round((A.size || 0) * 0.02)));
    if (s.bavail * s.bsize < stB.bytes + margin) throw new Error(`No hay espacio en «${A.label || A.id}» para los ${(stB.bytes / 1e9).toFixed(1)} GB de la otra partición. Libera espacio primero.`);
    const folder = path.join(mA.root, (B.label || `Particion ${B.number || ''}`).replace(/[\\/:*?"<>|]/g, '_').trim() || 'Particion combinada');
    if (fs.existsSync(folder) && fs.readdirSync(folder).length) throw new Error(`Ya existe la carpeta «${folder}». Renómbrala y vuelve a intentarlo.`);
    await copyTree(mB.root, folder, emit, `1/3 Copiando el contenido de «${B.label || B.id}»`);
  } finally {
    await unmountTemp(mB, emit);
    await unmountTemp(mA, emit);
  }
  // Eliminar B y ampliar A hasta el final de B
  emit({ type: 'progress', pct: null, message: '2/3 Eliminando la segunda partición…' });
  let fresh = (await platform.current().listDisks()).find((d) => d.id === diskId);
  const B2 = fresh.partitions.find((p) => Math.abs(p.start - B.start) < MiB);
  for (const st of platform.current().plan({ kind: 'delete', diskId, partition: B2 }, fresh)) await partition.execStep(st, emit);
  await new Promise((r) => setTimeout(r, 1500));
  emit({ type: 'progress', pct: null, message: '3/3 Ampliando la primera partición…' });
  fresh = (await platform.current().listDisks()).find((d) => d.id === diskId);
  const A2 = fresh.partitions.find((p) => Math.abs(p.start - A.start) < MiB);
  const after = fresh.free.find((f) => Math.abs(f.start - (A2.start + A2.size)) < MiB);
  const newSize = Math.floor((A2.size + (after ? after.size : 0)) / MiB) * MiB;
  for (const st of platform.current().plan({ kind: 'resize', diskId, partition: A2, size: newSize }, fresh)) await partition.execStep(st, emit);
  emit({ type: 'progress', pct: 100, message: 'Particiones combinadas' });
  return { ok: true, size: newSize };
}

module.exports = { win11Check, cpuVerdict, bootRepair, convertFs, merge, treeStats, copyTree };
