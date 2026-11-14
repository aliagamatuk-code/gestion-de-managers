// Funciones compartidas para leer y escribir datos de forma segura.
// Cada cliente se guarda en su PROPIA llave (client:<id>) en vez de
// un solo archivo gigante con todos los clientes juntos. Asi, cuando
// alguien guarda un cambio (el panel de Omar, o una cita nueva por
// Webhook) nunca puede borrar sin querer lo que otra persona acaba
// de guardar al mismo tiempo.
//
// Ademas se usa consistencia FUERTE (consistency: 'strong') para que
// un cliente nuevo aparezca de inmediato en la lista, en vez de tardar
// hasta 60 segundos (comportamiento por defecto de Netlify Blobs).

import { getStore } from "@netlify/blobs";
import SEED from "./seed-data.mts";

export function store() {
return getStore({ name: "gestion-managers", consistency: "strong" });
}

const MIGRATION_KEY = "migrated-to-v2";

// Se asegura de que los datos viejos (guardados juntos en la llave
// "state") ya esten repartidos en llaves individuales. Se corre una
// sola vez: despues de la primera vez queda marcado con MIGRATION_KEY
// y nunca se vuelve a ejecutar, aunque despues se borren todos los
// clientes.
export async function ensureMigrated() {
const s = store();
const already = await s.get(MIGRATION_KEY);
if (already) return;

const old: any = (await s.get("state", { type: "json" })) || SEED;
const managers = Array.isArray(old.managers) ? old.managers : [];
const clients = Array.isArray(old.clients) ? old.clients : [];

await s.setJSON("managers", managers);
for (const c of clients) {
if (c && c.id) {
await s.setJSON("client:" + c.id, c);
}
}
await s.set(MIGRATION_KEY, "1");
}

// Genera un codigo secreto para el link personal de un manager.
// No es adivinable: son 20 caracteres al azar (letras y numeros).
export function genToken(): string {
const raw = (globalThis as any).crypto?.randomUUID?.() || String(Date.now()) + Math.random();
return raw.toString().replace(/-/g, "").slice(0, 20);
}

const MIGRATION_KEY_TOKENS = "migrated-to-v3-manager-tokens";

// Convierte la lista de managers, que antes eran solo texto
// (["Carlos Rosario", ...]), a objetos con su propio codigo secreto
// (link personal): [{name:"Carlos Rosario", token:"..."}, ...].
// Igual que la otra migracion, corre UNA sola vez.
export async function ensureManagerTokens() {
const s = store();
const already = await s.get(MIGRATION_KEY_TOKENS);
if (already) return;

const raw: any = await s.get("managers", { type: "json" });
const list = Array.isArray(raw) ? raw : [];
const upgraded = list
.map((m: any) => {
if (typeof m === "string") return { name: m, token: genToken() };
if (m && typeof m === "object" && m.name) {
return { name: m.name, token: m.token || genToken() };
}
return null;
})
.filter(Boolean);

await s.setJSON("managers", upgraded);
await s.set(MIGRATION_KEY_TOKENS, "1");
}

export type SubgestorRecord = { id: string; nombre: string; telefono: string; token: string };
export type ManagerRecord = { name: string; token: string; telefono?: string; subgestores?: SubgestorRecord[] };

// Cambia el nombre de un manager que ya existe (por ejemplo, si otra
// persona toma su lugar, o para corregir un nombre mal escrito).
// Mantiene el MISMO link personal (token): quien ya tenia ese link
// guardado sigue entrando igual, solo que ahora ve el nombre nuevo.
// Ademas reasigna automaticamente TODOS los clientes que tenia ese
// manager al nombre nuevo, asi que no se pierde ningun dato ni cliente
// en el cambio. Si ya existe otro manager con el nombre nuevo, no se
// permite el cambio (para no mezclar sin querer a dos managers
// distintos en uno solo).
export async function renameManager(
oldName: string,
newName: string
): Promise<
| { ok: true; manager: ManagerRecord; updatedClients: number }
| { ok: false; error: string }
> {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await getManagers();
const idx = managers.findIndex((m) => m.name === oldName);
if (idx === -1) return { ok: false, error: "not_found" };
const clash = managers.some(
(m, i) => i !== idx && normName(m.name) === normName(newName)
);
if (clash) return { ok: false, error: "name_taken" };

managers[idx] = { ...managers[idx], name: newName };
await s.setJSON("managers", managers);

const clients = await getAllClients();
let updatedClients = 0;
for (const c of clients) {
if (c.manager === oldName) {
c.manager = newName;
await s.setJSON("client:" + c.id, c);
updatedClients++;
}
}
return { ok: true, manager: managers[idx], updatedClients };
}

