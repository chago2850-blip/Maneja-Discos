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
// Optimización de volúmenes (desfragmentación, consolidación de espacio libre, SSD):
//  * analyze(): fragmentación de archivos, fragmentos de espacio libre, hueco libre mayor,
//    mapa del volumen y archivos más fragmentados.
//      - Windows: ayudante C# con FSCTL_GET_VOLUME_BITMAP y FSCTL_GET_RETRIEVAL_POINTERS.
//      - Linux: filefrag (FIEMAP) por archivo y mapa de bloques libres con dumpe2fs (ext2/3/4).
//  * optimize(): Windows defrag.exe; Linux e4defrag / xfs_fsr / btrfs; SSD con TRIM.
//  * autoGet/autoSet(): optimización automática del propio sistema (tarea ScheduledDefrag de
//    Windows, fstrim.timer en Linux).
const fs = require('fs');
const path = require('path');
const { run, powershell, MiB } = require('./util');
const platform = require('./platform');

const SYS = process.platform;
const CELLS = 1600;

async function findVolume(diskId, partStart) {
  const disk = (await platform.current().listDisks()).find((d) => d.id === diskId);
  if (!disk) throw new Error('El disco ya no está conectado.');
  const part = disk.partitions.find((p) => Math.abs(p.start - partStart) < MiB);
  if (!part) throw new Error('La partición ya no existe.');
  return { disk, part };
}

async function mediaType(disk) {
  try {
    if (SYS === 'win32') {
      const r = await powershell(`$d = Get-PhysicalDisk | Where-Object DeviceId -eq '${disk.number}'; "$($d.MediaType)|$($d.BusType)"`);
      const [m, bus] = r.stdout.trim().split('|');
      if (/SSD/i.test(m) || /NVMe/i.test(bus)) return 'ssd';
      if (/HDD/i.test(m)) return 'hdd';
      return 'desconocido';
    }
    if (SYS === 'linux') {
      const name = path.basename(disk.path || disk.rawPath);
      const rot = fs.readFileSync(`/sys/block/${name}/queue/rotational`, 'utf8').trim();
      return rot === '0' ? 'ssd' : 'hdd';
    }
    if (SYS === 'darwin') {
      const r = await run('diskutil', ['info', disk.id]);
      return /Solid State:\s*Yes/i.test(r.stdout) ? 'ssd' : /Solid State:\s*No/i.test(r.stdout) ? 'hdd' : 'desconocido';
    }
  } catch { /* sin datos */ }
  return 'desconocido';
}

