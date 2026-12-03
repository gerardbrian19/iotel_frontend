import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  DocumentData,
  DocumentReference,
  QueryDocumentSnapshot,
  Transaction,
  collection,
  doc,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { Observable, defer } from 'rxjs';
import { FIREBASE_STORAGE, FIRESTORE, FUNCTIONS } from '../firebase/firebase';
import { functionErrorMessage } from '../firebase/auth-errors';
import { dataOf, isoOf } from '../firebase/timestamps';
import { DELIVERY_ZONES } from '../orders/delivery-estimate';
import { ShippingQuote } from '../shipping/shipping-calc';
import { customerCanCancel, hasOpenCancelRequest, isPaymentSettled } from '../orders/order-view';
import { toInvoice, toPayment, toRefundAccount } from '../payments/payment-methods';
import { uploadRefundProof } from '../payments/refund-proof';
import {
  CANCEL_REQUEST_REASONS,
  CancelRequestReason,
  CartItem,
  ORDER_STATUSES,
  OrderCancelRequest,
  Order,
  OrderItem,
  PaymentProvider,
  RefundAccount,
  ShippingAddress,
  ShippingAdjustment,
} from '../models';
import { AuthService } from './auth.service';
import { cartProblems } from './cart.service';
import { ProductService } from './product.service';

const ORDERS = 'orders';
const PRODUCTS = 'products';

const CANCEL_REQUEST_OPEN =
  'The customer asked to cancel this order. Approve or reject the request first.';

export function orderCode(number: number): string {
  return `ORD-${String(number).padStart(4, '0')}`;
}

/** What the customer chose at checkout. Prices, totals and the order itself are worked out by the backend. */
export interface PlaceOrder {
  items: readonly CartItem[];
  address: ShippingAddress;
  /** PayMongo checkout, or a GCash / bank transfer the customer sends proof of afterwards. */
  provider: Extract<PaymentProvider, 'paymongo' | 'manual'>;
  /** A voucher the customer applied; the backend checks it and works out the discount. */
  voucher: string | null;
  /** Confirmed installation bookings (`payWithOrder`) paid together with the products. */
  installationBookingIds?: readonly string[];
}

/** The shipping rate stored on the order by createOrderCheckout; trusted as written (functions only). */
function toShippingQuote(value: unknown): ShippingQuote | undefined {
  return value && typeof value === 'object' && 'itemCount' in value
    ? (value as ShippingQuote)
    : undefined;
}

function toShippingAdjustment(value: unknown): ShippingAdjustment | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as DocumentData;
  return {
    amount: Number(data['amount']) || 0,
    status: ['collected', 'waived'].includes(data['status']) ? data['status'] : 'pending',
    note: data['note'] ? String(data['note']) : undefined,
    createdAt: isoOf(data['createdAt']),
    resolvedAt: data['resolvedAt'] ? isoOf(data['resolvedAt']) : undefined,
  };
}

/** The new order and, for PayMongo, the checkout page to send the customer to (null for a transfer). */
export interface OrderCheckout {
  orderId: string;
  checkoutUrl: string | null;
}

function optionalIso(value: unknown): string | undefined {
  return isoOf(value) || undefined;
}

function toCancelRequest(value: DocumentData | undefined): OrderCancelRequest | undefined {
  if (!value || !['pending', 'approved', 'rejected'].includes(value['status'])) return undefined;
  return {
    status: value['status'],
    reason: value['reason'] in CANCEL_REQUEST_REASONS ? value['reason'] : 'other',
    details: String(value['details'] ?? ''),
    refundTo: toRefundAccount(value['refundTo']),
    requestedAt: isoOf(value['requestedAt']),
    reviewNote: value['reviewNote'] ? String(value['reviewNote']) : undefined,
    reviewedByName: value['reviewedByName'] ? String(value['reviewedByName']) : undefined,
    reviewedAt: optionalIso(value['reviewedAt']),
  };
}

