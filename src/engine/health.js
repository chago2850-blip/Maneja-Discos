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
// Salud de los discos (S.M.A.R.T.):
//  * smartctl (smartmontools) si está instalado: la fuente más completa en los tres sistemas.
//  * Windows sin smartctl: Get-PhysicalDisk + Get-StorageReliabilityCounter y la tabla ATA
//    cruda de WMI (MSStorageDriver_FailurePredictData / Thresholds).
//  * macOS sin smartctl: estado S.M.A.R.T. de diskutil.
const path = require('path');
const { run, powershell } = require('./util');
const platform = require('./platform');

const SYS = process.platform;

// Nombres de atributos ATA más comunes
const ATTR = {
  1: 'Tasa de errores de lectura', 2: 'Rendimiento', 3: 'Tiempo de arranque del motor', 4: 'Arranques y paradas',
  5: 'Sectores reasignados', 7: 'Tasa de errores de búsqueda', 8: 'Rendimiento de búsqueda', 9: 'Horas encendido',
  10: 'Reintentos de arranque', 11: 'Reintentos de calibración', 12: 'Ciclos de encendido', 13: 'Errores de lectura leves',
  170: 'Bloques de reserva disponibles', 171: 'Fallos de programación', 172: 'Fallos de borrado', 173: 'Nivelación de desgaste',
  174: 'Apagados inesperados', 175: 'Fallo de protección contra cortes', 177: 'Contador de desgaste', 179: 'Bloques de reserva usados',
  180: 'Bloques de reserva sin usar', 181: 'Fallos de programación', 182: 'Fallos de borrado', 183: 'Bajadas de velocidad SATA',
  184: 'Errores de extremo a extremo', 187: 'Errores no corregidos', 188: 'Tiempos de espera de comandos', 189: 'Escrituras a gran altura',
  190: 'Temperatura del aire', 191: 'Golpes (sensor G)', 192: 'Retracciones de emergencia', 193: 'Ciclos de carga/descarga',
  194: 'Temperatura', 195: 'Errores corregidos por ECC', 196: 'Eventos de reasignación', 197: 'Sectores pendientes',
  198: 'Sectores no corregibles', 199: 'Errores CRC de la interfaz', 200: 'Errores de escritura', 202: 'Vida útil restante',
  206: 'Altura de vuelo', 220: 'Desplazamiento del disco', 222: 'Horas cargado', 223: 'Reintentos de carga',
  225: 'Ciclos de carga', 226: 'Tiempo de carga', 228: 'Retracciones por apagado', 230: 'Amplitud del cabezal', 231: 'Vida útil del SSD',
  232: 'Reserva disponible', 233: 'Indicador de desgaste', 234: 'Borrados medios', 235: 'Bloques válidos', 240: 'Horas de vuelo del cabezal',
  241: 'Total escrito (LBA)', 242: 'Total leído (LBA)', 249: 'Escrituras NAND (GiB)',
};
// Atributos críticos: cualquier valor bruto > 0 merece atención
const CRITICAL = new Set([5, 10, 184, 187, 188, 196, 197, 198]);

/** Tabla ATA de 512 bytes (WMI / IDENTIFY SMART DATA): 30 entradas de 12 bytes desde el byte 2. */
function parseAtaVendor(data, thresholds) {
  const b = Buffer.from(data || []);
  const t = Buffer.from(thresholds || []);
  const th = new Map();
  for (let i = 0; i < 30 && 2 + i * 12 + 1 < t.length; i++) { const id = t[2 + i * 12]; if (id) th.set(id, t[2 + i * 12 + 1]); }
  const out = [];
  for (let i = 0; i < 30 && 2 + i * 12 + 11 < b.length; i++) {
    const o = 2 + i * 12;
    const id = b[o];
    if (!id) continue;
    const raw = b.readUIntLE(o + 5, 6);
    const value = b[o + 3]; const worst = b[o + 4]; const thresh = th.get(id) ?? null;
    out.push({ id, name: ATTR[id] || `Atributo ${id}`, value, worst, thresh, raw, failing: thresh != null && thresh > 0 && value <= thresh });
  }
  return out;
}

