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
// Operaciones pendientes: validar, generar script y aplicar.
const platform = require('./platform');
const ptable = require('./ptable');
const { run, powershellOk, runOk, MiB } = require('./util');
const { QueueProgress } = require('./stepprogress');

const KIND_TITLE = {
  init: 'Inicializar disco', create: 'Crear partición', format: 'Formatear', delete: 'Eliminar partición',
  label: 'Cambiar etiqueta', letter: 'Cambiar letra', resize: 'Redimensionar', active: 'Marcar activa',
  hide: 'Ocultar/mostrar', convert: 'Convertir tabla de particiones', primary: 'Convertir en primaria',
  move: 'Mover partición', recover: 'Recuperar partición',
};

function describe(op) {
  const t = KIND_TITLE[op.kind] || op.kind;
  const target = op.partition ? (op.partition.label || op.partition.id) : op.diskId;
  switch (op.kind) {
    case 'create': return `${t} de ${(op.size / 1e9).toFixed(1)} GB (${op.fs || 'sin formato'}${op.label ? `, "${op.label}"` : ''}) en ${op.diskId}`;
    case 'format': return `${t} ${target} como ${op.fs}${op.label ? ` "${op.label}"` : ''}`;
    case 'label': return `${t} de ${target} a "${op.label}"`;
    case 'resize': return `${t} ${target} a ${(op.size / 1e9).toFixed(2)} GB`;
    case 'init': case 'convert': return `${t} ${op.diskId} a ${op.style.toUpperCase()}${op.kind === 'convert' ? ' (sin borrar datos)' : ''}`;
    case 'primary': return `${t} la partición lógica ${target}`;
    case 'letter': return `${t} de ${target} a ${op.letter ? `${op.letter}:` : '(ninguna)'}`;
    case 'move': return `Mover ${target} ${op.newStart > op.partition.start ? 'a la derecha' : 'a la izquierda'} ${(Math.abs(op.newStart - op.partition.start) / 1e6).toFixed(0)} MB`;
    case 'recover': return `Recuperar partición ${String(op.fs || '').toUpperCase()} de ${(op.size / 1e9).toFixed(1)} GB${op.label ? ` "${op.label}"` : ''} en ${op.diskId}`;
    default: return `${t} ${target}`;
  }
}

/** Reglas de seguridad antes de encolar o aplicar. */
function validate(op, disk) {
  if (!disk) throw new Error('El disco ya no está disponible.');
  if (disk.readOnly) throw new Error('El disco es de solo lectura.');
  const sys = disk.isSystem;
  if (['init', 'convert'].includes(op.kind) && sys && !(op.kind === 'convert' && process.platform === 'win32')) {
    throw new Error('No se puede inicializar ni convertir el disco del sistema en uso.');
  }
  if (op.kind === 'convert') {
    if (!['gpt', 'mbr'].includes(disk.partitionStyle)) throw new Error('El disco no tiene una tabla GPT o MBR que convertir. Usa "Inicializar".');
    if (disk.partitionStyle === op.style) throw new Error(`El disco ya usa ${op.style.toUpperCase()}.`);
    if (op.style === 'mbr' && disk.size > 2 ** 32 * (disk.sectorSize || 512)) {
      const lastEnd = Math.max(0, ...disk.partitions.map((p) => p.start + p.size));
      if (lastEnd > 2 ** 32 * (disk.sectorSize || 512)) throw new Error('MBR solo llega a 2 TiB y hay particiones más allá de ese límite.');
    }
  }
  if (op.kind === 'primary') {
    if (disk.partitionStyle !== 'mbr') throw new Error('Las particiones primarias y lógicas solo existen en discos MBR. En GPT todas son primarias.');
    if (!op.partition || !(op.partition.flags && op.partition.flags.logical)) throw new Error('La partición ya es primaria.');
    if (sys) throw new Error('No se puede cambiar la tabla del disco del sistema en uso. Hazlo desde un medio de arranque.');
  }
  if (op.partition) {
    const p = op.partition;
    if (p.flags && p.flags.system && ['format', 'delete', 'resize'].includes(op.kind)) {
      throw new Error('Esta partición pertenece al sistema en ejecución y no se puede modificar.');
    }
  }
  if (op.kind === 'create') {
    if (!disk.free.some((f) => op.start >= f.start - MiB && op.start + op.size <= f.start + f.size + MiB)) {
      throw new Error('La nueva partición no cabe en el espacio libre seleccionado.');
    }
    if (op.size < MiB) throw new Error('La partición debe tener al menos 1 MB.');
  }
  if (op.kind === 'move') {
    const p = op.partition;
    if (sys) throw new Error('No se pueden mover particiones del disco del sistema en uso. Hazlo desde un medio de arranque.');
    if (p.flags && (p.flags.system || p.flags.boot)) throw new Error('No se puede mover la partición del sistema o de arranque en uso.');
    if (disk.partitionStyle === 'mbr' && p.flags && p.flags.logical) throw new Error('Solo se pueden mover particiones primarias en discos MBR.');
    if (op.newStart % 4096) throw new Error('La nueva posición debe estar alineada a 4 KiB.');
    const end = op.newStart + p.size;
    const ok = op.newStart >= p.start
      ? disk.free.some((f) => Math.abs(f.start - (p.start + p.size)) < MiB && end <= f.start + f.size + 4096)
      : disk.free.some((f) => Math.abs(f.start + f.size - p.start) < MiB && op.newStart >= f.start - 4096);
    if (!ok && op.newStart !== p.start) throw new Error('No hay espacio libre contiguo suficiente para mover la partición a esa posición.');
  }
  if (op.kind === 'recover') {
    if (!disk.free.some((f) => op.start >= f.start - MiB && op.start + op.size <= f.start + f.size + MiB)) {
      throw new Error('La partición encontrada ya no cabe en el espacio libre (quizá se creó otra partición encima).');
    }
  }
  if (op.kind === 'resize') {
    const p = op.partition;
    const after = disk.free.find((f) => Math.abs(f.start - (p.start + p.size)) < MiB);
    const max = p.size + (after ? after.size : 0);
    if (op.size > max) throw new Error(`El tamaño máximo posible es ${(max / 1e9).toFixed(2)} GB.`);
    if (p.used != null && op.size < p.used + 64 * MiB) throw new Error('El nuevo tamaño es menor que el espacio ocupado.');
  }
  return true;
}

