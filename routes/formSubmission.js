const crypto = require('node:crypto');
const Order = require('../models/Order');

const RECIPIENT = (process.env.CONTACT_EMAIL || 'contacto@inviertedespierto.cl').trim();
const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const ORDER_REF_PATTERN = /^invierte-(esencial|detallado)-[a-f0-9-]{36}$/i;
const VALID_PLANS = new Set(['esencial', 'detallado']);
const MAX_FILES = 8;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
const MAX_REQUEST_BYTES = 36 * 1024 * 1024;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

function json(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readJsonBody(req) {
  const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw httpError(415, 'Se esperaba contenido JSON.');

  const declaredLength = Number(req.headers['content-length'] || 0);
  if (declaredLength > MAX_REQUEST_BYTES) throw httpError(413, 'Los adjuntos superan el tamaño permitido.');

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw httpError(413, 'Los adjuntos superan el tamaño permitido.');
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'La solicitud no contiene JSON válido.');
  }
}

function getPdfBuffer(encodedPdf) {
  if (typeof encodedPdf !== 'string' || encodedPdf.length === 0) {
    throw httpError(400, 'Falta el PDF generado del formulario.');
  }
  if (encodedPdf.length > Math.ceil(MAX_PDF_BYTES * 4 / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedPdf)) {
    throw httpError(413, 'El PDF es inválido o supera el límite de 8 MB.');
  }
  const pdf = Buffer.from(encodedPdf, 'base64');
  if (pdf.length > MAX_PDF_BYTES) {
    throw httpError(413, 'El PDF supera el límite de 8 MB.');
  }
  if (pdf.length < 5 || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw httpError(400, 'El archivo recibido no es un PDF válido.');
  }
  return pdf;
}

function getAttachments(files, pdfBytes = 0) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) throw httpError(400, 'Los adjuntos tienen un formato inválido.');
  if (files.length > MAX_FILES) throw httpError(413, `Puedes adjuntar como máximo ${MAX_FILES} archivos.`);

  let total = pdfBytes;
  if (total > MAX_TOTAL_BYTES) throw httpError(413, 'El PDF supera el máximo total de adjuntos de 25 MB.');
  const attachments = [];
  for (const file of files) {
    const name = typeof file?.name === 'string' ? file.name : '';
    const type = typeof file?.type === 'string' ? file.type : '';
    const base64 = typeof file?.base64 === 'string' ? file.base64 : '';
    if (!name || !base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw httpError(400, 'Uno de los adjuntos es inválido.');
    }
    if (!ALLOWED_TYPES.has(type)) {
      throw httpError(400, 'Tipo de archivo no permitido. Aceptamos PDF, imágenes, Word y Excel.');
    }
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_FILE_BYTES) {
      throw httpError(413, 'Cada archivo puede pesar como máximo 8 MB.');
    }
    total += buffer.length;
    if (total > MAX_TOTAL_BYTES) throw httpError(413, 'Los adjuntos superan el máximo total de 25 MB.');
    attachments.push({
      filename: name.replace(/[^a-z0-9._-]/gi, '_').slice(0, 160),
      content: buffer.toString('base64'),
    });
  }
  return attachments;
}

function resendSettings() {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.RESEND_FROM_EMAIL || '').trim();
  return apiKey && from ? { apiKey, from } : null;
}

function maskEmail(email) {
  const [localPart, domain] = email.split('@');
  return `${localPart.slice(0, 1)}***@${domain}`;
}

