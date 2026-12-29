import type { Context, Config } from "@netlify/functions";
import {
getAllClients,
getManagers,
saveClient,
addManagerIfMissing,
findDuplicate,
newId,
normName,
parseFechaCita,
} from "./_store-helpers.mts";
import { mensajeAvisoAsignacion, enviarAvisoAsignacion } from "./_avisos.mts";

function json(body: any, status = 200) {
return new Response(JSON.stringify(body), {
status,
headers: {
"content-type": "application/json",
"cache-control": "no-store, no-cache, must-revalidate, max-age=0",
},
});
}

const LAUNCHER_API = "https://calendarios-managers-quantica360.netlify.app/api/managers";

// Saca el calendarId final de un link de booking, ej:
// https://api.leadconnectorhq.com/widget/booking/54Gonho9iMIzHsEoZCYF -> 54Gonho9iMIzHsEoZCYF
function calendarIdFromUrl(u: string): string {
if (!u) return "";
const parts = u.split("/").filter(Boolean);
return parts[parts.length - 1] || "";
}

// Lista de estados de EE.UU. (abreviatura -> nombre completo). Se usa
// SOLO para identificar en que estado vive un cliente cuando la cita
// viene de uno de los 2 calendarios "compartidos" (Water Quality
// Assessment / RP), y asi decidir si hay que mandarlo a un manager
// especifico en vez del manager normal de ese calendario.
const US_STATES: Record<string, string> = {
AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California",
CO: "Colorado", CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia",
HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa",
KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri",
MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey",
NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio",
OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina",
SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont",
VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
DC: "District of Columbia",
};

// Intenta identificar el estado (ej. "PA", "OH") a partir del texto libre
// de la direccion completa. Devuelve la abreviatura en mayusculas, o null
// si no se pudo identificar con confianza. NUNCA "adivina" a la fuerza:
// si no hay una senal clara, prefiere devolver null.
function detectUSState(direccion: string): string | null {
if (!direccion) return null;

// Metodo 1 (el mas confiable): formato clasico de direccion de EE.UU,
// "Calle, Ciudad, XX 12345" -> buscamos una abreviatura de 2 letras
// pegada justo antes de un codigo postal de 5 digitos, y la validamos
// contra la lista real de estados (para no confundir "St" u otra cosa).
const zipMatch = direccion.match(/\b([A-Za-z]{2})\b[\s,]+\d{5}(-\d{4})?\b/);
if (zipMatch) {
const abbr = zipMatch[1].toUpperCase();
if (US_STATES[abbr]) return abbr;
}

// Metodo 2 (respaldo): buscamos el nombre completo del estado como
// palabra completa en cualquier parte del texto (ej. "Pennsylvania"),
// ignorando tildes y mayusculas.
const normalized = direccion
.normalize("NFD")
.split("")
.filter((ch) => { const code = ch.codePointAt(0) || 0; return code < 768 || code > 879; })
.join("")
.toLowerCase();
for (const abbr of Object.keys(US_STATES)) {
const name = US_STATES[abbr].toLowerCase();
const re = new RegExp("\\b" + name + "\\b");
if (re.test(normalized)) return abbr;
}

return null;
}

// Reglas de reasignacion automatica por estado, SOLO para estos 2
// calendarios compartidos (reciben citas de clientes de zonas distintas).
// Si el calendario de la cita no esta en esta lista, o el estado
// detectado no esta en la lista de ese calendario, no se toca nada: se
// usa el manager normal de siempre.
const REGLAS_ESTADO_POR_CALENDARIO: Record<string, Record<string, string>> = {
// Water Quality Assessment
"38mQym1YLkX4RdLT0Gmc": {
PA: "Carlos Rosario",
OH: "Carlos Buenaventura",
WI: "Carlos Buenaventura",
MI: "Carlos Buenaventura",
},
// Water Quality Assessment CB (calendario de Carlos Buenaventura): las citas de Carolina del Norte se graban en Water Booking (Omar) y el aviso le llega a Omar, no a Carlos
"e80ixeStZjj5YxbTfo5E": {
NC: "Water Booking",
},
// Water Quality Assessment RP
"A5AyPCIXAZoOQsBnBj3K": {
PA: "Carlos Rosario",
OH: "Carlos Buenaventura",
WI: "Carlos Buenaventura",
MI: "Carlos Buenaventura",
},
};

