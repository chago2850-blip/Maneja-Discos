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
// Gestión del espacio (se ejecuta con los permisos del usuario):
//  * junkScan/junkClean: archivos temporales, cachés, miniaturas, informes de errores y papelera.
//  * explore: qué carpetas y archivos ocupan más dentro de una ruta.
//  * duplicates: archivos idénticos (mismo tamaño → huella parcial → SHA-256 completo).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { powershell, run } = require('./util');

const SYS = process.platform;
const HOME = os.homedir();
const DAY = 86400000;

function env(k, d) { return process.env[k] || d; }

/** Categorías de archivos prescindibles de este sistema. minAge: solo archivos más antiguos (ms). */
function categories() {
  const list = [];
  const add = (id, name, desc, paths, opts = {}) => list.push({ id, name, desc, paths: paths.filter(Boolean), ...opts });
  if (SYS === 'win32') {
    const LA = env('LOCALAPPDATA', path.join(HOME, 'AppData', 'Local'));
    add('temp', 'Archivos temporales del usuario', 'Archivos que las aplicaciones dejaron en la carpeta temporal.', [os.tmpdir()], { minAge: DAY });
    add('wintemp', 'Temporales de Windows', 'Carpeta C:\\Windows\\Temp (requiere permisos de administrador para vaciarla por completo).', [path.join(env('SystemRoot', 'C:\\Windows'), 'Temp')], { minAge: DAY });
    add('thumbs', 'Caché de miniaturas', 'Windows las vuelve a crear cuando hacen falta.', [path.join(LA, 'Microsoft', 'Windows', 'Explorer')], { match: /^(thumbcache|iconcache)_.*\.db$/i });
    add('inet', 'Caché de Internet de Windows', 'Archivos temporales de Internet (INetCache).', [path.join(LA, 'Microsoft', 'Windows', 'INetCache')]);
    add('wer', 'Informes de errores', 'Informes de errores y volcados de memoria de aplicaciones.', [path.join(LA, 'CrashDumps'), path.join(LA, 'Microsoft', 'Windows', 'WER'), path.join(env('ProgramData', 'C:\\ProgramData'), 'Microsoft', 'Windows', 'WER')]);
    add('browsers', 'Caché de navegadores', 'Chrome, Edge y Firefox. Cierra los navegadores antes de limpiar.', [
      path.join(LA, 'Google', 'Chrome', 'User Data', 'Default', 'Cache'), path.join(LA, 'Google', 'Chrome', 'User Data', 'Default', 'Code Cache'),
      path.join(LA, 'Microsoft', 'Edge', 'User Data', 'Default', 'Cache'), path.join(LA, 'Microsoft', 'Edge', 'User Data', 'Default', 'Code Cache'),
      path.join(LA, 'Mozilla', 'Firefox', 'Profiles')], { match: null, sub: /Google|Edge|cache2/i });
    add('recycle', 'Papelera de reciclaje', 'Archivos que enviaste a la papelera.', [], { special: 'recycle' });
  } else if (SYS === 'darwin') {
    const L = path.join(HOME, 'Library');
    add('caches', 'Cachés de aplicaciones', 'Las aplicaciones las vuelven a crear cuando hacen falta.', [path.join(L, 'Caches')]);
    add('logs', 'Registros de aplicaciones', 'Archivos de registro antiguos.', [path.join(L, 'Logs')], { minAge: 7 * DAY });
    add('temp', 'Archivos temporales', 'Carpeta temporal del usuario.', [os.tmpdir()], { minAge: DAY });
    add('browsers', 'Caché de navegadores', 'Chrome, Edge y Firefox. Cierra los navegadores antes de limpiar.', [
      path.join(L, 'Caches', 'Google', 'Chrome'), path.join(L, 'Application Support', 'Google', 'Chrome', 'Default', 'Code Cache'),
      path.join(L, 'Caches', 'Firefox', 'Profiles')]);
    add('trash', 'Papelera', 'Archivos que enviaste a la papelera.', [path.join(HOME, '.Trash')]);
  } else {
    const C = env('XDG_CACHE_HOME', path.join(HOME, '.cache'));
    add('thumbs', 'Caché de miniaturas', 'El escritorio las vuelve a crear cuando hacen falta.', [path.join(C, 'thumbnails')]);
    add('caches', 'Cachés de aplicaciones antiguas', 'Archivos de caché sin usar en más de 30 días.', [C], { minAge: 30 * DAY, skip: /thumbnails/ });
    add('temp', 'Archivos temporales', 'Archivos tuyos en /tmp con más de un día.', ['/tmp', '/var/tmp'], { minAge: DAY, ownerOnly: true });
    add('browsers', 'Caché de navegadores', 'Chrome, Chromium y Firefox. Cierra los navegadores antes de limpiar.', [
      path.join(C, 'google-chrome'), path.join(C, 'chromium'), path.join(C, 'mozilla', 'firefox')]);
    add('trash', 'Papelera', 'Archivos que enviaste a la papelera.', [path.join(env('XDG_DATA_HOME', path.join(HOME, '.local', 'share')), 'Trash')]);
    add('crash', 'Informes de errores', 'Informes de fallos de aplicaciones.', ['/var/crash'], { ownerOnly: true });
  }
  return list;
}