function toOrder(snap: QueryDocumentSnapshot<DocumentData>): Order {
  const data = dataOf(snap);
  const address = data['address'] ?? {};
  const shipment = data['shipment'];
  const number = Number(data['number']) || 0;
  return {
    id: snap.id,
    number,
    code: orderCode(number),
    customerId: String(data['customerId'] ?? ''),
    customerName: String(data['customerName'] ?? ''),
    customerEmail: String(data['customerEmail'] ?? ''),
    items: (Array.isArray(data['items']) ? data['items'] : []).map(
      (item: DocumentData) =>
        ({
          productId: String(item['productId'] ?? ''),
          name: String(item['name'] ?? ''),
          price: Number(item['price']) || 0,
          qty: Number(item['qty']) || 0,
          imageUrl: String(item['imageUrl'] ?? ''),
        }) satisfies OrderItem,
    ),
    status: ORDER_STATUSES.includes(data['status']) ? data['status'] : 'Pending',
    subtotal: Number(data['subtotal']) || 0,
    shippingFee: Number(data['shippingFee']) || 0,
    shippingDiscount: Number(data['shippingDiscount']) || 0,
    voucherCode: data['voucherCode'] ? String(data['voucherCode']) : undefined,
    total: Number(data['total']) || 0,
    installations: Array.isArray(data['installations'])
      ? (data['installations'] as DocumentData[]).map((entry) => ({
          bookingId: String(entry['bookingId'] ?? ''),
          serviceName: String(entry['serviceName'] ?? 'On-site installation'),
          amount: Number(entry['amount']) || 0,
          preferredDate: String(entry['preferredDate'] ?? ''),
          preferredTime: String(entry['preferredTime'] ?? ''),
        }))
      : undefined,
    installationAmount: Number(data['installationAmount']) || 0,
    payment: toPayment(data['payment']),
    invoice: toInvoice(data['invoice']),
    address: {
      fullName: String(address['fullName'] ?? ''),
      addressLine: String(address['addressLine'] ?? ''),
      city: String(address['city'] ?? ''),
      province: String(address['province'] ?? ''),
      zip: String(address['zip'] ?? ''),
      mobile: String(address['mobile'] ?? ''),
    },
    shipment: shipment
      ? {
          courier: String(shipment['courier'] ?? ''),
          trackingNumber: String(shipment['trackingNumber'] ?? ''),
          actualFee:
            typeof shipment['actualFee'] === 'number' ? Number(shipment['actualFee']) : undefined,
          shippedOn: shipment['shippedOn'] ? String(shipment['shippedOn']) : undefined,
        }
      : undefined,
    shippingQuote: toShippingQuote(data['shippingQuote']),
    shippingAdjustment: toShippingAdjustment(data['shippingAdjustment']),
    estimatedDelivery: data['estimatedDelivery'] ? String(data['estimatedDelivery']) : undefined,
    estimatedDeliveryFrom: data['estimatedDeliveryFrom']
      ? String(data['estimatedDeliveryFrom'])
      : undefined,
    deliveryZone: data['deliveryZone'] in DELIVERY_ZONES ? data['deliveryZone'] : undefined,
    cancelledBy: ['customer', 'staff', 'system'].includes(data['cancelledBy'])
      ? data['cancelledBy']
      : undefined,
    cancelReason: data['cancelReason'] ? String(data['cancelReason']) : undefined,
    cancelRequest: toCancelRequest(data['cancelRequest']),
    createdAt: isoOf(data['createdAt']),
    updatedAt: isoOf(data['updatedAt']),
    processedAt: optionalIso(data['processedAt']),
    shippedAt: optionalIso(data['shippedAt']),
    outForDeliveryAt: optionalIso(data['outForDeliveryAt']),
    deliveredAt: optionalIso(data['deliveredAt']),
    cancelledAt: optionalIso(data['cancelledAt']),
  };
}

/** A message for the user for whatever went wrong while placing or changing an order. */
export function orderErrorMessage(err: unknown): string {
  const fromFunction = functionErrorMessage(err);
  if (fromFunction) return fromFunction;
  const code = (err as { code?: string } | null)?.code;
  if (code === 'permission-denied') {
    return 'That change was not allowed. The order may have just changed, so please refresh and try again.';
  }
  if (code === 'unavailable')
    return 'You seem to be offline. Please check your connection and try again.';
  if (code === 'resource-exhausted') {
    return 'The server is over its usage limit right now. Please try again later.';
  }
  if (code === 'aborted' || code === 'failed-precondition') {
    return 'The order was being changed at the same time. Please try again.';
  }
  return err instanceof Error && !code ? err.message : 'Something went wrong. Please try again.';
}