// Estados en los que un cliente que ya existe puede "reagendar" desde
// GHL (ver el bloque de duplicados mas abajo). Los demas ("Vendido
// pendiente de pago", "Pagado", "No se vendió") son cierres y no se tocan.
const ESTADOS_REAGENDABLES = ["No atendió", "Activo", "Pendiente", "Reprogramado"];

// Dos fechas de cita se consideran la MISMA si son el mismo texto, o si
// ambas se pueden leer y caen en el mismo instante (por si GHL manda la
// misma cita escrita en otro formato). Asi no se marca "Reprogramado" a
// un cliente que en realidad no cambio su cita.
function mismaFechaCita(guardada: any, nueva: string): boolean {
const a = (guardada || "").toString().trim();
const b = (nueva || "").toString().trim();
if (a === b) return true;
const da = parseFechaCita(a);
const db = parseFechaCita(b);
return !!(da && db && da.getTime() === db.getTime());
}

// Si GHL manda una etiqueta sin resolver (ej. "{{contact.cargado_por}}"),
// la tratamos como vacia.
function limpiarEtiqueta(v: any): string {
const t = (v || "").toString().trim();
return t.includes("{{") ? "" : t;
}

async function managerFromCalendarId(calendarId: string): Promise<string> {
if (!calendarId) return "";
try {
const r = await fetch(LAUNCHER_API);
if (!r.ok) return "";
const list = (await r.json()) as { name: string; url: string }[];
// 1) Primero la coincidencia exacta (como siempre).
const exacto = list.find((m) => calendarIdFromUrl(m.url) === calendarId);
if (exacto) return exacto.name;
// 2) RED DE SEGURIDAD: si el codigo guardado en la lista tiene un error
// de tipeo en caracteres parecidos (0/O, 1/l/I, 8/B), lo reconocemos igual.
// Solo se usa si hay UN SOLO manager que coincide; si hay duda, no se adivina.
const parecido = (s: string) =>
s.toLowerCase().replace(/[0]/g, "o").replace(/[1i]/g, "l").replace(/8/g, "b");
const objetivo = parecido(calendarId);
const candidatos = list.filter((m) => parecido(calendarIdFromUrl(m.url)) === objetivo);
const nombres = Array.from(new Set(candidatos.map((m) => m.name)));
if (nombres.length === 1) {
console.warn("AVISO: calendarId reconocido por parecido (revisar el link en el launcher).", JSON.stringify({ calendarId, manager: nombres[0] }));
return nombres[0];
}
return "";
} catch {
return "";
}
}

