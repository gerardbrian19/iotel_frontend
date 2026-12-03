/**
 * Payments through PayMongo (hosted Checkout Sessions), for orders and service bookings. See docs/paymongo-setup.md.
 *
 * - `createOrderCheckout`: prices the cart from `products`, writes the order (Pending, payment Unpaid) and opens a
 *   PayMongo checkout for it. Customers can't create orders themselves (firestore.rules), so the amounts are always
 *   the server's.
 * - `createBookingCheckout`: opens (or reuses) a checkout for a confirmed booking's quote.
 * - `paymongoWebhook`: PayMongo calls it when a checkout is paid; it is the only thing that marks a payment Paid.
 * - `refundPayment`: staff refund a paid order or booking, which also cancels it (and restocks a processing order).
 * - `expireUnpaidOrders`: cancels PayMongo orders still unpaid after an hour; the update triggers then expire their
 *   checkouts (the same happens when a customer or staff cancel an unpaid order or booking).
 *
 * `createOrderCheckout` can also place an order to be paid by GCash / bank transfer (`provider: 'manual'`), and
 * `refundPayment` records refunds of transfers and on-site payments that staff send back themselves. The rest of the
 * manual flow (proof, review, on-site payments) is in manual-payments.ts.
 *
 * Test and live mode differ only in the secrets: PAYMONGO_SECRET_KEY (sk_test_… / sk_live_…) and the webhook's
 * PAYMONGO_WEBHOOK_SECRET, printed by `npm run paymongo:webhook` when the webhook is registered.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DocumentData, DocumentReference, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { defineSecret, defineString } from 'firebase-functions/params';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { db } from './app.js';
import { CANCEL_REQUEST_REASONS } from './cancellations.js';
import { DELIVERY_ZONES, FREE_SHIPPING_VOUCHER, deliveryZoneOf } from './delivery.js';
import { shippingQuote as quoteShipping } from './shipping-calc.js';
import {
  CheckoutSessionAttributes,
  Kind,
  PAYMONGO_SECRET_KEY,
  PaymongoResource,
  SYSTEM_SENDER,
  centavos,
  collectionOf,
  docId,
  expireSession,
  findSession,
  kindOf,
  methodLabel,
  paymongo,
  peso,
  proofImageOk,
  readStock,
  refundsManually,
  requireCustomer,
  requireStaff,
  stageEvent,
} from './payment-common.js';
import {
  INSTALLABLE_CATEGORIES,
  cancelInstallations,
  checkInstallation,
  installationIdsOf,
  installationsOf,
  markInstallationsPaid,
  payAtCheckout,
  readInstallations,
  releaseInstallations,
} from './installations.js';

const PAYMONGO_WEBHOOK_SECRET = defineSecret('PAYMONGO_WEBHOOK_SECRET');
// Where PayMongo may send the customer back to, comma-separated (functions/.env).
const APP_ORIGINS = defineString('APP_ORIGINS', {
  default: 'http://localhost:4200',
  description:
    'Origins of the IOTEL web app, comma-separated (e.g. http://localhost:4200,https://iotel-e9a72.web.app)',
});

/** Unpaid PayMongo orders are cancelled after this long (mirrored in the app's order hints). */
const UNPAID_ORDER_TTL_MS = 60 * 60 * 1000;
const MAX_ORDER_LINES = 50;
/** PayMongo's smallest checkout amount, in pesos. Mirrors MIN_CHECKOUT_AMOUNT in the app's payment-methods.ts. */
const MIN_CHECKOUT_AMOUNT = 20;
/**
 * What the PayMongo checkout page offers. Only QR Ph while the live account is activated but not yet verified (the
 * other methods are refused until then); add back 'card', 'gcash', 'paymaya', 'grab_pay', … once they are enabled.
 * Mirrors ACCEPTED_PAYMENT_METHODS in the app's payment-methods.ts.
 */
const PAYMENT_METHOD_TYPES = ['qrph'];

interface WebhookEvent {
  id: string;
  attributes: {
    type: string;
    livemode: boolean;
    data: PaymongoResource<CheckoutSessionAttributes>;
  };
}

