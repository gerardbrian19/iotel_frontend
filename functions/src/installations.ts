/**
 * On-site installation paid together with a product order.
 *
 * At checkout, a customer buying Antennas, CCTV or Networking products can ask for an installation. That books the
 * installation service with `payWithOrder: true` (written by the app, allowed by `validNewBooking` in the rules) and
 * opens its chat, where staff and the customer agree the price; staff then send the quote (status `Confirmed`).
 * The customer pays nothing for the booking on its own: back at checkout, `createOrderCheckout` adds each confirmed
 * quote to the order (`installations`, `installationAmount`, inside `total`) and links the booking to it
 * (`linkedOrder { orderId, code, amount }`, backend-only). The installation money lives only on the order, so revenue,
 * invoices and refunds count it once:
 *
 * - the order is paid (PayMongo webhook or an approved transfer) → each linked booking becomes `Paid` with
 *   `linkedOrder.paidAt`, and no `payment` of its own (so it isn't counted or invoiced separately);
 * - the order is cancelled before it was paid → the link is removed and the quote stays open for the next checkout;
 * - the order is refunded → its linked bookings are cancelled (`linkedOrder.refundedAt`) and their slots freed.
 *
 * While a booking is linked, the rules stop staff changing its quote or cancelling it and stop the customer
 * cancelling it, and the booking-level payment functions refuse `payWithOrder` bookings.
 */
import { DocumentData, DocumentSnapshot, FieldValue, Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { orderCode } from './activity.js';
import { db } from './app.js';
import { SYSTEM_SENDER, docId, peso, stageEvent } from './payment-common.js';

/** Product categories we install on site; only an order with one of them can carry an installation. */
export const INSTALLABLE_CATEGORIES: readonly string[] = ['Antennas', 'CCTV', 'Networking'];

/** Most installation bookings one order can carry. */
export const MAX_INSTALLATIONS = 5;

/** What the order keeps about each installation it pays for. */
export interface OrderInstallation {
  bookingId: string;
  serviceName: string;
  amount: number;
  preferredDate: string;
  preferredTime: string;
}

type Sender = { id: string; name: string; role: string };

/** Refusal for paying a `payWithOrder` booking on its own (PayMongo, transfer or on site). */
export function payAtCheckout(): HttpsError {
  return new HttpsError(
    'failed-precondition',
    'This installation is paid at checkout together with your products. Go to your cart to pay for both.',
  );
}

/** The booking ids the app sent with the cart, de-duplicated. */
export function installationIdsOf(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value))
    throw new HttpsError('invalid-argument', 'Invalid installation booking.');
  const ids = [...new Set(value.map(docId))];
  if (ids.length > MAX_INSTALLATIONS) {
    throw new HttpsError('invalid-argument', 'Too many installation bookings in one order.');
  }
  return ids;
}

/** The installations stored on an order document. */
export function installationsOf(order: DocumentData | undefined): OrderInstallation[] {
  const list = order?.['installations'];
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry): entry is DocumentData => !!entry && typeof entry['bookingId'] === 'string')
    .map((entry) => ({
      bookingId: String(entry['bookingId']),
      serviceName: String(entry['serviceName'] ?? 'On-site installation'),
      amount: Number(entry['amount']) || 0,
      preferredDate: String(entry['preferredDate'] ?? ''),
      preferredTime: String(entry['preferredTime'] ?? ''),
    }));
}

/**
 * Checks a booking the customer wants to pay with this order and returns what the order keeps about it. Throws a
 * message for the customer when it can't be added. `linkedOrder` is the order it is already linked to, if any.
 */