export async function getManagers(): Promise<ManagerRecord[]> {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await s.get("managers", { type: "json" });
return Array.isArray(managers) ? managers : [];
}

export async function addManagerIfMissing(name: string, telefono?: string) {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await getManagers();
const exists = managers.some((m) => normName(m.name) === normName(name));
if (!exists && name) {
managers.push({ name, token: genToken(), telefono: telefono || "" });
await s.setJSON("managers", managers);
}
}

// Cambia (o carga por primera vez) el telefono de un manager que ya
// existe. Se usa para poder avisarle por SMS cuando se le reasigna un
// cliente (ver aviso de asignacion en api.mts /api/client). Un manager
// creado automaticamente por una cita nueva (appointment.mts) no trae
// telefono todavia: el administrador lo carga despues, a mano, desde la
// pantalla de managers.
export async function setManagerTelefono(name: string, telefono: string): Promise<ManagerRecord | null> {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await getManagers();
const idx = managers.findIndex((m) => m.name === name);
if (idx === -1) return null;
managers[idx] = { ...managers[idx], telefono };
await s.setJSON("managers", managers);
return managers[idx];
}

// Genera un codigo secreto NUEVO para un manager que ya existe. El
// link viejo (con el codigo anterior) deja de servir en el momento,
// aunque el manager y sus clientes no se tocan para nada. Sirve para
// "cortarle el acceso" a un link que se perdio o se compartio de mas,
// sin tener que borrar al manager ni sus clientes.
export async function regenerateManagerToken(name: string): Promise<ManagerRecord | null> {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await getManagers();
const idx = managers.findIndex((m) => m.name === name);
if (idx === -1) return null;
managers[idx] = { ...managers[idx], token: genToken() };
await s.setJSON("managers", managers);
return managers[idx];
}

// Busca a que manager le pertenece un codigo secreto (link). Si no
// existe ningun manager con ese codigo, devuelve null (link invalido).
export async function findManagerByToken(token: string): Promise<ManagerRecord | null> {
if (!token) return null;
const managers = await getManagers();
return managers.find((m) => m.token === token) || null;
}

// ---- Sub-gestores ----
// Cada manager puede tener su propia lista de "sub-gestores" (gente a la que
// le puede derivar citas puntuales). Viven dentro del mismo registro del
// manager (misma key "managers"), igual que el manager mismo tiene su
// nombre + token ahi. Un sub-gestor accede con SU PROPIO token secreto,
// generado igual que el del manager (genToken()), pero solo ve y edita los
// clientes que tiene asignados (client.subgestorId === su id).

export function genSubgestorId(): string {
  return "sg" + Date.now() + Math.floor(Math.random() * 1000);
}

export async function addSubgestor(
  managerName: string,
  nombre: string,
  telefono: string
): Promise<{ ok: true; subgestor: SubgestorRecord } | { ok: false; error: string }> {
  await ensureMigrated();
  await ensureManagerTokens();
  const s = store();
  const managers = await getManagers();
  const idx = managers.findIndex((m) => m.name === managerName);
  if (idx === -1) return { ok: false, error: "not_found" };
  const subgestor: SubgestorRecord = { id: genSubgestorId(), nombre, telefono, token: genToken() };
  const list = managers[idx].subgestores || [];
  list.push(subgestor);
  managers[idx] = { ...managers[idx], subgestores: list };
  await s.setJSON("managers", managers);
  return { ok: true, subgestor };
}

export async function updateSubgestor(
  managerName: string,
  subgestorId: string,
  data: { nombre?: string; telefono?: string }
): Promise<{ ok: true; subgestor: SubgestorRecord } | { ok: false; error: string }> {
  await ensureMigrated();
  await ensureManagerTokens();
  const s = store();
  const managers = await getManagers();
  const idx = managers.findIndex((m) => m.name === managerName);
  if (idx === -1) return { ok: false, error: "not_found" };
  const list = managers[idx].subgestores || [];
  const sgIdx = list.findIndex((sg) => sg.id === subgestorId);
  if (sgIdx === -1) return { ok: false, error: "not_found" };
  list[sgIdx] = {
    ...list[sgIdx],
    nombre: data.nombre !== undefined ? data.nombre : list[sgIdx].nombre,
    telefono: data.telefono !== undefined ? data.telefono : list[sgIdx].telefono,
  };
  managers[idx] = { ...managers[idx], subgestores: list };
  await s.setJSON("managers", managers);
  return { ok: true, subgestor: list[sgIdx] };
}