/**
 * Orders, stored in Firestore.
 *
 * - `orders/{id}`: one per order. Customers see their own; staff and admins see all of them.
 * - `counters/orders`: `{ last }`, the last order number, kept by the backend.
 *
 * Flow: checkout calls the `createOrderCheckout` function, which prices the cart from the live catalog, writes the
 * order (Pending, payment Unpaid) and opens a PayMongo checkout → the customer pays there and PayMongo's webhook marks
 * the payment Paid (unpaid orders are cancelled after an hour). Or, paying by transfer, the customer sends the money
 * and uploads the proof from the order (ManualPaymentService), and staff verify it; those orders are not cancelled
 * automatically → staff start processing, which takes the items out
 * of stock in one transaction → staff mark it shipped with the courier → out for delivery → delivered.
 *
 * Stock is taken when staff start processing, not at checkout: an abandoned checkout never holds stock, and starting
 * to process fails if stock has run out since. A paid order is only ever cancelled through `refund` (the
 * `refundPayment` function), which also puts a processing order's items back in stock.
 */
@Injectable({ providedIn: 'root' })
export class OrderService {
  private readonly db = inject(FIRESTORE);
  private readonly functions = inject(FUNCTIONS);
  private readonly storage = inject(FIREBASE_STORAGE);
  private readonly auth = inject(AuthService);
  private readonly products = inject(ProductService);

  private readonly _orders = signal<Order[]>([]);
  private readonly _loading = signal(false);
  private readonly _error = signal(false);

  /** Newest first. Customers get their own orders, staff and admins all of them. */
  readonly orders = this._orders.asReadonly();
  readonly byId = computed(() => new Map(this._orders().map((o) => [o.id, o])));
  /** Staff / admins: paid orders customers asked to cancel, waiting for a decision, oldest request first. */
  readonly openCancelRequests = computed(() =>
    this._orders()
      .filter(hasOpenCancelRequest)
      .sort((a, b) => a.cancelRequest!.requestedAt.localeCompare(b.cancelRequest!.requestedAt)),
  );
  /** True until the first snapshot (or error) arrives. */
  readonly loading = this._loading.asReadonly();
  /** True when orders could not be loaded. */
  readonly error = this._error.asReadonly();

  private readonly viewer = computed(() => {
    const user = this.auth.currentUser();
    return user ? { id: user.id, role: user.role } : null;
  });