function fromSmartctl(j) {
  const r = { source: 'smartctl', attributes: [] };
  r.model = j.model_name || j.scsi_model_name || '';
  r.serial = j.serial_number || '';
  r.firmware = j.firmware_version || '';
  r.passed = j.smart_status ? j.smart_status.passed : null;
  r.temperature = j.temperature ? j.temperature.current : null;
  r.powerOnHours = j.power_on_time ? j.power_on_time.hours : null;
  r.powerCycles = j.power_cycle_count ?? null;
  if (j.ata_smart_attributes && j.ata_smart_attributes.table) {
    r.attributes = j.ata_smart_attributes.table.map((a) => ({ id: a.id, name: ATTR[a.id] || a.name, value: a.value, worst: a.worst, thresh: a.thresh,
      raw: a.raw ? a.raw.value : null, rawText: a.raw ? a.raw.string : '', failing: !!a.when_failed && a.when_failed !== '' }));
    const by = (id) => r.attributes.find((a) => a.id === id);
    r.reallocated = by(5) ? by(5).raw : null;
    r.pending = by(197) ? by(197).raw : null;
    r.uncorrectable = by(198) ? by(198).raw : (by(187) ? by(187).raw : null);
    const life = by(231) || by(233) || by(202) || by(177);
    if (life && life.value <= 100) r.lifeLeft = life.value;
    const w = by(241);
    if (w && w.raw) r.writtenBytes = w.raw * 512;
  }
  const n = j.nvme_smart_health_information_log;
  if (n) {
    r.nvme = true;
    r.temperature = r.temperature ?? n.temperature;
    r.powerOnHours = r.powerOnHours ?? n.power_on_hours;
    r.powerCycles = r.powerCycles ?? n.power_cycles;
    r.lifeLeft = n.percentage_used != null ? Math.max(0, 100 - n.percentage_used) : null;
    r.spare = n.available_spare;
    r.mediaErrors = n.media_errors;
    r.unsafeShutdowns = n.unsafe_shutdowns;
    r.writtenBytes = n.data_units_written != null ? n.data_units_written * 512000 : null;
    r.criticalWarning = n.critical_warning;
    r.attributes = [
      ['Advertencia crítica', n.critical_warning], ['Temperatura (°C)', n.temperature], ['Reserva disponible (%)', n.available_spare],
      ['Umbral de reserva (%)', n.available_spare_threshold], ['Desgaste usado (%)', n.percentage_used], ['Datos leídos (unidades)', n.data_units_read],
      ['Datos escritos (unidades)', n.data_units_written], ['Ciclos de encendido', n.power_cycles], ['Horas encendido', n.power_on_hours],
      ['Apagados inesperados', n.unsafe_shutdowns], ['Errores de medio', n.media_errors], ['Entradas del registro de errores', n.num_err_log_entries],
    ].filter(([, v]) => v != null).map(([name, raw], i) => ({ id: i + 1, name, value: null, worst: null, thresh: null, raw, failing: false }));
  }
  return r;
}

/** Calcula el estado general y los motivos. */
function assess(r, tempLimit = 55) {
  const reasons = [];
  let status = 'good';
  const warn = (m) => { reasons.push(m); if (status === 'good') status = 'warning'; };
  const bad = (m) => { reasons.push(m); status = 'bad'; };
  if (r.passed === false || r.predictFailure) bad('El propio disco predice un fallo (S.M.A.R.T.). Copia tus datos cuanto antes.');
  if (r.health && /unhealthy/i.test(r.health)) bad('Windows informa que el disco no está en buen estado.');
  else if (r.health && /warning/i.test(r.health)) warn('Windows informa una advertencia sobre el disco.');
  if (r.criticalWarning) bad('El SSD NVMe informa una advertencia crítica.');
  for (const a of r.attributes || []) if (a.failing) bad(`El atributo «${a.name}» ha superado su umbral de fallo.`);
  if (r.reallocated > 0) warn(`${r.reallocated} sectores reasignados: la superficie empieza a deteriorarse.`);
  if (r.pending > 0) warn(`${r.pending} sectores pendientes de reasignar (lecturas inestables).`);
  if (r.uncorrectable > 0) warn(`${r.uncorrectable} errores no corregibles.`);
  if (r.mediaErrors > 0) warn(`${r.mediaErrors} errores de medio en el SSD.`);
  if (r.lifeLeft != null && r.lifeLeft <= 10) warn(`Al SSD le queda ${r.lifeLeft} % de vida útil.`);
  if (r.temperature != null && r.temperature >= tempLimit) warn(`Temperatura alta: ${r.temperature} °C.`);
  if (r.passed == null && !r.health && !(r.attributes || []).length && r.temperature == null) status = 'unknown';
  return { status, reasons };
}

async function hasSmartctl() {
  const r = await run(SYS === 'win32' ? 'smartctl.exe' : 'smartctl', ['--version']);
  return r.code === 0;
}

async function smartctlFor(dev) {
  const r = await run(SYS === 'win32' ? 'smartctl.exe' : 'smartctl', ['-a', '-j', dev]);
  try { return JSON.parse(r.stdout); } catch { return null; }
}

