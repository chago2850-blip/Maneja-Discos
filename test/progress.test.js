/*
 * Maneja Discos — gestor de discos libre y de código abierto
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
'use strict';
// Avance continuo al formatear: lectura de la salida de mkfs/diskutil y estimación por tiempo.
const test = require('node:test');
const assert = require('node:assert');
const { QueueProgress, createOutputParser, timeFraction, stepWeight } = require('../src/engine/stepprogress');

const BS = '\x08';

test('lee las fases de mke2fs con retrocesos', () => {
  const p = createOutputParser();
  assert.strictEqual(p('mke2fs 1.47.0 (5-Feb-2023)\n'), null);
  const a = p('Discarding device blocks:  262144/524288');
  assert.ok(a > 0.1 && a < 0.2, `descarte a la mitad: ${a}`);
  p(`${BS.repeat(13)}             ${BS.repeat(13)}done\nCreating filesystem\n`);
  const b = p('Writing inode tables:  8/16');
  assert.ok(b > 0.55 && b < 0.65, `tablas a la mitad: ${b}`);
  const c = p(`${BS.repeat(5)}     ${BS.repeat(5)}done\nCreating journal (16384 blocks): done\nWriting superblocks and filesystem accounting information:  0/16`);
  assert.ok(c >= 0.9, `superbloques: ${c}`);
  assert.ok(p(`${BS.repeat(5)}done\n`) === 1);
});

test('lee porcentajes de diskutil y mkntfs', () => {
  const d = createOutputParser();
  assert.strictEqual(d('[ / 0%..10%..20%..30'), 0.2);
  assert.strictEqual(d('%..40%.. ]'), 0.4);
  const n = createOutputParser();
  assert.ok(Math.abs(n('  37.52 percent completed\r') - 0.3752) < 1e-9);
  assert.ok(Math.abs(n('  12.00 percent completed\r') - 0.3752) < 1e-9, 'nunca retrocede');
});

test('la estimación por tiempo avanza siempre y no llega a 100 %', () => {
  let prev = 0;
  for (const s of [0.5, 1, 2, 5, 10, 30, 60, 120]) {
    const f = timeFraction(s, 10);
    assert.ok(f > prev && f < 0.97);
    prev = f;
  }
});

test('el formateo pesa más que los pasos rápidos', () => {
  assert.ok(stepWeight({ cmd: 'mkfs.ext4', args: [] }) > stepWeight({ cmd: 'umount', args: [] }));
  assert.ok(stepWeight({ ps: 'Format-Volume -Partition $p' }) > stepWeight({ ps: 'Set-Partition' }));
  assert.ok(stepWeight({ cmd: '/usr/sbin/diskutil', args: ['eraseVolume', 'ExFAT', 'X', 'disk4s2'] }) > 1);
});

test('la cola emite avance intermedio mientras un paso tarda', async () => {
  const evs = [];
  const qp = new QueueProgress((e) => evs.push(e), 2);
  qp.beginOp(0, 'Formatear sdb1 como ext4', [{ cmd: 'umount', args: [] }, { cmd: 'mkfs.ext4', args: [] }]);
  const t1 = qp.step({ cmd: 'umount', args: [] }, 8e9); t1.end();
  const t2 = qp.step({ cmd: 'mkfs.ext4', args: [] }, 8e9);
  await new Promise((r) => setTimeout(r, 1300));
  t2.onOutput('Writing inode tables:  10/16');
  await new Promise((r) => setTimeout(r, 400));
  t2.end();
  const pcts = evs.filter((e) => e.type === 'progress').map((e) => e.pct);
  for (let i = 1; i < pcts.length; i++) assert.ok(pcts[i] >= pcts[i - 1], 'nunca retrocede');
  const during = pcts.filter((p) => p > 5 && p < 50);
  assert.ok(during.length >= 4, `debe haber varios pasos intermedios, hubo ${during.length}: ${pcts.join(', ')}`);
  assert.strictEqual(pcts[pcts.length - 1], 50, 'al terminar la 1.ª de 2 operaciones va en 50 %');
  assert.ok(evs.some((e) => /Formateando/.test(e.message)));
  qp.finish('Listo');
  assert.strictEqual(evs[evs.length - 1].pct, 100);
});