// Saca al sub-gestor de la lista de su manager. NO toca los clientes que
// tuviera asignados — eso lo hace quien llama (ver el DELETE de
// /api/subgestor en api.mts, que libera a esos clientes despues de
// borrar aqui) para que la limpieza de citas quede a cargo de quien
// conoce el motivo del borrado.
export async function deleteSubgestor(
  managerName: string,
  subgestorId: string
): Promise<boolean> {
  await ensureMigrated();
  await ensureManagerTokens();
  const s = store();
  const managers = await getManagers();
  const idx = managers.findIndex((m) => m.name === managerName);
  if (idx === -1) return false;
  const list = managers[idx].subgestores || [];
  const filtered = list.filter((sg) => sg.id !== subgestorId);
  if (filtered.length === list.length) return false;
  managers[idx] = { ...managers[idx], subgestores: filtered };
  await s.setJSON("managers", managers);
  return true;
}

// Busca a que manager y sub-gestor le pertenece un codigo secreto de
// sub-gestor. Es el equivalente de findManagerByToken, un nivel mas abajo.
export async function findManagerAndSubgestorByToken(
  token: string
): Promise<{ manager: ManagerRecord; subgestor: SubgestorRecord } | null> {
  if (!token) return null;
  const managers = await getManagers();
  for (const m of managers) {
    const sg = (m.subgestores || []).find((s) => s.token === token);
    if (sg) return { manager: m, subgestor: sg };
  }
  return null;
}

export async function findSubgestorById(
  managerName: string,
  subgestorId: string
): Promise<SubgestorRecord | null> {
  const managers = await getManagers();
  const mgr = managers.find((m) => m.name === managerName);
  if (!mgr) return null;
  return (mgr.subgestores || []).find((sg) => sg.id === subgestorId) || null;
}

export async function deleteManagerAndClients(name: string) {
await ensureMigrated();
await ensureManagerTokens();
const s = store();
const managers = await getManagers();
const filtered = managers.filter((m) => m.name !== name);
await s.setJSON("managers", filtered);
const clients = await getAllClients();
const toDelete = clients.filter((c: any) => c.manager === name);
for (const c of toDelete) {
await s.delete("client:" + c.id);
}
return toDelete.length;
}

// ---------------------------------------------------------------------
// LECTURA DE TODOS LOS CLIENTES (con copia rapida opcional)
//
// Cada cliente vive en su propia llave "client:<id>" (esas fichas son la
// VERDAD y nunca se tocan por esto). Leer las ~1,200 una por una tarda de 3
// a 9 segundos. La copia rapida ("clients-cache") guarda una copia de cada
// ficha junto con su "etag" (la huella que Netlify cambia cada vez que la
// ficha se escribe de nuevo). En cada lectura se pide la lista de llaves
// (con sus huellas, es 1 sola llamada) y:
//   - si la huella de una ficha es igual a la guardada -> se usa la copia;
//   - si cambio, es nueva o no estaba -> se lee de verdad (solo esa);
//   - si la ficha ya no existe -> no aparece.
// Asi el resultado SIEMPRE es identico a leer todas las fichas, sin riesgo
// de mostrar datos viejos, y no hay carreras entre guardados (la copia no
// es la fuente de verdad: se valida contra la huella en cada lectura).
// Interruptor: la copia solo se usa si "clients-cache-enabled" vale "1"
// (se cambia con POST /api/cache-mode). Si algo falla con la copia, se lee
// todo por el camino de siempre.
// ---------------------------------------------------------------------
const CACHE_KEY = "clients-cache";
const CACHE_FLAG_KEY = "clients-cache-enabled";
const CONCURRENCIA_LECTURA = 40;
let flagMemo: { v: boolean; t: number } | null = null;