function script(ops, disks, platformName = process.platform) {
  const plat = platform.get(platformName);
  const lines = [plat.scriptHeader];
  for (const op of ops) {
    const disk = disks.find((d) => d.id === op.diskId);
    lines.push(`\n# ${describe(op)}`);
    try {
      for (const step of plat.plan(op, disk)) {
        if (!step.js) { lines.push(plat.scriptLine(step)); continue; }
        for (const b of step.before || []) lines.push(plat.scriptLine(b));
        lines.push(`# (paso interno de Maneja Discos: ${step.note || step.js} en ${step.device}; reescribe solo la tabla)`);
        for (const a of step.after || []) lines.push(plat.scriptLine(a));
      }
    } catch (e) {
      lines.push(`# ⚠ ${e.message}`);
    }
  }
  return lines.join('\n') + '\n';
}

/** Pasos que reescriben la tabla de particiones directamente (ptable.js). */
function execJsStep(step, emit, onSub) {
  const opts = { sectorSize: step.sectorSize, diskSize: step.diskSize };
  emit({ type: 'log', message: `» ${step.note || step.js} (${step.device})` });
  let r;
  if (step.js === 'gptToMbr') r = ptable.gptToMbr(step.device, opts);
  else if (step.js === 'mbrToGpt') r = ptable.mbrToGpt(step.device, opts);
  else if (step.js === 'logicalToPrimary') r = ptable.logicalToPrimary(step.device, step.start, opts);
  else if (step.js === 'addEntry') r = ptable.addPartition(step.device, { startBytes: step.start, sizeBytes: step.size, fs: step.fs, name: step.label }, opts);
  else if (step.js === 'movePartition') {
    r = ptable.movePartition(step.device, { startBytes: step.start, sizeBytes: step.size, newStartBytes: step.newStart }, opts,
      (done, total) => {
        const message = `Moviendo datos… ${(done / 1e9).toFixed(2)} de ${(total / 1e9).toFixed(2)} GB`;
        if (onSub) onSub(total ? done / total : 0, message);
        else emit({ type: 'progress', pct: (100 * done) / total, done, total, message });
      });
  } else throw new Error(`Paso interno desconocido: ${step.js}`);
  if (r && r.skipped && r.skipped.length) emit({ type: 'log', message: `Se omitieron particiones sin equivalente en MBR: ${r.skipped.join(', ')}` });
  return r;
}

/**
 * Ejecuta un paso. tracker (opcional) es el ayudante de QueueProgress.step(): recibe la
 * salida del programa mientras corre, para que la barra avance durante el formateo.
 */