function walk(root, onFile, { maxFiles = 2e6, skip } = {}) {
  const stack = [root];
  let n = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (skip && skip.test(p)) continue;
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        let st;
        try { st = fs.lstatSync(p); } catch { continue; }
        onFile(p, st);
        if (++n >= maxFiles) return;
      }
    }
  }
}

function catFiles(c) {
  const now = Date.now();
  const uid = process.getuid ? process.getuid() : null;
  const files = [];
  for (const root of c.paths) {
    if (!fs.existsSync(root)) continue;
    walk(root, (p, st) => {
      if (c.match && !c.match.test(path.basename(p))) return;
      if (c.sub && !c.sub.test(p)) return;
      if (c.minAge && now - Math.max(st.mtimeMs, st.atimeMs) < c.minAge) return;
      if (c.ownerOnly && uid != null && st.uid !== uid) return;
      files.push([p, st.size]);
    }, { skip: c.skip });
  }
  return files;
}

async function recycleSize() {
  const r = await powershell("$s = (New-Object -ComObject Shell.Application).NameSpace(10); $t = 0; $n = 0; foreach ($i in $s.Items()) { $t += $i.Size; $n++ }; \"$t $n\"");
  const [size, count] = r.stdout.trim().split(/\s+/).map(Number);
  return { size: size || 0, files: count || 0 };
}

async function junkScan(_opts, emit) {
  const out = [];
  const cats = categories();
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i];
    emit({ type: 'progress', pct: (100 * i) / cats.length, message: `Buscando: ${c.name}…` });
    if (c.special === 'recycle') { out.push({ id: c.id, name: c.name, desc: c.desc, ...(await recycleSize().catch(() => ({ size: 0, files: 0 }))) }); continue; }
    const files = catFiles(c);
    out.push({ id: c.id, name: c.name, desc: c.desc, size: files.reduce((a, f) => a + f[1], 0), files: files.length });
  }
  emit({ type: 'progress', pct: 100, message: 'Búsqueda terminada' });
  return { categories: out };
}

async function junkClean({ ids }, emit) {
  let freed = 0; let removed = 0; let failed = 0;
  const cats = categories().filter((c) => ids.includes(c.id));
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i];
    emit({ type: 'progress', pct: (100 * i) / cats.length, message: `Limpiando: ${c.name}…` });
    if (c.special === 'recycle') {
      const before = await recycleSize().catch(() => ({ size: 0, files: 0 }));
      await powershell('Clear-RecycleBin -Force -ErrorAction SilentlyContinue');
      freed += before.size; removed += before.files;
      continue;
    }
    for (const [p, size] of catFiles(c)) {
      try { fs.unlinkSync(p); freed += size; removed++; } catch { failed++; }
    }
    // Quitar carpetas vacías que quedaron (sin tocar las raíces)
    for (const root of c.paths) removeEmptyDirs(root, true);
  }
  emit({ type: 'progress', pct: 100, message: 'Limpieza terminada' });
  return { freed, removed, failed };
}

function removeEmptyDirs(dir, isRoot) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name), false);
  if (!isRoot) { try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* en uso */ } }
}

