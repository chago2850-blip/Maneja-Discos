/*
 * Maneja Discos — pruebas de la herramienta «Quitar solo lectura y reparar unidades RAW»
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Crea imágenes NTFS, FAT32 y exFAT, destruye su sector de arranque (lo que hace que el
 * sistema las muestre como RAW) y comprueba que se recuperan desde la copia de respaldo.
 * Las pruebas de cada formato se omiten si falta su mkfs en el equipo.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const unlock = require('../src/engine/unlock');

const which = (c) => ['/usr/sbin', '/sbin', '/usr/bin', '/bin', '/usr/local/sbin'].map((d) => path.join(d, c)).find((p) => fs.existsSync(p));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-unlock-'));

function makeImage(name, mb, mkfs, args) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, Buffer.alloc(0));
  fs.truncateSync(f, mb * 1024 * 1024);
  const r = spawnSync(mkfs, [...args, f], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return f;
}

function corruptAndRepair(file, expectFs, check) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r+');
  const head = Buffer.alloc(4096);
  fs.readSync(fd, head, 0, 4096, 0);
  assert.strictEqual(unlock.probe(head), expectFs, 'firma antes de dañar');
  // Destruir el sector de arranque principal (como un virus, un corte de luz o una extracción brusca)
  const junk = Buffer.alloc(512, 0);
  fs.writeSync(fd, junk, 0, 512, 0);
  fs.closeSync(fd);
  const damaged = fs.readFileSync(file).subarray(0, 72 * 1024);
  assert.notStrictEqual(unlock.probe(damaged), expectFs, 'la imagen debe quedar irreconocible (RAW)');
  const fix = unlock.findBackup(file, 0, size, damaged.subarray(0, 4096));
  assert.ok(fix, 'debe encontrar la copia del sector de arranque');
  assert.strictEqual(fix.fs, expectFs);
  // Aplicar la copia
  const backup = Buffer.alloc(fix.size);
  const fd2 = fs.openSync(file, 'r+');
  fs.readSync(fd2, backup, 0, fix.size, fix.from);
  fs.writeSync(fd2, backup, 0, fix.size, fix.to);
  fs.closeSync(fd2);
  const fixed = fs.readFileSync(file).subarray(0, 72 * 1024);
  assert.strictEqual(unlock.probe(fixed), expectFs, 'firma recuperada');
  assert.strictEqual(unlock.findBackup(file, 0, size, fixed.subarray(0, 4096)), null, 'el principal ya es válido');
  if (check) {
    const r = spawnSync(check[0], [...check[1], file], { encoding: 'utf8' });
    assert.ok([0, 1].includes(r.status), `comprobador: ${r.stdout}${r.stderr}`);
  }
}

test('NTFS: recupera el sector de arranque desde la copia del último sector', { skip: !which('mkfs.ntfs') }, () => {
  const f = makeImage('ntfs.img', 64, which('mkfs.ntfs'), ['-F', '-Q', '-L', 'PRUEBA']);
  corruptAndRepair(f, 'ntfs', which('ntfsfix') ? [which('ntfsfix'), ['-n']] : null);
});

test('FAT32: recupera desde la copia del sector 6', { skip: !which('mkfs.vfat') }, () => {
  const f = makeImage('fat32.img', 64, which('mkfs.vfat'), ['-F', '32', '-n', 'PRUEBA']);
  corruptAndRepair(f, 'fat32', which('fsck.vfat') ? [which('fsck.vfat'), ['-n']] : null);
});

test('exFAT: recupera la región de arranque verificando la suma', { skip: !which('mkfs.exfat') }, () => {
  const f = makeImage('exfat.img', 64, which('mkfs.exfat'), ['-L', 'PRUEBA']);
  corruptAndRepair(f, 'exfat', which('fsck.exfat') ? [which('fsck.exfat'), ['-n']] : null);
});

test('no ofrece restaurar si el volumen está vacío o el principal está bien', () => {
  const f = path.join(dir, 'vacio.img');
  fs.writeFileSync(f, Buffer.alloc(8 * 1024 * 1024));
  const head = fs.readFileSync(f).subarray(0, 72 * 1024);
  assert.strictEqual(unlock.probe(head), 'vacío');
  assert.strictEqual(unlock.findBackup(f, 0, 8 * 1024 * 1024, head.subarray(0, 4096)), null);
});

test('identifica volúmenes cifrados para no tratarlos como dañados', () => {
  const b = Buffer.alloc(72 * 1024);
  b.write('-FVE-FS-', 3, 'latin1');
  assert.strictEqual(unlock.probe(b), 'bitlocker');
  const l = Buffer.alloc(72 * 1024);
  l.write('LUKS\xba\xbe', 0, 'latin1');
  assert.strictEqual(unlock.probe(l), 'luks');
});

test('detecta particiones RAW e ignora las de sistema', () => {
  const MiB = 1024 * 1024;
  assert.ok(unlock.isRawPart({ fs: null, type: 'Microsoft basic data', size: 500 * MiB }));
  assert.ok(!unlock.isRawPart({ fs: null, type: 'Microsoft reserved', size: 16 * MiB }));
  assert.ok(!unlock.isRawPart({ fs: null, type: 'EFI System', size: 300 * MiB }));
  assert.ok(!unlock.isRawPart({ fs: 'ntfs', type: 'Basic', size: 500 * MiB }));
});

// Prueba completa con un dispositivo loop real (solo como administrador en Linux, p. ej. en CI)
const canLoop = process.platform === 'linux' && process.getuid && process.getuid() === 0 && process.env.MD_INCLUDE_LOOP === '1' && which('losetup') && which('mkfs.ntfs') && which('sfdisk');
test('loop: diagnostica y repara una partición NTFS RAW, y quita el solo lectura', { skip: !canLoop }, async () => {
  const img = path.join(dir, 'disco.img');
  fs.writeFileSync(img, Buffer.alloc(0));
  fs.truncateSync(img, 200 * 1024 * 1024);
  const dev = spawnSync('losetup', ['--find', '--show', '--partscan', img], { encoding: 'utf8' }).stdout.trim();
  assert.ok(dev.startsWith('/dev/loop'), 'loop creado');
  try {
    spawnSync('sfdisk', [dev], { input: 'label: dos\n,,7\n', encoding: 'utf8' });
    spawnSync('partprobe', [dev]); spawnSync('udevadm', ['settle']);
    const part = `${dev}p1`;
    assert.strictEqual(spawnSync(which('mkfs.ntfs'), ['-F', '-Q', '-L', 'DATOS', part]).status, 0);
    // Dañar el sector de arranque: la partición queda RAW
    const fd = fs.openSync(part, 'r+'); fs.writeSync(fd, Buffer.alloc(512), 0, 512, 0); fs.fsyncSync(fd); fs.closeSync(fd);
    spawnSync('blockdev', ['--flushbufs', part]); spawnSync('udevadm', ['trigger', part]); spawnSync('udevadm', ['settle']);
    const plat = require('../src/engine/platform').current();
    const d = (await plat.listDisks()).find((x) => x.id === dev);
    assert.ok(d, 'el disco loop aparece en la lista');
    const diag = await unlock.diagnose(dev, () => {});
    assert.strictEqual(diag.partitions.length, 1, 'una partición RAW');
    assert.strictEqual(diag.partitions[0].restorable, 'ntfs');
    const rep = await unlock.repairRaw(dev, null, dir, () => {});
    assert.ok(rep.ok, JSON.stringify(rep));
    assert.ok(fs.existsSync(rep.results[0].undo), 'copia para deshacer guardada');
    spawnSync('udevadm', ['settle']);
    const after = (await plat.listDisks()).find((x) => x.id === dev);
    assert.strictEqual(after.partitions[0].fs, 'ntfs', 'NTFS reconocido de nuevo');
    // Solo lectura: activarlo y quitarlo
    spawnSync('blockdev', ['--setro', dev]);
    assert.strictEqual((await unlock.diagnose(dev, () => {})).readOnly, true);
    const ro = await unlock.clearReadOnly(dev, () => {});
    assert.ok(ro.ok, JSON.stringify(ro));
    assert.strictEqual((await unlock.diagnose(dev, () => {})).readOnly, false);
  } finally {
    spawnSync('losetup', ['-d', dev]);
  }
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
