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
// Vistas y diálogos añadidos en la versión 1.3:
//  Optimizar (desfragmentación), Salud S.M.A.R.T., Espacio (limpieza, explorador, duplicados),
//  dividir / combinar / mover / repartir / alinear particiones, convertir el sistema de archivos,
//  recuperar particiones perdidas, compatibilidad con Windows 11 y reparación del arranque.
// Usa las utilidades globales de app.js (h, icon, state, modal, toast, startJob…).

const fx = {
  analyses: {}, // clave de volumen → último análisis
  before: {}, // clave de volumen → análisis anterior a la última optimización
  method: 'smart',
  priority: 'low',
  auto: null,
  health: null,
  healthAdvanced: false,
  spaceTab: 'junk',
  junk: null,
  junkSel: new Set(),
  explore: null,
  dupes: null,
  dupSel: new Set(),
  dupRoots: [],
  dupMin: 1024 * 1024,
};
const volKey = (t) => (t ? `${t.diskId}@${Math.round(t.partStart / MiB)}` : '');
const pct1 = (n) => `${(n || 0).toFixed(1)} %`;
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sin almacenamiento */ } },
};
const isWin = () => state.info.platform === 'win32';
const isMac = () => state.info.platform === 'darwin';
const statTile = (label, value, hint, cls = '') => h('div', { class: `card stat ${cls}` }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), hint ? h('div', { class: 'hint' }, hint) : null);
const errorModal = (title, ev) => modal({ title, body: h('div', { class: 'notice danger' }, ev.error || 'Error desconocido'), buttons: [{ label: 'Cerrar' }] });

function findPart(t) {
  const d = state.disks.find((x) => x.id === t?.diskId);
  const p = d && d.partitions.find((x) => Math.abs(x.start - t.partStart) < MiB);
  return { d, p };
}

// ============================================================ OPTIMIZAR (PerfectDisk)
const METHODS = [
  ['smart', 'Inteligente', 'Elige según el disco: en HDD desfragmenta y consolida el espacio libre; en SSD aplica TRIM sin desgastarlo.'],
  ['defrag', 'Solo desfragmentar', 'Une los archivos fragmentados sin reorganizar el espacio libre. Es la pasada más rápida.'],
  ['consolidate', 'Consolidar espacio libre', 'Junta el espacio libre en un bloque grande para que los archivos nuevos se escriban de forma contigua.'],
  ['ssd', 'Optimizar SSD', 'Aplica TRIM al espacio libre: mantiene el rendimiento del SSD sin escrituras innecesarias.'],
  ['boot', 'Archivos de arranque', 'Coloca de forma óptima los archivos que Windows carga al arrancar (solo en el volumen del sistema).'],
];

async function viewOptimize(actions) {
  if (!state.disks.length) await loadDisks();
  if (fx.auto == null) {
    fx.auto = { loading: true };
    startJob({ type: 'optimize-auto-get' }, { title: 'Optimización automática', elevated: false, kind: 'check', quiet: true }, (ev) => { fx.auto = ev.ok ? ev.result : { supported: false }; if (state.view === 'optimize') refreshView(); });
  }
  const vols = [];
  for (const d of state.disks) for (const p of d.partitions) if (p.fs && !['swap'].includes(p.fs) && (p.letter || p.mountpoint)) vols.push({ d, p });
  if (!state.optSel && vols.length) state.optSel = { diskId: vols[0].d.id, partStart: vols[0].p.start };
  const t = state.optSel;
  const { d, p } = findPart(t);
  const a = fx.analyses[volKey(t)];
  const prev = fx.before[volKey(t)];
  actions.append(h('button', { class: 'btn', onClick: () => loadDisks(true).then(refreshView) }, icon('refresh'), 'Actualizar'));

  const volCards = vols.length ? h('div', { class: 'choice-grid' }, vols.map(({ d: dd, p: pp }) => {
    const an = fx.analyses[volKey({ diskId: dd.id, partStart: pp.start })];
    const on = t && t.diskId === dd.id && Math.abs(t.partStart - pp.start) < MiB;
    return choice(on, `${pp.letter ? `${pp.letter}: ` : ''}${pp.label || pp.id}`, `${fsName(pp.fs)} · ${fmtBytes(pp.size)}${dd.ssd ? ' · SSD' : ''}`,
      () => { state.optSel = { diskId: dd.id, partStart: pp.start }; refreshView(); },
      an ? h('div', { class: 'd', style: { marginTop: '4px' } }, an.unsupported ? 'No requiere optimización' : `Fragmentación ${pct1(an.fragmentedPct)}`) : null);
  })) : h('div', { class: 'empty' }, 'No hay volúmenes montados. En Windows asigna una letra de unidad; en Linux monta la partición.');

  const isSystem = p && p.flags && p.flags.system;
  const methods = METHODS.filter(([k]) => (k !== 'boot' || (isWin() && isSystem)) && (state.info.platform !== 'darwin'));
  if (!methods.find((m) => m[0] === fx.method)) fx.method = 'smart';
  const methodCard = h('div', { class: 'card' },
    h('h2', {}, icon('zap'), ' Método de optimización'),
    h('div', { class: 'choice-grid' }, methods.map(([k, n, desc]) => choice(fx.method === k, n, desc, () => { fx.method = k; refreshView(); }))),
    h('div', { class: 'row', style: { marginTop: '14px', flexWrap: 'wrap' } },
      h('label', { class: 'row', title: 'Con prioridad baja la optimización cede el disco y el procesador a tus programas (como el «throttling» de PerfectDisk).' },
        'Prioridad: ', select(fx.priority, [['low', 'Baja (en segundo plano)'], ['normal', 'Normal (más rápida)']], (v) => { fx.priority = v; })),
      h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn', disabled: !p, onClick: () => runAnalyze(t) }, icon('search'), 'Analizar'),
      h('button', { class: 'btn primary', disabled: !p || isMac(), onClick: () => runOptimize(t) }, icon('zap'), 'Optimizar')));

  const results = a ? analysisView(a, prev, t) : h('div', { class: 'card' }, h('div', { class: 'empty' }, icon('search'), h('div', {}, p ? 'Pulsa «Analizar» para ver la fragmentación y el mapa del volumen.' : 'Elige un volumen.')));
  const auto = fx.auto;
  const autoCard = h('div', { class: 'card' },
    h('h2', {}, icon('clock'), ' Optimización automática en reposo'),
    h('p', { class: 'muted' }, auto && auto.detail ? auto.detail : 'Comprobando…'),
    auto && auto.supported ? h('div', { class: 'row' },
      h('span', { class: `pill ${auto.enabled ? 'ok' : 'warn'}` }, auto.enabled ? 'Activada' : 'Desactivada'),
      h('button', { class: 'btn small', onClick: () => startJob({ type: 'optimize-auto-set', enabled: !auto.enabled }, { title: auto.enabled ? 'Desactivar la optimización automática' : 'Activar la optimización automática', elevated: true, kind: 'check' },
        (ev) => { if (ev.ok) { fx.auto = ev.result; refreshView(); } else errorModal('No se pudo cambiar', ev); }) }, auto.enabled ? 'Desactivar' : 'Activar'))
      : auto && !auto.loading ? h('span', { class: 'pill' }, isMac() ? 'Gestionada por macOS' : 'No disponible') : null);
  return h('div', { class: 'stack' }, h('div', { class: 'card' }, h('h2', {}, icon('disk'), ' Volúmenes'), volCards), methodCard, results, autoCard);
}

