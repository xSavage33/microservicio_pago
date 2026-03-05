const express = require('express');
const path = require('path');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(express.json());
app.use(cors());

// Sirve el frontend desde la carpeta hermana ../frontend
app.use(express.static(path.join(__dirname, '../frontend')));

// ─────────────────────────────────────────────
// SUPABASE CLIENT
// Reemplaza con tus credenciales del proyecto
// ─────────────────────────────────────────────

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://hjkessjnkkdqjsncowuh.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhqa2Vzc2pua2tkcWpzbmNvd3VoIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc3MjcyNDE1MSwiZXhwIjoyMDg4MzAwMTUxfQ.A2PoCePvPYAXcjUTwMUDJnOmfew70u-P3tovOXnoXiM';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// ─────────────────────────────────────────────
// CIRCUIT BREAKER
// ─────────────────────────────────────────────

const CircuitBreaker = {
  state: 'CLOSED',
  failures: 0,
  lastFailureTime: null,
  FAILURE_THRESHOLD: 3,
  RECOVERY_TIMEOUT_MS: 15000,

  call(fn) {
    const now = Date.now();

    if (this.state === 'OPEN') {
      if (now - this.lastFailureTime > this.RECOVERY_TIMEOUT_MS) {
        this.state = 'HALF_OPEN';
        console.log('[CircuitBreaker] -> HALF_OPEN: probando recuperacion');
      } else {
        throw { code: 'CIRCUIT_OPEN', message: 'Circuito abierto: servicio no disponible temporalmente' };
      }
    }

    try {
      const result = fn();
      this._onSuccess();
      return result;
    } catch (err) {
      this._onFailure();
      throw err;
    }
  },

  _onSuccess() {
    if (this.state === 'HALF_OPEN') {
      console.log('[CircuitBreaker] -> CLOSED: servicio recuperado');
    }
    this.failures = 0;
    this.state = 'CLOSED';
  },

  _onFailure() {
    this.failures++;
    this.lastFailureTime = Date.now();
    if (this.failures >= this.FAILURE_THRESHOLD) {
      this.state = 'OPEN';
      console.log(`[CircuitBreaker] -> OPEN despues de ${this.failures} fallos`);
    }
  },

  reset() {
    this.state = 'CLOSED';
    this.failures = 0;
    this.lastFailureTime = null;
  },

  status() {
    return {
      state: this.state,
      failures: this.failures,
      threshold: this.FAILURE_THRESHOLD,
      lastFailureTime: this.lastFailureTime,
      recoveryIn_ms: this.state === 'OPEN'
        ? Math.max(0, this.RECOVERY_TIMEOUT_MS - (Date.now() - this.lastFailureTime))
        : null
    };
  }
};

// ─────────────────────────────────────────────
// STATE MACHINE
// ─────────────────────────────────────────────

const VALID_TRANSITIONS = {
  PENDING:    ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['PAID', 'FAILED'],
  PAID:       ['REFUNDED'],
  FAILED:     ['PENDING'],
  CANCELLED:  [],
  REFUNDED:   []
};

function canTransition(current, next) {
  return (VALID_TRANSITIONS[current] || []).includes(next);
}

// ─────────────────────────────────────────────
// VALIDATORS
// ─────────────────────────────────────────────

const CURRENCIES = ['USD', 'EUR', 'COP', 'MXN', 'BRL'];

function validatePaymentInput({ order_id, amount, currency }) {
  const errors = [];

  if (!order_id || typeof order_id !== 'string' || order_id.trim().length === 0)
    errors.push('order_id es obligatorio y debe ser un string no vacio');

  if (amount === undefined || amount === null || isNaN(Number(amount)))
    errors.push('amount debe ser un numero valido');
  else if (Number(amount) <= 0)
    errors.push('amount debe ser mayor a 0');
  else if (Number(amount) > 1_000_000)
    errors.push('amount supera el limite maximo permitido de 1,000,000');

  if (currency && !CURRENCIES.includes(currency.toUpperCase()))
    errors.push(`currency invalido. Valores permitidos: ${CURRENCIES.join(', ')}`);

  return errors;
}

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────

function nowISO() {
  return new Date().toISOString();
}

async function logEvent(payment_id, event, detail) {
  await supabase.from('payment_events').insert({
    payment_id,
    event,
    detail: detail || null,
    timestamp: nowISO()
  });
}