export function checkInstallation(
  booking: DocumentSnapshot,
  customerId: string,
  linkedOrder: DocumentSnapshot | undefined,
  minAmount: number,
): OrderInstallation {
  if (!booking.exists || booking.get('customerId') !== customerId) {
    throw new HttpsError('not-found', 'Your installation booking could not be found.');
  }
  if (booking.get('payWithOrder') !== true) {
    throw new HttpsError(
      'failed-precondition',
      'This booking is paid on its own, not with an order.',
    );
  }
  if (booking.get('status') !== 'Confirmed') {
    throw new HttpsError(
      'failed-precondition',
      booking.get('status') === 'Pending'
        ? 'Wait for our team to send the installation quotation in chat before paying.'
        : 'Your installation booking is no longer waiting for payment. Please refresh the page.',
    );
  }
  const payment = booking.get('payment') as DocumentData | undefined;
  if (payment?.['status'] === 'Paid' || payment?.['manual']?.['state'] === 'submitted') {
    throw new HttpsError('failed-precondition', 'Your installation booking is already paid.');
  }
  // Linked to an order that is still open: pay or cancel that one first. A cancelled one no longer holds it (the
  // onOrderCancelled trigger removes the link, but may not have run yet).
  if (
    booking.get('linkedOrder.orderId') &&
    linkedOrder?.exists &&
    linkedOrder.get('status') !== 'Cancelled'
  ) {
    throw new HttpsError(
      'failed-precondition',
      `Your installation is already in order ${orderCode(linkedOrder.get('number'))}. Pay or cancel that order first.`,
    );
  }
  const amount = Math.round((Number(booking.get('quote.amount')) || 0) * 100) / 100;
  if (amount < minAmount) {
    throw new HttpsError(
      'failed-precondition',
      'Your installation quotation is not ready for payment yet.',
    );
  }
  return {
    bookingId: booking.id,
    serviceName: String(booking.get('serviceName') ?? 'On-site installation'),
    amount,
    preferredDate: String(booking.get('preferredDate') ?? ''),
    preferredTime: String(booking.get('preferredTime') ?? ''),
  };
}

/**
 * Reads the bookings an order pays for, inside `tx` (call it before any write). Only the ones still linked to this
 * order are returned.
 */
export async function readInstallations(
  tx: Transaction,
  order: DocumentSnapshot,
): Promise<DocumentSnapshot[]> {
  const list = installationsOf(order.data());
  if (!list.length) return [];
  const snaps = await tx.getAll(...list.map((entry) => db.doc(`bookings/${entry.bookingId}`)));
  return snaps.filter((snap) => snap.exists && snap.get('linkedOrder.orderId') === order.id);
}

/** The order was paid: its installation bookings are booked and paid (by the order). */
export function markInstallationsPaid(
  tx: Transaction,
  order: DocumentSnapshot,
  bookings: readonly DocumentSnapshot[],
  how: string,
): void {
  const code = orderCode(order.get('number'));
  for (const booking of bookings) {
    if (booking.get('status') !== 'Confirmed') continue;
    tx.update(booking.ref, {
      status: 'Paid',
      'linkedOrder.paidAt': FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    stageEvent(
      tx,
      booking.get('conversationId'),
      `Installation (${peso(Number(booking.get('linkedOrder.amount')) || 0)}) paid together with order ${code}${how}. Your installation is booked. Thank you!`,
      SYSTEM_SENDER,
    );
  }
}

/** The paid order was refunded: its installation bookings are cancelled and their slots freed. */
export function cancelInstallations(
  tx: Transaction,
  order: DocumentSnapshot,
  bookings: readonly DocumentSnapshot[],
  sender: Sender,
): void {
  const code = orderCode(order.get('number'));
  for (const booking of bookings) {
    const status = booking.get('status');
    if (status !== 'Confirmed' && status !== 'Paid') continue;
    tx.update(booking.ref, {
      status: 'Cancelled',
      'linkedOrder.refundedAt': FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.delete(
      db.doc(`bookingSlots/${booking.get('preferredDate')}T${booking.get('preferredTime')}`),
    );
    stageEvent(
      tx,
      booking.get('conversationId'),
      `Order ${code} was refunded, including this installation, so the installation booking is cancelled.`,
      sender,
    );
  }
}

/**
 * The order was cancelled before it was paid: its installation bookings are unlinked, and their quotes stay open
 * for the customer's next checkout.
 */
export async function releaseInstallations(orderId: string): Promise<void> {
  const orderRef = db.doc(`orders/${orderId}`);
  await db.runTransaction(async (tx) => {
    const order = await tx.get(orderRef);
    if (!order.exists || order.get('payment.status') === 'Paid') return;
    const bookings = await readInstallations(tx, order);
    const code = orderCode(order.get('number'));
    for (const booking of bookings) {
      if (booking.get('status') !== 'Confirmed' || booking.get('linkedOrder.paidAt')) continue;
      tx.update(booking.ref, {
        linkedOrder: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      stageEvent(
        tx,
        booking.get('conversationId'),
        `Order ${code} was cancelled before it was paid. Your installation quotation is still open: pay it at checkout together with your products.`,
        SYSTEM_SENDER,
      );
    }
  });
}