  constructor() {
    effect((onCleanup) => {
      const viewer = this.viewer();
      untracked(() => {
        this._orders.set([]);
        this._error.set(false);
        this._loading.set(viewer !== null);
      });
      if (!viewer) return;

      const unsubscribe = onSnapshot(
        viewer.role === 'customer'
          ? query(collection(this.db, ORDERS), where('customerId', '==', viewer.id))
          : collection(this.db, ORDERS),
        (snapshot) => {
          const list = snapshot.docs
            .map(toOrder)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.number - a.number);
          this._orders.set(list);
          this._error.set(false);
          this._loading.set(false);
        },
        (err) => {
          console.error('Could not load orders', err);
          this._error.set(true);
          this._loading.set(false);
        },
      );
      onCleanup(unsubscribe);
    });
  }

  /**
   * Customer: turns the cart into an order (and, for PayMongo, a checkout). Emits the order id and the checkout page
   * to send the customer to, which is null for a transfer.
   */
  checkout(input: PlaceOrder): Observable<OrderCheckout> {
    return defer(async () => {
      this.requireUser();
      if (!input.items.length) throw new Error('Your cart is empty.');
      if (this.products.loading())
        throw new Error('The catalog is still loading. Please try again in a moment.');
      // The backend checks all of this again against the live documents; this just answers faster.
      const problem = cartProblems(input.items, this.products.byId())[0];
      if (problem) throw new Error(problem.message);
      const { fullName, addressLine, city, province, zip, mobile } = input.address;
      const res = await httpsCallable<unknown, OrderCheckout>(
        this.functions,
        'createOrderCheckout',
      )({
        items: input.items.map((item) => ({ productId: item.productId, qty: item.qty })),
        address: { fullName, addressLine, city, province, zip, mobile },
        provider: input.provider,
        voucher: input.voucher,
        origin: window.location.origin,
        ...(input.installationBookingIds?.length
          ? { installationBookingIds: input.installationBookingIds }
          : {}),
      });
      return res.data;
    });
  }

  /**
   * Cancels a pending order that hasn't been paid (customer, staff or admin); its PayMongo checkout is closed by the
   * backend. Paid orders are cancelled with `refund` instead.
   */
  cancel(order: Order, reason = ''): Observable<void> {
    return defer(async () => {
      const user = this.requireUser();
      const staff = user.role !== 'customer';
      const ref = doc(this.db, ORDERS, order.id);
      const why = reason.trim();
      await runTransaction(this.db, async (tx) => {
        const fresh = await this.freshOrder(tx, ref);
        if (!customerCanCancel(fresh)) {
          throw new Error(
            fresh.status === 'Pending' && fresh.payment.status === 'Paid'
              ? staff
                ? 'This order is paid. Use "Cancel & refund" instead.'
                : 'Your payment already went through, so this order can no longer be cancelled here. Please message us.'
              : fresh.status === 'Pending' && fresh.payment.manual?.state === 'submitted'
                ? staff
                  ? 'The customer sent a transfer for this order. Approve or reject it first.'
                  : 'Your payment is being checked, so the order can no longer be cancelled here. Please message us.'
                : `This order is already ${fresh.status.toLowerCase()}, so it can no longer be cancelled.`,
          );
        }
        tx.update(ref, {
          status: 'Cancelled',
          cancelledAt: serverTimestamp(),
          cancelledBy: staff ? 'staff' : 'customer',
          ...(why ? { cancelReason: why } : {}),
          updatedAt: serverTimestamp(),
        });
      });
    });
  }

  /**
   * Customer: asks for a paid order to be cancelled and refunded (`requestOrderCancellation` function). Staff approve
   * it by refunding the order (`refund`) or turn it down with `rejectCancellation`. When staff will send the money
   * back themselves (`refundsManually`), `refundTo` says where.
   */
  requestCancellation(
    order: Order,
    reason: CancelRequestReason,
    details: string,
    refundTo?: RefundAccount,
  ): Observable<void> {
    return defer(async () => {
      this.requireUser();
      await httpsCallable<
        { orderId: string; reason: string; details: string; refundTo?: RefundAccount },
        { ok: boolean }
      >(
        this.functions,
        'requestOrderCancellation',
      )({ orderId: order.id, reason, details: details.trim(), ...(refundTo ? { refundTo } : {}) });
    });
  }

  /** Staff: turns the customer's cancellation request down, telling them why. The order carries on. */
  rejectCancellation(order: Order, note: string): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      await httpsCallable<{ orderId: string; note: string }, { ok: boolean }>(
        this.functions,
        'rejectOrderCancellation',
      )({ orderId: order.id, note: note.trim() });
    });
  }

  /**
   * Staff: refunds the order's payment in full and cancels it if it isn't already (a processing order's items go back
   * in stock). Runs in the `refundPayment` function. A PayMongo payment is refunded through PayMongo; for a transfer
   * or a QR Ph payment (`refundsManually`), staff send the money back themselves and give that transfer's
   * `refundReference`, optionally with a screenshot of it (`proof`), which the customer sees.
   */
  refund(order: Order, reason = '', refundReference = '', proof?: File | null): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      const refundProofPath = proof
        ? await uploadRefundProof(
            this.storage,
            { kind: 'order', id: order.id, customerId: order.customerId },
            proof,
          )
        : '';
      await httpsCallable<
        {
          kind: 'order';
          id: string;
          reason: string;
          refundReference: string;
          refundProofPath: string;
        },
        { ok: boolean }
      >(
        this.functions,
        'refundPayment',
      )({
        kind: 'order',
        id: order.id,
        reason: reason.trim(),
        refundReference: refundReference.trim(),
        refundProofPath,
      });
    });
  }

  /** Staff: accepts a paid pending order and takes its items out of stock. */
  startProcessing(order: Order): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      const ref = doc(this.db, ORDERS, order.id);
      await runTransaction(this.db, async (tx) => {
        const fresh = await this.freshOrder(tx, ref);
        if (fresh.status !== 'Pending')
          throw new Error(`This order is already ${fresh.status.toLowerCase()}.`);
        if (fresh.cancelRequest?.status === 'pending') throw new Error(CANCEL_REQUEST_OPEN);
        if (!isPaymentSettled(fresh)) throw new Error('This order has not been paid yet.');

        const stock = await this.readStock(tx, fresh.items);
        const short = stock
          .filter((line) => line.stock < line.qty)
          .map((line) => `${line.name} (needs ${line.qty}, ${line.stock} in stock)`);
        if (short.length)
          throw new Error(
            `Not enough stock for ${short.join(', ')}. Adjust the inventory or cancel the order.`,
          );

        for (const line of stock) tx.update(line.snap.ref, { stock: line.stock - line.qty });
        tx.update(ref, {
          status: 'Processing',
          processedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      });
    });
  }

  /** Staff: the parcel was handed to the courier. */
  /**
   * Staff: hands the parcel to the courier. `actualFee` (what the courier charged) and `shippedOn` are optional; when
   * the fee is higher than the checkout estimate, the difference is recorded for the customer to see (and emailed by
   * the onShippingAdjustment function). Nothing is charged.
   */
  ship(
    order: Order,
    courier: string,
    trackingNumber: string,
    actualFee: number | null = null,
    shippedOn = '',
  ): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      if (this.current(order).status !== 'Processing')
        throw new Error('Only a processing order can be shipped.');
      if (this.current(order).cancelRequest?.status === 'pending')
        throw new Error(CANCEL_REQUEST_OPEN);
      const carrier = courier.trim();
      const tracking = trackingNumber.trim();
      if (!carrier) throw new Error('Enter the courier that will deliver the parcel.');
      if (carrier.length > 60 || tracking.length > 60)
        throw new Error('The courier and tracking number are too long.');
      if (
        actualFee !== null &&
        (!Number.isFinite(actualFee) || actualFee < 0 || actualFee > 100000)
      )
        throw new Error('Enter the actual shipping fee in pesos (0 to 100,000).');
      if (shippedOn && !/^\d{4}-\d{2}-\d{2}$/.test(shippedOn))
        throw new Error('Enter the date the parcel was handed to the courier.');
      const fee = actualFee === null ? null : Math.round(actualFee * 100) / 100;
      const difference = fee === null ? 0 : fee - this.current(order).shippingFee;
      await updateDoc(doc(this.db, ORDERS, order.id), {
        status: 'Shipped',
        shipment: {
          courier: carrier,
          trackingNumber: tracking,
          ...(fee === null ? {} : { actualFee: fee }),
          ...(shippedOn ? { shippedOn } : {}),
        },
        ...(difference > 0
          ? {
              shippingAdjustment: {
                amount: difference,
                status: 'pending',
                createdAt: serverTimestamp(),
              },
            }
          : {}),
        shippedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  }

  /** Staff: the extra shipping cost was paid by the customer (`collected`) or Goldcomm covers it (`waived`). */
  resolveShippingAdjustment(
    order: Order,
    status: 'collected' | 'waived',
    note: string,
  ): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      const adjustment = this.current(order).shippingAdjustment;
      if (adjustment?.status !== 'pending')
        throw new Error('There is no shipping difference to settle.');
      const text = note.trim();
      if (text.length > 200) throw new Error('Keep the note under 200 characters.');
      await updateDoc(doc(this.db, ORDERS, order.id), {
        'shippingAdjustment.status': status,
        'shippingAdjustment.resolvedAt': serverTimestamp(),
        ...(text ? { 'shippingAdjustment.note': text } : {}),
        updatedAt: serverTimestamp(),
      });
    });
  }

  /** Staff: the parcel is on its way to the customer's address. */
  markOutForDelivery(order: Order): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      if (this.current(order).status !== 'Shipped')
        throw new Error('Only a shipped order can go out for delivery.');
      await updateDoc(doc(this.db, ORDERS, order.id), {
        status: 'Out for Delivery',
        outForDeliveryAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  }

  /** Staff: the customer received the parcel. */
  markDelivered(order: Order): Observable<void> {
    return defer(async () => {
      this.requireStaff();
      const current = this.current(order);
      if (current.status !== 'Out for Delivery')
        throw new Error('Mark the order out for delivery first.');
      await updateDoc(doc(this.db, ORDERS, order.id), {
        status: 'Delivered',
        deliveredAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  }

  /** The live copy of an order: the screens hold on to the one they rendered, which can be a moment behind. */
  private current(order: Order): Order {
    return this.byId().get(order.id) ?? order;
  }

  private async freshOrder(tx: Transaction, ref: DocumentReference): Promise<Order> {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('This order no longer exists.');
    return toOrder(snap);
  }

  /** Reads the stock of every product in the order, once per product. Products that no longer exist have stock 0. */
  private async readStock(tx: Transaction, items: readonly OrderItem[]) {
    const wanted = new Map<string, { name: string; qty: number }>();
    for (const item of items) {
      const line = wanted.get(item.productId);
      wanted.set(item.productId, { name: item.name, qty: (line?.qty ?? 0) + item.qty });
    }
    return Promise.all(
      [...wanted].map(async ([productId, { name, qty }]) => {
        const snap = await tx.get(doc(this.db, PRODUCTS, productId));
        const stock = snap.exists()
          ? Math.max(0, Math.floor(Number(snap.data()['stock']) || 0))
          : 0;
        return { snap, name, qty, stock };
      }),
    );
  }

  private requireUser() {
    const user = this.auth.currentUser();
    if (!user) throw new Error('Sign in to manage orders.');
    return user;
  }

  private requireStaff() {
    const user = this.requireUser();
    if (user.role === 'customer') throw new Error('Only staff can do that.');
    return user;
  }
}
