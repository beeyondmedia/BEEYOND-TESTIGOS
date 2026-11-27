// Conciliación de evidencias. Port directo de core.py (versión local de revisión).
// Funciones puras: no tocan red, Firebase ni DOM, para poder probarlas con `node --test`.

export function norm(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\x00-\x7f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

// Busca la fila de encabezados que contiene las columnas requeridas y devuelve las filas siguientes
// con llaves normalizadas (p. ej. "Nombre Crudos" -> "NOMBRECRUDOS").
export function records(rows, required, label = 'el archivo') {
  for (let i = 0; i < rows.length; i++) {
    const headers = {};
    for (const [col, value] of Object.entries(rows[i])) headers[col] = norm(value);
    const found = new Set(Object.values(headers));
    if (required.every(r => r.split('|').some(x => found.has(x)))) {
      return rows.slice(i + 1).map(row => {
        const out = {};
        for (const [col, value] of Object.entries(row)) if (col in headers) out[headers[col]] = value;
        return out;
      });
    }
  }
  throw new Error(`No se encontraron las columnas requeridas en ${label}: ` + required.map(r => r.split('|').join(' o ')).join(', '));
}

// sheets: [{ name, hidden, rows: () => Promise<filas> }]. Busca la hoja que tenga las columnas requeridas,
// primero entre las visibles. Así funciona aunque los datos no estén en la primera hoja.
export async function recordsFromSheets(sheets, required, label = 'el archivo') {
  const ordered = [...sheets.filter(s => !s.hidden), ...sheets.filter(s => s.hidden)];
  for (const sheet of ordered) {
    try { return { sheet: sheet.name, rows: records(await sheet.rows(), required, label) }; }
    catch (e) { if (!/columnas requeridas/.test(e.message)) throw e; }
  }
  throw new Error(`No se encontraron las columnas ${required.map(r => r.split('|').join(' o ')).join(' y ')} en ninguna hoja de ${label} (hojas: ${sheets.map(s => s.name).join(', ')}).`);
}

// Lee el plan. Si ninguna hoja trae "Nombre Crudos", usa la Dirección/Ubicación como nombre:
// "N. Dirección", con N de la columna "# slide" (o No./Número) y, si no hay, el número de renglón.
export async function planFromSheets(sheets) {
  // Primero las hojas visibles (con Nombre Crudos y, si no, solo con Dirección); luego las ocultas.
  const tryIn = async (list, required) => { try { return await recordsFromSheets(list, required, 'el plan'); } catch (e) { if (!/No se encontraron las columnas/.test(e.message)) throw e; return null; } };
  const visible = sheets.filter(x => !x.hidden), hidden = sheets.filter(x => x.hidden);
  let r = null, sinCrudos = false;
  for (const list of [visible, hidden]) {
    if (!list.length) continue;
    r = await tryIn(list, ['UBICACION|DIRECCION', 'NOMBRECRUDOS']);
    if (r) break;
    r = await tryIn(list, ['UBICACION|DIRECCION']);
    if (r) { sinCrudos = true; break; }
  }
  if (!r) throw new Error(`No se encontró en ninguna hoja del plan una columna Ubicación o Dirección (hojas: ${sheets.map(x => x.name).join(', ')}).`);
  if (!sinCrudos) return { ...r, sinCrudos: false };
  let seq = 0;
  const rows = r.rows.map(row => {
    const loc = String(row.UBICACION || row.DIRECCION || '').trim();
    if (!loc) return row;
    seq++;
    const num = String(row.SLIDE || row.NOSLIDE || row.NO || row.NUMERO || row.NUM || '').trim().replace(/\.0+$/, '');
    return { ...row, NOMBRECRUDOS: `${/^\d+$/.test(num) ? num : seq}. ${loc}` };
  });
  // Direcciones repetidas: se distinguen con (2), (3)…
  const seen = new Map();
  for (const row of rows) {
    if (!row.NOMBRECRUDOS) continue;
    const k = row.NOMBRECRUDOS, n = (seen.get(k) || 0) + 1; seen.set(k, n);
    if (n > 1) row.NOMBRECRUDOS = `${k} (${n})`;
  }
  return { ...r, rows, sinCrudos: true };
}

// Ciudad a partir de la dirección, cuando el plan no la trae (ni en una columna ni en el Nombre Crudos).
const CITY_HINTS = [
  [/\b(CDMX|CIUDAD DE MEXICO|MEXICO,? D\.?F\.?|DISTRITO FEDERAL)\b/, 'CDMX'],
  [/\b(GUADALAJARA|ZAPOPAN|TLAQUEPAQUE|TONALA|JALISCO|GDL)\b/, 'GDL'],
  [/\b(MONTERREY|SAN PEDRO GARZA GARCIA|SAN NICOLAS DE LOS GARZA|GUADALUPE,? N\.?L|NUEVO LEON|MTY)\b/, 'MTY'],
  [/\b(ESTADO DE MEXICO|EDOMEX|NAUCALPAN|TLALNEPANTLA|HUIXQUILUCAN|ECATEPEC|CUAUTITLAN|ATIZAPAN)\b/, 'EDOMEX'],
  [/\b(QUERETARO)\b/, 'QRO'], [/\b(PUEBLA)\b/, 'PUE'], [/\b(CANCUN|QUINTANA ROO)\b/, 'CUN'],
];
function cityFromAddress(address) {
  const t = String(address ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  const hit = CITY_HINTS.find(([re]) => re.test(t));
  return hit ? hit[1] : '';
}

function crudosCity(title) {
  const rest = String(title).replace(/^\s*\d+\s*\.\s*/, '');
  const parts = rest.split('_');
  return parts.length > 1 ? parts[0].trim() : '';
}

export function safeName(value) {
  // Restricciones de Windows y de rutas ZIP. El título original completo se conserva aparte.
  return value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[ .]+$/, '').slice(0, 200);
}

const EXT = /\.(jpe?g|png)$/i;

export function basename(path) { return path.split('/').pop(); }
export function stem(path) { const b = basename(path); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(0, i) : b; }
export function suffix(path) { const b = basename(path); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i).toLowerCase() : ''; }