async function cacheHabilitado(s: any): Promise<boolean> {
  const ahora = Date.now();
  if (flagMemo && ahora - flagMemo.t < 5000) return flagMemo.v;
  let v = false;
  try {
    v = (await s.get(CACHE_FLAG_KEY)) === "1";
  } catch (e) {
    v = false;
  }
  flagMemo = { v, t: ahora };
  return v;
}

export async function setCacheHabilitado(on: boolean) {
  const s = store();
  await s.set(CACHE_FLAG_KEY, on ? "1" : "0");
  flagMemo = null;
}

export async function getCacheHabilitado(): Promise<boolean> {
  flagMemo = null;
  return await cacheHabilitado(store());
}

// Lee las fichas pedidas por tandas de CONCURRENCIA_LECTURA a la vez.
async function leerFichas(s: any, keys: string[]): Promise<any[]> {
  const resultados: any[] = new Array(keys.length);
  let siguiente = 0;
  const trabajador = async () => {
    while (true) {
      const i = siguiente++;
      if (i >= keys.length) return;
      resultados[i] = await s.get(keys[i], { type: "json" });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCIA_LECTURA, keys.length) }, trabajador)
  );
  return resultados;
}

async function leerTodosSinCopia(s: any, blobs: any[]): Promise<any[]> {
  // Si una lectura falla, falla todo (no se devuelven datos a medias).
  const r = await leerFichas(s, blobs.map((b: any) => b.key));
  return r.filter(Boolean);
}

async function leerConCopia(s: any, blobs: any[]): Promise<any[]> {
  const t0 = Date.now();
  const copia: any = await s.get(CACHE_KEY, { type: "json" });
  const tCopia = Date.now() - t0;
  const entradas: Record<string, any> =
    copia && copia.v === 1 && copia.entries && typeof copia.entries === "object"
      ? copia.entries
      : {};

  const resultados: any[] = new Array(blobs.length);
  const faltan: number[] = [];
  blobs.forEach((b: any, i: number) => {
    const e = entradas[b.key];
    if (e && e.etag === b.etag && e.data) resultados[i] = e.data;
    else faltan.push(i);
  });

  const t1 = Date.now();
  const leidas = await leerFichas(s, faltan.map((i) => blobs[i].key));
  const tFichas = Date.now() - t1;
  faltan.forEach((i, j) => {
    resultados[i] = leidas[j];
  });

  // Se reescribe la copia solo si hubo cambios (fichas nuevas/cambiadas o
  // fichas borradas). Si falla el guardado de la copia, no importa: los
  // datos ya estan leidos bien.
  const keysVivas = new Set(blobs.map((b: any) => b.key));
  const sobran = Object.keys(entradas).some((k) => !keysVivas.has(k));
  if (faltan.length > 0 || sobran) {
    try {
      const nuevas: Record<string, any> = {};
      blobs.forEach((b: any, i: number) => {
        if (resultados[i]) nuevas[b.key] = { etag: b.etag, data: resultados[i] };
      });
      await s.setJSON(CACHE_KEY, { v: 1, entries: nuevas });
    } catch (e: any) {
      console.warn("CACHE: no se pudo guardar la copia:", e?.message);
    }
  }
  console.log(
    `CACHE: copia leida ${tCopia}ms, ${faltan.length} fichas cambiadas/nuevas leidas ${tFichas}ms, ${blobs.length} en total`
  );
  return resultados.filter(Boolean);
}

export async function getAllClients(opts?: { forzarCopia?: boolean; sinCopia?: boolean }): Promise<any[]> {
  await ensureMigrated();
  const s = store();
  const t0 = Date.now();
  const { blobs } = await s.list({ prefix: "client:" });
  const tLista = Date.now() - t0;
  const usarCopia = opts?.sinCopia ? false : opts?.forzarCopia ? true : await cacheHabilitado(s);
  let resultado: any[];
  if (usarCopia) {
    try {
      resultado = await leerConCopia(s, blobs);
    } catch (e: any) {
      console.warn("CACHE: fallo la lectura con copia, se lee todo de nuevo:", e?.message);
      resultado = await leerTodosSinCopia(s, blobs);
    }
  } else {
    resultado = await leerTodosSinCopia(s, blobs);
  }
  console.log(
    `LECTURA clientes: lista ${tLista}ms, total ${Date.now() - t0}ms, ${resultado.length} clientes, copia ${usarCopia ? "SI" : "no"}`
  );
  return resultado;
}

export async function getClient(id: string): Promise<any> {
await ensureMigrated();
const s = store();
return await s.get("client:" + id, { type: "json" });
}