// ------------------------------------------------------------------ Windows: ayudante C#
// Compatible con el compilador de Windows PowerShell 5.1 (C# 5: sin interpolación de cadenas).
const WIN_CS = String.raw`
using System; using System.IO; using System.Text; using System.Collections.Generic;
using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class MdFrag {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string n, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint c, ref long i, int isz, byte[] o, int osz, out int r, IntPtr ov);
  const uint BITMAP = 0x9006F, RPTRS = 0x90073;
  static string J(string s) { var b = new StringBuilder(); foreach (char ch in s) { if (ch == '"' || ch == '\\') b.Append('\\').Append(ch); else if (ch < 32) b.Append(' '); else b.Append(ch); } return b.ToString(); }
  public static int Fragments(string path, out long clusters) {
    clusters = 0;
    using (var h = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) return -1;
      long vcn = 0; var buf = new byte[64 * 1024]; int frags = 0; long prevEnd = -2; long prevVcn = 0; bool first = true;
      while (true) {
        int ret; bool ok = DeviceIoControl(h, RPTRS, ref vcn, 8, buf, buf.Length, out ret, IntPtr.Zero);
        int err = Marshal.GetLastWin32Error();
        if (!ok && err != 234) return first ? 0 : frags;
        int count = BitConverter.ToInt32(buf, 0);
        long startVcn = BitConverter.ToInt64(buf, 8);
        prevVcn = first ? startVcn : prevVcn;
        for (int i = 0; i < count; i++) {
          long next = BitConverter.ToInt64(buf, 16 + i * 16); long lcn = BitConverter.ToInt64(buf, 24 + i * 16);
          long len = next - prevVcn;
          if (lcn >= 0) { clusters += len; if (lcn != prevEnd) frags++; prevEnd = lcn + len; }
          prevVcn = next;
        }
        first = false;
        if (ok || count == 0) break;
        vcn = prevVcn;
      }
      return frags;
    }
  }
  public static string Analyze(string root, int seconds, int cells) {
    var sb = new StringBuilder();
    long totalClusters = 0, freeClusters = 0, freeExtents = 0, largestFree = 0; long[] used = new long[cells];
    using (var v = CreateFile("\\\\.\\" + root.Substring(0, 2), 0x80000000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (v.IsInvalid) throw new Exception("No se pudo abrir el volumen (error " + Marshal.GetLastWin32Error() + ")");
      long lcn = 0; var buf = new byte[1 << 20]; long run = 0; bool inFree = false;
      while (true) {
        int ret; bool ok = DeviceIoControl(v, BITMAP, ref lcn, 8, buf, buf.Length, out ret, IntPtr.Zero);
        int err = Marshal.GetLastWin32Error();
        if (!ok && err != 234) throw new Exception("FSCTL_GET_VOLUME_BITMAP error " + err);
        long start = BitConverter.ToInt64(buf, 0); long size = BitConverter.ToInt64(buf, 8);
        if (totalClusters == 0) totalClusters = start + size;
        long avail = Math.Min(size, (long)(ret - 16) * 8);
        for (long i = 0; i < avail; i++) {
          bool isUsed = (buf[16 + (i >> 3)] & (1 << (int)(i & 7))) != 0;
          long c = start + i;
          if (isUsed) { used[(int)(c * cells / totalClusters)]++; if (inFree) { freeExtents++; if (run > largestFree) largestFree = run; inFree = false; } }
          else { freeClusters++; if (!inFree) { inFree = true; run = 0; } run++; }
        }
        if (ok) break;
        lcn = start + avail;
      }
      if (inFree) { freeExtents++; if (run > largestFree) largestFree = run; }
    }
    // Recorrido de archivos con límite de tiempo
    var deadline = DateTime.UtcNow.AddSeconds(seconds); long files = 0, fragFiles = 0, totalFrags = 0, bytes = 0, fragBytes = 0; bool partial = false;
    var worst = new List<KeyValuePair<int, string>>(); var stack = new Stack<string>(); stack.Push(root);
    while (stack.Count > 0) {
      if (DateTime.UtcNow > deadline) { partial = true; break; }
      string dir = stack.Pop(); string[] subs = new string[0], fls = new string[0];
      try { subs = Directory.GetDirectories(dir); fls = Directory.GetFiles(dir); } catch { continue; }
      foreach (var s in subs) { try { if ((File.GetAttributes(s) & FileAttributes.ReparsePoint) == 0) stack.Push(s); } catch { } }
      foreach (var f in fls) {
        long cl; int fr = Fragments(f, out cl); if (fr < 0) continue;
        files++; totalFrags += Math.Max(fr, 1); bytes += cl;
        if (fr > 1) { fragFiles++; fragBytes += cl; worst.Add(new KeyValuePair<int, string>(fr, f)); if (worst.Count > 400) { worst.Sort((a, b) => b.Key.CompareTo(a.Key)); worst.RemoveRange(100, worst.Count - 100); } }
        if ((files & 4095) == 0) { Console.Out.WriteLine("P " + files); Console.Out.Flush(); }
      }
    }
    worst.Sort((a, b) => b.Key.CompareTo(a.Key));
    sb.Append("{\"totalClusters\":").Append(totalClusters).Append(",\"freeClusters\":").Append(freeClusters)
      .Append(",\"freeExtents\":").Append(freeExtents).Append(",\"largestFree\":").Append(largestFree)
      .Append(",\"files\":").Append(files).Append(",\"fragFiles\":").Append(fragFiles).Append(",\"fragments\":").Append(totalFrags)
      .Append(",\"fileClusters\":").Append(bytes).Append(",\"fragClusters\":").Append(fragBytes).Append(",\"partial\":").Append(partial ? "true" : "false");
    sb.Append(",\"used\":["); for (int i = 0; i < cells; i++) { if (i > 0) sb.Append(','); long per = Math.Max(1, totalClusters / cells); sb.Append(Math.Min(100, used[i] * 100 / per)); } sb.Append("]");
    sb.Append(",\"worst\":["); for (int i = 0; i < Math.Min(25, worst.Count); i++) { if (i > 0) sb.Append(','); sb.Append("{\"f\":").Append(worst[i].Key).Append(",\"p\":\"").Append(J(worst[i].Value)).Append("\"}"); } sb.Append("]}");
    return sb.ToString();
  }
}`;