/** The app origin PayMongo sends the customer back to; only the configured ones are accepted. */
function appOrigin(value: unknown): string {
  const allowed = APP_ORIGINS.value()
    .split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const origin = typeof value === 'string' ? value.replace(/\/$/, '') : '';
  if (!allowed.includes(origin)) {
    logger.warn('Checkout from an origin that is not in APP_ORIGINS', { origin });
    throw new HttpsError('invalid-argument', 'Payments cannot be started from this site.');
  }
  return origin;
}

// ── Orders ───────────────────────────────────────────────────────────────────

const ADDRESS_LIMITS = {
  fullName: 60,
  addressLine: 200,
  city: 80,
  province: 80,
  zip: 10,
  mobile: 20,
} as const;
type ShippingAddress = Record<keyof typeof ADDRESS_LIMITS, string>;

/** `+63 917-123-4567` → `09171234567`; does not validate. Mirrors `normalizeMobile` in src/app/shared/utils/validators.ts. */
function localMobile(value: string): string {
  return value
    .replace(/[^\d+]/g, '')
    .replace(/^\+?63(?=9)/, '0')
    .replace(/\D/g, '');
}

function shippingAddress(value: unknown): ShippingAddress {
  const input = (value ?? {}) as Record<string, unknown>;
  const address = {} as ShippingAddress;
  for (const [key, max] of Object.entries(ADDRESS_LIMITS) as [keyof ShippingAddress, number][]) {
    const field = typeof input[key] === 'string' ? (input[key] as string).trim() : '';
    if (!field || field.length > max)
      throw new HttpsError('invalid-argument', 'Please check your shipping address.');
    address[key] = field;
  }
  // Exactly 11 digits (09XXXXXXXXX), as the app and firestore.rules require. Addresses saved before that rule may
  // hold `+639…` or spaces/dashes; those are converted rather than blocking checkout.
  const mobile = localMobile(address.mobile);
  if (!/^09\d{9}$/.test(mobile)) {
    throw new HttpsError(
      'invalid-argument',
      'Mobile number must be exactly 11 digits (09XXXXXXXXX). Please update it in My Addresses.',
    );
  }
  address.mobile = mobile;
  return address;
}

/** Quantity per product id, from the cart lines the client sent. */
function cartLines(value: unknown): Map<string, number> {
  if (!Array.isArray(value) || value.length === 0)
    throw new HttpsError('invalid-argument', 'Your cart is empty.');
  if (value.length > MAX_ORDER_LINES)
    throw new HttpsError('invalid-argument', 'Too many items in one order.');
  const lines = new Map<string, number>();
  for (const line of value as { productId?: unknown; qty?: unknown }[]) {
    const id = docId(line?.productId);
    const qty = line?.qty;
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > 999) {
      throw new HttpsError('invalid-argument', 'Invalid quantity in your cart.');
    }
    lines.set(id, (lines.get(id) ?? 0) + qty);
  }
  return lines;
}

function priceOf(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

function orderCode(number: number): string {
  return `ORD-${String(number).padStart(4, '0')}`;
}

/** `YYYY-MM-DD` in the Philippines, `days` from now. */
function manilaDateKey(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Manila',
  });
}

/**
 * Customer: turns the cart into an order. With `provider: 'paymongo'` (the default) it also opens a PayMongo checkout
 * and returns where to send the customer; with `'manual'` the customer pays by GCash / bank transfer and sends the
 * proof from the order (`submitManualPayment`), so `checkoutUrl` is null.
 */