export default async (req: Request, context: Context) => {
if (req.method !== "POST") {
return json({ error: "method_not_allowed" }, 405);
}

const url = new URL(req.url);
// El codigo del webhook vive en Netlify (APPOINTMENT_TOKEN). El de respaldo se quita cuando
// GoHighLevel ya use el nuevo.
const expected = Netlify.env.get("APPOINTMENT_TOKEN") || "Q360-Citas-8f2k91";
const providedQuery = url.searchParams.get("token") || "";
const providedHeader = req.headers.get("x-webhook-token") || "";
const provided = providedQuery || providedHeader;
if (provided !== expected) {
return json({ error: "unauthorized" }, 401);
}

let body: any;
try {
body = await req.json();
} catch {
return json({ error: "invalid_json" }, 400);
}

const customData = body.customData || {};
const calendarIdRaw =
(body.calendar && body.calendar.id) || customData.calendarId || "";
const calendarId = calendarIdFromUrl(calendarIdRaw.toString().trim());

const nombre = (customData.nombre || body.full_name || "").toString().trim();
const telefono = (customData.telefono || body.phone || "").toString().trim();
const direccion = (customData.direccion || body.full_address || "").toString().trim();
const fechaCita = (
customData.fechaCita ||
(body.calendar && body.calendar.startTime) ||
""
).toString().trim();
const idioma = (customData.idioma || "").toString().trim();
const notas = (customData.notas || "").toString().trim();

// FUENTE DE LA CITA (de donde salio el cliente). Se decide UNA sola vez,
// cuando el cliente se crea, y despues nunca cambia (ni al reagendar, ni
// al derivar a un sub-gestor). Es la base para saber que citas son de
// Omar y cuales las consiguio un sub-gestor por su cuenta.
// - cargadoPor: llega lleno SOLO cuando la cita se agendo desde Quantica
//   Rutas, cuyo boton "Cita efectiva" agrega ?cargado_por=<nombre> al link
//   del calendario. GHL lo guarda en el campo escondido "Cargado por" del
//   formulario y el workflow lo manda aca.
// - calendarName: el nombre del calendario de GHL por donde entro la cita.
// (Las etiquetas sin resolver se limpian con limpiarEtiqueta, arriba.)
const cargadoPor = limpiarEtiqueta(customData.cargadoPor);
const calendarName = limpiarEtiqueta(customData.calendarName);
const fuenteTipo = cargadoPor ? "subgestor" : "calendario";
const fuente = cargadoPor || calendarName || "Calendario (nombre no recibido)";

const managerDirecto = (customData.manager || "").toString().trim();

// REASIGNACION AUTOMATICA POR ESTADO (solo calendarios compartidos):
// Si esta cita vino de "Water Quality Assessment" o su version RP,
// revisamos en que estado de EE.UU. vive el cliente (leyendo su
// direccion) para decidir si hay que mandarla a un manager especifico
// en vez del manager normal de ese calendario.
let manager = "";
let necesitaRevision = false;
const reglasDeEsteCalendario = REGLAS_ESTADO_POR_CALENDARIO[calendarId];
if (reglasDeEsteCalendario) {
const estadoDetectado = detectUSState(direccion);
if (estadoDetectado && reglasDeEsteCalendario[estadoDetectado]) {
// Estado detectado con confianza y esta en la lista de este
// calendario: se reasigna al manager que corresponde.
manager = reglasDeEsteCalendario[estadoDetectado];
} else if (!estadoDetectado) {
// No pudimos leer el estado con confianza en la direccion. NO
// adivinamos: dejamos que siga el flujo normal de abajo, pero
// marcamos el cliente para que Omar lo revise a mano, y dejamos
// aviso en los registros (Netlify > Logs) para poder auditarlo.
necesitaRevision = true;
console.warn(
"AVISO: no se pudo identificar el estado en la direccion de una cita de calendario compartido.",
JSON.stringify({ calendarId, direccion })
);
}
// Si se detecto un estado pero no esta en la lista de este
// calendario (ej. PA en el calendario RP), no se hace nada especial
// aqui: sigue el flujo normal de abajo, sin marcar revision.
}

if (!manager) {
manager = managerDirecto || (await managerFromCalendarId(calendarId));
}

// BLINDAJE CONTRA TILDES: el nombre del manager puede llegar escrito
// un poco distinto al que ya esta guardado (ej. "Angel Cadenas" sin
// tilde, en vez de "Angel Cadenas"). Si eso pasa y no lo corregimos,
// el cliente se guarda igual, pero queda "invisible" en el link
// personal de ese manager (porque el link compara el nombre exacto).
// Aqui buscamos si el nombre que llego (sea el normal o el reasignado
// por estado) coincide, ignorando tildes y mayusculas, con un manager
// que YA existe, y si es asi usamos el nombre EXACTO que ya esta
// guardado, para que el cliente quede visible desde el primer momento.
if (manager) {
const existingManagers = await getManagers();
const matched = existingManagers.find(
(m) => normName(m.name) === normName(manager)
);
if (matched) manager = matched.name;
}

// DESVIO TEMPORAL (1-dic-2026): las citas que irian a Carmen Valdez se graban
// en Water Booking (Omar) y el aviso SMS le llega a Omar, no a ella.
// Para quitarlo: borrar la linea de Carmen Valdez de esta lista.
const DESVIOS_TEMPORALES: Record<string, string> = {
"carmen valdez": "Water Booking",
};
if (manager) {
const destinoDesvio = DESVIOS_TEMPORALES[normName(manager)];
if (destinoDesvio) {
const mgrDestino = (await getManagers()).find((m) => normName(m.name) === normName(destinoDesvio));
manager = mgrDestino ? mgrDestino.name : destinoDesvio;
}
}

if (!manager || !nombre) {
return json(
{
error: "missing_fields",
debug: {
nombreRecibido: nombre || "(vacio)",
calendarIdRecibidoCrudo: calendarIdRaw || "(vacio)",
calendarIdExtraido: calendarId || "(vacio)",
managerEncontrado: manager || "(no encontrado)",
cuerpoCompletoRecibido: JSON.stringify(body),
},
},
400
);
}

// AVISO DE SEGURIDAD (blindaje): si idioma o fechaCita llegan vacios,
// lo anotamos en los registros de la funcion (Netlify > Logs) para
// detectar rapido si algo cambio en GHL (el trigger, el mapeo de
// customData, etc.) y esto se rompio de nuevo.
if (!idioma || !fechaCita) {
console.warn(
"AVISO: llego una reserva con datos incompletos.",
JSON.stringify({
nombre,
idioma_vacio: !idioma,
fechaCita_vacia: !fechaCita,
})
);
}

// Nos aseguramos de que el manager quede registrado (si ya existe, no
// hace nada). Esto es de muy bajo riesgo porque casi nunca escribe:
// solo escribe cuando aparece un manager que todavia no esta en la lista.
await addManagerIfMissing(manager);

// Revisamos si ya existe un cliente igual (mismo nombre + telefono).
// Esto es solo LECTURA, asi que nunca puede chocar con otro guardado.
const existingClients = await getAllClients();
const dupe = findDuplicate(existingClients, nombre, telefono, null);
if (dupe) {
// CLIENTE QUE REAGENDA: si el cliente ya existe, la fecha que llega es
// distinta a la guardada y todavia esta "en juego" (no se cerro con
// venta/pago/no venta), actualizamos su cita en vez de ignorarla. Esto
// pasa, por ejemplo, cuando reagenda desde el link del SMS de
// recuperacion de "No atendió".
// - El estado pasa a "Reprogramado": asi la recuperacion por SMS deja
//   de mandarle mensajes (solo actua sobre "No atendió", ver
//   debeEnviarAhora en _recuperacion.mts).
// - Se conserva SIEMPRE el manager actual del cliente (y su
//   sub-gestor), aunque la cita nueva haya llegado por el calendario de
//   otro manager.
// - Se conserva todo lo demas; direccion, idioma y calendarId solo se
//   reemplazan si llegan con datos.
// Si el estado es "Vendido pendiente de pago", "Pagado" o "No se
// vendió", o la fecha llega vacia o es la misma, no se toca nada.
if (
ESTADOS_REAGENDABLES.includes(dupe.estado) &&
fechaCita &&
!mismaFechaCita(dupe.fechaCita, fechaCita)
) {
const updated = {
...dupe,
fechaCita,
estado: "Reprogramado",
// Marca para el circulo de "el cliente reprogramo" en el calendario de la app
// (se quita con el boton "Ya lo vi"). Guarda la fecha vieja y la nueva.
reprogramoPendiente: true,
reprogramoEn: Date.now(),
reprogramoDe: dupe.fechaCita || "",
reprogramoA: fechaCita,
...(direccion ? { direccion } : {}),
...(idioma ? { idioma } : {}),
...(calendarId ? { calendarId } : {}),
};
console.log(
"Cita reagendada para cliente existente.",
JSON.stringify({
clientId: dupe.id,
manager: dupe.manager,
estadoAnterior: dupe.estado,
fechaAnterior: dupe.fechaCita,
fechaNueva: fechaCita,
})
);
// Igual que el alta, escribe SOLO la llave de este cliente.
await saveClient(updated);
// AVISO DE REPROGRAMACION (EN/ES): le avisa por SMS al cliente, al manager y a Omar
// que la cita cambio de fecha/hora. Se manda DESPUES de guardar, en paralelo, y si
// falla (sin telefono, GHL caido, etc.) NUNCA afecta el guardado ni la respuesta a GHL.
// Si dos destinatarios comparten telefono (ej. el manager Water Booking es Omar), solo
// se manda un SMS a ese numero.
try {
const managersRep = await getManagers();
const mgrRep = managersRep.find((m: any) => m.name === updated.manager);
const destinosRep: { tel: string; msg: string }[] = [];
const vistosRep = new Set<string>();
const agregarRep = (tel: any, msg: string) => {
const d = String(tel || "").replace(/\D/g, "").slice(-10);
if (d.length !== 10 || vistosRep.has(d)) return;
vistosRep.add(d);
destinosRep.push({ tel: String(tel), msg });
};
agregarRep(telefono, mensajeReprogramacionCliente(fechaCita));
agregarRep(mgrRep && mgrRep.telefono, mensajeReprogramacionEquipo(updated, dupe.fechaCita));
agregarRep(OMAR_TELEFONO_AVISOS, mensajeReprogramacionEquipo(updated, dupe.fechaCita));
await Promise.all(destinosRep.map((d) => enviarAvisoAsignacion(d.tel, d.msg)));
} catch (e: any) {
console.warn("AVISO: no se pudo enviar el SMS de reprogramacion", e && e.message);
}
return json({ ok: true, created: false, updated: true, clientId: dupe.id });
}
return json({ ok: true, created: false, duplicate: true, clientId: dupe.id });
}

const client = {
id: newId(),
manager,
nombre,
telefono,
direccion,
fechaCita,
idioma,
notas,
estado: "Activo",
fechaPago: "",
pagoFecha: "",
pagoMonto: "",
pagoForma: "",
observaciones: "",
// Si no pudimos leer el estado del cliente con confianza (y venia de
// uno de los 2 calendarios compartidos), lo marcamos para que Omar lo
// confirme a mano, en vez de arriesgarnos a asignarlo mal.
revisar: necesitaRevision,
creadoEn: Date.now(),
// Guardamos de que calendario vino esta cita. Sirve, por ejemplo,
// para saber si un cliente vino de un calendario "compartido" entre
// varias zonas (como "Water Quality Assessment" o su version RP),
// donde el manager asignado puede necesitar corregirse despues.
calendarId,
// Fuente de la cita (ver explicacion arriba, junto a "cargadoPor").
fuente,
fuenteTipo,
cargadoPor,
calendarName,
};

// Este guardado escribe SOLO la llave de este cliente nuevo. No toca
// ninguna otra llave, asi que no puede borrar cambios que otra persona
// (o otra cita) haya guardado al mismo tiempo.
await saveClient(client);

// AVISO INMEDIATO por SMS al manager dueno del calendario, cuando se
// registra una cita NUEVA. Es el mismo aviso que ya se manda al
// reasignar o al cargar un cliente a mano desde la app. Se manda DESPUES
// de guardar, y si falla (sin telefono, GHL caido, etc.) NUNCA afecta el
// guardado ni la respuesta a GHL: enviarAvisoAsignacion no lanza error.
try {
const managersAviso = await getManagers();
const mgrAviso = managersAviso.find((m) => m.name === manager);
if (mgrAviso && mgrAviso.telefono) {
await enviarAvisoAsignacion(mgrAviso.telefono, mensajeAvisoAsignacion(client));
} else {
console.warn(
`AVISO: cita nueva para "${manager}" sin SMS inmediato: ese manager no tiene telefono cargado.`
);
}
} catch (e: any) {
console.warn("AVISO: no se pudo preparar el SMS inmediato de cita nueva", e && e.message);
}

return json({ ok: true, created: true, duplicate: false, clientId: client.id });
};