// names: lista de rutas dentro del ZIP. Devuelve Map CÓDIGO -> ruta.
export function indexArchive(names) {
  const archives = new Map();
  const duplicates = [];
  for (const name of names) {
    if (name.endsWith('/') || !EXT.test(name)) continue;
    // Ignora los metadatos que agrega macOS al comprimir.
    if (name.startsWith('__MACOSX/') || basename(name).startsWith('._')) continue;
    const code = stem(name).toUpperCase();
    if (archives.has(code)) duplicates.push(code);
    archives.set(code, name);
  }
  if (duplicates.length) throw new Error('Códigos de foto duplicados en el ZIP: ' + duplicates.slice(0, 10).join(', '));
  return archives;
}

const splitCodes = s => String(s ?? '').split(',').map(c => c.trim().toUpperCase()).filter(Boolean);

// report/plan: filas ya normalizadas por records(). archives: Map código -> ruta.
// mappings: { 'PROVEEDOR|DIRECCION': 'Nombre Crudos' }. ledger: { 'título\tcódigo': {number, filename} }
// Proveedores escritos distinto en reporte y plan ("GPO POL" / "Grupo Pol Devices"):
// se comparan por palabras significativas.
const GENERIC = new Set(['GRUPO', 'GPO', 'DEVICES', 'DEVICE', 'MEDIA', 'SA', 'DE', 'CV', 'S', 'C', 'V', 'THE', 'OOH', 'DOOH', 'DIGITAL', 'PUBLICIDAD', 'EXTERIOR']);
const words = v => String(v ?? '').normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
const providerWords = v => new Set(words(v).filter(w => !GENERIC.has(w)));
function sameProvider(a, b) {
  if (norm(a) === norm(b)) return true;
  const A = providerWords(a), B = providerWords(b);
  return [...A].some(w => B.has(w));
}

// Coincidencia exacta de la dirección (normalizada). Si hay varias ubicaciones con la misma
// dirección, desempatan la ciudad y el proveedor. Nunca se adivina con direcciones distintas.
export function exactCandidates(sites, address, provider, city) {
  let c = sites.filter(s => norm(s.location) === norm(address));
  if (c.length > 1) { const byCity = c.filter(s => norm(s.city) === norm(city ?? '')); if (byCity.length) c = byCity; }
  if (c.length > 1) { const exact = c.filter(s => norm(s.provider) === norm(provider)); if (exact.length) c = exact; }
  if (c.length > 1) { const similar = c.filter(s => sameProvider(s.provider, provider)); if (similar.length) c = similar; }
  return c;
}

// Ubicaciones del plan más parecidas a una dirección del reporte (para sugerir, no para asignar).
export function suggest(sites, row, limit = 5) {
  const target = new Set(words(row.address));
  if (!target.size) return [];
  return sites.map(site => {
    const w = new Set(words(site.location));
    const inter = [...target].filter(x => w.has(x)).length;
    let score = inter / (new Set([...target, ...w]).size || 1);
    if (norm(site.city) && norm(site.city) === norm(row.city)) score += 0.1;
    if (sameProvider(site.provider, row.provider)) score += 0.15;
    // Los números de la dirección (calle, #) pesan más.
    if ([...target].some(x => /\d/.test(x) && w.has(x))) score += 0.2;
    return { site, score };
  }).filter(x => x.score >= 0.3).sort((a, b) => b.score - a.score).slice(0, limit);
}

