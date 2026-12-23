const crypto = require('node:crypto');
const Order = require('../models/Order');

const PLANS = Object.freeze({
  esencial: { name: 'Informe Esencial', title: 'Informe Esencial · Invierte Despierto', amount: 99900, returnPath: '/formulario.html' },
  detallado: { name: 'Informe Detallado', title: 'Informe Detallado · Invierte Despierto', amount: 149000, returnPath: '/formulario.html' },
});
const FALLBACK_PATH = '/index.html#precio';
const EXTERNAL_REFERENCE_PATTERN = /^invierte-(esencial|detallado)-[a-f0-9-]{36}$/i;
const MP_ENVIRONMENT = (process.env.MP_ENVIRONMENT || '').trim().toLowerCase();

function urlHost(value) {
  try { return new URL(value).hostname; } catch { return null; }
}

function isProductionCheckoutUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'www.mercadopago.cl' &&
      parsed.pathname.startsWith('/checkout/v1/redirect');
  } catch { return false; }
}

function requireAccessToken() {
  const token = (process.env.MP_ACCESS_TOKEN || '').trim();
  if (!token) {
    const error = new Error('Falta configurar MP_ACCESS_TOKEN.');
    error.statusCode = 503;
    throw error;
  }
  if (!token.startsWith('APP_USR-')) {
    const error = new Error('La producción requiere un Access Token APP_USR copiado del selector Producción de Mercado Pago.');
    error.statusCode = 503;
    throw error;
  }
  return token;
}

async function createCheckoutPreference(planKey, publicBaseUrl) {
  if (MP_ENVIRONMENT !== 'production') {
    const error = new Error('Esta integración solo admite Mercado Pago en producción; configura MP_ENVIRONMENT=production.');
    error.statusCode = 503;
    throw error;
  }
  const plan = PLANS[planKey];
  if (!plan) {
    const error = new Error('Plan no válido.');
    error.statusCode = 404;
    throw error;
  }
  if (!publicBaseUrl.startsWith('https://')) {
    const error = new Error('Configura FRONTEND_BASE_URL con una URL pública HTTPS.');
    error.statusCode = 503;
    throw error;
  }
  const webhookUrl = (process.env.MP_WEBHOOK_URL || '').trim();
  if (!webhookUrl.startsWith('https://')) {
    const error = new Error('MP_WEBHOOK_URL debe ser una URL pública HTTPS.');
    error.statusCode = 503;
    throw error;
  }
  if (Order.db.readyState !== 1) {
    const error = new Error('MongoDB no está conectado.');
    error.statusCode = 503;
    throw error;
  }
  await Order.init();
  const token = requireAccessToken();
  const externalReference = `invierte-${planKey}-${crypto.randomUUID()}`;
  const order = await Order.create({
    externalReference,
    plan: { key: planKey, name: plan.name, amount: plan.amount, currency: 'CLP' },
  });
  const successUrl = `${publicBaseUrl}${plan.returnPath}?resultado=pago_exitoso&plan=${encodeURIComponent(planKey)}&order=${encodeURIComponent(externalReference)}`;
  const preference = {
    items: [{
      id: planKey,
      title: plan.title,
      description: 'Diagnóstico inmobiliario independiente',
      quantity: 1,
      unit_price: plan.amount,
      currency_id: 'CLP',
    }],
    external_reference: externalReference,
    back_urls: {
      success: successUrl,
      failure: `${publicBaseUrl}${FALLBACK_PATH}`,
      pending: `${publicBaseUrl}${FALLBACK_PATH}`,
    },
    auto_return: 'approved',
    notification_url: webhookUrl,
  };

  try {
    console.log('MP POST preference request:', {
      environment: MP_ENVIRONMENT,
      method: 'POST',
      endpoint: 'https://api.mercadopago.com/checkout/preferences',
      plan: planKey,
      amount: plan.amount,
      currency: 'CLP',
      external_reference: externalReference,
      notification_configured: Boolean(preference.notification_url),
    });
    const response = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify(preference),
    });
    const data = await response.json().catch(() => ({}));
    console.log('MP POST preference response:', {
      environment: MP_ENVIRONMENT,
      httpStatus: response.status,
      requestId: response.headers.get('x-request-id'),
      preferenceId: data.id,
      providerStatus: data.status,
      initPointHost: urlHost(data.init_point),
      body: data,
      error: response.ok ? undefined : { code: data.error, message: data.message },
    });
    if (!response.ok) {
      console.error('Mercado Pago preference error:', response.status, data.message || data.error || 'unknown');
      await Order.deleteOne({ _id: order._id });
      const error = new Error('Mercado Pago no pudo crear la preferencia.');
      error.statusCode = 502;
      throw error;
    }
    // Esta versión solo acepta la URL de pago real devuelta por Mercado Pago.
    const checkoutUrl = data.init_point;
    console.log('MP preference redirect selected:', {
      environment: MP_ENVIRONMENT,
      preferenceId: data.id,
      redirectHost: urlHost(checkoutUrl),
    });
    if (!data.id || !isProductionCheckoutUrl(checkoutUrl)) {
      await Order.deleteOne({ _id: order._id });
      const error = new Error('Mercado Pago no devolvió un init_point HTTPS productivo válido para Chile.');
      error.statusCode = 502;
      throw error;
    }
    await Order.updateOne({ _id: order._id }, { $set: { 'checkout.preferenceId': String(data.id) } });
    return {
      preference_id: data.id,
      checkout_url: checkoutUrl,
      external_reference: externalReference,
    };
  } catch (error) {
    if (!error.statusCode) {
      await Order.deleteOne({ _id: order._id }).catch(() => {});
      error.statusCode = 502;
      error.message = 'No se pudo conectar con Mercado Pago.';
    }
    throw error;
  }
}

async function getPayment(paymentId) {
  console.log('MP GET payment request:', { paymentId });
  const response = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Bearer ${requireAccessToken()}` },
  });
  console.log('MP GET payment HTTP:', {
    status: response.status,
    requestId: response.headers.get('x-request-id'),
  });
  const payment = await response.json().catch(() => null);
  if (response.status === 404) {
    console.warn('MP GET payment: payment not found yet.', { paymentId });
    return null;
  }
  if (!response.ok) {
    console.error('MP GET payment error:', {
      status: response.status,
      error: payment?.error,
      message: payment?.message,
    });
    throw new Error(`Consulta de pago Mercado Pago falló: HTTP ${response.status}`);
  }
  console.log('MP GET payment result:', {
    id: payment?.id,
    status: payment?.status,
    external_reference: payment?.external_reference,
    transaction_amount: payment?.transaction_amount,
    currency_id: payment?.currency_id,
  });
  return payment;
}

module.exports = { PLANS, FALLBACK_PATH, EXTERNAL_REFERENCE_PATTERN, createCheckoutPreference, getPayment };