async function sendEmailWithAttachments({ settings, orderRef, customerName, customerEmail, planName, answers, pdf, attachments, traceId }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `invierte-formulario-${orderRef}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        from: settings.from,
        to: [RECIPIENT],
        reply_to: customerEmail,
        subject: `Formulario Invierte Despierto · ${planName} · ${orderRef}`,
        text: [
          'Se recibió un formulario de diagnóstico de Invierte Despierto.',
          `Cliente: ${customerName}`,
          `Correo del cliente: ${customerEmail}`,
          `Informe: ${planName}`,
          `Orden: ${orderRef}`,
          `Documentos adicionales: ${attachments.length}`,
          '',
          'Se adjunta el PDF generado con el formulario completo.',
          'Respuestas del formulario:',
          answers,
        ].join('\n'),
        attachments: [
          { filename: `Formulario-Invierte-Despierto-${orderRef}.pdf`, content: pdf.toString('base64') },
          ...attachments,
        ],
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('Resend rechazó el correo del formulario:', {
        traceId,
        httpStatus: response.status,
        providerName: result.name,
        providerMessage: result.message,
      });
      throw httpError(502, 'El proveedor de correo no aceptó el mensaje.');
    }
    return result.id || null;
  } finally {
    clearTimeout(timeout);
  }
}

async function handleFormSubmission(req, res) {
  const traceId = crypto.randomUUID();
  let phase = 'read_request';
  let orderRef = '';
  let planKey = '';
  try {
    const payload = await readJsonBody(req);
    orderRef = typeof payload.orderRef === 'string' ? payload.orderRef.trim() : '';
    planKey = typeof payload.planKey === 'string' ? payload.planKey.trim().toLowerCase() : '';
    const customerName = typeof payload.customerName === 'string' ? payload.customerName.trim() : '';
    const customerEmail = typeof payload.customerEmail === 'string' ? payload.customerEmail.trim() : '';
    const answers = typeof payload.answers === 'string' ? payload.answers : '';

    phase = 'validate_payload';
    console.info('Formulario de Invierte Despierto recibido:', {
      traceId,
      receivedAt: new Date().toISOString(),
      planKey: planKey || null,
      orderRefSuffix: orderRef ? orderRef.slice(-8) : null,
      answersCharacters: answers.length,
    });

    if (!ORDER_REF_PATTERN.test(orderRef) || !VALID_PLANS.has(planKey)) {
      console.warn('Envío de formulario rechazado:', { traceId, phase, reason: 'invalid_order_or_plan' });
      return json(res, 400, { error: 'La referencia o el plan del formulario no son válidos.' });
    }
    if (!customerName || customerName.length > 120 || customerEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      console.warn('Envío de formulario rechazado:', { traceId, phase, reason: 'invalid_customer_fields' });
      return json(res, 400, { error: 'Revisa el nombre y el correo ingresados en el formulario.' });
    }
    if (!answers || answers.length > 200000) {
      console.warn('Envío de formulario rechazado:', { traceId, phase, reason: 'empty_or_oversized_answers' });
      return json(res, 400, { error: 'El contenido del formulario está vacío o supera el límite permitido.' });
    }

    phase = 'validate_pdf';
    const pdf = getPdfBuffer(payload.pdfBase64);
    phase = 'validate_attachments';
    const attachments = getAttachments(payload.files, pdf.length);

    phase = 'verify_paid_order';
    if (Order.db.readyState !== 1) {
      console.error('No se pudo enviar el formulario:', { traceId, phase, reason: 'database_unavailable' });
      return json(res, 503, { error: 'El servicio de órdenes no está disponible. Inténtalo más tarde.' });
    }

    const order = await Order.findOne({ externalReference: orderRef })
      .select('status fulfillmentStatus plan.key plan.name')
      .lean();
    if (!order || order.status !== 'paid' || order.fulfillmentStatus !== 'unlocked' || order.plan?.key !== planKey) {
      console.warn('Envío de formulario rechazado:', {
        traceId,
        phase,
        reason: !order ? 'order_not_found' : 'order_not_paid_or_plan_mismatch',
        planKey,
        orderRefSuffix: orderRef.slice(-8),
      });
      return json(res, 403, { error: 'No pudimos validar que esta orden esté pagada. Recarga el formulario desde tu enlace de confirmación.' });
    }

    phase = 'check_resend_config';
    const settings = resendSettings();
    if (!settings) {
      console.error('Faltan variables de Resend para enviar el formulario:', { traceId, phase, planKey });
      return json(res, 503, { error: 'El envío por correo aún no está configurado en el servidor. Contáctanos para completar el envío.' });
    }

    phase = 'send_with_resend';
    const messageId = await sendEmailWithAttachments({
      settings,
      orderRef: orderRef.replace(/[^a-z0-9-]/gi, ''),
      customerName,
      customerEmail,
      planName: order.plan.name,
      answers,
      pdf,
      attachments,
      traceId,
    });

    console.info('Resend aceptó el formulario:', {
      traceId,
      acceptedAt: new Date().toISOString(),
      orderRefSuffix: orderRef.slice(-8),
      planKey,
      recipient: RECIPIENT,
      replyTo: maskEmail(customerEmail),
      messageId,
      attachmentCount: attachments.length + 1,
      pdfBytes: pdf.length,
    });
    return json(res, 200, { sent: true, recipient: RECIPIENT, traceId });
  } catch (error) {
    const statusCode = error.statusCode || 502;
    console.error('No se pudo procesar el envío del formulario:', {
      traceId,
      phase,
      statusCode,
      planKey: planKey || null,
      orderRefSuffix: orderRef ? orderRef.slice(-8) : null,
      message: error.message,
    });
    const publicMessage = statusCode === 413 || statusCode === 415 || statusCode === 400 || statusCode === 403
      ? error.message
      : 'No se pudo enviar el formulario por correo. Inténtalo nuevamente o contáctanos.';
    return json(res, statusCode, { error: publicMessage, traceId });
  }
}

module.exports = { handleFormSubmission };