function simulateProcessor() {
  if (Math.random() < 0.15) {
    throw new Error('Gateway timeout: el procesador externo no respondio');
  }
  return {
    authorized: true,
    auth_code: 'AUTH_' + Math.random().toString(36).slice(2, 10).toUpperCase()
  };
}

// ─────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────

// POST /payments
app.post('/payments', async (req, res) => {
  const { order_id, amount, currency = 'USD' } = req.body;

  const errors = validatePaymentInput({ order_id, amount, currency });
  if (errors.length > 0) {
    return res.status(400).json({ success: false, errors });
  }

  const { data, error } = await supabase
    .from('payments')
    .insert({
      order_id: order_id.trim(),
      amount: Number(amount),
      currency: currency.toUpperCase(),
      status: 'PENDING',
      attempts: 0,
      created_at: nowISO(),
      updated_at: nowISO()
    })
    .select()
    .single();

  if (error) return res.status(500).json({ success: false, error: error.message });

  await logEvent(data.id, 'CREATED', `Pago creado por ${amount} ${currency.toUpperCase()}`);

  res.status(201).json({
    success: true,
    message: 'Pago creado correctamente en estado PENDING',
    payment: data,
    allowed_transitions: VALID_TRANSITIONS['PENDING']
  });
});

// POST /payments/:id/process
app.post('/payments/:id/process', async (req, res) => {
  const id = parseInt(req.params.id);

  const { data: payment, error: fetchErr } = await supabase
    .from('payments').select('*').eq('id', id).single();

  if (fetchErr || !payment)
    return res.status(404).json({ success: false, error: 'Pago no encontrado' });

  if (!canTransition(payment.status, 'PROCESSING')) {
    return res.status(409).json({
      success: false,
      error: `Transicion invalida: ${payment.status} -> PROCESSING`,
      current_status: payment.status,
      allowed_transitions: VALID_TRANSITIONS[payment.status]
    });
  }

  const newAttempts = payment.attempts + 1;

  await supabase.from('payments').update({
    status: 'PROCESSING',
    attempts: newAttempts,
    updated_at: nowISO()
  }).eq('id', id);

  await logEvent(id, 'PROCESSING', `Intento de procesamiento #${newAttempts}`);

  let processorResult;
  try {
    processorResult = CircuitBreaker.call(() => simulateProcessor());
  } catch (cbErr) {
    const reason = cbErr.message || 'Error desconocido del procesador';

    await supabase.from('payments').update({
      status: 'FAILED', reason, updated_at: nowISO()
    }).eq('id', id);

    await logEvent(id, 'FAILED', reason);

    return res.status(cbErr.code === 'CIRCUIT_OPEN' ? 503 : 502).json({
      success: false,
      message: 'Pago fallido',
      error: reason,
      payment_id: id,
      current_status: 'FAILED',
      allowed_transitions: VALID_TRANSITIONS['FAILED'],
      circuit_breaker: CircuitBreaker.status()
    });
  }

  await supabase.from('payments').update({
    status: 'PAID',
    reason: `Autorizado: ${processorResult.auth_code}`,
    updated_at: nowISO()
  }).eq('id', id);

  await logEvent(id, 'PAID', `Pago autorizado con codigo ${processorResult.auth_code}`);

  res.json({
    success: true,
    message: 'Pago procesado y autorizado correctamente',
    payment_id: id,
    auth_code: processorResult.auth_code,
    current_status: 'PAID',
    attempts: newAttempts,
    allowed_transitions: VALID_TRANSITIONS['PAID'],
    circuit_breaker: CircuitBreaker.status()
  });
});

// PATCH /payments/:id/status
app.patch('/payments/:id/status', async (req, res) => {
  const id = parseInt(req.params.id);
  const { status, reason } = req.body;

  if (!status)
    return res.status(400).json({ success: false, error: 'El campo status es obligatorio' });

  const nextStatus = status.toUpperCase();
  const VALID_STATES = Object.keys(VALID_TRANSITIONS);

  if (!VALID_STATES.includes(nextStatus)) {
    return res.status(400).json({
      success: false,
      error: `Estado desconocido: ${nextStatus}`,
      valid_states: VALID_STATES
    });
  }

  const { data: payment, error: fetchErr } = await supabase
    .from('payments').select('*').eq('id', id).single();

  if (fetchErr || !payment)
    return res.status(404).json({ success: false, error: 'Pago no encontrado' });

  if (!canTransition(payment.status, nextStatus)) {
    return res.status(409).json({
      success: false,
      error: `Transicion invalida: ${payment.status} -> ${nextStatus}`,
      current_status: payment.status,
      allowed_transitions: VALID_TRANSITIONS[payment.status]
    });
  }

  await supabase.from('payments').update({
    status: nextStatus,
    reason: reason || null,
    updated_at: nowISO()
  }).eq('id', id);

  await logEvent(id, nextStatus, reason || 'Cambio manual de estado');

  res.json({
    success: true,
    message: `Estado actualizado: ${payment.status} -> ${nextStatus}`,
    payment_id: id,
    previous_status: payment.status,
    new_status: nextStatus,
    allowed_transitions: VALID_TRANSITIONS[nextStatus]
  });
});