/** Tamaño por carpeta (hasta `depth` niveles) y archivos más grandes. */
async function explore({ root, top = 60 }, emit) {
  if (!root || !fs.existsSync(root)) throw new Error('La carpeta no existe.');
  let rootDev; try { rootDev = fs.statSync(root).dev; } catch { rootDev = null; }
  const children = new Map();
  const big = [];
  let total = 0; let count = 0; let last = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (rootDev == null || st.dev === rootDev) stack.push(p); continue; }
      if (!st.isFile()) continue;
      const size = st.blocks != null && SYS !== 'win32' ? Math.min(st.size, st.blocks * 512) || st.size : st.size;
      total += size; count++;
      const rel = path.relative(root, p);
      const first = rel.split(path.sep)[0];
      const isTop = !rel.includes(path.sep);
      const key = isTop ? '' : first;
      const c = children.get(key) || { name: isTop ? '(archivos sueltos)' : first, path: isTop ? root : path.join(root, first), size: 0, files: 0, dir: !isTop };
      c.size += size; c.files++;
      children.set(key, c);
      if (big.length < top || size > big[big.length - 1].size) {
        big.push({ path: p, size, mtime: st.mtimeMs });
        big.sort((a, b) => b.size - a.size);
        if (big.length > top) big.pop();
      }
      const now = Date.now();
      if (now - last > 500) { last = now; emit({ type: 'progress', pct: null, message: `Calculando… ${count.toLocaleString('es')} archivos` }); }
    }
  }
  emit({ type: 'progress', pct: 100, message: 'Terminado' });
  return { root, total, files: count, children: [...children.values()].sort((a, b) => b.size - a.size), largest: big };
}

function hashFile(p, limit) {
  return new Promise((resolve) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(p, limit ? { start: 0, end: limit - 1 } : {});
    s.on('data', (d) => h.update(d));
    s.on('error', () => resolve(null));
    s.on('end', () => resolve(h.digest('hex')));
  });
}

/** Archivos duplicados dentro de `roots` (mínimo `minSize` bytes). */
async function duplicates({ roots, minSize = 1024 * 1024 }, emit, cancelled = () => false) {
  const bySize = new Map();
  let scanned = 0;
  for (const root of roots) {
    walk(root, (p, st) => {
      scanned++;
      if (st.size < minSize) return;
      const a = bySize.get(st.size);
      if (a) a.push(p); else bySize.set(st.size, [p]);
    });
    emit({ type: 'progress', pct: null, message: `Recorridos ${scanned.toLocaleString('es')} archivos…` });
  }
  const cands = [...bySize.entries()].filter(([, l]) => l.length > 1);
  const totalBytes = cands.reduce((a, [s, l]) => a + s * l.length, 0) || 1;
  let doneBytes = 0;
  const groups = [];
  for (const [size, list] of cands) {
    if (cancelled()) break;
    // 1) huella de los primeros 64 KiB
    const part = new Map();
    for (const p of list) {
      const k = await hashFile(p, 64 * 1024);
      if (!k) continue;
      const a = part.get(k); if (a) a.push(p); else part.set(k, [p]);
    }
    // 2) SHA-256 completo de los que coinciden
    for (const l of part.values()) {
      if (l.length < 2) continue;
      const full = new Map();
      for (const p of l) {
        const k = size <= 64 * 1024 ? 'parcial' : await hashFile(p);
        if (!k) continue;
        const a = full.get(k); if (a) a.push(p); else full.set(k, [p]);
      }
      for (const [hash, files] of full) {
        if (files.length < 2) continue;
        const withTime = files.map((f) => { let m = 0; try { m = fs.statSync(f).mtimeMs; } catch { /* */ } return { path: f, mtime: m }; }).sort((a, b) => a.mtime - b.mtime);
        groups.push({ size, hash: hash === 'parcial' ? null : hash, files: withTime, wasted: size * (files.length - 1) });
      }
    }
    doneBytes += size * list.length;
    emit({ type: 'progress', pct: Math.min(99, (100 * doneBytes) / totalBytes), message: `Comparando contenido… ${groups.length} grupos de duplicados` });
  }
  groups.sort((a, b) => b.wasted - a.wasted);
  emit({ type: 'progress', pct: 100, message: 'Búsqueda terminada' });
  return { groups, scanned, wasted: groups.reduce((a, g) => a + g.wasted, 0) };
}

module.exports = { categories, junkScan, junkClean, explore, duplicates, _run: run };