function runAnalyze(t) {
  const { p } = findPart(t);
  startJob({ type: 'optimize-analyze', diskId: t.diskId, partStart: t.partStart, seconds: 120 }, { title: `Analizar ${p.letter ? p.letter + ':' : p.label || p.id}`, elevated: true, kind: 'check' }, (ev) => {
    if (!ev.ok) return errorModal('No se pudo analizar', ev);
    fx.analyses[volKey(t)] = ev.result;
    if (state.view === 'optimize') refreshView();
  });
}

function runOptimize(t) {
  const { p } = findPart(t);
  const before = fx.analyses[volKey(t)];
  const name = METHODS.find((m) => m[0] === fx.method)[1];
  startJob({ type: 'optimize-run', diskId: t.diskId, partStart: t.partStart, method: fx.method, priority: fx.priority }, { title: `${name}: ${p.letter ? p.letter + ':' : p.label || p.id}`, elevated: true, kind: 'check' }, (ev) => {
    if (!ev.ok) return errorModal('No se pudo optimizar', ev);
    toast(`✓ ${ev.result.done.join(' · ')}`, 'ok');
    if (before && !before.unsupported) { fx.before[volKey(t)] = before; runAnalyze(t); }
  });
}

function drawMap(canvas, map) {
  const cols = 80; const rows = Math.ceil(map.length / cols);
  const cs = getComputedStyle(document.documentElement);
  const cell = Math.floor((canvas.parentElement.clientWidth || 800) / cols) || 10;
  canvas.width = cols * cell; canvas.height = rows * cell;
  const g = canvas.getContext('2d');
  const free = cs.getPropertyValue('--line').trim() || '#ddd';
  for (let i = 0; i < map.length; i++) {
    const u = map[i];
    const x = (i % cols) * cell; const y = Math.floor(i / cols) * cell;
    g.fillStyle = u <= 2 ? free : u >= 98 ? '#1d6ce3' : `hsl(${212 - u * 0.4}, 80%, ${78 - u * 0.36}%)`;
    g.fillRect(x + 1, y + 1, cell - 2, cell - 2);
  }
}

