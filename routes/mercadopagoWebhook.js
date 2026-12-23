const crypto = require('node:crypto');
const Order = require('../models/Order');
const { getPayment } = require('../services/mercadopago');

function json(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function isValidSignature(req, url) {
  const secret = (process.env.MP_WEBHOOK_SECRET || '').trim();
  const signature = req.headers['x-signature'] || '';
  const requestId = req.headers['x-request-id'] || '';
  const dataId = (url.searchParams.get('data.id') || '').toLowerCase();

  if (!secret || !signature || !requestId || !dataId) return false;

  const fields = {};
  for (const part of signature.split(',')) {
    const separator = part.indexOf('=');
    if (separator > 0) {
      fields[part.slice(0, separator).trim()] =
        part.slice(separator + 1).trim();
    }
  }

  if (!fields.ts || !fields.v1 || !/^[a-f0-9]+$/i.test(fields.v1)) return false;

  const manifest = `id:${dataId};request-id:${requestId};ts:${fields.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest();
  const received = Buffer.from(fields.v1, 'hex');

  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

const MAX_PAYMENT_PROCESSING_RETRIES = 5;
const PAYMENT_RETRY_BASE_DELAY_MS = 3000;
const PAYMENT_RETRY_MAX_DELAY_MS = 30000;

async function processMercadoPagoPayment(paymentId, retry = 0) {
  console.log('MP webhook background processing started:', {
    paymentId,
    attempt: retry + 1,
    startedAt: new Date().toISOString(),
  });

  if (!paymentId) {
    console.error('Async webhook processing aborted: paymentId ausente.');
    return;
  }

  try {
    if (Order.db.readyState !== 1) {
      throw new Error('Base de datos no disponible.');
    }

    await Order.init();

    const payment = await getPayment(paymentId);

    console.log('MP payment fetched:', {
      id: payment?.id,
      status: payment?.status,
      live_mode: payment?.live_mode,
      external_reference: payment?.external_reference,
      transaction_amount: payment?.transaction_amount,
      currency_id: payment?.currency_id,
    });

    if (!payment) throw new Error(`Pago aún no consultable: ${paymentId}`);

    if (String(payment.id) !== String(paymentId)) {
      console.error(`El ID consultado (${paymentId}) no coincide con la respuesta de Mercado Pago.`);
      return;
    }

    if (payment.live_mode !== true) {
      console.error('Pago ignorado: Mercado Pago no lo identifica como pago real (live_mode !== true).', {
        paymentId,
        live_mode: payment.live_mode,
      });
      return;
    }

    const order = await Order.findOne({ externalReference: payment.external_reference });

    console.log('Order found:', {
      orderId: order?._id?.toString(),
      externalReference: order?.externalReference,
      amount: order?.plan?.amount,
      currency: order?.plan?.currency,
    });

    if (!order) throw new Error(`Pago ${paymentId} aún no asociado a una orden conocida.`);

    const amountMatches = Number(payment.transaction_amount) === order.plan.amount;
    const currencyMatches = payment.currency_id === order.plan.currency;

    console.log('MP payment/order validation:', {
      paymentId,
      externalReference: order.externalReference,
      amountMatches,
      currencyMatches,
    });

    if (!amountMatches || !currencyMatches) {
      console.error(`Pago ${paymentId} no coincide con monto/moneda de la orden ${order.externalReference}.`);
      return;
    }

    const allowedPaymentStatuses = new Set([
      'pending',
      'approved',
      'authorized',
      'in_process',
      'in_mediation',
      'rejected',
      'cancelled',
      'refunded',
      'charged_back',
    ]);

    if (!allowedPaymentStatuses.has(payment.status)) {
      console.warn(`Estado de pago desconocido para ${paymentId}: ${payment.status}`);
      return;
    }

    const orderStatus =
      payment.status === 'approved' ? 'paid'
      : payment.status === 'refunded' ? 'refunded'
      : payment.status === 'charged_back' ? 'charged_back'
      : payment.status === 'cancelled' ? 'cancelled'
      : payment.status === 'rejected' ? 'payment_failed'
      : 'pending_payment';

    const updateResult = await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          status: orderStatus,
          fulfillmentStatus: payment.status === 'approved' ? 'unlocked' : 'locked',
          'payment.providerPaymentId': String(payment.id),
          'payment.status': payment.status,
          'payment.approvedAt':
            payment.status === 'approved' && payment.date_approved
              ? new Date(payment.date_approved)
              : null,
          'payment.transactionAmount': Number(payment.transaction_amount),
          'payment.currency': payment.currency_id,
        },
      }
    );

    if (updateResult.matchedCount !== 1) {
      throw new Error(`No se encontró la orden ${order._id} para actualizar.`);
    }

    console.log('Order updated:', {
      orderId: String(order._id),
      externalReference: order.externalReference,
      status: orderStatus,
      fulfillmentStatus: payment.status === 'approved' ? 'unlocked' : 'locked',
      matchedCount: updateResult.matchedCount,
      modifiedCount: updateResult.modifiedCount,
    });
  } catch (error) {
    if (retry < MAX_PAYMENT_PROCESSING_RETRIES) {
      const delay = Math.min(
        PAYMENT_RETRY_BASE_DELAY_MS * (2 ** retry),
        PAYMENT_RETRY_MAX_DELAY_MS,
      );

      console.warn(
        `Error procesando pago ${paymentId}; reintento ${retry + 1}/${MAX_PAYMENT_PROCESSING_RETRIES} en ${delay} ms:`,
        error.message,
      );

      setTimeout(() => {
        void processMercadoPagoPayment(paymentId, retry + 1);
      }, delay);

      return;
    }

    console.error(
      `Procesamiento del pago ${paymentId} falló tras ${MAX_PAYMENT_PROCESSING_RETRIES + 1} intentos:`,
      error.message,
    );
  }
}

async function handleMercadoPagoWebhook(req, res, url) {
  console.log('=== MP WEBHOOK RECEIVED ===');
  console.log('MP webhook query:', Object.fromEntries(url.searchParams.entries()));
  console.log('MP webhook headers:', {
    'x-signature': req.headers['x-signature'] ? '[REDACTED]' : undefined,
    'x-request-id': req.headers['x-request-id'],
    'content-type': req.headers['content-type'],
  });

  const eventType = url.searchParams.get('type') || url.searchParams.get('topic');
  const queryDataId = url.searchParams.get('data.id');
  const queryId = url.searchParams.get('id');
  const paymentId = queryDataId || queryId || null;

  console.log('eventType:', eventType);
  console.log('paymentId:', paymentId);

  if (eventType && eventType !== 'payment') {
    console.log('MP webhook event ignored:', { eventType, paymentId });
    return json(res, 200, { received: true, ignored: true });
  }

  if (!paymentId) {
    console.error('Webhook sin paymentId.');
    return json(res, 400, { error: 'paymentId ausente.' });
  }

  const hasSignedWebhookFields = !!(
    queryDataId &&
    req.headers['x-signature'] &&
    req.headers['x-request-id']
  );

  if (hasSignedWebhookFields) {
    if (!process.env.MP_WEBHOOK_SECRET) {
      console.error('MP_WEBHOOK_SECRET no configurado.');
      return json(res, 503, { error: 'Webhook no configurado.' });
    }

    const signatureOk = isValidSignature(req, url);
    console.log('MP webhook signature valid:', signatureOk);

    if (!signatureOk) {
      console.error('Firma inválida', {
        dataId: queryDataId,
        xSignature: '[REDACTED]',
        xRequestId: req.headers['x-request-id'],
      });
      return json(res, 401, { error: 'Firma de webhook inválida.' });
    }
  } else {
    console.log('Notificación recibida con id/topic sin data.id; se consulta el pago por compatibilidad.', {
      eventType,
      paymentId,
    });
  }

  json(res, 200, { received: true });

  console.log('MP webhook acknowledgment sent:', {
    statusCode: 200,
    paymentId,
    acknowledgedAt: new Date().toISOString(),
  });

  setImmediate(() => {
    void processMercadoPagoPayment(paymentId);
  });
}

module.exports = { handleMercadoPagoWebhook };