export async function saveClient(client: any) {
await ensureMigrated();
const s = store();
await s.setJSON("client:" + client.id, client);
return client;
}

export async function deleteClient(id: string) {
await ensureMigrated();
const s = store();
await s.delete("client:" + id);
}

export function normName(n: any) {
return (n || "")
.toString()
.trim()
.toLowerCase()
.normalize("NFD")
.replace(/[̀-ͯ]/g, "")
.replace(/\s+/g, " ");
}

export function normPhone(p: any) {
return (p || "").toString().replace(/\D/g, "").slice(-10);
}

export function normDireccion(d: any) {
return (d || "")
.toString()
.trim()
.toLowerCase()
.normalize("NFD")
.replace(/[̀-ͯ]/g, "")
.replace(/\s+/g, " ");
}

export function newId() {
return "c" + Date.now() + Math.floor(Math.random() * 1000);
}

export function findDuplicate(clients: any[], nombre: any, telefono: any, excludeId: any) {
const nn = normName(nombre);
const np = normPhone(telefono);
return clients.find(
(c: any) =>
c.id !== excludeId &&
normName(c.nombre) === nn &&
np &&
normPhone(c.telefono) === np
);
}

// Duplicado "amplio": alcanza con que UNO solo de los tres datos
// coincida (nombre, telefono O direccion) para considerarlo duplicado.
// Esto es MAS estricto que findDuplicate (que exige nombre Y telefono
// juntos). Se usa unicamente cuando el ADMINISTRADOR agrega o edita un
// cliente a mano (formulario manual o "Pegar y cargar con IA"), para
// que Omar nunca pueda cargar sin querer el mismo cliente dos veces.
// Las citas que llegan solas por el Webhook de GoHighLevel (ver
// appointment.mts) siguen usando findDuplicate, la version mas
// estricta: asi no se pierde una cita real solo porque compartio
// telefono o direccion con otro cliente distinto (por ejemplo, dos
// integrantes de la misma familia).
export function findDuplicateAmplio(
clients: any[],
nombre: any,
telefono: any,
direccion: any,
excludeId: any
) {
const nn = normName(nombre);
const np = normPhone(telefono);
const nd = normDireccion(direccion);
return clients.find(
(c: any) =>
c.id !== excludeId &&
((nn && normName(c.nombre) === nn) ||
(np && normPhone(c.telefono) === np) ||
(nd && normDireccion(c.direccion) === nd))
);
}

// ---- Choque de horario (reasignar manager / derivar sub-gestor) ----
// Interpreta fechaCita igual que el frontend (public/app-web.js,
// parseFechaCita), para poder comparar horarios tambien del lado del
// servidor. Si no se puede leer la fecha, no arriesga: devuelve null.
export function parseFechaCita(str: any): Date | null {
  if (!str) return null;
  const s = str.toString().trim();
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    const [, d, mo, y, h, mi, se] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se || 0));
    return isNaN(dt.getTime()) ? null : dt;
  }
  const dt2 = new Date(s);
  return isNaN(dt2.getTime()) ? null : dt2;
}

const UNA_HORA_MS = 60 * 60 * 1000;

function formatHoraChoque(dt: Date): string {
  return String(dt.getHours()).padStart(2, "0") + ":" + String(dt.getMinutes()).padStart(2, "0");
}

// Revisa si, entre las citas que YA tiene el receptor (deben venir
// pre-filtradas por quien llama: solo las de un manager sin sub-gestor
// asignado, o solo las de un sub-gestor puntual), hay alguna a una hora
// o menos de distancia de "fechaCita". Se usa para avisar de un choque
// de horario ANTES de reasignar/derivar una cita. Si no se puede leer
// alguna de las dos fechas, esa comparacion se ignora (mejor no marcar
// un choque que no se puede confirmar con certeza).
export function buscarChoqueHorario(
  citasDelReceptor: any[],
  fechaCita: any
): { hora: string } | null {
  const target = parseFechaCita(fechaCita);
  if (!target) return null;
  for (const c of citasDelReceptor) {
    const otro = parseFechaCita(c.fechaCita);
    if (!otro) continue;
    if (Math.abs(otro.getTime() - target.getTime()) <= UNA_HORA_MS) {
      return { hora: formatHoraChoque(otro) };
    }
  }
  return null;
}