export const config: Config = {
path: "/api/appointment",
};


// ---- Aviso de reprogramacion (EN/ES) ----
const OMAR_TELEFONO_AVISOS = "+19197718397";

function fechaBilingue(fecha: string): { en: string; es: string } {
const m = String(fecha || "").match(/^(\w+),\s+(\w+)\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}:\d{2}\s*[AP]M)$/i);
const dias: Record<string, string> = { Monday: "lunes", Tuesday: "martes", Wednesday: "miércoles", Thursday: "jueves", Friday: "viernes", Saturday: "sábado", Sunday: "domingo" };
const meses: Record<string, string> = { January: "enero", February: "febrero", March: "marzo", April: "abril", May: "mayo", June: "junio", July: "julio", August: "agosto", September: "septiembre", October: "octubre", November: "noviembre", December: "diciembre" };
if (!m || !dias[m[1]] || !meses[m[2]]) return { en: String(fecha || ""), es: String(fecha || "") };
return {
en: m[1] + ", " + m[2] + " " + m[3] + ", " + m[4] + " at " + m[5],
es: dias[m[1]] + " " + m[3] + " de " + meses[m[2]] + " de " + m[4] + " a las " + m[5],
};
}

function mensajeReprogramacionCliente(fechaNueva: string): string {
const f = fechaBilingue(fechaNueva);
return "Se reprogramó su cita para el " + f.es + ".\nYour appointment has been rescheduled to " + f.en + ".";
}

function mensajeReprogramacionEquipo(cliente: any, fechaAnterior: string): string {
const f = fechaBilingue(cliente.fechaCita);
const quien = (cliente.nombre || "") + (cliente.telefono ? " " + cliente.telefono : "");
return "Se reprogramó la cita de " + quien + " para el " + f.es + ". (Antes: " + (fechaAnterior || "—") + ")\nThe appointment of " + quien + " has been rescheduled to " + f.en + ". (Previously: " + (fechaAnterior || "—") + ")";
}
