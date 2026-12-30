/*
 * Maneja Discos — gestor de discos libre y de código abierto
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';
// Avance continuo de las operaciones de partición (formatear, crear, redimensionar…).
// Los programas del sistema (mkfs, diskutil, Format-Volume) solo avisan al terminar o
// escriben su avance con retrocesos; aquí se lee ese avance cuando existe y, si no, se
// estima por tiempo para que la barra no se quede quieta ni salte de 0 a 100.

/** Pasos pesados: se llevan la mayor parte de la barra de su operación. */
const HEAVY = /^(mkfs|mke2fs|mkntfs|mkswap|ntfsresize|resize2fs|e2fsck|ntfsfix|xfs_growfs|btrfs)|Format-Volume|Resize-Partition|eraseVolume|resizeVolume|eraseDisk|splitPartition|mergePartitions/;

function stepText(step) {
  if (step.ps) return step.ps;
  if (step.js) return step.js;
  return `${step.cmd || ''} ${(step.args || []).join(' ')}`;
}

function isHeavy(step) {
  const base = step.cmd ? String(step.cmd).split(/[\\/]/).pop() : '';
  return HEAVY.test(base) || HEAVY.test(stepText(step));
}

function stepWeight(step) {
  if (step.post) return 10;
  if (step.js) return step.js === 'movePartition' ? 20 : 2;
  return isHeavy(step) ? 10 : 1;
}

/** Nombre legible del paso para el mensaje de la tarjeta. */
function stepLabel(step) {
  const t = stepText(step);
  if (/Format-Volume|mkfs|mke2fs|mkntfs|mkswap|eraseVolume/.test(t)) return 'Formateando';
  if (/resize|Resize/.test(t)) return 'Redimensionando';
  if (/wipefs/.test(t)) return 'Limpiando firmas';
  if (/umount|unmount/.test(t)) return 'Desmontando';
  if (/partprobe|udevadm|settle/.test(t)) return 'Releyendo el disco';
  if (/fsck|ntfsfix/.test(t)) return 'Comprobando';
  if (/sfdisk|sgdisk|parted|New-Partition|addPartition/.test(t)) return 'Actualizando la tabla de particiones';
  return 'Trabajando';
}

/** Segundos esperados para un paso pesado según el tamaño de la partición. */
function expectedSeconds(step, bytes) {
  const gb = Math.max(0, (bytes || 0) / 1e9);
  const t = stepText(step);
  if (/-Full\b/.test(t) || (/mkfs\.ntfs|mkntfs/.test(t) && !/-Q|-f\b|--quick|--fast/.test(t))) return Math.max(20, gb * 9); // formato completo: escribe todo
  if (/Format-Volume|mkfs|mke2fs|mkntfs|eraseVolume/.test(t)) return Math.max(4, 3 + gb * 0.06);
  if (/resize|Resize/.test(t)) return Math.max(6, gb * 0.4);
  return isHeavy(step) ? Math.max(4, gb * 0.05) : 1.5;
}

// mke2fs escribe sus fases con «N/M» seguidos de retrocesos. Cada fase ocupa un tramo.
const E2FS_PHASES = [
  [/Discarding device blocks/i, 0, 0.3],
  [/Allocating group tables/i, 0.3, 0.4],
  [/Writing inode tables/i, 0.4, 0.82],
  [/Creating journal/i, 0.82, 0.9],
  [/Writing superblocks/i, 0.9, 1],
];

/**
 * Lee la salida de un programa y devuelve la fracción hecha (0..1) o null si no la sabe.
 * Entiende «45%», «45.20 percent completed», «0%..10%..20%» (diskutil) y las fases de mke2fs.
 */
function createOutputParser() {
  let text = '';
  let phase = null;
  let frac = null;
  return (chunk) => {
    text = (text + chunk.replace(/\x08+/g, ' ')).slice(-4000);
    for (const [re, a, b] of E2FS_PHASES) {
      const m = text.match(re);
      if (m) {
        const at = text.lastIndexOf(m[0]);
        if (!phase || at >= phase.at) phase = { a, b, at };
      }
    }
    if (phase) {
      const tail = text.slice(phase.at);
      const nums = [...tail.matchAll(/(\d+)\/(\d+)/g)].pop();
      const doneWord = /done/.test(tail);
      const inner = doneWord ? 1 : nums && Number(nums[2]) > 0 ? Number(nums[1]) / Number(nums[2]) : 0;
      frac = Math.max(frac || 0, phase.a + (phase.b - phase.a) * inner);
      return Math.min(1, frac);
    }
    const pcts = [...text.matchAll(/(\d{1,3}(?:[.,]\d+)?)\s*(?:%|percent)/gi)].map((m) => Number(m[1].replace(',', '.'))).filter((n) => n >= 0 && n <= 100);
    if (pcts.length) {
      frac = Math.max(frac || 0, pcts[pcts.length - 1] / 100);
      return frac;
    }
    return frac;
  };
}