// Link de Google Maps de una ubicación del plan: columna con el link, si la hay; si no, las coordenadas
// (LAT/LONG o Latitud/Longitud); si tampoco, búsqueda de la dirección y la ciudad.
export function mapsLink(row, address = '', city = '') {
  const link = String(row.LINKMAPS || row.LINKGOOGLEMAPS || row.GOOGLEMAPS || row.LINKMAPA || row.MAPS || row.MAPA || row.LINK || '').trim();
  if (/^https?:\/\/\S+$/i.test(link) && /google|goo\.gl|maps/i.test(link)) return link;
  const num = v => { const t = String(v ?? '').trim().replace(',', '.'); if (!/^-?\d+(\.\d+)?$/.test(t)) return null; return Number(t); };
  let lat = num(row.LAT || row.LATITUD || row.LATITUDE), lng = num(row.LONG || row.LNG || row.LON || row.LONGITUD || row.LONGITUDE);
  if (lat != null && lng != null && Math.abs(lat) > 90 && Math.abs(lng) <= 90) [lat, lng] = [lng, lat];   // columnas al revés
  if (lat != null && lng != null && (lat || lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180)
    return `https://www.google.com/maps?q=${lat},${lng}`;
  const q = [String(address).trim(), String(city).trim()].filter(Boolean).join(', ');
  return q ? 'https://www.google.com/maps?q=' + encodeURIComponent(q) : '';
}

export function reconcile(report, plan, archives, mappings = {}, ledgerIn = {}) {
  const sites = [];
  const byTitle = new Map();
  // Renglones de respaldo sin nombre real (p. ej. "SITIO DE BACK" repetido) se omiten.
  const titleCount = new Map();
  for (const row of plan) { const t = String(row.NOMBRECRUDOS ?? '').trim(); if (t) titleCount.set(t, (titleCount.get(t) || 0) + 1); }
  const skipped = [];
  for (const row of plan) {
    const title = String(row.NOMBRECRUDOS ?? '').trim();
    if (!title) continue;
    if (titleCount.get(title) > 1 && !/^\d+\s*\./.test(title)) { skipped.push(title); continue; }
    if (byTitle.has(title)) throw new Error('Nombre Crudos repetido en el plan: ' + title);
    // El plan puede traer "Ubicación" o "Dirección", "Media Owner" o "Proveedor"; sin columna de ciudad,
    // se toma del Nombre Crudos ("1. CDMX_Columna_…" -> CDMX).
    const format = row.VENUETYPE || row.TIPODEMEDIO || row.TIPODESOPORTE || row.TIPODEUBICACION || row.FORMATO || row.TIPO || '';
    const location = row.UBICACION || row.DIRECCION || '';
    const city = row.CIUDAD || crudosCity(title) || cityFromAddress(location);
    const site = { title, location, provider: row.MEDIAOWNER || row.PROVEEDOR || '', city, format, maps: mapsLink(row, location, city), photos: [], notes: [] };
    sites.push(site); byTitle.set(title, site);
  }
  const ledger = { ...ledgerIn };
  const nextNumbers = new Map();
  for (const [key, value] of Object.entries(ledger)) {
    const title = key.split('\t')[0];
    nextNumbers.set(title, Math.max(nextNumbers.get(title) ?? 0, value.number));
  }
  const used = new Set(), missing = [], unresolved = [], conflicts = [];
  const owners = new Map();
  for (const row of report) {
    const address = row.DIRECCION ?? '';
    const provider = row.PROVEEDOR ?? '';
    const key = norm(provider) + '|' + norm(address);
    const mapped = mappings[key];
    // Coincidencia exacta normalizada de ubicación + proveedor + ciudad; nunca se adivina.
    const candidates = exactCandidates(sites, address, provider, row.CIUDAD);
    const title = mapped ? mapped : candidates.length === 1 ? candidates[0].title : null;
    const codes = splitCodes(row.FOTOCODIGOS);
    for (const code of codes) if (!archives.has(code)) missing.push(code);
    if (!byTitle.has(title)) {
      unresolved.push({ key, address, provider, city: row.CIUDAD ?? '', version: row.CAMPANA ?? '', codes });
      continue;
    }
    const site = byTitle.get(title);
    site.notes.push({ version: String(row.CAMPANA ?? '').trim(), text: String(row.ESTATUS ?? '').trim() });
    for (const code of codes) {
      if (!archives.has(code)) continue;
      if (owners.has(code) && owners.get(code) !== title) { conflicts.push(code); continue; }
      owners.set(code, title);
      used.add(code);
      if (site.photos.some(p => p.code === code)) continue;
      const ledgerKey = title + '\t' + code;
      if (!(ledgerKey in ledger)) {
        const number = (nextNumbers.get(title) ?? 0) + 1;
        nextNumbers.set(title, number);
        const filename = safeName(title) + '_' + String(number).padStart(2, '0') + suffix(archives.get(code));
        const existing = new Set(Object.values(ledger).map(v => v.filename.toLowerCase()));
        if (existing.has(filename.toLowerCase())) throw new Error('Colisión de nombres: ' + filename);
        ledger[ledgerKey] = { number, filename };
      }
      site.photos.push({ code, member: archives.get(code), filename: ledger[ledgerKey].filename, version: row.CAMPANA ?? '', status: row.ESTATUS ?? '' });
    }
  }
  const referenced = new Set(report.flatMap(r => splitCodes(r.FOTOCODIGOS)));
  const archiveCodes = [...archives.keys()];
  const extra = archiveCodes.filter(c => !referenced.has(c)).sort();
  return {
    sites, unresolved, skipped,
    missing: [...new Set(missing)].sort(),
    extra,
    conflicts: [...new Set(conflicts)].sort(),
    ledger,
    counts: {
      photos: archives.size,
      referenced: referenced.size,
      present: [...referenced].filter(c => archives.has(c)).length,
      linked: used.size,
      extra: extra.length,
    },
  };
}

export function exportList(result) {
  if (result.conflicts.length) throw new Error('Hay códigos vinculados a más de una ubicación.');
  const photos = result.sites.flatMap(s => s.photos);
  if (!photos.length) throw new Error('No hay fotos vinculadas para exportar.');
  return photos.map(p => ({ member: p.member, filename: p.filename }));
}

// Conversión entre la forma en memoria y la forma guardada en Firestore (arreglos).
export const ledgerToList = ledger => Object.entries(ledger).map(([k, v]) => {
  const [title, code] = k.split('\t');
  return { title, code, number: v.number, filename: v.filename };
});
export const ledgerFromList = list => Object.fromEntries((list || []).map(x => [x.title + '\t' + x.code, { number: x.number, filename: x.filename }]));
export const mappingsFromList = list => Object.fromEntries((list || []).map(x => [x.key, x.title]));

// ---------------------------------------------------------------- estatus del reporte (columna Estatus)
// Se usa para el recuadro de la diapositiva que luego lee la app de Comprobación.
const fold = t => String(t ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const SIN_PROBLEMA = /^(sin problemas?|sin observaciones|sin comentarios?|ok|correct[oa]|aprobad[oa]|exhibid[oa]|bien|-|n\/?a)$/;
const OBSERVACION = /arte\s*no\s*colocad|no\s*se\s*exhib|no\s*exhibid|version\s*no/;

// "arte no colocado" -> Con observaciones · "leds dañados", "no enciende"… -> En revisión.
// Cualquier otro comentario -> En revisión (para que alguien lo revise). "sin problemas" -> null.
export function classifyComment(text) {
  const t = fold(text);
  if (!t || SIN_PROBLEMA.test(t)) return null;
  return OBSERVACION.test(t) ? 'Con observaciones' : 'En revisión';
}

// Estatus de la ubicación para la diapositiva: { estatus, comentario } o null si no lleva recuadro.
// Sin fotos ni comentario -> Pendiente. Con un comentario de observación en cualquiera de sus renglones,
// gana "Con observaciones"; si solo hay de revisión, "En revisión".
export function siteStatus(site) {
  const notes = (site.notes || []).filter(n => classifyComment(n.text));
  if (!notes.length) return site.photos.length ? null : { estatus: 'Pendiente', comentario: 'Sin registro fotográfico' };
  const estatus = notes.some(n => classifyComment(n.text) === 'Con observaciones') ? 'Con observaciones' : 'En revisión';
  // Mismo comentario en todas las versiones -> una vez; si solo aplica a algunas, se dice a cuáles.
  const all = new Set((site.notes || []).map(n => n.version).filter(Boolean));
  const byText = new Map();
  for (const n of notes) {
    const k = fold(n.text);
    if (!byText.has(k)) byText.set(k, { text: n.text, versions: new Set() });
    if (n.version) byText.get(k).versions.add(n.version);
  }
  const parts = [...byText.values()].map(({ text, versions }) =>
    all.size > 1 && versions.size && versions.size < all.size ? [...versions].join(', ') + ': ' + text : text);
  return { estatus, comentario: parts.join(' · ') };
}