// GET /payments
app.get('/payments', async (req, res) => {
  const { status, order_id, currency } = req.query;

  let query = supabase.from('payments').select('*').order('id', { ascending: false });

  if (status)   query = query.eq('status', status.toUpperCase());
  if (order_id) query = query.eq('order_id', order_id);
  if (currency) query = query.eq('currency', currency.toUpperCase());

  const { data, error } = await query;

  if (error) return res.status(500).json({ success: false, error: error.message });

  const summary = (data || []).reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});

  res.json({ success: true, total: data.length, summary, payments: data });
});

// GET /payments/:id
app.get('/payments/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  const { data: payment, error: fetchErr } = await supabase
    .from('payments').select('*').eq('id', id).single();

  if (fetchErr || !payment)
    return res.status(404).json({ success: false, error: 'Pago no encontrado' });

  const { data: events } = await supabase
    .from('payment_events').select('*').eq('payment_id', id).order('id', { ascending: true });

  res.json({
    success: true,
    payment,
    allowed_transitions: VALID_TRANSITIONS[payment.status],
    events: events || []
  });
});

// DELETE /payments/:id
app.delete('/payments/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  const { data: payment, error: fetchErr } = await supabase
    .from('payments').select('*').eq('id', id).single();

  if (fetchErr || !payment)
    return res.status(404).json({ success: false, error: 'Pago no encontrado' });

  if (!canTransition(payment.status, 'CANCELLED')) {
    return res.status(409).json({
      success: false,
      error: `No se puede cancelar un pago en estado ${payment.status}`,
      current_status: payment.status,
      allowed_transitions: VALID_TRANSITIONS[payment.status]
    });
  }

  await supabase.from('payments').update({
    status: 'CANCELLED', updated_at: nowISO()
  }).eq('id', id);

  await logEvent(id, 'CANCELLED', 'Cancelado via DELETE /payments/:id');

  res.json({
    success: true,
    message: 'Pago cancelado correctamente',
    payment_id: id,
    previous_status: payment.status,
    new_status: 'CANCELLED'
  });
});

// GET /circuit-breaker
app.get('/circuit-breaker', (req, res) => {
  res.json({ success: true, circuit_breaker: CircuitBreaker.status() });
});

// POST /circuit-breaker/reset
app.post('/circuit-breaker/reset', (req, res) => {
  const previous = CircuitBreaker.status();
  CircuitBreaker.reset();
  res.json({ success: true, message: 'Circuit breaker reiniciado', previous, current: CircuitBreaker.status() });
});

// GET /health
app.get('/health', async (req, res) => {
  const { count, error } = await supabase
    .from('payments').select('*', { count: 'exact', head: true });

  res.json({
    success: true,
    status: 'UP',
    uptime_seconds: Math.floor(process.uptime()),
    database: error ? 'ERROR' : 'OK (Supabase)',
    total_payments: count || 0,
    circuit_breaker: CircuitBreaker.status(),
    timestamp: nowISO()
  });
});

// GET /stats/summary
app.get('/stats/summary', async (req, res) => {
  const { data, error } = await supabase.from('payments').select('status, amount');

  if (error) return res.status(500).json({ success: false, error: error.message });

  const grouped = {};
  (data || []).forEach(r => {
    if (!grouped[r.status]) grouped[r.status] = { status: r.status, count: 0, total_amount: 0 };
    grouped[r.status].count++;
    grouped[r.status].total_amount += r.amount;
  });

  res.json({
    success: true,
    stats: Object.values(grouped),
    circuit_breaker: CircuitBreaker.status(),
    timestamp: nowISO()
  });
});

// ─────────────────────────────────────────────
// START
// ─────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
  console.log(`Supabase URL: ${SUPABASE_URL}`);
});