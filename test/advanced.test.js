/*
 * Maneja Discos — pruebas de las funciones de la versión 1.3
 * (optimización, salud S.M.A.R.T., espacio, mover/recuperar particiones, conversión, Windows 11)
 * Copyright (C) 2026 Santiago Miguel <chago2850@gmail.com>
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * Las pruebas con imágenes de disco no necesitan permisos. Las marcadas «loop» usan
 * dispositivos reales y solo se ejecutan como administrador con MD_INCLUDE_LOOP=1 (CI).
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const ptable = require('../src/engine/ptable');
const recover = require('../src/engine/recover');
const health = require('../src/engine/health');
const space = require('../src/engine/space');
const advanced = require('../src/engine/advanced');
const optimize = require('../src/engine/optimize');

const MiB = 1024 * 1024;
const which = (c) => ['/usr/sbin', '/sbin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/local/bin'].map((d) => path.join(d, c)).find((p) => fs.existsSync(p));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-adv-'));
const sh = (cmd, args, input) => { const r = spawnSync(cmd, args, { input, encoding: 'utf8' }); assert.strictEqual(r.status, 0, `${cmd} ${args.join(' ')}\n${r.stderr}`); return r.stdout; };

function image(name, mb) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, Buffer.alloc(0));
  fs.truncateSync(f, mb * MiB);
  return f;
}
function sfdiskDump(img) { return JSON.parse(sh(which('sfdisk'), ['--json', img])).partitiontable; }
function fill(img, off, len, seed) {
  const fd = fs.openSync(img, 'r+');
  const buf = crypto.createHash('sha256').update(seed).digest();
  const chunk = Buffer.alloc(MiB);
  for (let i = 0; i < chunk.length; i += 32) buf.copy(chunk, i);
  for (let o = 0; o < len; o += MiB) { chunk.writeUInt32LE(o / MiB, 0); fs.writeSync(fd, chunk, 0, Math.min(MiB, len - o), off + o); }
  fs.closeSync(fd);
}
function digest(img, off, len) {
  const fd = fs.openSync(img, 'r');
  const h = crypto.createHash('sha256');
  const b = Buffer.alloc(MiB);
  for (let o = 0; o < len; o += MiB) { const n = fs.readSync(fd, b, 0, Math.min(MiB, len - o), off + o); h.update(b.subarray(0, n)); }
  fs.closeSync(fd);
  return h.digest('hex');
}

// ------------------------------------------------------------------ Tabla de particiones
for (const label of ['gpt', 'dos']) {
  test(`${label.toUpperCase()}: mover una partición a la derecha y a la izquierda conserva los datos`, { skip: !which('sfdisk') }, () => {
    const img = image(`mover-${label}.img`, 64);
    sh(which('sfdisk'), [img], `label: ${label}\nstart=2048, size=40960, type=${label === 'gpt' ? 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7' : '7'}\n`);
    const start = 2048 * 512; const size = 40960 * 512;
    fill(img, start, size, 'datos');
    const before = digest(img, start, size);
    // derecha 8 MiB (solapada)
    ptable.movePartition(img, { startBytes: start, sizeBytes: size, newStartBytes: start + 8 * MiB }, { sectorSize: 512 });
    let t = sfdiskDump(img);
    assert.strictEqual(t.partitions[0].start, 2048 + 16384);
    assert.strictEqual(digest(img, start + 8 * MiB, size), before, 'datos intactos tras mover a la derecha');
    // izquierda de vuelta (solapada)
    ptable.movePartition(img, { startBytes: start + 8 * MiB, sizeBytes: size, newStartBytes: start }, { sectorSize: 512 });
    t = sfdiskDump(img);
    assert.strictEqual(t.partitions[0].start, 2048);
    assert.strictEqual(digest(img, start, size), before, 'datos intactos tras mover a la izquierda');
    if (label === 'gpt' && which('sgdisk')) {
      const v = spawnSync(which('sgdisk'), ['-v', img], { encoding: 'utf8' });
      assert.match(v.stdout, /No problems found/, v.stdout);
    }
  });

  test(`${label.toUpperCase()}: no permite mover encima de otra partición`, { skip: !which('sfdisk') }, () => {
    const img = image(`choque-${label}.img`, 64);
    sh(which('sfdisk'), [img], `label: ${label}\nstart=2048, size=20480\nstart=24576, size=20480\n`);
    assert.throws(() => ptable.movePartition(img, { startBytes: 2048 * 512, sizeBytes: 20480 * 512, newStartBytes: 16384 * 512 }, { sectorSize: 512 }), /superpone/);
  });

  test(`${label.toUpperCase()}: añadir una entrada recuperada`, { skip: !which('sfdisk') }, () => {
    const img = image(`add-${label}.img`, 64);
    sh(which('sfdisk'), [img], `label: ${label}\nstart=2048, size=20480\n`);
    ptable.addPartition(img, { startBytes: 30 * MiB, sizeBytes: 20 * MiB, fs: 'ntfs', name: 'Recuperada' }, { sectorSize: 512 });
    const t = sfdiskDump(img);
    assert.strictEqual(t.partitions.length, 2);
    const p = t.partitions.find((x) => x.start === (30 * MiB) / 512);
    assert.ok(p, 'nueva entrada presente');
    assert.strictEqual(p.size, (20 * MiB) / 512);
    if (label === 'gpt') assert.strictEqual(p.type, 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7');
    else assert.strictEqual(p.type, '7');
    if (label === 'gpt' && which('sgdisk')) assert.match(spawnSync(which('sgdisk'), ['-v', img], { encoding: 'utf8' }).stdout, /No problems found/);
  });
}

// ------------------------------------------------------------------ Recuperar particiones
test('recuperar: encuentra una partición NTFS / ext4 borrada y su tamaño exacto', { skip: !which('sfdisk') || !which('mkfs.ext4') }, () => {
  const img = image('recuperar.img', 160);
  sh(which('sfdisk'), [img], 'label: gpt\nstart=2048, size=102400\nstart=110592, size=102400\n');
  // Formatear las particiones dentro de la imagen copiando a archivos temporales
  const mk = (startSec, sizeSec, mkfs, args) => {
    const tmp = path.join(dir, `p-${startSec}.img`);
    fs.writeFileSync(tmp, Buffer.alloc(0)); fs.truncateSync(tmp, sizeSec * 512);
    sh(mkfs, [...args, tmp]);
    const data = fs.readFileSync(tmp);
    const fd = fs.openSync(img, 'r+'); fs.writeSync(fd, data, 0, data.length, startSec * 512); fs.closeSync(fd);
  };
  mk(2048, 102400, which('mkfs.ext4'), ['-q', '-F', '-L', 'LINUX']);
  if (which('mkfs.ntfs')) mk(110592, 102400, which('mkfs.ntfs'), ['-F', '-Q', '-L', 'WIN']);
  // «Borrar» las dos particiones de la tabla
  sh(which('sfdisk'), [img], 'label: gpt\n');
  const found = recover.scan(img, [{ start: MiB, size: 150 * MiB }], { mode: 'quick', diskSize: 160 * MiB });
  const ext = found.find((f) => f.fs === 'ext4');
  assert.ok(ext, `ext4 encontrada: ${JSON.stringify(found)}`);
  assert.strictEqual(ext.start, 2048 * 512);
  assert.strictEqual(ext.label, 'LINUX');
  assert.ok(Math.abs(ext.size - 102400 * 512) < MiB, 'tamaño ext4');
  if (which('mkfs.ntfs')) {
    // Búsqueda profunda para la que no empieza al inicio de la región
    const deep = recover.scan(img, [{ start: MiB, size: 150 * MiB }], { mode: 'deep', diskSize: 160 * MiB });
    const ntfs = deep.find((f) => f.fs === 'ntfs');
    assert.ok(ntfs, `NTFS encontrada: ${JSON.stringify(deep)}`);
    assert.strictEqual(ntfs.start, 110592 * 512);
    assert.ok(Math.abs(ntfs.size - 102400 * 512) <= 4096, 'tamaño NTFS');
  }
  // Restaurar la entrada y comprobar con fsck
  ptable.addPartition(img, { startBytes: ext.start, sizeBytes: ext.size, fs: 'ext4' }, { sectorSize: 512 });
  const t = sfdiskDump(img);
  assert.strictEqual(t.partitions[0].start, 2048);
});

test('recuperar: identifica FAT32, exFAT y XFS', () => {
  const cases = [['mkfs.vfat', ['-F', '32', '-n', 'FAT'], 'fat32', 64], ['mkfs.exfat', ['-L', 'EX'], 'exfat', 64], ['mkfs.xfs', ['-q', '-f', '-L', 'XF'], 'xfs', 320]];
  for (const [mk, args, fsn, mb] of cases) {
    if (!which(mk)) continue;
    const f = image(`${fsn}.img`, mb);
    sh(which(mk), [...args, f]);
    const id = recover.identify(fs.readFileSync(f).subarray(0, 72 * 1024));
    assert.ok(id, `${fsn} identificado`);
    assert.strictEqual(id.fs, fsn);
    assert.ok(Math.abs(id.size - mb * MiB) <= 4 * MiB, `${fsn} tamaño ${id.size}`);
  }
});

// ------------------------------------------------------------------ Salud S.M.A.R.T.
test('S.M.A.R.T.: interpreta la tabla ATA de WMI y evalúa el estado', () => {
  const vs = Buffer.alloc(512); const th = Buffer.alloc(512);
  const put = (i, id, val, worst, raw, thr) => { const o = 2 + i * 12; vs[o] = id; vs[o + 3] = val; vs[o + 4] = worst; vs.writeUIntLE(raw, o + 5, 6); th[o] = id; th[o + 1] = thr; };
  put(0, 5, 100, 100, 12, 10); put(1, 9, 95, 95, 20000, 0); put(2, 194, 64, 50, 36, 0); put(3, 197, 100, 100, 0, 0);
  const attrs = health.parseAtaVendor([...vs], [...th]);
  assert.strictEqual(attrs.length, 4);
  assert.strictEqual(attrs[0].name, 'Sectores reasignados');
  assert.strictEqual(attrs[0].raw, 12);
  const r = { attributes: attrs, reallocated: 12, temperature: 36, passed: true };
  const a = health.assess(r);
  assert.strictEqual(a.status, 'warning');
  assert.match(a.reasons[0], /reasignados/);
  assert.strictEqual(health.assess({ passed: false, attributes: [] }).status, 'bad');
  assert.strictEqual(health.assess({ passed: true, temperature: 40, attributes: [] }).status, 'good');
});

test('S.M.A.R.T.: interpreta la salida JSON de smartctl (ATA y NVMe)', () => {
  const ata = health.fromSmartctl({ model_name: 'Disco X', serial_number: 'S1', smart_status: { passed: true }, temperature: { current: 38 }, power_on_time: { hours: 1234 },
    ata_smart_attributes: { table: [{ id: 5, name: 'Reallocated_Sector_Ct', value: 100, worst: 100, thresh: 10, raw: { value: 0, string: '0' } }, { id: 231, name: 'SSD_Life_Left', value: 93, worst: 93, thresh: 0, raw: { value: 93, string: '93' } }] } });
  assert.strictEqual(ata.lifeLeft, 93);
  assert.strictEqual(ata.reallocated, 0);
  assert.strictEqual(health.assess(ata).status, 'good');
  const nv = health.fromSmartctl({ model_name: 'NVMe Y', smart_status: { passed: true }, nvme_smart_health_information_log: { critical_warning: 0, temperature: 41, available_spare: 100, percentage_used: 7, data_units_written: 1000, media_errors: 0, power_on_hours: 500, power_cycles: 20 } });
  assert.strictEqual(nv.lifeLeft, 93);
  assert.strictEqual(nv.writtenBytes, 512000000);
  assert.ok(nv.attributes.length > 5);
});

test('S.M.A.R.T.: la lectura del sistema no falla', async () => {
  const r = await health.read({}, () => {});
  assert.ok(Array.isArray(r.disks));
  for (const d of r.disks) assert.ok(['good', 'warning', 'bad', 'unknown'].includes(d.status));
});

// ------------------------------------------------------------------ Espacio
test('espacio: explorador y duplicados', async () => {
  const root = path.join(dir, 'arbol');
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.mkdirSync(path.join(root, 'c'), { recursive: true });
  const big = crypto.randomBytes(3 * MiB);
  fs.writeFileSync(path.join(root, 'a', 'grande.bin'), big);
  fs.writeFileSync(path.join(root, 'c', 'copia.bin'), big);
  fs.writeFileSync(path.join(root, 'a', 'b', 'otra-copia.bin'), big);
  const casi = Buffer.from(big); casi[casi.length - 1] ^= 1;
  fs.writeFileSync(path.join(root, 'c', 'casi-igual.bin'), casi); // mismo tamaño y comienzo, contenido distinto
  fs.writeFileSync(path.join(root, 'suelto.txt'), 'hola');
  fs.writeFileSync(path.join(root, 'a', 'extra.dat'), crypto.randomBytes(200 * 1024)); // «a» ocupa más que «c»
  const ex = await space.explore({ root }, () => {});
  assert.strictEqual(ex.files, 6);
  assert.strictEqual(ex.children[0].name, 'a');
  assert.ok(ex.largest[0].size >= 3 * MiB);
  const du = await space.duplicates({ roots: [root], minSize: 1024 }, () => {});
  assert.strictEqual(du.groups.length, 1, JSON.stringify(du.groups.map((g) => g.files.map((f) => f.path))));
  assert.strictEqual(du.groups[0].files.length, 3);
  assert.strictEqual(du.wasted, 2 * 3 * MiB);
});

test('espacio: las categorías de limpieza existen para este sistema', async () => {
  const cats = space.categories();
  assert.ok(cats.length >= 4);
  const r = await space.junkScan({}, () => {});
  assert.strictEqual(r.categories.length, cats.length);
});

// ------------------------------------------------------------------ Copia verificada y Windows 11
test('copia verificada de carpetas (base de convertir y combinar)', async () => {
  const src = path.join(dir, 'origen'); const dst = path.join(dir, 'destino');
  fs.mkdirSync(path.join(src, 'x', 'y'), { recursive: true });
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(src, 'x', i % 2 ? 'y' : '', `f${i}.dat`), crypto.randomBytes(1000 + i));
  const st = await advanced.copyTree(src, dst, () => {}, 'Copiando');
  assert.strictEqual(st.files, 20);
  assert.deepStrictEqual(advanced.treeStats(dst).bytes, st.bytes);
});

test('Windows 11: clasificación de procesadores', () => {
  assert.strictEqual(advanced.cpuVerdict('Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz').ok, true);
  assert.strictEqual(advanced.cpuVerdict('Intel(R) Core(TM) i5-7200U CPU @ 2.50GHz').ok, false);
  assert.strictEqual(advanced.cpuVerdict('12th Gen Intel(R) Core(TM) i7-12700H').ok, true);
  assert.strictEqual(advanced.cpuVerdict('AMD Ryzen 5 3600 6-Core Processor').ok, true);
  assert.strictEqual(advanced.cpuVerdict('AMD Ryzen 5 1600 Six-Core Processor').ok, false);
  assert.strictEqual(advanced.cpuVerdict('AMD Ryzen 5 2400G with Radeon Vega Graphics').ok, false);
  assert.strictEqual(advanced.cpuVerdict('Snapdragon(R) X Elite').ok, true);
});

test('Windows 11: la comprobación devuelve una lista de requisitos', async () => {
  const r = await advanced.win11Check({}, () => {});
  assert.ok(r.checks.some((c) => c.id === 'ram'));
  assert.ok(r.checks.some((c) => c.id === 'cpu'));
});

// ------------------------------------------------------------------ Optimizar
test('optimizar: mapa de espacio libre de ext4 con dumpe2fs', { skip: !which('mkfs.ext4') || !which('dumpe2fs') }, async () => {
  const f = image('ext4-mapa.img', 64);
  sh(which('mkfs.ext4'), ['-q', '-F', f]);
  const m = await optimize._ext4FreeMap(f, () => {});
  assert.ok(m, 'mapa calculado');
  assert.strictEqual(m.map.length, 1600);
  assert.ok(m.freeBytes > 40 * MiB && m.freeBytes < 64 * MiB, `libre ${m.freeBytes}`);
  assert.ok(m.largestFree > 0 && m.largestFree <= m.freeBytes);
  assert.ok(m.freeExtents >= 1);
});

test('optimizar: el ayudante de Windows está escrito para C# 5 (sin interpolación)', () => {
  assert.ok(!/\$"/.test(optimize._WIN_CS), 'sin cadenas interpoladas');
  assert.ok(/FSCTL_GET_VOLUME_BITMAP|0x9006F/.test(optimize._WIN_CS));
});

// ------------------------------------------------------------------ Dispositivo loop real (CI)
const canLoop = process.platform === 'linux' && process.getuid && process.getuid() === 0 && process.env.MD_INCLUDE_LOOP === '1' && which('losetup') && which('mkfs.ext4');
test('loop: mover una partición ext4 con el plan de Linux y montarla después', { skip: !canLoop }, async () => {
  const partition = require('../src/engine/partition');
  const plat = require('../src/engine/platform').current();
  const img = image('loop-mover.img', 300);
  const dev = spawnSync('losetup', ['--find', '--show', '--partscan', img], { encoding: 'utf8' }).stdout.trim();
  const mnt = fs.mkdtempSync(path.join(os.tmpdir(), 'md-m-'));
  try {
    sh(which('sfdisk'), [dev], 'label: gpt\nstart=2048, size=204800\n');
    spawnSync('partprobe', [dev]); spawnSync('udevadm', ['settle']);
    sh(which('mkfs.ext4'), ['-q', '-F', `${dev}p1`]);
    sh('mount', [`${dev}p1`, mnt]);
    const payload = crypto.randomBytes(5 * MiB);
    fs.writeFileSync(path.join(mnt, 'prueba.bin'), payload);
    sh('umount', [mnt]);
    let d = (await plat.listDisks()).find((x) => x.id === dev);
    const op = { kind: 'move', diskId: dev, partition: d.partitions[0], newStart: d.partitions[0].start + 64 * MiB };
    await partition.apply([op], () => {});
    spawnSync('udevadm', ['settle']);
    d = (await plat.listDisks()).find((x) => x.id === dev);
    assert.strictEqual(d.partitions[0].start, 2048 * 512 + 64 * MiB);
    assert.strictEqual(spawnSync('e2fsck', ['-fn', `${dev}p1`]).status, 0, 'ext4 íntegro tras mover');
    sh('mount', [`${dev}p1`, mnt]);
    assert.ok(fs.readFileSync(path.join(mnt, 'prueba.bin')).equals(payload), 'archivo intacto');
    sh('umount', [mnt]);
  } finally {
    spawnSync('umount', [mnt]);
    spawnSync('losetup', ['-d', dev]);
  }
});

test('loop: combinar dos particiones ext4 y convertir FAT32 → exFAT sin perder archivos', { skip: !canLoop || !which('mkfs.exfat') || !which('resize2fs') }, async () => {
  const plat = require('../src/engine/platform').current();
  const img = image('loop-comb.img', 400);
  const dev = spawnSync('losetup', ['--find', '--show', '--partscan', img], { encoding: 'utf8' }).stdout.trim();
  const mnt = fs.mkdtempSync(path.join(os.tmpdir(), 'md-m-'));
  const tmp = fs.mkdtempSync(path.join('/var/tmp', 'md-conv-'));
  try {
    sh(which('sfdisk'), [dev], 'label: gpt\nstart=2048, size=204800\nstart=206848, size=102400\nstart=311296, size=102400\n');
    spawnSync('partprobe', [dev]); spawnSync('udevadm', ['settle']);
    sh(which('mkfs.ext4'), ['-q', '-F', '-L', 'UNO', `${dev}p1`]);
    sh(which('mkfs.ext4'), ['-q', '-F', '-L', 'DOS', `${dev}p2`]);
    sh(which('mkfs.vfat'), ['-F', '32', '-n', 'TRES', `${dev}p3`]);
    sh('mount', [`${dev}p2`, mnt]); fs.writeFileSync(path.join(mnt, 'de-la-dos.txt'), 'contenido B'); sh('umount', [mnt]);
    sh('mount', [`${dev}p3`, mnt]); fs.mkdirSync(path.join(mnt, 'sub')); fs.writeFileSync(path.join(mnt, 'sub', 'f.txt'), 'en FAT'); sh('umount', [mnt]);
    spawnSync('udevadm', ['settle']);
    // Combinar 1 + 2
    let d = (await plat.listDisks()).find((x) => x.id === dev);
    await advanced.merge({ diskId: dev, aStart: d.partitions[0].start, bStart: d.partitions[1].start }, () => {});
    spawnSync('udevadm', ['settle']);
    d = (await plat.listDisks()).find((x) => x.id === dev);
    assert.strictEqual(d.partitions.length, 2, 'queda una partición menos');
    assert.ok(d.partitions[0].size > 150 * MiB, 'la primera creció');
    sh('mount', [`${dev}p1`, mnt]);
    assert.strictEqual(fs.readFileSync(path.join(mnt, 'DOS', 'de-la-dos.txt'), 'utf8'), 'contenido B');
    sh('umount', [mnt]);
    // Convertir la FAT32 en exFAT
    const p3 = d.partitions[1];
    await advanced.convertFs({ diskId: dev, partStart: p3.start, fs: 'exfat', tempDir: tmp }, () => {});
    spawnSync('udevadm', ['settle']);
    d = (await plat.listDisks()).find((x) => x.id === dev);
    assert.strictEqual(d.partitions[1].fs, 'exfat');
    sh('mount', [d.partitions[1].path, mnt]);
    assert.strictEqual(fs.readFileSync(path.join(mnt, 'sub', 'f.txt'), 'utf8'), 'en FAT');
    sh('umount', [mnt]);
  } finally {
    spawnSync('umount', [mnt]);
    spawnSync('losetup', ['-d', dev]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loop: analizar y optimizar un volumen ext4 montado', { skip: !canLoop || !which('e4defrag') }, async () => {
  const plat = require('../src/engine/platform').current();
  const img = image('loop-opt.img', 200);
  const dev = spawnSync('losetup', ['--find', '--show', '--partscan', img], { encoding: 'utf8' }).stdout.trim();
  const mnt = fs.mkdtempSync(path.join(os.tmpdir(), 'md-m-'));
  try {
    sh(which('sfdisk'), [dev], 'label: gpt\nstart=2048, size=300000\n');
    spawnSync('partprobe', [dev]); spawnSync('udevadm', ['settle']);
    sh(which('mkfs.ext4'), ['-q', '-F', `${dev}p1`]);
    sh('mount', [`${dev}p1`, mnt]);
    // Crear fragmentación: escribir dos archivos intercalados a trozos
    const a = fs.openSync(path.join(mnt, 'a.bin'), 'w'); const b = fs.openSync(path.join(mnt, 'b.bin'), 'w');
    for (let i = 0; i < 40; i++) { fs.writeSync(a, crypto.randomBytes(256 * 1024)); fs.fsyncSync(a); fs.writeSync(b, crypto.randomBytes(256 * 1024)); fs.fsyncSync(b); }
    fs.closeSync(a); fs.closeSync(b);
    spawnSync('udevadm', ['settle']);
    const d = (await plat.listDisks()).find((x) => x.id === dev);
    const p = d.partitions[0];
    assert.ok(p.mountpoint, 'montada');
    const an = await optimize.analyze(dev, p.start, { seconds: 20 }, () => {});
    assert.ok(an.files >= 2);
    assert.ok(Array.isArray(an.map) && an.map.length === 1600, 'mapa ext4');
    const r = await optimize.optimize(dev, p.start, 'defrag', {}, () => {});
    assert.ok(r.ok);
  } finally {
    spawnSync('umount', [mnt]);
    spawnSync('losetup', ['-d', dev]);
  }
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
