# Invierte Despierto · Mercado Pago Checkout Pro

Backend Node.js (sin dependencias web adicionales, solo `mongoose`) que sirve el sitio de Invierte Despierto y gestiona pagos con **Mercado Pago Checkout Pro**. Sigue la misma estructura que el proyecto de Impulsa Ideas, pero sin planes, productos, textos ni datos de Impulsa Ideas.

## Planes

| Clave | Plan | Precio | Entrega |
| --- | --- | --- | --- |
| `esencial` | Informe Esencial | $99.900 CLP | máx. 3 días hábiles |
| `detallado` | Informe Detallado | $149.000 CLP | máx. 5 días hábiles |

Los precios se definen solo en `services/mercadopago.js`; el navegador únicamente envía la clave del plan.

## Estructura

```text
server.js                     Servidor HTTP, rutas y validación productiva
services/mercadopago.js       Preferencias Checkout Pro y consulta de pagos
routes/mercadopagoWebhook.js  Webhook firmado que confirma pagos
routes/formSubmission.js      Formulario de diagnóstico vía Resend
models/Order.js               Orden en MongoDB (colección invierte_despierto_orders)
public/index.html             Landing y botones de pago
public/formulario.html        Formulario habilitado solo con orden pagada
vendor/html2pdf.bundle.min.js Generación local del PDF del formulario
```

## Endpoints

| Método | Ruta | Descripción |
| --- | --- | --- |
| `POST` | `/api/checkout/esencial` · `/api/checkout/detallado` | Crea la orden y la preferencia; responde `checkout_url`. |
| `POST` | `/webhooks/mercadopago` | Webhook de Mercado Pago (`https://inviertedespierto.cl/webhooks/mercadopago`). |
| `GET` | `/api/orders/invierte-<plan>-<uuid>/status` | `authorized: true` solo con pago aprobado confirmado por webhook. |
| `POST` | `/api/formulario/enviar` | JSON `{orderRef, planKey, customerName, customerEmail, answers, pdfBase64, files[]}`; `pdfBase64` es obligatorio. El PDF se genera en el navegador (máx. 8 MB) y se envía con los adjuntos adicionales (máx. 8 archivos, 8 MB c/u; conjunto hasta 25 MB; PDF, imágenes, Word, Excel). |
| `GET` | `/health` | Salud del servicio (200 con MongoDB conectado). |

## Despliegue en Render

1. Sube el proyecto a un repositorio privado y crea un **Web Service** (o usa `render.yaml`). Runtime Node, build `npm install`, start `npm start`, health check `/health`.
2. Configura las variables en **Environment** (ver `.env.example`). Render entrega `PORT` automáticamente.
3. Dominio: agrega `inviertedespierto.cl` en Render y sigue sus instrucciones DNS. No cambies los MX de Google Workspace.
4. Si usarás el dominio de Render antes del dominio propio, pon ese host en `FRONTEND_BASE_URL` y agrégalo a `ALLOWED_FRONTEND_HOSTS` (por ejemplo `prod-invierte-despierto.onrender.com,inviertedespierto.cl`). Actualiza `MP_WEBHOOK_URL` con la misma base.

## Mercado Pago

1. En Mercado Pago > Tus integraciones > Credenciales de producción, copia el **Access Token** `APP_USR-…` en `MP_ACCESS_TOKEN`.
2. En la aplicación > Webhooks, registra `https://inviertedespierto.cl/webhooks/mercadopago` para el evento **Pagos** y copia el secreto en `MP_WEBHOOK_SECRET`.
3. El backend valida `x-signature` (HMAC-SHA256), consulta el pago en la API, exige `live_mode: true`, monto y moneda `CLP` iguales a la orden y referencia conocida antes de marcar la orden como pagada.
4. `success` vuelve a `/formulario.html?resultado=pago_exitoso&plan=…&order=…`; `pending` y `failure` vuelven a `/#precio`.

**Solo producción:** el servidor no arranca sin `MP_ENVIRONMENT=production`, `APP_ENV/NODE_ENV=production`, token `APP_USR-`, `MONGODB_URI`, `MP_WEBHOOK_SECRET`, `MP_WEBHOOK_URL` HTTPS en el mismo origen del sitio, `FRONTEND_BASE_URL` HTTPS permitido, `CONTACT_EMAIL`, `RESEND_API_KEY` y `RESEND_FROM_EMAIL`. Así la aplicación no puede reportarse lista para producción si está incompleto el envío de formularios.

## MongoDB Atlas

Usa una base de datos distinta a la de Impulsa Ideas (por ejemplo `inviertedespierto`). La colección se llama `invierte_despierto_orders`, de modo que incluso en el mismo cluster no se mezclan órdenes.

## Resend

El formulario de diagnóstico genera una copia PDF visual del formulario rellenado y la envía adjunta junto con las respuestas y documentos seleccionados a `CONTACT_EMAIL` (en producción `contacto@inviertedespierto.cl`) con `RESEND_FROM_EMAIL` como remitente (debe pertenecer a un dominio verificado en Resend), `reply_to` con el correo del cliente y los adjuntos. Antes de enviar, el servidor vuelve a verificar en MongoDB que la orden esté pagada y que el plan coincida.

## Publicar en Git y Render

1. Sube el contenido de este proyecto a la raíz de un repositorio Git privado. No subas `.env` ni credenciales; `.gitignore` bloquea `.env*` y solo permite las dos plantillas de ejemplo.
2. Conecta ese repositorio a un **Web Service** de Render o crea el servicio con `render.yaml` (servicio `prod-invierte-despierto`, plan Starter).
3. Antes del primer despliegue, completa en Render > Environment: `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MONGODB_URI`, `RESEND_API_KEY` y `RESEND_FROM_EMAIL`. Conserva `FRONTEND_BASE_URL=https://inviertedespierto.cl`, `MP_WEBHOOK_URL=https://inviertedespierto.cl/webhooks/mercadopago` y `CONTACT_EMAIL=contacto@inviertedespierto.cl`.
4. Conecta el dominio HTTPS en Render y verifica DNS. El endpoint de salud debe devolver 200 en `https://inviertedespierto.cl/health` una vez conectado MongoDB.
5. Registra la misma URL HTTPS de webhook en Mercado Pago y usa su firma secreta en Render.

No se incluyen credenciales reales en Git. El proyecto queda apuntado a producción, pero el checkout no podrá operar hasta ingresar las credenciales reales en Render y confirmar la configuración DNS del dominio.

## Checklist de salida

- [ ] `GET /health` devuelve `ok: true` y `database_connected: true`.
- [ ] Botones de precio redirigen al checkout de Mercado Pago (`www.mercadopago.cl`).
- [ ] Pago real de bajo monto: webhook recibido, orden `paid`, formulario habilitado.
- [ ] Pago rechazado o pendiente no habilita el formulario.
- [ ] Correo del formulario incluye el PDF visual completado y los adjuntos adicionales en `CONTACT_EMAIL`.
- [ ] Probar en computador y móvil.