async function execStep(step, emit, tracker = null) {
  const onOutput = tracker ? tracker.onOutput : undefined;
  if (step.js) {
    for (const b of step.before || []) await execStep(b, emit);
    try {
      execJsStep(step, emit, tracker ? tracker.sub : undefined);
    } finally {
      for (const a of step.after || []) await execStep({ ...a, ignoreError: true }, emit).catch((e) => emit({ type: 'log', message: e.message }));
    }
    return;
  }
  if (step.ps) {
    emit({ type: 'log', message: `PS> ${step.ps}` });
    const r = await powershellOk(step.ps, { onOutput });
    if (r.stdout.trim()) emit({ type: 'log', message: r.stdout.trim() });
    return;
  }
  emit({ type: 'log', message: `$ ${step.cmd} ${step.args.join(' ')}` });
  const r = await run(step.cmd, step.args, { input: step.input, onOutput });
  const ok = (step.okCodes || [0]).includes(r.code);
  const out = (r.stdout + r.stderr).replace(/\x08+/g, '').replace(/ {2,}/g, ' ').trim();
  if (out) emit({ type: 'log', message: out.split('\n').slice(-15).join('\n') });
  if (!ok && !step.ignoreError) {
    throw new Error(`${step.cmd} falló (código ${r.code})${out ? `: ${out.split('\n').slice(-3).join(' ')}` : ''}`);
  }
}

async function runTracked(qp, step, bytes, emit) {
  const t = qp.step(step, bytes);
  try { await execStep(step, emit, t); } finally { t.end(); }
}

/** Aplica la cola en orden. Antes de cada operación vuelve a leer los discos. */
async function apply(ops, emit, isCancelled = () => false) {
  const plat = platform.current();
  const results = [];
  const qp = new QueueProgress(emit, ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (isCancelled()) throw new Error('Cancelado');
    const op = { ...ops[i] };
    qp.beginOp(i, describe(op), []);
    const disks = await plat.listDisks();
    const disk = disks.find((d) => d.id === op.diskId);
    if (op.partition) {
      const fresh = disk && disk.partitions.find((p) => Math.abs(p.start - op.partition.start) < MiB);
      if (!fresh) throw new Error(`No se encontró la partición de "${describe(op)}". La cola se detuvo.`);
      op.partition = fresh;
    }
    validate(op, disk);
    const steps = plat.plan(op, disk);
    const bytes = (op.partition && op.partition.size) || op.size || (disk && disk.size) || 0;
    qp.beginOp(i, describe(op), steps);
    for (const step of steps) {
      if (step.post === 'formatNewPartition') {
        const t = qp.step(step, bytes);
        try {
          const again = (await plat.listDisks()).find((d) => d.id === op.diskId);
          const created = again && again.partitions.find((p) => Math.abs(p.start - op.start) < 2 * MiB);
          if (!created) throw new Error('No se encontró la partición recién creada.');
          const sub = plat.plan({ kind: 'format', fs: step.fs, label: step.label, diskId: op.diskId, partition: created }, again);
          for (const s of sub) await execStep(s, emit, t);
        } finally { t.end(); }
        continue;
      }
      await runTracked(qp, step, bytes, emit);
    }
    results.push({ op: describe(op), ok: true });
    emit({ type: 'log', message: `✓ ${describe(op)}` });
  }
  qp.finish('Operaciones aplicadas');
  return results;
}

async function fsCheck(diskId, partStart, repair, emit) {
  const plat = platform.current();
  const disk = (await plat.listDisks()).find((d) => d.id === diskId);
  const part = disk && disk.partitions.find((p) => Math.abs(p.start - partStart) < MiB);
  if (!part) throw new Error('No se encontró la partición.');
  if (repair && part.flags && part.flags.system && process.platform !== 'win32') throw new Error('No se puede reparar la partición del sistema en uso.');
  const steps = await plat.fsCheck(part, repair);
  let output = '';
  for (const step of steps) {
    if (step.ps) {
      const r = await powershellOk(step.ps).catch((e) => ({ stdout: e.message }));
      output += r.stdout;
    } else {
      const r = await run(step.cmd, step.args);
      output += r.stdout + r.stderr;
      if (!(step.okCodes || [0]).includes(r.code) && step.cmd !== 'umount') {
        emit({ type: 'log', message: output });
        return { ok: false, code: r.code, output };
      }
    }
  }
  emit({ type: 'log', message: output });
  return { ok: true, output };
}

async function trim(diskId, partStart, emit) {
  const plat = platform.current();
  const disk = (await plat.listDisks()).find((d) => d.id === diskId);
  const target = partStart == null ? disk : disk && disk.partitions.find((p) => Math.abs(p.start - partStart) < MiB);
  if (!target) throw new Error('No se encontró el destino.');
  for (const step of plat.trimSteps(target)) await execStep(step, emit);
  return { ok: true };
}

module.exports = { describe, validate, script, apply, fsCheck, trim, KIND_TITLE, runOk, execStep };
