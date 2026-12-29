import type { Context, Config } from "@netlify/functions";
import { getAllClients, saveClient, normPhone } from "./_store-helpers.mts";

// AVISO DE "EL CLIENTE LLAMO / ESCRIBIO".
//
// GoHighLevel (GHL) llama a esta direccion cuando un cliente llama al numero de
// Quantica360 o le manda un SMS. Aqui solo se busca al cliente por su telefono y se
// le pone una marca ("llamoPendiente") para que en el calendario de la app aparezca
// el circulo rojo con el telefonito. La marca se quita con el boton "Ya lo atendi"
// (ruta /api/atendido en api.mts).
//
// Reglas de seguridad:
//  - Solo escribe en las fichas de los clientes que coinciden por telefono, y solo
//    los campos llamo* (nada de estado, fecha, manager, sub-gestor, etc.).
//  - Si no hay ningun cliente con ese telefono, no pasa nada (responde ok, marcados:0).
//  - Se protege con un codigo en la direccion (igual que /api/appointment).

function json(body: any, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
    },
  });
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const url = new URL(req.url);
  // El codigo vive en Netlify (CONTACTO_TOKEN); el de respaldo es el que usa el workflow de GHL.
  const expected = (globalThis as any).Netlify?.env?.get("CONTACTO_TOKEN") || "Q360-Llamo-f09d050ef89a8bc6a93e";
  const provided = url.searchParams.get("token") || req.headers.get("x-webhook-token") || "";
  if (provided !== expected) return json({ error: "unauthorized" }, 401);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const custom = body.customData || {};
  const limpiar = (v: any) => {
    const t = (v || "").toString().trim();
    return t.includes("{{") ? "" : t;
  };
  const telefonoRaw = limpiar(custom.telefono) || limpiar(body.phone) || limpiar(body.telefono);
  const tel = normPhone(telefonoRaw);
  if (tel.length !== 10) {
    // Sin telefono valido no se puede ubicar al cliente. No es un error del sistema.
    console.warn("AVISO contacto-cliente: telefono vacio o invalido");
    return json({ ok: true, marcados: 0, motivo: "telefono_invalido" });
  }

  const tipoRaw = (limpiar(custom.tipo) || limpiar(body.tipo)).toLowerCase();
  const tipo = tipoRaw.includes("sms") || tipoRaw.includes("mensaje") || tipoRaw.includes("texto") ? "sms" : "llamada";

  // Texto del SMS (si el cliente escribio). Se corta a 500 letras para no guardar de mas.
  const mensaje = tipo === "sms" ? (limpiar(custom.mensaje) || limpiar(body.message?.body) || limpiar(body.mensaje)).slice(0, 500) : "";

  const todos = await getAllClients();
  const coincidencias = todos.filter((c: any) => normPhone(c.telefono) === tel);
  const ahora = Date.now();
  let marcados = 0;
  for (const c of coincidencias) {
    const actualizado = {
      ...c,
      llamoPendiente: true,
      llamoEn: ahora,
      llamoTipo: tipo,
      // Si ahora llamo (sin texto), se conserva el ultimo mensaje pendiente; si escribio, se reemplaza.
      llamoMensaje: tipo === "sms" ? mensaje : (c.llamoPendiente ? c.llamoMensaje || "" : ""),
      llamoVeces: c.llamoPendiente ? (Number(c.llamoVeces) || 1) + 1 : 1,
    };
    await saveClient(actualizado);
    marcados++;
  }
  console.log("contacto-cliente", JSON.stringify({ tipo, marcados }));
  return json({ ok: true, marcados });
};

export const config: Config = {
  path: "/api/contacto-cliente",
};
