// CONTROL DE ACCESO.
//
// Antes, un pedido SIN codigo de link se trataba como administrador: cualquiera que
// supiera la direccion podia leer, cambiar o borrar todo. Ahora hay tres llaves:
//   - link personal (manager o sub-gestor): igual que siempre, no cambia nada.
//   - sesion de administrador (encabezado x-admin-sesion): se obtiene en /api/entrar con
//     la clave ADMIN_CLAVE. Cambiar esa clave en Netlify cierra todas las sesiones.
//   - llave de lectura (encabezado x-llave-lectura): para las automatizaciones. SOLO sirve
//     para GET /api/data; no puede cambiar ni borrar nada.
//
// Variables en Netlify:
//   ADMIN_CLAVE       clave del administrador
//   LLAVES_LECTURA    nombre:llave,nombre:llave (una por automatizacion, 24+ caracteres)
//   PROTECCION        "activa" = se exige. Cualquier otro valor = MODO AVISO: deja pasar
//                     como antes y anota en los registros quien entro sin llave.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getStore } from "@netlify/blobs";

const DIAS_SESION = 90;
const MAX_FALLOS = 10;
const VENTANA_MS = 15 * 60 * 1000;
const env = (k: string) => (globalThis as any).Netlify?.env?.get(k) || "";
const huella = (s: string) => createHash("sha256").update(s).digest();
const iguales = (a: string, b: string) => timingSafeEqual(huella(a), huella(b));
const firmar = (vence: string) => createHmac("sha256", env("ADMIN_CLAVE")).update("sesion:" + vence).digest("base64url");

export const proteccionActiva = () => env("PROTECCION") === "activa";

export function sesionValida(sesion: string): boolean {
  const [vence, firma] = (sesion || "").split(".");
  return !!env("ADMIN_CLAVE") && !!firma && Number(vence) > Date.now() && iguales(firma, firmar(vence));
}

function llaveDeLectura(llave: string): string | null {
  if (!llave) return null;
  for (const par of env("LLAVES_LECTURA").split(",")) {
    const i = par.indexOf(":");
    const nombre = par.slice(0, i).trim(), valor = par.slice(i + 1).trim();
    if (i > 0 && valor.length >= 24 && iguales(llave, valor)) return nombre;
  }
  return null;
}

export async function entrar(req: Request, clave: string) {
  if (!env("ADMIN_CLAVE")) return { status: 503, body: { error: "falta_configurar", message: "Falta ADMIN_CLAVE en Netlify." } };
  const s = getStore({ name: "gestion-managers-intentos", consistency: "strong" });
  const ip = huella(req.headers.get("x-nf-client-connection-ip") || "desconocida").toString("hex").slice(0, 24);
  const previo: any = await s.get(ip, { type: "json" });
  const vigente = previo && Date.now() - previo.desde < VENTANA_MS ? previo : null;
  if (vigente && vigente.fallos >= MAX_FALLOS) return { status: 429, body: { error: "demasiados_intentos", message: "Demasiados intentos. Espera 15 minutos." } };
  if (!iguales(clave, env("ADMIN_CLAVE"))) {
    await s.setJSON(ip, { desde: vigente ? vigente.desde : Date.now(), fallos: (vigente ? vigente.fallos : 0) + 1 });
    return { status: 401, body: { error: "clave_incorrecta", message: "Clave incorrecta." } };
  }
  const vence = String(Date.now() + DIAS_SESION * 24 * 3600 * 1000);
  return { status: 200, body: { ok: true, sesion: vence + "." + firmar(vence) } };
}

// Decide si el pedido puede pasar. OJO: el codigo personal se lee del MISMO lugar que lo
// leen las rutas de api.mts (la direccion en GET/DELETE, el cuerpo en POST). Si se leyera
// de los dos lados, alguien podria poner un codigo falso en uno para saltarse el control.
export async function revisarAcceso(req: Request, path: string): Promise<{ permitido: boolean; soloLectura: boolean }> {
  const url = new URL(req.url);
  if (sesionValida(req.headers.get("x-admin-sesion") || "")) return { permitido: true, soloLectura: false };

  let codigo = "";
  if (req.method === "POST") {
    const cuerpo: any = await req.clone().json().catch(() => null);
    codigo = ((cuerpo && cuerpo.token) || "").toString().trim();
  } else {
    codigo = url.searchParams.get("token") || "";
  }
  // Con codigo personal, la ruta misma comprueba que exista y que puede hacer. /api/parse no
  // lo comprueba, asi que ahi no cuenta.
  if (codigo && path !== "/api/parse") return { permitido: true, soloLectura: false };

  if (req.method === "GET" && path === "/api/data" && llaveDeLectura(req.headers.get("x-llave-lectura") || "")) {
    return { permitido: true, soloLectura: true };
  }
  if (proteccionActiva()) return { permitido: false, soloLectura: false };

  // Modo aviso: sin nombres, telefonos ni direcciones IP; solo lo necesario para reconocer
  // que automatizacion falta por cambiar.
  console.warn("SIN LLAVE: " + req.method + " " + path + " | navegador: " + (req.headers.get("sec-fetch-site") ? "si" : "no") +
    " | programa: " + (req.headers.get("user-agent") || "-").slice(0, 90));
  return { permitido: true, soloLectura: false };
}
