/*
 * Maneja Discos — pruebas en el sistema real (se ejecutan en Windows y macOS en CI)
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Comprueban que el análisis de fragmentación (FSCTL en Windows), la lectura S.M.A.R.T.,
 * la compatibilidad con Windows 11, la limpieza y la optimización automática funcionan en
 * cada sistema operativo. Necesitan permisos de administrador (los equipos de CI los tienen).
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const platform = require('../src/engine/platform');
const optimize = require('../src/engine/optimize');
const health = require('../src/engine/health');
const advanced = require('../src/engine/advanced');
const space = require('../src/engine/space');

const SYS = process.platform;
const run = process.env.MD_PLATFORM_TESTS === '1';

test('Windows: análisis de fragmentación del volumen del sistema (FSCTL)', { skip: !run || SYS !== 'win32', timeout: 300000 }, async () => {
  const disks = await platform.current().listDisks();
  const letter = (process.env.SystemDrive || 'C:')[0];
  let target = null;
  for (const d of disks) for (const p of d.partitions) if (p.letter === letter) target = { d, p };
  assert.ok(target, 'se encontró el volumen del sistema');
  const r = await optimize.analyze(target.d.id, target.p.start, { seconds: 20 }, () => {});
  console.log(JSON.stringify({ ...r, map: r.map ? r.map.length : null, worst: (r.worst || []).slice(0, 3) }));
  assert.ok(r.totalBytes > 1e9, 'tamaño del volumen');
  assert.ok(r.freeBytes > 0 && r.freeBytes < r.totalBytes, 'espacio libre');
  assert.ok(r.freeExtents >= 1, 'huecos libres');
  assert.ok(r.largestFree > 0, 'mayor hueco');
  assert.strictEqual(r.map.length, 1600, 'mapa del volumen');
  assert.ok(r.files > 100, 'archivos analizados');
  assert.ok(['ssd', 'hdd', 'desconocido'].includes(r.media));
});

test('Windows: optimizar con TRIM / análisis de defrag.exe no falla', { skip: !run || SYS !== 'win32', timeout: 600000 }, async () => {
  const disks = await platform.current().listDisks();
  const letter = (process.env.SystemDrive || 'C:')[0];
  let target = null;
  for (const d of disks) for (const p of d.partitions) if (p.letter === letter) target = { d, p };
  const r = await optimize.optimize(target.d.id, target.p.start, 'ssd', { priority: 'normal' }, () => {}).catch((e) => ({ error: e.message }));
  console.log(JSON.stringify(r));
  // En las máquinas virtuales de CI el TRIM puede no estar admitido: basta con que defrag responda
  assert.ok(r.ok || /defrag/.test(r.error || ''), r.error);
});

test('optimización automática: estado del sistema', { skip: !run }, async () => {
  const r = await optimize.autoGet();
  console.log(JSON.stringify(r));
  assert.strictEqual(typeof r.enabled, 'boolean');
});

test('S.M.A.R.T.: lectura en el sistema real', { skip: !run, timeout: 120000 }, async () => {
  const r = await health.read({}, () => {});
  console.log(JSON.stringify(r.disks.map((d) => ({ model: d.model, status: d.status, source: d.source, t: d.temperature }))));
  assert.ok(r.disks.length >= 1);
  for (const d of r.disks) assert.ok(['good', 'warning', 'bad', 'unknown'].includes(d.status));
});

test('Windows 11: comprobación en el sistema real', { skip: !run, timeout: 120000 }, async () => {
  const r = await advanced.win11Check({}, () => {});
  console.log(JSON.stringify(r.checks.map((c) => [c.id, c.ok, c.detail])));
  assert.ok(r.checks.find((c) => c.id === 'cpu'));
  if (SYS === 'win32') {
    assert.ok(r.checks.find((c) => c.id === 'tpm'));
    assert.ok(r.checks.find((c) => c.id === 'disk'));
  }
});

test('limpieza: búsqueda de archivos basura', { skip: !run, timeout: 300000 }, async () => {
  const r = await space.junkScan({}, () => {});
  console.log(JSON.stringify(r.categories.map((c) => [c.id, c.size, c.files])));
  assert.ok(r.categories.length >= 4);
});

test('macOS: el análisis indica que no hace falta desfragmentar', { skip: !run || SYS !== 'darwin' }, async () => {
  const disks = await platform.current().listDisks();
  let target = null;
  for (const d of disks) for (const p of d.partitions) if (p.mountpoint === '/' || p.mountpoint === '/System/Volumes/Data') target = { d, p };
  if (!target) return;
  const r = await optimize.analyze(target.d.id, target.p.start, {}, () => {});
  assert.ok(r.unsupported);
});