async function analyzeWindows(part, { seconds = 90 }, emit) {
  if (!part.letter) throw new Error('Asigna una letra de unidad al volumen para analizarlo.');
  const root = `${part.letter}:\\`;
  const cs = WIN_CS.replace(/'/g, "''");
  const ps = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition '${cs}' -Language CSharp; ` +
    `$c = (Get-CimInstance Win32_Volume -Filter "DriveLetter='${part.letter}:'").BlockSize; ` +
    `Write-Output ("C " + $c); Write-Output ("J " + [MdFrag]::Analyze('${root}', ${Math.max(5, seconds | 0)}, ${CELLS}))`;
  let files = 0;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
    onOutput: (t) => {
      const m = [...t.matchAll(/^P (\d+)/gm)].pop();
      if (m) { files = +m[1]; emit({ type: 'progress', pct: null, message: `Analizando archivos… ${files.toLocaleString('es')}` }); }
    },
  });
  const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith('J '));
  if (!line) throw new Error((r.stderr || r.stdout || 'El análisis no devolvió datos').trim().split('\n').slice(-4).join('\n'));
  const j = JSON.parse(line.slice(2));
  const cl = +((r.stdout.match(/^C (\d+)/m) || [])[1]) || 4096;
  return {
    clusterSize: cl, totalBytes: j.totalClusters * cl, freeBytes: j.freeClusters * cl, freeExtents: j.freeExtents,
    largestFree: j.largestFree * cl, files: j.files, fragmentedFiles: j.fragFiles, fragments: j.fragments,
    fragmentedPct: j.fileClusters ? (100 * j.fragClusters) / j.fileClusters : 0, partial: j.partial,
    map: j.used, worst: j.worst.map((w) => ({ path: w.p, fragments: w.f })),
  };
}

// ------------------------------------------------------------------ Linux
function walkFiles(root, deadline, onEach) {
  let rootDev;
  try { rootDev = fs.statSync(root).dev; } catch { return true; }
  const stack = [root];
  while (stack.length) {
    if (Date.now() > deadline) return false;
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        try { if (fs.lstatSync(p).dev === rootDev) stack.push(p); } catch { /* */ }
      } else if (e.isFile()) onEach(p);
    }
  }
  return true;
}

async function filefragBatch(list) {
  const out = new Map();
  if (!list.length) return out;
  const r = await run('filefrag', list);
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^(.*): (\d+) extents? found/);
    if (m) out.set(m[1], +m[2]);
  }
  return out;
}

async function ext4FreeMap(dev, emit) {
  const r = await run('dumpe2fs', [dev]);
  if (r.code !== 0) return null;
  const bc = +((r.stdout.match(/^Block count:\s+(\d+)/m) || [])[1]);
  const bs = +((r.stdout.match(/^Block size:\s+(\d+)/m) || [])[1]);
  if (!bc || !bs) return null;
  const ranges = [];
  for (const m of r.stdout.matchAll(/^\s+Free blocks: (.*)$/gm)) {
    for (const part of m[1].split(',')) {
      const t = part.trim();
      if (!t) continue;
      const [a, b] = t.split('-').map(Number);
      ranges.push([a, Number.isFinite(b) ? b : a]);
    }
  }
  ranges.sort((x, y) => x[0] - y[0]);
  // Unir rangos contiguos entre grupos
  const merged = [];
  for (const rg of ranges) {
    const last = merged[merged.length - 1];
    if (last && rg[0] <= last[1] + 1) last[1] = Math.max(last[1], rg[1]); else merged.push([...rg]);
  }
  const freeCount = new Array(CELLS).fill(0);
  let free = 0; let largest = 0;
  for (const [a, b] of merged) {
    const len = b - a + 1;
    free += len; largest = Math.max(largest, len);
    for (let c = Math.floor((a * CELLS) / bc); c <= Math.floor((b * CELLS) / bc) && c < CELLS; c++) {
      const c0 = Math.floor((c * bc) / CELLS); const c1 = Math.floor(((c + 1) * bc) / CELLS) - 1;
      freeCount[c] += Math.max(0, Math.min(b, c1) - Math.max(a, c0) + 1);
    }
  }
  emit({ type: 'log', message: `Mapa de bloques: ${merged.length.toLocaleString('es')} huecos libres` });
  const per = bc / CELLS;
  return { blockSize: bs, totalBytes: bc * bs, freeBytes: free * bs, freeExtents: merged.length, largestFree: largest * bs,
    map: freeCount.map((f) => Math.max(0, Math.min(100, Math.round(100 - (100 * f) / per)))) };
}

async function analyzeLinux(part, { seconds = 90 }, emit) {
  if (!part.mountpoint) throw new Error('Monta la partición para analizarla (por ejemplo, ábrela en el explorador de archivos).');
  const deadline = Date.now() + Math.max(5, seconds) * 1000;
  const sizes = new Map();
  let batch = [];
  let files = 0; let fragFiles = 0; let fragments = 0; let bytes = 0; let fragBytes = 0;
  const worst = [];
  const flush = async () => {
    const res = await filefragBatch(batch);
    for (const [p, n] of res) {
      const sz = sizes.get(p) || 0;
      files++; fragments += Math.max(n, 1); bytes += sz;
      if (n > 1) { fragFiles++; fragBytes += sz; worst.push({ path: p, fragments: n }); }
    }
    batch = [];
    sizes.clear();
    emit({ type: 'progress', pct: null, message: `Analizando archivos… ${files.toLocaleString('es')}` });
  };
  const pending = [];
  const complete = walkFiles(part.mountpoint, deadline, (p) => {
    try { const st = fs.lstatSync(p); if (st.size > 0) { pending.push([p, st.size]); } } catch { /* */ }
  });
  for (const [p, sz] of pending) {
    if (Date.now() > deadline + 60000) break;
    batch.push(p); sizes.set(p, sz);
    if (batch.length >= 300) await flush();
  }
  await flush();
  worst.sort((a, b) => b.fragments - a.fragments);
  let space = null;
  if (/^ext[234]$/.test(part.fs)) space = await ext4FreeMap(part.path, emit);
  if (!space) {
    const st = fs.statfsSync ? fs.statfsSync(part.mountpoint) : null;
    space = st ? { totalBytes: st.blocks * st.bsize, freeBytes: st.bavail * st.bsize, freeExtents: null, largestFree: null, map: null } : {};
  }
  return { ...space, files, fragmentedFiles: fragFiles, fragments, fragmentedPct: bytes ? (100 * fragBytes) / bytes : 0, partial: !complete, worst: worst.slice(0, 25) };
}

async function analyze(diskId, partStart, opts, emit) {
  const { disk, part } = await findVolume(diskId, partStart);
  emit({ type: 'progress', pct: null, message: `Analizando ${part.letter ? part.letter + ':' : part.label || part.id}…` });
  const media = await mediaType(disk);
  let r;
  if (SYS === 'win32') r = await analyzeWindows(part, opts || {}, emit);
  else if (SYS === 'linux') r = await analyzeLinux(part, opts || {}, emit);
  else {
    return { fs: part.fs, media, unsupported: true, message: part.fs === 'apfs'
      ? 'APFS no necesita desfragmentarse: macOS reorganiza los datos por sí mismo y en los SSD usa TRIM automáticamente.'
      : 'macOS no incluye herramientas para desfragmentar este volumen. En discos SSD no es necesario.' };
  }
  const recommend = media === 'ssd' ? 'ssd' : r.fragmentedPct > 3 || (r.freeExtents && r.freeBytes && r.largestFree < r.freeBytes * 0.25) ? 'smart' : 'none';
  emit({ type: 'progress', pct: 100, message: 'Análisis terminado' });
  return { ...r, fs: part.fs, media, letter: part.letter || null, mountpoint: part.mountpoint || null, label: part.label || '', recommend, at: Date.now() };
}

// ------------------------------------------------------------------ Optimizar
function lowPrio(cmd, args, low) {
  if (SYS !== 'linux' || !low) return [cmd, args];
  return ['ionice', ['-c3', 'nice', '-n', '19', cmd, ...args]];
}

async function runTracked(cmd, args, emit, parse) {
  emit({ type: 'log', message: `$ ${cmd} ${args.join(' ')}` });
  let tail = '';
  const r = await run(cmd, args, {
    onOutput: (t) => {
      tail = (tail + t).slice(-4000);
      const p = parse(t);
      if (p) emit({ type: 'progress', ...p });
    },
  });
  const lines = (r.stdout + r.stderr).trim().split(/\r?\n/).filter(Boolean);
  for (const l of lines.slice(-12)) emit({ type: 'log', message: l });
  return r;
}

async function optimize(diskId, partStart, method, { priority = 'low' } = {}, emit) {
  const { disk, part } = await findVolume(diskId, partStart);
  const media = await mediaType(disk);
  const m = method === 'smart' ? (media === 'ssd' ? 'ssd' : 'smart') : method;
  const done = [];
  if (SYS === 'win32') {
    if (!part.letter) throw new Error('Asigna una letra de unidad al volumen para optimizarlo.');
    const vol = `${part.letter}:`;
    const pct = (t) => { const x = [...t.matchAll(/(\d{1,3})\s?%/g)].pop(); return x ? { pct: Math.min(100, +x[1]) } : null; };
    const passes = { smart: [['/D', 'Desfragmentando archivos'], ['/X', 'Consolidando el espacio libre']], defrag: [['/D', 'Desfragmentando archivos']],
      consolidate: [['/X', 'Consolidando el espacio libre']], ssd: [['/L', 'Ejecutando TRIM (optimización de SSD)']], boot: [['/B', 'Optimizando los archivos de arranque']] }[m];
    if (!passes) throw new Error('Método de optimización desconocido.');
    if (m === 'smart' && part.flags && part.flags.system) passes.push(['/B', 'Optimizando los archivos de arranque']);
    for (let i = 0; i < passes.length; i++) {
      const [flag, label] = passes[i];
      emit({ type: 'progress', pct: 0, message: `${label}… (paso ${i + 1} de ${passes.length})` });
      const r = await runTracked('defrag.exe', [vol, flag, '/U', '/V', ...(priority === 'normal' ? ['/H'] : [])], emit,
        (t) => { const p = pct(t); return p ? { pct: p.pct, message: `${label}… ${p.pct} %` } : null; });
      if (r.code !== 0 && r.code !== 1) throw new Error(`defrag terminó con el código ${r.code}. ${(r.stdout || r.stderr).trim().split('\n').slice(-2).join(' ')}`);
      done.push(label);
    }
  } else if (SYS === 'linux') {
    if (!part.mountpoint) throw new Error('Monta la partición para optimizarla.');
    const mp = part.mountpoint;
    const low = priority !== 'normal';
    if (m === 'ssd') {
      const [c, a] = lowPrio('fstrim', ['-v', mp], low);
      const r = await runTracked(c, a, emit, () => null);
      if (r.code !== 0) throw new Error(`fstrim falló: ${(r.stderr || r.stdout).trim()}`);
      done.push('TRIM del espacio libre');
    } else if (m === 'boot') {
      throw new Error('La optimización de archivos de arranque solo existe en Windows.');
    } else if (/^ext[34]$|^ext4$/.test(part.fs)) {
      const [c, a] = lowPrio('e4defrag', ['-v', mp], low);
      const r = await runTracked(c, a, emit, (t) => {
        const x = [...t.matchAll(/\[(\d+)\/(\d+)\]/g)].pop();
        return x ? { pct: (100 * +x[1]) / +x[2], message: `Desfragmentando archivos… ${(+x[1]).toLocaleString('es')} de ${(+x[2]).toLocaleString('es')}` } : null;
      });
      if (r.code > 1) throw new Error(`e4defrag falló: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
      done.push('Desfragmentación ext4 (e4defrag)');
    } else if (part.fs === 'xfs') {
      const [c, a] = lowPrio('xfs_fsr', ['-v', mp], low);
      const r = await runTracked(c, a, emit, () => null);
      if (r.code !== 0) throw new Error(`xfs_fsr falló: ${(r.stderr || r.stdout).trim()}`);
      done.push('Reorganización XFS (xfs_fsr)');
    } else if (part.fs === 'btrfs') {
      const [c, a] = lowPrio('btrfs', ['filesystem', 'defragment', '-r', '-v', mp], low);
      const r = await runTracked(c, a, emit, () => null);
      if (r.code !== 0) throw new Error(`btrfs defragment falló: ${(r.stderr || r.stdout).trim()}`);
      done.push('Desfragmentación Btrfs');
    } else {
      throw new Error(`Linux no incluye un desfragmentador para ${part.fs || 'este sistema de archivos'}. Para NTFS usa Windows; FAT y exFAT se optimizan copiando los archivos fuera y de vuelta.`);
    }
  } else {
    throw new Error('macOS optimiza sus volúmenes automáticamente; no hay desfragmentación que ejecutar.');
  }
  emit({ type: 'progress', pct: 100, message: 'Optimización terminada' });
  return { ok: true, method: m, media, done };
}