export const createOrderCheckout = onCall({ secrets: [PAYMONGO_SECRET_KEY] }, async (req) => {
  const customer = await requireCustomer(req);
  const provider = req.data?.provider ?? 'paymongo';
  if (provider !== 'paymongo' && provider !== 'manual') {
    throw new HttpsError('invalid-argument', 'Unknown payment method.');
  }
  const lines = cartLines(req.data?.items);
  const address = shippingAddress(req.data?.address);
  const deliveryZone = deliveryZoneOf(address);
  const voucher = req.data?.voucher ?? null;
  if (voucher !== null && voucher !== FREE_SHIPPING_VOUCHER) {
    throw new HttpsError('invalid-argument', 'This voucher is not valid.');
  }
  const origin = provider === 'paymongo' ? appOrigin(req.data?.origin) : '';
  if (provider === 'manual') {
    const receivers = await db
      .collection('paymentReceivers')
      .where('isActive', '==', true)
      .limit(1)
      .get();
    if (receivers.empty) {
      throw new HttpsError(
        'failed-precondition',
        'Bank and GCash transfers are not available right now.',
      );
    }
  }

  const installationIds = installationIdsOf(req.data?.installationBookingIds);

  const orderRef = db.collection('orders').doc();
  const counterRef = db.doc('counters/orders');
  const { code, items, total, shippingFee, shippingDiscount, shippingQuote, installationAmount } =
    await db.runTransaction(async (tx) => {
      const [counter, ...products] = await tx.getAll(
        counterRef,
        ...[...lines.keys()].map((id) => db.doc(`products/${id}`)),
      );
      // Installations paid together with the products (installations.ts). All reads come before any write.
      const bookings = installationIds.length
        ? await tx.getAll(...installationIds.map((id) => db.doc(`bookings/${id}`)))
        : [];
      const linkedIds = [
        ...new Set(
          bookings
            .map((booking) => booking.get('linkedOrder.orderId'))
            .filter((id): id is string => typeof id === 'string' && !!id),
        ),
      ];
      const linkedOrders = new Map(
        (linkedIds.length
          ? await tx.getAll(...linkedIds.map((id) => db.doc(`orders/${id}`)))
          : []
        ).map((snap) => [snap.id, snap]),
      );
      const installations = bookings.map((booking) =>
        checkInstallation(
          booking,
          customer.uid,
          linkedOrders.get(String(booking.get('linkedOrder.orderId') ?? '')),
          MIN_CHECKOUT_AMOUNT,
        ),
      );
      if (
        installations.length &&
        !products.some((snap) => INSTALLABLE_CATEGORIES.includes(String(snap.get('category'))))
      ) {
        throw new HttpsError(
          'failed-precondition',
          'On-site installation can only be paid with an order of antennas, CCTV or networking products.',
        );
      }
      const installationAmount =
        Math.round(installations.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100;
      // Same checks as `cartProblems()` in the app, against the live documents.
      const items = products.map((snap) => {
        const qty = lines.get(snap.id)!;
        const name = String(snap.get('name') ?? snap.id);
        const price = snap.exists ? priceOf(snap.get('srp')) : null;
        const stock = Math.max(0, Math.floor(Number(snap.get('stock')) || 0));
        if (!snap.exists || snap.get('isActive') === false || price === null) {
          throw new HttpsError('failed-precondition', `${name} is no longer available.`);
        }
        if (stock < qty) {
          throw new HttpsError(
            'failed-precondition',
            stock ? `Only ${stock} of ${name} left in stock.` : `${name} is out of stock.`,
          );
        }
        return {
          productId: snap.id,
          name,
          price,
          qty,
          imageUrl: String(snap.get('imageUrl') ?? ''),
        };
      });
      // Priced here from the quantities in the order (never a fee sent by the browser): see shipping-calc.ts.
      const shippingQuote = quoteShipping(items.map((item) => item.qty));
      // `shippingFee` stays the fee before any voucher, so the order can show it next to the discount.
      const shippingFee = shippingQuote.fee;
      const shippingDiscount = voucher ? shippingFee : 0;
      const subtotal =
        Math.round(items.reduce((sum, item) => sum + item.price * item.qty, 0) * 100) / 100;
      const total = subtotal + shippingFee - shippingDiscount + installationAmount;
      const number = (counter.exists ? Number(counter.get('last')) || 0 : 0) + 1;

      const code = orderCode(number);

      tx.set(counterRef, { last: number });
      for (const entry of installations) {
        tx.update(db.doc(`bookings/${entry.bookingId}`), {
          linkedOrder: { orderId: orderRef.id, code, amount: entry.amount },
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      tx.set(orderRef, {
        number,
        customerId: customer.uid,
        customerName: customer.name,
        customerEmail: customer.email,
        items,
        subtotal,
        shippingFee,
        shippingDiscount,
        ...(voucher ? { voucherCode: voucher } : {}),
        shippingQuote,
        total,
        ...(installations.length ? { installations, installationAmount } : {}),
        address,
        payment:
          provider === 'manual'
            ? { provider: 'manual', status: 'Unpaid', amount: total, manual: { state: 'awaiting' } }
            : { provider: 'paymongo', status: 'Unpaid', amount: total },
        status: 'Pending',
        deliveryZone,
        estimatedDeliveryFrom: manilaDateKey(DELIVERY_ZONES[deliveryZone].minDays),
        estimatedDelivery: manilaDateKey(DELIVERY_ZONES[deliveryZone].maxDays),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      return {
        code,
        items,
        total,
        shippingFee,
        shippingDiscount,
        shippingQuote,
        installationAmount,
      };
    });

  if (provider === 'manual') {
    logger.info('Order placed for a transfer', { orderId: orderRef.id, code, total });
    return { orderId: orderRef.id, checkoutUrl: null };
  }

  const back = `${origin}/customer/orders/${orderRef.id}/confirmation`;
  let session: PaymongoResource<CheckoutSessionAttributes>;
  try {
    session = await paymongo<CheckoutSessionAttributes>('POST', '/checkout_sessions', {
      line_items: [
        ...items.map((item) => ({
          currency: 'PHP',
          amount: centavos(item.price),
          name: item.name.slice(0, 255),
          quantity: item.qty,
        })),
        ...(shippingFee > shippingDiscount
          ? [
              {
                currency: 'PHP',
                amount: centavos(shippingFee),
                name: `Shipping (${shippingQuote.itemCount} ${shippingQuote.itemCount === 1 ? 'item' : 'items'})`,
                quantity: 1,
              },
            ]
          : []),
        ...(installationAmount > 0
          ? [
              {
                currency: 'PHP',
                amount: centavos(installationAmount),
                name: 'On-site installation',
                quantity: 1,
              },
            ]
          : []),
      ],
      payment_method_types: PAYMENT_METHOD_TYPES,
      description: `IOTEL order ${code}`,
      reference_number: code,
      billing: { name: customer.name, email: customer.email },
      send_email_receipt: false,
      show_description: true,
      show_line_items: true,
      success_url: `${back}?payment=success`,
      cancel_url: `${back}?payment=cancelled`,
      metadata: { kind: 'order', id: orderRef.id },
    });
  } catch (err) {
    await orderRef.update({
      status: 'Cancelled',
      cancelledBy: 'system',
      cancelReason: 'The payment could not be started.',
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    throw err;
  }

  await orderRef.update({
    'payment.checkoutSessionId': session.id,
    'payment.checkoutUrl': session.attributes.checkout_url,
    updatedAt: FieldValue.serverTimestamp(),
  });
  logger.info('Order checkout created', {
    orderId: orderRef.id,
    code,
    total,
    sessionId: session.id,
  });
  return { orderId: orderRef.id, checkoutUrl: session.attributes.checkout_url };
});

/**
 * Cancels PayMongo orders that were never paid, so they don't sit in the staff queue. Orders paid by transfer are
 * left alone: the customer may still be sending the money, and staff cancel abandoned ones themselves.
 */
export const expireUnpaidOrders = onSchedule(
  { schedule: 'every 15 minutes', timeZone: 'Asia/Manila' },
  async () => {
    const cutoff = Date.now() - UNPAID_ORDER_TTL_MS;
    // Only `status` is queried so no composite index is needed; there are few pending orders at any time.
    const pending = await db.collection('orders').where('status', '==', 'Pending').get();
    const stale = pending.docs.filter((snap) => {
      const createdAt = snap.get('createdAt') as Timestamp | undefined;
      const provider = snap.get('payment.provider') ?? 'paymongo';
      return (
        provider === 'paymongo' &&
        snap.get('payment.status') === 'Unpaid' &&
        !!createdAt &&
        createdAt.toMillis() < cutoff
      );
    });
    for (const snap of stale) {
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(snap.ref);
        if (fresh.get('status') !== 'Pending' || fresh.get('payment.status') !== 'Unpaid') return;
        tx.update(snap.ref, {
          status: 'Cancelled',
          cancelledBy: 'system',
          cancelReason: 'The payment was not completed in time.',
          cancelledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    }
    if (stale.length) logger.info('Cancelled unpaid orders', { count: stale.length });
  },
);

/** Closes the checkout of an order or booking that was just cancelled before it was paid. */
function expireCheckoutOnCancel(
  before: DocumentData | undefined,
  after: DocumentData | undefined,
): Promise<void> {
  const sessionId = after?.['payment']?.['checkoutSessionId'];
  if (
    before?.['status'] !== 'Cancelled' &&
    after?.['status'] === 'Cancelled' &&
    after?.['payment']?.['status'] === 'Unpaid' &&
    typeof sessionId === 'string'
  ) {
    return expireSession(sessionId);
  }
  return Promise.resolve();
}

export const onOrderCancelled = onDocumentUpdated(
  { document: 'orders/{orderId}', secrets: [PAYMONGO_SECRET_KEY] },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    await expireCheckoutOnCancel(before, after);
    // An installation in an order cancelled before it was paid goes back to waiting for the next checkout.
    if (
      before?.['status'] !== 'Cancelled' &&
      after?.['status'] === 'Cancelled' &&
      installationsOf(after).length
    ) {
      await releaseInstallations(event.params.orderId);
    }
  },
);

export const onBookingCancelled = onDocumentUpdated(
  { document: 'bookings/{bookingId}', secrets: [PAYMONGO_SECRET_KEY] },
  (event) => expireCheckoutOnCancel(event.data?.before.data(), event.data?.after.data()),
);

// ── Bookings ─────────────────────────────────────────────────────────────────

/** Customer: a checkout for the confirmed quote. Reuses the open one unless the quote changed since. */
export const createBookingCheckout = onCall({ secrets: [PAYMONGO_SECRET_KEY] }, async (req) => {
  const customer = await requireCustomer(req);
  const bookingId = docId(req.data?.bookingId);
  const origin = appOrigin(req.data?.origin);
  const ref = db.doc(`bookings/${bookingId}`);
  const snap = await ref.get();
  if (!snap.exists || snap.get('customerId') !== customer.uid) {
    throw new HttpsError('not-found', 'This booking could not be found.');
  }
  if (snap.get('status') !== 'Confirmed')
    throw new HttpsError('failed-precondition', 'This booking is not waiting for payment.');
  if (snap.get('payWithOrder') === true) throw payAtCheckout();
  const amount = Number(snap.get('quote.amount'));
  if (!(amount > 0))
    throw new HttpsError('failed-precondition', 'This booking has no confirmed amount yet.');
  if (amount < MIN_CHECKOUT_AMOUNT) {
    throw new HttpsError(
      'failed-precondition',
      `The quoted amount is below ₱${MIN_CHECKOUT_AMOUNT}, the smallest online payment. Please ask us to update it.`,
    );
  }
  const payment = snap.get('payment') as DocumentData | undefined;
  if (payment?.['status'] === 'Paid')
    throw new HttpsError('failed-precondition', 'This booking is already paid.');
  if (payment?.['manual']?.['state'] === 'submitted') {
    throw new HttpsError(
      'failed-precondition',
      'Your transfer is being checked. Please wait for our team.',
    );
  }

  const previous =
    typeof payment?.['checkoutSessionId'] === 'string'
      ? (payment['checkoutSessionId'] as string)
      : null;
  if (previous) {
    const open = await findSession(previous);
    if (open?.attributes.status === 'active') {
      if (payment?.['amount'] === amount) return { checkoutUrl: open.attributes.checkout_url };
      await expireSession(previous);
    }
  }

  const serviceName = String(snap.get('serviceName') ?? 'Service');
  const back = `${origin}/customer/services?booking=${bookingId}`;
  const session = await paymongo<CheckoutSessionAttributes>('POST', '/checkout_sessions', {
    line_items: [
      { currency: 'PHP', amount: centavos(amount), name: serviceName.slice(0, 255), quantity: 1 },
    ],
    payment_method_types: PAYMENT_METHOD_TYPES,
    description: `IOTEL service booking: ${serviceName}`,
    reference_number: bookingId,
    billing: { name: customer.name, email: customer.email },
    send_email_receipt: false,
    show_description: true,
    show_line_items: true,
    success_url: `${back}&payment=success`,
    cancel_url: `${back}&payment=cancelled`,
    metadata: { kind: 'booking', id: bookingId },
  });

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (
      fresh.get('status') !== 'Confirmed' ||
      fresh.get('payment.status') === 'Paid' ||
      fresh.get('payment.manual.state') === 'submitted'
    ) {
      throw new HttpsError(
        'failed-precondition',
        'This booking changed. Please refresh and try again.',
      );
    }
    tx.update(ref, {
      payment: {
        provider: 'paymongo',
        status: 'Unpaid',
        amount,
        checkoutSessionId: session.id,
        checkoutUrl: session.attributes.checkout_url,
      },
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  return { checkoutUrl: session.attributes.checkout_url };
});

// ── Webhook ──────────────────────────────────────────────────────────────────

/** `Paymongo-Signature: t=<time>,te=<test sig>,li=<live sig>`, an HMAC-SHA256 of `<time>.<raw body>`. */
function validSignature(header: string | undefined, rawBody: Buffer, livemode: boolean): boolean {
  const parts = new Map(
    (header ?? '').split(',').map((part) => {
      const [key, ...value] = part.trim().split('=');
      return [key, value.join('=')] as const;
    }),
  );
  const time = parts.get('t');
  const given = parts.get(livemode ? 'li' : 'te');
  if (!time || !given) return false;
  const expected = createHmac('sha256', PAYMONGO_WEBHOOK_SECRET.value())
    .update(`${time}.${rawBody.toString('utf8')}`)
    .digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(given, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Records a paid checkout on its order or booking. Each event is applied once (`paymongoEvents/{eventId}`). */
async function applyPaidCheckout(event: WebhookEvent): Promise<void> {
  const session = event.attributes.data;
  const kind = session.attributes.metadata?.['kind'] as Kind | undefined;
  const id = session.attributes.metadata?.['id'];
  if ((kind !== 'order' && kind !== 'booking') || !id) {
    logger.warn('Paid checkout without IOTEL metadata', {
      eventId: event.id,
      sessionId: session.id,
    });
    return;
  }
  const payment = session.attributes.payments?.[0];
  const method = session.attributes.payment_method_used || payment?.attributes.source?.type || '';
  const paidAmount = payment ? payment.attributes.amount / 100 : null;
  const ref: DocumentReference = db.doc(`${collectionOf(kind)}/${id}`);
  const eventRef = db.doc(`paymongoEvents/${event.id}`);

  await db.runTransaction(async (tx) => {
    const [seen, snap] = await Promise.all([tx.get(eventRef), tx.get(ref)]);
    if (seen.exists) return;
    // Installations paid with this order (installations.ts), read before any write.
    const installations = kind === 'order' && snap.exists ? await readInstallations(tx, snap) : [];
    tx.create(eventRef, {
      type: event.attributes.type,
      kind,
      targetId: id,
      sessionId: session.id,
      paymentId: payment?.id ?? null,
      receivedAt: FieldValue.serverTimestamp(),
    });
    if (!snap.exists) {
      logger.error('Paid checkout for a missing document', { kind, id, sessionId: session.id });
      return;
    }
    if (snap.get('payment.status') === 'Paid') return;
    if (paidAmount !== null && paidAmount !== Number(snap.get('payment.amount'))) {
      logger.warn('Paid amount differs from the amount due', {
        kind,
        id,
        paidAmount,
        due: snap.get('payment.amount'),
      });
    }
    // A cancelled order or booking (paid after it expired) still records the money, so staff see they must refund it.
    const updates: Record<string, unknown> = {
      // A booking may have switched to a transfer or on-site payment after this checkout was opened.
      'payment.provider': 'paymongo',
      'payment.status': 'Paid',
      'payment.paidAt': FieldValue.serverTimestamp(),
      'payment.paymentId': payment?.id ?? '',
      'payment.method': method,
      'payment.checkoutSessionId': session.id,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (kind === 'booking') {
      const confirmed = snap.get('status') === 'Confirmed';
      if (confirmed) updates['status'] = 'Paid';
      stageEvent(
        tx,
        snap.get('conversationId'),
        confirmed
          ? `Payment received${methodLabel(method) ? ` via ${methodLabel(method)}` : ''}. Your booking is confirmed. Thank you!`
          : 'A payment was received for this cancelled booking. Our team will refund it.',
        SYSTEM_SENDER,
      );
    }
    if (kind === 'order' && snap.get('status') !== 'Cancelled') {
      const via = methodLabel(method);
      markInstallationsPaid(tx, snap, installations, via ? ` via ${via}` : '');
    }
    tx.update(ref, updates);
  });
  logger.info('Checkout paid', { kind, id, sessionId: session.id, paymentId: payment?.id, method });
}

/** PayMongo → here when a checkout is paid. Register it with `npm run paymongo:webhook`. */
export const paymongoWebhook = onRequest(
  { secrets: [PAYMONGO_WEBHOOK_SECRET], invoker: 'public' },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method not allowed');
      return;
    }
    const event = (req.body as { data?: WebhookEvent } | undefined)?.data;
    if (
      !event?.attributes ||
      !validSignature(req.get('paymongo-signature'), req.rawBody, !!event.attributes.livemode)
    ) {
      logger.warn('Webhook with a missing or invalid signature');
      res.status(401).send('Invalid signature');
      return;
    }
    try {
      if (event.attributes.type === 'checkout_session.payment.paid') await applyPaidCheckout(event);
    } catch (err) {
      // A non-2xx answer makes PayMongo retry later.
      logger.error('Webhook handling failed', { eventId: event.id, err });
      res.status(500).send('Error');
      return;
    }
    res.status(200).send('OK');
  },
);

// ── Refunds ──────────────────────────────────────────────────────────────────

/**
 * Staff: refunds a paid order or booking in full and cancels it if it isn't already. A processing order's items go
 * back into stock; a booking's time slot is freed. Shipped or delivered orders and completed bookings are refunded
 * from the PayMongo dashboard instead.
 *
 * PayMongo payments are refunded through PayMongo. Transfers, on-site payments and PayMongo QR Ph payments (which
 * PayMongo won't refund on this account, see `refundsManually`) are sent back by staff themselves (to the account in
 * the customer's cancellation request, or in cash), so they must give `refundReference`: their transfer's reference
 * number or the receipt. They may attach a screenshot of it (`refundProofPath`, uploaded to Storage under
 * `refundProofs/{customerId}/{kind}-{id}/` first), which the customer sees.
 */
export const refundPayment = onCall({ secrets: [PAYMONGO_SECRET_KEY] }, async (req) => {
  const staff = await requireStaff(req);
  const kind = kindOf(req.data?.kind);
  const id = docId(req.data?.id);
  const reason = typeof req.data?.reason === 'string' ? req.data.reason.trim().slice(0, 200) : '';
  const ref = db.doc(`${collectionOf(kind)}/${id}`);

  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError('not-found', 'This could not be found.');
  const status = snap.get('status');
  const provider = snap.get('payment.provider') ?? 'paymongo';
  const manual = refundsManually(snap.get('payment'));
  const refundable =
    kind === 'order' ? ['Pending', 'Processing', 'Cancelled'] : ['Confirmed', 'Paid', 'Cancelled'];
  if (!refundable.includes(status)) {
    throw new HttpsError(
      'failed-precondition',
      !manual
        ? `This ${kind} is already ${String(status).toLowerCase()}. Refund it from the PayMongo dashboard if needed.`
        : `This ${kind} is already ${String(status).toLowerCase()}.`,
    );
  }
  const paymentId = snap.get('payment.paymentId');
  const amount = Number(snap.get('payment.amount'));
  if (snap.get('payment.status') !== 'Paid' || !(amount > 0)) {
    throw new HttpsError('failed-precondition', 'There is no payment to refund.');
  }

  let refundId: string;
  let refundProofPath = '';
  if (!manual) {
    if (typeof paymentId !== 'string' || !paymentId) {
      throw new HttpsError('failed-precondition', 'There is no payment to refund.');
    }
    // PayMongo refuses refunds beyond what was paid, so a double click can't refund twice.
    const refund = await paymongo('POST', '/refunds', {
      amount: centavos(amount),
      payment_id: paymentId,
      reason: 'requested_by_customer',
      ...(reason ? { notes: reason } : {}),
    });
    refundId = refund.id;
  } else {
    const reference =
      typeof req.data?.refundReference === 'string' ? req.data.refundReference.trim() : '';
    if (!reference || reference.length > 60) {
      throw new HttpsError(
        'invalid-argument',
        'Enter the reference number of the refund you sent (up to 60 characters).',
      );
    }
    refundId = reference;
    refundProofPath =
      typeof req.data?.refundProofPath === 'string' ? req.data.refundProofPath.trim() : '';
    if (
      refundProofPath &&
      (!refundProofPath.startsWith(`refundProofs/${snap.get('customerId')}/${kind}-${id}/`) ||
        refundProofPath.includes('..') ||
        !(await proofImageOk(refundProofPath)))
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Please attach the screenshot again (JPG, PNG or WebP, up to 5 MB).',
      );
    }
  }

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    // A transfer refund has no PayMongo check against refunding twice, so check here.
    if (fresh.get('payment.status') !== 'Paid') {
      throw new HttpsError('failed-precondition', 'This payment was already refunded.');
    }
    const current = fresh.get('status');
    // All reads come before any write.
    const restock =
      kind === 'order' && current === 'Processing'
        ? await readStock(
            tx,
            (fresh.get('items') as { productId: string; qty: number }[] | undefined) ?? [],
          )
        : [];
    const installations = kind === 'order' ? await readInstallations(tx, fresh) : [];
    for (const line of restock) {
      if (line.exists) tx.update(line.ref, { stock: line.stock + line.qty });
    }
    const updates: Record<string, unknown> = {
      'payment.status': 'Refunded',
      'payment.refundId': refundId,
      'payment.refundedAt': FieldValue.serverTimestamp(),
      // Who refunded it, for the activity log (activity.ts).
      'payment.refundedBy': staff.uid,
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (manual) {
      updates['payment.refundReference'] = refundId;
      if (refundProofPath) updates['payment.refundProofPath'] = refundProofPath;
      if (reason) updates['payment.refundNote'] = reason;
    }
    // Refunding an order the customer asked to cancel is how that request is approved (cancellations.ts).
    const requested = kind === 'order' && fresh.get('cancelRequest.status') === 'pending';
    if (requested) {
      updates['cancelRequest.status'] = 'approved';
      updates['cancelRequest.reviewedAt'] = FieldValue.serverTimestamp();
      updates['cancelRequest.reviewedBy'] = staff.uid;
      updates['cancelRequest.reviewedByName'] = staff.name;
      if (reason) updates['cancelRequest.reviewNote'] = reason;
    }
    if (current !== 'Cancelled') {
      updates['status'] = 'Cancelled';
      if (kind === 'order') {
        updates['cancelledBy'] = requested ? 'customer' : 'staff';
        updates['cancelledAt'] = FieldValue.serverTimestamp();
        const why =
          reason ||
          (requested ? CANCEL_REQUEST_REASONS[String(fresh.get('cancelRequest.reason'))] : '');
        if (why) updates['cancelReason'] = why;
      } else {
        tx.delete(
          db.doc(`bookingSlots/${fresh.get('preferredDate')}T${fresh.get('preferredTime')}`),
        );
      }
    }
    if (kind === 'order') {
      cancelInstallations(tx, fresh, installations, {
        id: staff.uid,
        name: staff.name,
        role: staff.role,
      });
    }
    if (kind === 'booking') {
      stageEvent(
        tx,
        fresh.get('conversationId'),
        `${current !== 'Cancelled' ? 'Booking cancelled and payment' : 'Payment'} of ${peso(amount)} refunded${
          manual ? ` (ref ${refundId})` : ''
        }${reason ? `: ${reason}` : '.'}`,
        { id: staff.uid, name: staff.name, role: staff.role },
      );
    }
    tx.update(ref, updates);
  });
  logger.info('Payment refunded', { kind, id, provider, manual, refundId, by: staff.uid });
  return { ok: true };
});