/** Estimación por tiempo: se acerca a 97 % sin llegar nunca, más despacio cuanto más tarda. */
function timeFraction(elapsedSec, expected) {
  const tau = Math.max(0.5, expected) / 1.6;
  return 0.97 * (1 - Math.exp(-Math.max(0, elapsedSec) / tau));
}

/**
 * Reparte el avance de una cola de operaciones entre sus pasos.
 * emit: función de eventos del motor. total: número de operaciones.
 */
class QueueProgress {
  constructor(emit, total) {
    this.emit = emit;
    this.total = Math.max(1, total);
    this.index = 0;
    this.steps = [];
    this.weights = 0;
    this.doneWeight = 0;
    this.last = -1;
    this.lastAt = 0;
    this.title = '';
  }

  /** Empieza la operación i (0..total-1) con su lista de pasos. */
  beginOp(i, title, steps) {
    this.index = i;
    this.title = title;
    this.steps = steps;
    this.weights = steps.reduce((s, st) => s + stepWeight(st), 0) || 1;
    this.doneWeight = 0;
    this.report(0, title, true);
  }

  /** Avance global para una fracción dentro de la operación actual. */
  pctFor(opFrac) {
    return Math.min(100, ((this.index + Math.max(0, Math.min(1, opFrac))) / this.total) * 100);
  }

  report(opFrac, message, force = false, step = null) {
    const pct = this.pctFor(opFrac);
    const now = Date.now();
    if (!force && now - this.lastAt < 240) return; // como mucho ~4 eventos por segundo
    this.last = Math.max(this.last, pct);
    this.lastAt = now;
    this.emit({ type: 'progress', pct: this.last, message, step, done: this.index, total: this.total, opTitle: this.title });
  }

  /**
   * Devuelve los ayudantes de un paso: onOutput(chunk) para la salida del programa,
   * sub(frac, msg) para avances propios (mover datos) y end() al terminar.
   * bytes: tamaño de la partición, para estimar la duración.
   */
  step(step, bytes) {
    const w = stepWeight(step);
    const base = this.doneWeight / this.weights;
    const span = w / this.weights;
    const label = stepLabel(step);
    const expected = expectedSeconds(step, bytes);
    const started = Date.now();
    const parse = createOutputParser();
    let parsed = null;
    let sub = null;
    const msg = () => `${this.title} · ${label}…`;
    const stepText = () => {
      const secs = Math.round((Date.now() - started) / 1000);
      return `${label}…${secs >= 1 ? ` ${secs} s` : ''}`;
    };
    const tick = () => {
      const elapsed = (Date.now() - started) / 1000;
      const f = sub != null ? sub : parsed != null ? Math.max(parsed, 0) : timeFraction(elapsed, expected);
      this.report(base + span * f, msg(), false, stepText());
    };
    this.report(base, msg(), true, stepText());
    const timer = setInterval(tick, 250);
    if (timer.unref) timer.unref();
    return {
      onOutput: (chunk) => { const f = parse(String(chunk)); if (f != null) parsed = f; },
      sub: (f, m) => { sub = Math.max(0, Math.min(1, f)); this.report(base + span * sub, m || msg(), false, m || stepText()); },
      end: () => {
        clearInterval(timer);
        this.doneWeight += w;
        this.report(this.doneWeight / this.weights, `${this.title} · ${label}: listo`, true, `${label}: listo`);
      },
    };
  }

  finish(message) {
    this.index = this.total;
    this.last = 100;
    this.emit({ type: 'progress', pct: 100, message, done: this.total, total: this.total });
  }
}

module.exports = { QueueProgress, createOutputParser, timeFraction, stepWeight, stepLabel, expectedSeconds };