// ------------------------------------------------------------------ Optimización automática del sistema
async function autoGet() {
  if (SYS === 'win32') {
    const r = await powershell("$t = Get-ScheduledTask -TaskPath '\\Microsoft\\Windows\\Defrag\\' -TaskName 'ScheduledDefrag' -ErrorAction SilentlyContinue; if ($t) { [string]$t.State } else { 'none' }");
    const s = r.stdout.trim();
    return { supported: s !== 'none', enabled: s !== 'Disabled' && s !== 'none', detail: 'Tarea «ScheduledDefrag» de Windows: optimiza los discos en reposo (desfragmenta los HDD y aplica TRIM a los SSD).' };
  }
  if (SYS === 'linux') {
    const r = await run('systemctl', ['is-enabled', 'fstrim.timer']);
    const s = r.stdout.trim();
    return { supported: r.code !== 127 && s !== '' && !/not-found/.test(s + r.stderr), enabled: s === 'enabled', detail: 'Temporizador «fstrim.timer» de systemd: aplica TRIM semanal a los SSD montados.' };
  }
  return { supported: false, enabled: true, detail: 'macOS aplica TRIM y optimiza los volúmenes automáticamente.' };
}

async function autoSet(enabled, emit) {
  if (SYS === 'win32') {
    const r = await powershell(`${enabled ? 'Enable' : 'Disable'}-ScheduledTask -TaskPath '\\Microsoft\\Windows\\Defrag\\' -TaskName 'ScheduledDefrag' | Out-Null; 'ok'`);
    if (!/ok/.test(r.stdout)) throw new Error((r.stderr || 'No se pudo cambiar la tarea programada').trim());
  } else if (SYS === 'linux') {
    const r = await run('systemctl', [enabled ? 'enable' : 'disable', '--now', 'fstrim.timer']);
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  } else {
    throw new Error('En macOS la optimización automática la gestiona el sistema.');
  }
  emit({ type: 'log', message: enabled ? 'Optimización automática activada' : 'Optimización automática desactivada' });
  return autoGet();
}

module.exports = { analyze, optimize, autoGet, autoSet, mediaType, _ext4FreeMap: ext4FreeMap, _WIN_CS: WIN_CS };