function analysisView(a, prev, t) {
  if (a.unsupported) return h('div', { class: 'card' }, h('div', { class: 'notice info' }, a.message));
  const rec = { ssd: 'Es un SSD: usa «Optimizar SSD» (TRIM). Desfragmentar un SSD solo lo desgasta.', smart: 'Se recomienda optimizar: hay fragmentación o el espacio libre está muy disperso.', none: 'El volumen está en buen estado: no hace falta optimizar ahora.' }[a.recommend];
  const delta = (k, fmt, better = 'down') => {
    if (!prev || prev[k] == null || a[k] == null) return null;
    const dv = a[k] - prev[k];
    if (Math.abs(dv) < 1e-9) return null;
    const good = better === 'down' ? dv < 0 : dv > 0;
    return h('span', { class: `pill ${good ? 'ok' : 'warn'}`, style: { marginLeft: '6px' } }, `${dv > 0 ? '+' : ''}${fmt(dv)}`);
  };
  const canvas = h('canvas', { class: 'fragmap' });
  const node = h('div', { class: 'stack' },
    h('div', { class: `notice ${a.recommend === 'none' ? 'info' : ''}` }, h('b', {}, a.media === 'ssd' ? 'SSD · ' : a.media === 'hdd' ? 'Disco duro (HDD) · ' : ''), rec),
    h('div', { class: 'grid cols-4' },
      statTile('Fragmentación', h('span', {}, pct1(a.fragmentedPct), delta('fragmentedPct', (v) => pct1(v))), 'del espacio usado por archivos'),
      statTile('Archivos fragmentados', h('span', {}, (a.fragmentedFiles || 0).toLocaleString('es'), delta('fragmentedFiles', (v) => Math.round(v).toLocaleString('es'))), `de ${(a.files || 0).toLocaleString('es')} analizados${a.partial ? ' (muestra)' : ''}`),
      statTile('Huecos de espacio libre', h('span', {}, a.freeExtents != null ? a.freeExtents.toLocaleString('es') : '—', delta('freeExtents', (v) => Math.round(v).toLocaleString('es'))), `${fmtBytes(a.freeBytes || 0)} libres`),
      statTile('Mayor hueco libre', h('span', {}, a.largestFree != null ? fmtBytes(a.largestFree) : '—', delta('largestFree', (v) => fmtBytes(Math.abs(v)), 'up')), a.largestFree && a.freeBytes ? `${Math.round((100 * a.largestFree) / a.freeBytes)} % del espacio libre` : '')),
    a.map ? h('div', { class: 'card' }, h('h2', {}, icon('layers'), ' Mapa del volumen'), h('div', { class: 'fragmap-wrap' }, canvas),
      h('div', { class: 'legend' }, h('span', {}, h('i', { style: { background: 'var(--line)' } }), 'Libre'), h('span', {}, h('i', { style: { background: 'hsl(190, 80%, 70%)' } }), 'Parcialmente usado'), h('span', {}, h('i', { style: { background: '#1d6ce3' } }), 'Lleno'),
        h('span', { class: 'faint' }, `Cada casilla ≈ ${fmtBytes((a.totalBytes || 0) / a.map.length)}`)))
      : h('div', { class: 'card' }, h('div', { class: 'muted' }, 'El mapa del volumen está disponible en Windows (NTFS/FAT/exFAT/ReFS) y en Linux para ext2/3/4.')),
    a.worst && a.worst.length ? h('div', { class: 'card' }, h('h2', {}, icon('file'), ' Archivos más fragmentados'),
      h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Archivo'), h('th', { style: { textAlign: 'right' } }, 'Fragmentos'))),
        h('tbody', {}, a.worst.slice(0, 15).map((w) => h('tr', {}, h('td', { class: 'mono', style: { wordBreak: 'break-all' } }, w.path), h('td', { style: { textAlign: 'right' } }, w.fragments.toLocaleString('es'))))))) : null,
    h('div', { class: 'row' }, h('span', { class: 'faint' }, `Analizado ${new Date(a.at).toLocaleString('es')}`), h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn small', onClick: () => exportReport(a, t) }, icon('file'), 'Exportar informe')));
  if (a.map) requestAnimationFrame(() => drawMap(canvas, a.map));
  return node;
}

async function exportReport(a, t) {
  const { d, p } = findPart(t);
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const rows = [['Volumen', `${p.letter ? p.letter + ': ' : ''}${p.label || p.id}`], ['Disco', d.model], ['Sistema de archivos', fsName(p.fs)], ['Tipo de disco', a.media.toUpperCase()],
    ['Tamaño', fmtBytes(a.totalBytes || p.size)], ['Espacio libre', fmtBytes(a.freeBytes || 0)], ['Fragmentación', pct1(a.fragmentedPct)],
    ['Archivos analizados', (a.files || 0).toLocaleString('es')], ['Archivos fragmentados', (a.fragmentedFiles || 0).toLocaleString('es')], ['Fragmentos totales', (a.fragments || 0).toLocaleString('es')],
    ['Huecos de espacio libre', a.freeExtents != null ? a.freeExtents.toLocaleString('es') : '—'], ['Mayor hueco libre', a.largestFree != null ? fmtBytes(a.largestFree) : '—'], ['Fecha', new Date(a.at).toLocaleString('es')]];
  const html = `<!doctype html><meta charset="utf-8"><title>Informe de optimización</title><style>body{font:14px system-ui;margin:32px;color:#222}table{border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:6px 12px;text-align:left}h1{font-size:22px}</style>
<h1>Informe de optimización — Maneja Discos</h1><table>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
<h2>Archivos más fragmentados</h2><table><tr><th>Archivo</th><th>Fragmentos</th></tr>${(a.worst || []).map((w) => `<tr><td>${esc(w.path)}</td><td>${w.fragments}</td></tr>`).join('')}</table>`;
  const f = await md.file.saveText(`Informe-optimizacion-${(p.letter || p.label || 'volumen').replace(/[^\w-]+/g, '')}.html`, html);
  if (f) toast('Informe guardado', 'ok');
}

// ============================================================ SALUD S.M.A.R.T.
const STATUS = { good: ['Bueno', 'ok'], warning: ['Precaución', 'warn'], bad: ['Malo', 'danger'], unknown: ['Sin datos', ''] };

function readHealth(manual = true) {
  const limit = ls.get('md.tempLimit', 55);
  startJob({ type: 'health-read', tempLimit: limit }, { title: 'Leer la salud de los discos', elevated: true, kind: 'check', quiet: !manual }, (ev) => {
    if (!ev.ok) { if (manual) errorModal('No se pudo leer S.M.A.R.T.', ev); return; }
    const prevMap = ls.get('md.healthStatus', {});
    const hist = ls.get('md.tempHistory', {});
    for (const r of ev.result.disks) {
      const key = r.serial || r.model;
      if (r.temperature != null) { hist[key] = [...(hist[key] || []), [Date.now(), r.temperature]].slice(-60); }
      const before = prevMap[key];
      if (before && before !== r.status && (r.status === 'warning' || r.status === 'bad')) {
        const msg = `${r.model}: estado ${STATUS[r.status][0].toLowerCase()}. ${r.reasons[0] || ''}`;
        toast(msg, 'error');
        try { new Notification('Maneja Discos — alerta de salud', { body: msg }); } catch { /* sin notificaciones */ }
      }
      prevMap[key] = r.status;
    }
    ls.set('md.healthStatus', prevMap);
    ls.set('md.tempHistory', hist);
    fx.health = ev.result;
    if (state.view === 'health') refreshView();
  });
}

function sparkline(points) {
  if (!points || points.length < 2) return null;
  const w = 160; const hh = 36;
  const ts = points.map((p) => p[1]);
  const lo = Math.min(...ts) - 2; const hi = Math.max(...ts) + 2;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${((i / (points.length - 1)) * w).toFixed(1)},${(hh - ((p[1] - lo) / (hi - lo)) * hh).toFixed(1)}`).join(' ');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${hh}`); svg.setAttribute('width', w); svg.setAttribute('height', hh); svg.setAttribute('class', 'spark');
  svg.innerHTML = `<path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  return svg;
}

async function viewHealth(actions) {
  if (!state.disks.length) await loadDisks();
  actions.append(h('button', { class: 'btn primary', onClick: () => readHealth(true) }, icon('refresh'), 'Leer S.M.A.R.T.'));
  if (!fx.health && state.info.admin && !fx.healthAuto) { fx.healthAuto = true; readHealth(false); }
  const limit = ls.get('md.tempLimit', 55);
  const hist = ls.get('md.tempHistory', {});
  const settings = h('div', { class: 'card' },
    h('div', { class: 'row', style: { flexWrap: 'wrap' } },
      h('label', { class: 'row' }, icon('thermo'), 'Avisar si la temperatura llega a ',
        h('input', { type: 'number', min: 35, max: 80, value: limit, style: { width: '70px' }, onChange: (e) => { ls.set('md.tempLimit', Number(e.target.value) || 55); } }), ' °C'),
      h('span', { style: { flex: 1 } }),
      h('label', { class: 'check', style: { margin: 0 } }, h('input', { type: 'checkbox', checked: fx.healthAdvanced, onChange: (e) => { fx.healthAdvanced = e.target.checked; refreshView(); } }), 'Modo avanzado (todos los atributos)')));
  if (!fx.health) {
    return h('div', { class: 'stack' }, settings, h('div', { class: 'card' }, h('div', { class: 'empty' }, icon('heart'),
      h('div', {}, 'Pulsa «Leer S.M.A.R.T.» para ver el estado, la temperatura y el desgaste de tus discos.'),
      h('div', { class: 'faint' }, 'La lectura necesita permisos de administrador.'))));
  }
  const H = fx.health;
  const cards = H.disks.map((r) => {
    const [stTxt, stCls] = STATUS[r.status] || STATUS.unknown;
    const key = r.serial || r.model;
    const life = r.lifeLeft;
    const kv = (k, v) => (v == null || v === '' ? null : [h('dt', {}, k), h('dd', {}, v)]);
    return h('div', { class: `card health ${state.healthFocus === r.diskId ? 'flash' : ''}` },
      h('div', { class: 'row', style: { alignItems: 'flex-start' } },
        h('div', { class: `health-badge ${stCls}` }, icon(r.status === 'good' ? 'check' : 'heart'), h('b', {}, stTxt)),
        h('div', { class: 'grow' }, h('h2', { style: { margin: 0 } }, r.model || r.diskId), h('div', { class: 'muted' }, [r.media, r.bus, r.serial ? `S/N ${r.serial}` : '', r.source === 'smartctl' ? 'smartctl' : r.source === 'windows' ? 'Windows' : r.source].filter(Boolean).join(' · '))),
        r.temperature != null ? h('div', { class: 'temp', title: 'Historial de temperatura' }, h('div', { class: `t ${r.temperature >= limit ? 'hot' : ''}` }, `${r.temperature} °C`), sparkline(hist[key])) : null),
      life != null ? h('div', { style: { margin: '12px 0' } }, h('div', { class: 'row space small' }, h('span', {}, 'Vida útil restante del SSD'), h('b', {}, `${life} %`)),
        h('div', { class: `progress static ${life <= 10 ? 'bad' : life <= 30 ? 'mid' : ''}` }, h('div', { style: { width: `${life}%` } }))) : null,
      h('dl', { class: 'kv' },
        kv('Horas encendido', r.powerOnHours != null ? `${r.powerOnHours.toLocaleString('es')} h (${(r.powerOnHours / 24 / 365).toFixed(1)} años)` : null),
        kv('Ciclos de encendido', r.powerCycles != null ? r.powerCycles.toLocaleString('es') : null),
        kv('Sectores reasignados', r.reallocated != null ? String(r.reallocated) : null),
        kv('Sectores pendientes', r.pending != null ? String(r.pending) : null),
        kv('Errores no corregibles', r.uncorrectable != null ? String(r.uncorrectable) : null),
        kv('Errores de medio', r.mediaErrors != null ? String(r.mediaErrors) : null),
        kv('Datos escritos', r.writtenBytes ? fmtBytes(r.writtenBytes) : null),
        kv('Temperatura máxima', r.tempMax ? `${r.tempMax} °C` : null),
        kv('Estado S.M.A.R.T.', r.passed === true ? 'Correcto' : r.passed === false ? 'FALLA' : r.smartText || null)),
      r.reasons && r.reasons.length ? h('ul', { class: 'reasons' }, r.reasons.map((x) => h('li', {}, x))) : r.status === 'good' ? h('div', { class: 'notice info' }, 'Sin problemas detectados.') : null,
      fx.healthAdvanced && r.attributes && r.attributes.length ? h('table', { class: 'table', style: { marginTop: '12px' } },
        h('thead', {}, h('tr', {}, ['ID', 'Atributo', 'Valor', 'Peor', 'Umbral', 'Bruto'].map((c) => h('th', {}, c)))),
        h('tbody', {}, r.attributes.map((x) => h('tr', { class: x.failing ? 'fail' : '' }, h('td', {}, x.id), h('td', {}, x.name), h('td', {}, x.value ?? '—'), h('td', {}, x.worst ?? '—'), h('td', {}, x.thresh ?? '—'), h('td', { class: 'mono' }, x.rawText || (x.raw ?? '—')))))) : null);
  });
  return h('div', { class: 'stack' }, settings, H.hint ? h('div', { class: 'notice info' }, H.hint) : null, ...cards,
    h('div', { class: 'faint' }, `Leído ${new Date(H.at).toLocaleString('es')}. ${state.info.admin ? 'Se vuelve a leer al abrir esta sección.' : ''}`));
}

// ============================================================ ESPACIO
async function viewSpace() {
  const tabs = h('div', { class: 'tabs' }, [['junk', 'Limpieza'], ['explore', 'Qué ocupa más'], ['dupes', 'Duplicados']].map(([k, n]) => h('button', { class: fx.spaceTab === k ? 'on' : '', onClick: () => { fx.spaceTab = k; refreshView(); } }, n)));
  const body = fx.spaceTab === 'junk' ? junkView() : fx.spaceTab === 'explore' ? exploreView() : dupesView();
  return h('div', {}, tabs, body);
}

function junkView() {
  const scan = () => startJob({ type: 'junk-scan' }, { title: 'Buscar archivos basura', elevated: false, kind: 'check' }, (ev) => {
    if (!ev.ok) return errorModal('No se pudo buscar', ev);
    fx.junk = ev.result.categories;
    fx.junkSel = new Set(fx.junk.filter((c) => c.size > 0 && c.id !== 'browsers').map((c) => c.id));
    refreshView();
  });
  if (!fx.junk) return h('div', { class: 'card' }, h('div', { class: 'empty' }, icon('broom'), h('div', {}, 'Busca archivos temporales, cachés, miniaturas, informes de errores y la papelera.'),
    h('button', { class: 'btn primary', style: { marginTop: '12px' }, onClick: scan }, icon('search'), 'Buscar archivos basura')));
  const total = fx.junk.filter((c) => fx.junkSel.has(c.id)).reduce((a, c) => a + c.size, 0);
  return h('div', { class: 'stack' },
    h('div', { class: 'card' }, h('h2', {}, icon('broom'), ` Se pueden liberar ${fmtBytes(fx.junk.reduce((a, c) => a + c.size, 0))}`),
      fx.junk.map((c) => h('label', { class: 'check junk' },
        h('input', { type: 'checkbox', checked: fx.junkSel.has(c.id), disabled: !c.size, onChange: (e) => { if (e.target.checked) fx.junkSel.add(c.id); else fx.junkSel.delete(c.id); refreshView(); } }),
        h('div', { class: 'grow' }, h('b', {}, c.name), h('small', {}, c.desc)),
        h('span', { class: 'size' }, c.size ? `${fmtBytes(c.size)} · ${c.files.toLocaleString('es')} archivos` : 'Vacío')))),
    h('div', { class: 'row' }, h('button', { class: 'btn', onClick: scan }, icon('refresh'), 'Volver a buscar'), h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn primary', disabled: !total, onClick: () => startJob({ type: 'junk-clean', ids: [...fx.junkSel] }, { title: 'Limpiar archivos basura', elevated: false, kind: 'check' }, (ev) => {
        if (!ev.ok) return errorModal('No se pudo limpiar', ev);
        toast(`✓ Liberados ${fmtBytes(ev.result.freed)} (${ev.result.removed.toLocaleString('es')} archivos${ev.result.failed ? `; ${ev.result.failed} en uso se dejaron` : ''})`, 'ok');
        fx.junk = null; refreshView();
      }) }, icon('broom'), `Limpiar ${total ? fmtBytes(total) : ''}`)));
}

function exploreRun(root) {
  startJob({ type: 'space-explore', root }, { title: `Analizar ${root}`, elevated: false, kind: 'check' }, (ev) => {
    if (!ev.ok) return errorModal('No se pudo analizar la carpeta', ev);
    fx.explore = ev.result; refreshView();
  });
}

function exploreView() {
  const vols = [];
  for (const d of state.disks) for (const p of d.partitions) { const r = p.letter ? `${p.letter}:\\` : p.mountpoint; if (r) vols.push([r, `${p.letter ? p.letter + ': ' : ''}${p.label || p.id}`]); }
  const pick = h('div', { class: 'row', style: { flexWrap: 'wrap' } },
    ...vols.slice(0, 8).map(([r, n]) => h('button', { class: 'btn small', onClick: () => exploreRun(r) }, icon('disk'), n)),
    h('button', { class: 'btn small', onClick: async () => { const dir = await md.dialog.openDir(); if (dir) exploreRun(dir); } }, icon('folder'), 'Elegir carpeta…'));
  const E = fx.explore;
  if (!E) return h('div', { class: 'stack' }, h('div', { class: 'card' }, h('h2', {}, icon('pie'), ' ¿Qué ocupa más?'), h('p', { class: 'muted' }, 'Elige un volumen o una carpeta para ver qué carpetas y archivos ocupan más espacio.'), pick));
  const max = E.children[0] ? E.children[0].size : 1;
  const parent = E.root.replace(/[\\/][^\\/]+[\\/]?$/, '') || E.root;
  return h('div', { class: 'stack' },
    h('div', { class: 'card' }, pick),
    h('div', { class: 'card' }, h('h2', {}, icon('folder'), ` ${E.root}`, h('span', { class: 'muted', style: { fontWeight: 500, marginLeft: '8px' } }, `${fmtBytes(E.total)} · ${E.files.toLocaleString('es')} archivos`)),
      parent !== E.root ? h('button', { class: 'btn small ghost', onClick: () => exploreRun(parent) }, '↑ Subir un nivel') : null,
      h('div', { class: 'bars' }, E.children.slice(0, 40).map((c) => h('div', { class: `barrow ${c.dir ? 'dir' : ''}`, onClick: () => { if (c.dir) exploreRun(c.path); } },
        h('span', { class: 'n' }, c.dir ? icon('folder') : icon('file'), c.name), h('span', { class: 'b' }, h('i', { style: { width: `${Math.max(1, (100 * c.size) / max)}%` } })),
        h('span', { class: 's' }, fmtBytes(c.size)), h('span', { class: 'p faint' }, `${E.total ? ((100 * c.size) / E.total).toFixed(1) : 0} %`))))),
    h('div', { class: 'card' }, h('h2', {}, icon('file'), ' Archivos más grandes'),
      h('table', { class: 'table' }, h('tbody', {}, E.largest.slice(0, 30).map((f) => h('tr', {},
        h('td', { class: 'mono', style: { wordBreak: 'break-all' } }, f.path), h('td', { style: { textAlign: 'right', whiteSpace: 'nowrap' } }, fmtBytes(f.size)),
        h('td', { style: { whiteSpace: 'nowrap' } }, h('button', { class: 'btn small ghost', onClick: () => md.shell.show(f.path) }, 'Mostrar'),
          h('button', { class: 'btn small ghost', onClick: async () => { if (await md.shell.trash(f.path)) { toast('Enviado a la papelera', 'ok'); E.largest = E.largest.filter((x) => x !== f); refreshView(); } } }, 'A la papelera'))))))));
}

function dupesView() {
  const roots = fx.dupRoots;
  const setup = h('div', { class: 'card' }, h('h2', {}, icon('dup'), ' Buscar archivos duplicados'),
    h('p', { class: 'muted' }, 'Compara el contenido real de los archivos (huella SHA-256), no solo el nombre. Los duplicados se envían a la papelera, así que puedes recuperarlos.'),
    h('div', { class: 'paths' }, roots.length ? roots.map((r) => h('div', {}, h('span', {}, r), h('button', { class: 'btn small ghost', onClick: () => { fx.dupRoots = roots.filter((x) => x !== r); refreshView(); } }, icon('x')))) : h('div', { class: 'faint' }, 'Ninguna carpeta elegida')),
    h('div', { class: 'row', style: { marginTop: '10px', flexWrap: 'wrap' } },
      h('button', { class: 'btn small', onClick: async () => { const d = await md.dialog.openDir(); if (d && !roots.includes(d)) { fx.dupRoots = [...roots, d]; refreshView(); } } }, icon('plus'), 'Añadir carpeta'),
      h('label', { class: 'row' }, 'Tamaño mínimo ', select(fx.dupMin, [[64 * 1024, '64 KB'], [1024 * 1024, '1 MB'], [10 * 1024 * 1024, '10 MB'], [100 * 1024 * 1024, '100 MB']], (v) => { fx.dupMin = Number(v); })),
      h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn primary', disabled: !roots.length, onClick: () => startJob({ type: 'duplicates', roots, minSize: fx.dupMin }, { title: 'Buscar duplicados', elevated: false, kind: 'check' }, (ev) => {
        if (!ev.ok) return errorModal('No se pudo buscar', ev);
        fx.dupes = ev.result;
        fx.dupSel = new Set();
        for (const g of fx.dupes.groups) g.files.slice(1).forEach((f) => fx.dupSel.add(f.path)); // conserva el más antiguo
        refreshView();
      }) }, icon('search'), 'Buscar')));
  const D = fx.dupes;
  if (!D) return setup;
  const selBytes = D.groups.reduce((a, g) => a + g.files.filter((f) => fx.dupSel.has(f.path)).length * g.size, 0);
  return h('div', { class: 'stack' }, setup,
    h('div', { class: 'card' }, h('h2', {}, icon('dup'), ` ${D.groups.length} grupos · ${fmtBytes(D.wasted)} desperdiciados`),
      D.groups.length ? h('div', { class: 'dupes' }, D.groups.slice(0, 300).map((g) => h('div', { class: 'dupgroup' },
        h('div', { class: 'faint small' }, `${g.files.length} copias de ${fmtBytes(g.size)}`),
        g.files.map((f, i) => h('label', { class: 'check', style: { margin: '2px 0' } },
          h('input', { type: 'checkbox', checked: fx.dupSel.has(f.path), onChange: (e) => { if (e.target.checked) fx.dupSel.add(f.path); else fx.dupSel.delete(f.path); } }),
          h('span', { class: 'mono', style: { wordBreak: 'break-all' } }, f.path), i === 0 ? h('span', { class: 'pill ok', style: { marginLeft: '6px' } }, 'más antiguo') : null))))) : h('div', { class: 'empty' }, 'No se encontraron archivos duplicados.')),
    D.groups.length ? h('div', { class: 'row' }, h('span', { class: 'muted' }, `Marcados: ${fx.dupSel.size} archivos (${fmtBytes(selBytes)})`), h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn danger', disabled: !fx.dupSel.size, onClick: async () => {
        if (!g_allKeepOne(D)) { toast('Cada grupo debe conservar al menos un archivo.', 'error'); return; }
        let ok = 0;
        for (const p of fx.dupSel) if (await md.shell.trash(p)) ok++;
        toast(`✓ ${ok} archivos enviados a la papelera`, 'ok');
        for (const g of D.groups) g.files = g.files.filter((f) => !fx.dupSel.has(f.path));
        D.groups = D.groups.filter((g) => g.files.length > 1);
        fx.dupSel = new Set(); refreshView();
      } }, icon('trash'), 'Enviar marcados a la papelera')) : null);
}
function g_allKeepOne(D) { return D.groups.every((g) => g.files.some((f) => !fx.dupSel.has(f.path))); }

// ============================================================ PARTICIONES AVANZADAS (4DDiG)
function advancedPartActions(act, d, realDisk, p, { sys, pend }) {
  const parts = [...d.partitions].sort((a, b) => a.start - b.start);
  const i = parts.findIndex((x) => Math.abs(x.start - p.start) < MiB);
  const next = parts[i + 1];
  const contiguousNext = next && !d.free.some((f) => f.start >= p.start + p.size - MiB && f.start + f.size <= next.start + MiB && f.size > 64 * MiB);
  const misaligned = p.start % MiB !== 0;
  const freeBefore = d.free.find((f) => Math.abs(f.start + f.size - p.start) < MiB);
  const freeAfter = d.free.find((f) => Math.abs(f.start - (p.start + p.size)) < MiB);
  const tableOk = ['gpt', 'mbr'].includes(d.partitionStyle) && !(p.flags && p.flags.logical);
  return [
    h('div', { class: 'section-label' }, 'Avanzado'),
    act('split', 'Dividir en dos…', () => opSplit(d, p), { disabled: sys || pend || !p.fs || p.used == null, title: 'Reduce esta partición y crea otra nueva con el espacio liberado' }),
    act('merge', 'Combinar con la siguiente…', () => opMerge(realDisk || d, p, next), { disabled: sys || pend || !next || !contiguousNext || (next.flags && next.flags.system), title: next ? `Copia «${next.label || next.id}» en una carpeta de esta partición, la elimina y amplía esta` : 'No hay partición a la derecha' }),
    act('move', 'Mover / repartir espacio…', () => opMove(d, p, { freeBefore, freeAfter, prev: parts[i - 1], next }), { disabled: sys || pend || d.isSystem || !tableOk, title: d.isSystem ? 'No disponible en el disco del sistema en uso' : 'Mueve la partición dentro del espacio libre contiguo o pasa espacio a la partición vecina' }),
    misaligned ? act('align', 'Corregir alineación 4K', () => opAlign(d, p, freeBefore, freeAfter), { disabled: sys || pend || d.isSystem || !tableOk || !(freeAfter || freeBefore), title: 'La partición no empieza en un múltiplo de 1 MiB: en SSD y discos 4K reduce el rendimiento' }) : null,
    act('convertfs', 'Convertir sistema de archivos…', () => opConvertFs(d, p), { disabled: sys || pend || !['ntfs', 'fat32', 'fat16', 'exfat'].includes(p.fs), title: 'NTFS ↔ FAT32 ↔ exFAT sin perder datos' }),
  ].filter(Boolean);
}

function opSplit(d, p) {
  const minA = Math.ceil(((p.used || 0) + 256 * MiB) / MiB);
  const maxA = Math.floor((p.size - 64 * MiB) / MiB);
  if (maxA <= minA) return toast('No hay espacio libre suficiente dentro de la partición para dividirla.', 'error');
  let a = Math.max(minA, Math.floor(p.size / 2 / MiB));
  const data = { fs: state.info.fileSystems[0], label: '' };
  const out = h('div', { class: 'row space' });
  const show = () => out.replaceChildren(h('span', {}, `${p.label || p.id}: `, h('b', {}, fmtBytes(a * MiB))), h('span', {}, 'Nueva: ', h('b', {}, fmtBytes(p.size - a * MiB))));
  show();
  modal({ title: `Dividir ${p.label || p.id}`, body: h('div', {},
    field('Tamaño que conserva la partición actual', h('input', { type: 'range', min: minA, max: maxA, value: a, onInput: (e) => { a = Number(e.target.value); show(); } }), `Mínimo ${fmtBytes(minA * MiB)} (espacio usado + margen).`), out,
    h('div', { class: 'two', style: { marginTop: '12px' } }, field('Sistema de archivos de la nueva', select(data.fs, fsOptions(), (v) => { data.fs = v; })),
      field('Etiqueta de la nueva', h('input', { type: 'text', onInput: (e) => { data.label = e.target.value; } }))),
    h('div', { class: 'notice', style: { marginTop: '12px' } }, 'Se añadirán dos operaciones: reducir la partición y crear la nueva. Haz una copia de seguridad antes.')),
  buttons: [{ label: 'Cancelar' }, { label: 'Añadir a pendientes', kind: 'primary', onClick: async () => {
    const size = a * MiB;
    if (await queue({ kind: 'resize', diskId: d.id, partition: p, size })) {
      await queue({ kind: 'create', diskId: d.id, start: p.start + size, size: Math.floor((p.size - size) / MiB) * MiB, fs: data.fs, label: data.label });
    }
  } }] });
}

async function opMerge(d, p, next) {
  if (!await confirmDanger({ title: 'Combinar particiones', text: `Los archivos de «${next.label || next.id}» (${fmtBytes(next.used || next.size)}) se copiarán a la carpeta «${next.label || 'Particion ' + (next.number || '')}» dentro de «${p.label || p.id}». Después «${next.label || next.id}» se eliminará y «${p.label || p.id}» ocupará su espacio. Se ejecuta ahora, no en la cola de pendientes.`, word: 'COMBINAR', action: 'Combinar' })) return;
  startJob({ type: 'merge', diskId: d.id, aStart: p.start, bStart: next.start }, { title: `Combinar ${p.label || p.id} + ${next.label || next.id}`, elevated: true, kind: 'check' }, async (ev) => {
    await loadDisks(true);
    if (!ev.ok) return errorModal('No se pudieron combinar', ev);
    toast('✓ Particiones combinadas', 'ok');
    refreshView();
  });
}

function opMove(d, p, { freeBefore, freeAfter, prev, next }) {
  const lo = p.start - (freeBefore ? freeBefore.size : 0);
  const hi = p.start + (freeAfter ? freeAfter.size : 0);
  const tabs = { mode: 'move' };
  let target = Math.round(p.start / MiB);
  let give = 0;
  const canGivePrev = prev && !(prev.flags && prev.flags.system) && prev.fs && !freeBefore; // contigua a la izquierda
  const canGiveNext = next && !(next.flags && next.flags.system) && next.fs && !freeAfter;
  const maxGive = Math.floor(((p.size - (p.used || p.size) - 256 * MiB)) / MiB);
  const body = h('div', {});
  const render = () => {
    body.replaceChildren(
      h('div', { class: 'tabs' }, h('button', { class: tabs.mode === 'move' ? 'on' : '', onClick: () => { tabs.mode = 'move'; render(); } }, 'Mover'),
        h('button', { class: tabs.mode === 'give' ? 'on' : '', disabled: !(canGivePrev || canGiveNext) || maxGive < 16, onClick: () => { tabs.mode = 'give'; render(); } }, 'Pasar espacio a la vecina')),
      tabs.mode === 'move'
        ? h('div', {},
          lo === hi ? h('div', { class: 'notice' }, 'No hay espacio libre contiguo a esta partición; no se puede mover.')
            : field('Nueva posición de inicio (MiB)', h('input', { type: 'range', min: Math.ceil(lo / MiB), max: Math.floor(hi / MiB), value: target, onInput: (e) => { target = Number(e.target.value); body.querySelector('.mvout').textContent = `${target} MiB (${target * MiB > p.start ? 'derecha' : target * MiB < p.start ? 'izquierda' : 'sin cambio'} ${fmtBytes(Math.abs(target * MiB - p.start))})`; } }),
              h('span', { class: 'mvout' }, `${target} MiB`)),
          h('div', { class: 'notice', style: { marginTop: '10px' } }, `Se copiarán ${fmtBytes(p.size)} bloque a bloque dentro del disco. No apagues el equipo durante el proceso. Haz antes una copia de seguridad.`))
        : h('div', {},
          field('Espacio que se pasa (MB)', h('input', { type: 'range', min: 16, max: Math.max(16, maxGive), value: give || Math.min(maxGive, 1024), onInput: (e) => { give = Number(e.target.value); body.querySelector('.gvout').textContent = fmtBytes(give * MiB); } }), h('span', { class: 'gvout' }, fmtBytes((give || Math.min(maxGive, 1024)) * MiB))),
          h('p', { class: 'muted' }, canGivePrev ? `El espacio pasará a «${prev.label || prev.id}» (a la izquierda): esta partición se reduce, se desplaza a la derecha y la anterior se amplía.` : `El espacio pasará a «${next.label || next.id}» (a la derecha): esta partición se reduce y la siguiente se desplaza a la izquierda y se amplía.`)));
  };
  render();
  modal({ title: `Mover o repartir ${p.label || p.id}`, body, wide: true, buttons: [{ label: 'Cancelar' }, { label: 'Añadir a pendientes', kind: 'primary', onClick: async () => {
    if (tabs.mode === 'move') {
      if (target * MiB === p.start) return false;
      return queue({ kind: 'move', diskId: d.id, partition: p, newStart: target * MiB });
    }
    const g = (give || Math.min(maxGive, 1024)) * MiB;
    if (!await queue({ kind: 'resize', diskId: d.id, partition: p, size: p.size - g })) return false;
    if (canGivePrev) {
      if (!await queue({ kind: 'move', diskId: d.id, partition: { ...p, size: p.size - g }, newStart: p.start + g })) return false;
      return queue({ kind: 'resize', diskId: d.id, partition: prev, size: prev.size + g });
    }
    if (!await queue({ kind: 'move', diskId: d.id, partition: next, newStart: next.start - g })) return false;
    return queue({ kind: 'resize', diskId: d.id, partition: { ...next, start: next.start - g }, size: next.size + g });
  } }] });
}

function opAlign(d, p, freeBefore, freeAfter) {
  const up = Math.ceil(p.start / MiB) * MiB;
  const down = Math.floor(p.start / MiB) * MiB;
  const target = freeAfter && freeAfter.size >= up - p.start ? up : freeBefore && freeBefore.size >= p.start - down ? down : null;
  if (target == null) return toast('No hay espacio libre contiguo para alinear la partición.', 'error');
  modal({ title: 'Corregir alineación 4K', body: h('div', {}, h('p', {}, `La partición empieza en el byte ${p.start.toLocaleString('es')}, que no es múltiplo de 1 MiB. Se moverá a ${(target / MiB).toFixed(0)} MiB.`),
    h('div', { class: 'notice' }, 'Se copiarán los datos dentro del disco. Haz una copia de seguridad antes.')),
  buttons: [{ label: 'Cancelar' }, { label: 'Añadir a pendientes', kind: 'primary', onClick: () => queue({ kind: 'move', diskId: d.id, partition: p, newStart: target }) }] });
}

function opConvertFs(d, p) {
  const targets = ['ntfs', 'exfat', 'fat32'].filter((f) => f !== p.fs && (state.info.fileSystems.includes(f) || (f === 'ntfs' && !isMac())));
  const data = { fs: targets[0], tempDir: '' };
  const native = isWin() && /^fat/.test(p.fs);
  const tmpLabel = h('span', { class: 'muted' }, 'Ninguna');
  const body = h('div', {},
    field('Convertir a', select(data.fs, targets.map((f) => [f, fsName(f)]), (v) => { data.fs = v; })),
    h('p', { class: 'muted' }, native ? 'FAT32 → NTFS se hace en el sitio con la herramienta de Windows (sin copiar). Para los demás casos se necesita una carpeta temporal en otra unidad.' : 'Los archivos se copian a una carpeta temporal en otra unidad, se verifica la copia, se formatea la partición y se devuelven. Si algo falla, tus archivos quedan en esa carpeta.'),
    field('Carpeta temporal (en otra unidad)', h('div', { class: 'row' }, h('button', { class: 'btn small', onClick: async () => { const dir = await md.dialog.openDir(); if (dir) { data.tempDir = dir; tmpLabel.textContent = dir; } } }, icon('folder'), 'Elegir…'), tmpLabel), `Necesita al menos ${fmtBytes((p.used || 0) + 256 * MiB)} libres.`),
    h('div', { class: 'notice', style: { marginTop: '8px' } }, 'FAT32 no admite archivos de 4 GB o más ni volúmenes de más de 2 TB; se comprobará antes de empezar.'));
  modal({ title: `Convertir ${p.label || p.id} (${fsName(p.fs)})`, body, buttons: [{ label: 'Cancelar' }, { label: 'Convertir ahora', kind: 'primary', onClick: () => {
    if (!(native && data.fs === 'ntfs') && !data.tempDir) { toast('Elige una carpeta temporal en otra unidad.', 'error'); return false; }
    startJob({ type: 'fs-convert', diskId: d.id, partStart: p.start, fs: data.fs, tempDir: data.tempDir || null }, { title: `Convertir ${p.label || p.id} a ${fsName(data.fs)}`, elevated: true, kind: 'check' }, async (ev) => {
      await loadDisks(true);
      if (!ev.ok) return errorModal('No se pudo convertir', ev);
      toast(`✓ ${p.label || p.id} ahora es ${fsName(data.fs)}`, 'ok');
      refreshView();
    });
    return true;
  } }] });
}

// ---------------------------------------------------------------- Recuperar particiones
function recoverDialog(d, mode = 'quick') {
  startJob({ type: 'recover-scan', diskId: d.id, mode }, { title: `Buscar particiones perdidas en ${d.model}`, elevated: true, kind: 'check' }, (ev) => {
    if (!ev.ok) return errorModal('No se pudo buscar', ev);
    const { found, regions } = ev.result;
    const list = found.filter((f) => f.fits);
    const body = h('div', {},
      !regions ? h('div', { class: 'notice' }, 'El disco no tiene espacio sin asignar donde buscar.') : null,
      list.length ? h('div', {}, h('p', {}, `Se encontraron ${list.length} particiones que se pueden restaurar sin tocar sus datos:`),
        ...list.map((f) => h('div', { class: 'list-item' }, h('span', { class: 'dot ok' }),
          h('div', { class: 'grow' }, h('div', { class: 'title' }, `${fsName(f.fs)} · ${fmtBytes(f.size)}${f.label ? ` · «${f.label}»` : ''}`), h('div', { class: 'sub' }, `Empieza en ${f.start >= 10 * 1024 * MiB ? fmtBytes(f.start) : `${(f.start / MiB).toFixed(2)} MiB`} · detectada por ${f.how}`)),
          h('button', { class: 'btn small primary', onClick: async () => { if (await queue({ kind: 'recover', diskId: d.id, start: f.start, size: f.size, fs: f.fs, label: f.label })) toast('Revisa las operaciones pendientes y pulsa Aplicar.'); } }, 'Restaurar'))))
        : regions ? h('div', { class: 'notice info' }, mode === 'quick' ? 'La búsqueda rápida no encontró particiones. Prueba la búsqueda profunda: revisa todo el espacio libre (tarda más).' : 'No se encontraron particiones recuperables. Si buscabas archivos borrados, usa una herramienta de recuperación de datos (por ejemplo RecuperaDatos-MX).') : null,
      found.length > list.length ? h('p', { class: 'faint' }, `${found.length - list.length} hallazgos no caben en el espacio libre actual (quizá otra partición ocupa parte de su lugar) y no se pueden restaurar sin riesgo.`) : null);
    modal({ title: 'Particiones perdidas', wide: true, body, buttons: [{ label: 'Cerrar' }, mode === 'quick' && regions ? { label: 'Búsqueda profunda', onClick: () => recoverDialog(d, 'deep') } : null].filter(Boolean) });
  });
}

function recoverCard(t) {
  return h('div', { class: 'card', id: 'tool-recover' },
    h('h2', {}, icon('radar'), ' Recuperar particiones perdidas'),
    h('p', { class: 'muted' }, 'Busca en el espacio sin asignar particiones borradas o perdidas (NTFS, FAT, exFAT, ext, XFS, Btrfs, HFS+, APFS) y las vuelve a añadir a la tabla sin tocar sus datos.'),
    targetChoices({ data: t, key: 'recover', allowPart: false }),
    h('div', { class: 'row', style: { marginTop: '12px' } },
      h('button', { class: 'btn primary', onClick: () => { const d = t.recover && state.disks.find((x) => x.id === t.recover.diskId); if (!d) return toast('Elige un disco.', 'error'); recoverDialog(d, 'quick'); } }, icon('radar'), 'Búsqueda rápida'),
      h('button', { class: 'btn', onClick: () => { const d = t.recover && state.disks.find((x) => x.id === t.recover.diskId); if (!d) return toast('Elige un disco.', 'error'); recoverDialog(d, 'deep'); } }, 'Búsqueda profunda')));
}

// ---------------------------------------------------------------- Windows 11 y arranque
function win11Card() {
  return h('div', { class: 'card', id: 'tool-win11' },
    h('h2', {}, icon('win'), ' Compatibilidad con Windows 11'),
    h('p', { class: 'muted' }, 'Comprueba TPM 2.0, firmware UEFI, arranque seguro, procesador, memoria, almacenamiento y si el disco del sistema es GPT.'),
    h('button', { class: 'btn primary', onClick: () => startJob({ type: 'win11-check' }, { title: 'Comprobar compatibilidad con Windows 11', elevated: true, kind: 'check' }, (ev) => {
      if (!ev.ok) return errorModal('No se pudo comprobar', ev);
      const r = ev.result;
      const mark = (ok) => h('span', { class: `dot ${ok === true ? 'ok' : 'warn'}`, style: ok === false ? { background: 'var(--danger)', boxShadow: '0 0 0 3px var(--danger-soft)' } : {} });
      modal({ title: r.compatible === true ? 'Este equipo es compatible con Windows 11' : r.compatible === false ? 'Este equipo no cumple todos los requisitos' : 'Compatibilidad con Windows 11', wide: true,
        body: h('div', {}, ...r.checks.map((c) => h('div', { class: 'list-item' }, c.info ? h('span', { class: 'dot' }) : mark(c.ok), h('div', { class: 'grow' }, h('div', { class: 'title' }, c.name), h('div', { class: 'sub' }, c.detail)),
          c.ok === true ? h('span', { class: 'pill ok' }, 'Cumple') : c.ok === false ? h('span', { class: 'pill danger' }, 'No cumple') : c.info ? null : h('span', { class: 'pill' }, 'Revisar'))),
          r.checks.some((c) => c.id === 'disk' && c.ok === false) ? h('div', { class: 'notice info', style: { marginTop: '10px' } }, 'Puedes convertir el disco del sistema a GPT sin perder datos desde «Discos y particiones» → «Convertir a GPT». Después activa UEFI en el firmware.') : null),
        buttons: [{ label: 'Cerrar' }] });
    }) }, icon('check'), 'Comprobar'));
}

function bootRepairCard(t) {
  if (!isWin()) return null;
  return h('div', { class: 'card', id: 'tool-boot-repair' },
    h('h2', {}, icon('boot'), ' Reparar el arranque de Windows'),
    h('p', { class: 'muted' }, 'Reconstruye los archivos de arranque (BCD y gestor de arranque) de una instalación de Windows con bcdboot. Útil después de clonar o migrar el sistema a otro disco, o si el equipo ya no arranca desde ese disco.'),
    targetChoices({ data: t, key: 'bootfix', allowDisk: false, filter: ({ part }) => part && part.fs === 'ntfs' && part.letter }),
    h('button', { class: 'btn primary', style: { marginTop: '12px' }, onClick: async () => {
      if (!t.bootfix) return toast('Elige la partición que contiene Windows.', 'error');
      const { d, p } = findPart(t.bootfix);
      if (!await confirmDanger({ title: 'Reparar el arranque', text: `Se reconstruirán los archivos de arranque de ${p.letter}:\\Windows en la partición de arranque de ${d.model} (${d.partitionStyle.toUpperCase()}).`, word: 'REPARAR', action: 'Reparar' })) return;
      startJob({ type: 'boot-repair', diskId: d.id, partStart: p.start }, { title: `Reparar arranque de ${p.letter}:`, elevated: true, kind: 'check' }, (ev) => {
        if (!ev.ok) return errorModal('No se pudo reparar el arranque', ev);
        modal({ title: 'Arranque reparado', body: h('p', {}, `Se reconstruyó el arranque ${ev.result.style === 'gpt' ? 'UEFI' : 'BIOS'} de ${ev.result.windows}.`), buttons: [{ label: 'Cerrar' }] });
      });
    } }, icon('boot'), 'Reparar arranque'));
}