const WIN_PS = `$ErrorActionPreference='SilentlyContinue'
$dd = @(Get-CimInstance Win32_DiskDrive | Select-Object Index,PNPDeviceID)
$pred = @(Get-CimInstance -Namespace root\\wmi -ClassName MSStorageDriver_FailurePredictStatus)
$data = @(Get-CimInstance -Namespace root\\wmi -ClassName MSStorageDriver_FailurePredictData)
$thr = @(Get-CimInstance -Namespace root\\wmi -ClassName MSStorageDriver_FailurePredictThresholds)
$out = foreach ($d in Get-PhysicalDisk) {
  $r = $d | Get-StorageReliabilityCounter
  $n = [int]$d.DeviceId
  $pnp = ($dd | Where-Object Index -eq $n).PNPDeviceID
  $p = $pred | Where-Object { $pnp -and $_.InstanceName -like ($pnp + '*') } | Select-Object -First 1
  $v = $data | Where-Object { $p -and $_.InstanceName -eq $p.InstanceName } | Select-Object -First 1
  $t = $thr | Where-Object { $p -and $_.InstanceName -eq $p.InstanceName } | Select-Object -First 1
  [pscustomobject]@{ n=$n; name=$d.FriendlyName; serial=$d.SerialNumber; media=[string]$d.MediaType; bus=[string]$d.BusType;
    health=[string]$d.HealthStatus; temp=$r.Temperature; tempMax=$r.TemperatureMax; wear=$r.Wear; hours=$r.PowerOnHours;
    rUnc=$r.ReadErrorsUncorrected; wUnc=$r.WriteErrorsUncorrected; starts=$r.StartStopCycleCount;
    predict=$(if ($p) { [bool]$p.PredictFailure } else { $null }); vs=@($v.VendorSpecific); th=@($t.VendorSpecific) }
}
ConvertTo-Json -InputObject @($out) -Depth 4 -Compress`;

async function readWindows(disks) {
  const r = await powershell(WIN_PS);
  let arr = [];
  try { arr = JSON.parse(r.stdout.trim() || '[]'); } catch { arr = []; }
  if (!Array.isArray(arr)) arr = [arr];
  return disks.map((d) => {
    const w = arr.find((x) => x.n === d.number);
    if (!w) return { diskId: d.id, model: d.model, source: 'windows', attributes: [] };
    const attributes = w.vs && w.vs.length ? parseAtaVendor(w.vs, w.th) : [];
    const by = (id) => attributes.find((a) => a.id === id);
    const res = {
      diskId: d.id, model: w.name || d.model, serial: (w.serial || '').trim(), source: 'windows', media: w.media, bus: w.bus, health: w.health,
      temperature: w.temp || (by(194) ? by(194).raw & 0xff : null), tempMax: w.tempMax || null,
      powerOnHours: w.hours ?? (by(9) ? by(9).raw : null), powerCycles: by(12) ? by(12).raw : (w.starts ?? null),
      lifeLeft: w.wear != null && w.wear !== '' ? Math.max(0, 100 - w.wear) : null, predictFailure: w.predict === true,
      reallocated: by(5) ? by(5).raw : null, pending: by(197) ? by(197).raw : null,
      uncorrectable: by(198) ? by(198).raw : (w.rUnc || null), attributes,
    };
    return res;
  });
}

async function readOne(d, useSmartctl) {
  const dev = SYS === 'win32' ? `/dev/pd${d.number}` : SYS === 'darwin' ? `/dev/${path.basename(d.rawPath || d.id).replace(/^r/, '')}` : d.path;
  if (useSmartctl) {
    const j = await smartctlFor(dev);
    if (j && (j.smart_status || j.ata_smart_attributes || j.nvme_smart_health_information_log || j.temperature)) {
      return { diskId: d.id, ...fromSmartctl(j), model: (j.model_name || d.model), media: j.rotation_rate === 0 || j.nvme_smart_health_information_log ? 'SSD' : j.rotation_rate ? 'HDD' : '' };
    }
  }
  if (SYS === 'darwin') {
    const r = await run('diskutil', ['info', d.id]);
    const st = (r.stdout.match(/SMART Status:\s*(.+)/) || [])[1];
    return { diskId: d.id, model: d.model, source: 'diskutil', passed: st ? /Verified/i.test(st) ? true : /Failing/i.test(st) ? false : null : null, smartText: st || 'No disponible', attributes: [] };
  }
  return { diskId: d.id, model: d.model, source: 'none', attributes: [] };
}

async function read({ tempLimit = 55 } = {}, emit = () => {}) {
  const disks = (await platform.current().listDisks()).filter((d) => !/^loop|^ram|^zram/.test(path.basename(d.path || '')));
  emit({ type: 'progress', pct: 20, message: 'Leyendo S.M.A.R.T.…' });
  const sc = await hasSmartctl();
  let out;
  if (SYS === 'win32' && !sc) out = await readWindows(disks);
  else {
    out = [];
    for (let i = 0; i < disks.length; i++) {
      emit({ type: 'progress', pct: 20 + (70 * i) / Math.max(1, disks.length), message: `Leyendo ${disks[i].model}…` });
      out.push(await readOne(disks[i], sc));
    }
  }
  for (const r of out) Object.assign(r, assess(r, tempLimit));
  emit({ type: 'progress', pct: 100, message: 'Lectura terminada' });
  return { disks: out, smartctl: sc, at: Date.now(),
    hint: sc ? null : SYS === 'linux' ? 'Instala smartmontools (por ejemplo «sudo apt install smartmontools») para ver todos los atributos S.M.A.R.T.'
      : SYS === 'darwin' ? 'Instala smartmontools (por ejemplo con Homebrew: «brew install smartmontools») para ver temperatura y atributos.'
        : 'Para los SSD NVMe y discos USB, instalar smartmontools añade más datos.' };
}

module.exports = { read, assess, parseAtaVendor, fromSmartctl, ATTR, CRITICAL };
