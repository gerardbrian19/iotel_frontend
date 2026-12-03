import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  DocumentData,
  QueryDocumentSnapshot,
  WriteBatch,
  addDoc,
  collection,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { Observable, defer, from, map } from 'rxjs';
import { formatSlot, slotId, toDateKey } from '../booking/schedule';
import { functionErrorMessage } from '../firebase/auth-errors';
import { FIREBASE_STORAGE, FIRESTORE, FUNCTIONS } from '../firebase/firebase';
import { dataOf, isoOf } from '../firebase/timestamps';
import { proofUnderReview } from '../payments/manual-payments';
import { MIN_CHECKOUT_AMOUNT, toInvoice, toPayment } from '../payments/payment-methods';
import { uploadRefundProof } from '../payments/refund-proof';
import {
  Booking,
  BookingStatus,
  SERVICE_PRICING,
  Service,
  ServiceInput,
  ServicePricing,
} from '../models';
import { normalizeMobile } from '../../shared/utils/validators';
import { AuthService } from './auth.service';
import { MessageService } from './message.service';

const SERVICES = 'services';
const BOOKINGS = 'bookings';
const SLOTS = 'bookingSlots';
/** Shortest problem description accepted. Mirrored in the booking form and firestore.rules (`validNewBooking`). */
export const BOOKING_NOTES_MIN = 10;

const STATUSES: readonly BookingStatus[] = [
  'Pending',
  'Confirmed',
  'Paid',
  'Completed',
  'Cancelled',
];

/**
 * A booking staff still have to act on: a new request to quote, a transfer to check, or a payment to refund (paid
 * after cancelling).
 */
export function needsStaffAction(booking: Booking): boolean {
  return (
    booking.status === 'Pending' ||
    proofUnderReview(booking.payment) ||
    (booking.status === 'Cancelled' && booking.payment?.status === 'Paid')
  );
}

/** Confirmed with a quote and not paid yet (in advance or, if the customer chose it, on site). */
export function awaitingPayment(booking: Booking): boolean {
  return booking.status === 'Confirmed' && booking.payment?.status !== 'Paid';
}

/** The customer chose to pay on site and hasn't paid yet. The booking counts as booked. */
export function paysOnsite(booking: Booking): boolean {
  return awaitingPayment(booking) && booking.payment?.provider === 'onsite';
}

/** What the customer fills in. The rest of the booking (status, ids, timestamps) is set here. */
export interface NewBooking {
  service: Service;
  preferredDate: string;
  preferredTime: string;
  customerName: string;
  customerEmail: string;
  customerMobile: string;
  notes: string;
  /** An installation asked for at checkout, paid together with the products (see `Booking.payWithOrder`). */
  payWithOrder?: boolean;
}

export function toService(id: string, data: DocumentData): Service {
  const pricing = data['pricing'];
  return {
    id,
    title: String(data['title'] ?? id),
    price: Number(data['price']) || 0,
    description: String(data['description'] ?? ''),
    category: String(data['category'] ?? ''),
    // Older documents have no `pricing`; their `price` was always a starting price.
    pricing: (SERVICE_PRICING as readonly string[]).includes(pricing)
      ? (pricing as ServicePricing)
      : 'starting',
    duration: String(data['duration'] ?? ''),
    isActive: data['isActive'] !== false,
    imageUrl: String(data['imageUrl'] ?? ''),
  };
}

/** The document written for a service (firestore.rules `validService`). A quotation-only service stores price 0. */
function toServiceDocument(input: ServiceInput): DocumentData {
  return {
    title: input.title.trim(),
    description: input.description.trim(),
    category: input.category.trim(),
    pricing: input.pricing,
    price: input.pricing === 'quote' ? 0 : Math.max(0, input.price),
    duration: input.duration.trim(),
    isActive: input.isActive,
    imageUrl: input.imageUrl.trim(),
  };
}

function toBooking(snap: QueryDocumentSnapshot<DocumentData>): Booking {
  const data = dataOf(snap);
  const quote = data['quote'];
  const payment = data['payment'];
  return {
    id: snap.id,
    serviceId: String(data['serviceId'] ?? ''),
    serviceName: String(data['serviceName'] ?? ''),
    servicePrice: Number(data['servicePrice']) || 0,
    customerId: String(data['customerId'] ?? ''),
    customerName: String(data['customerName'] ?? ''),
    customerEmail: String(data['customerEmail'] ?? ''),
    customerMobile: String(data['customerMobile'] ?? ''),
    preferredDate: String(data['preferredDate'] ?? ''),
    preferredTime: String(data['preferredTime'] ?? ''),
    notes: String(data['notes'] ?? ''),
    status: STATUSES.includes(data['status']) ? data['status'] : 'Pending',
    conversationId: String(data['conversationId'] ?? ''),
    quote: quote
      ? {
          amount: Number(quote['amount']) || 0,
          note: String(quote['note'] ?? ''),
          quotedAt: isoOf(quote['quotedAt']),
          allowOnsite: quote['allowOnsite'] === true,
        }
      : undefined,
    payWithOrder: data['payWithOrder'] === true,
    linkedOrder: data['linkedOrder']
      ? {
          orderId: String(data['linkedOrder']['orderId'] ?? ''),
          code: String(data['linkedOrder']['code'] ?? ''),
          amount: Number(data['linkedOrder']['amount']) || 0,
          paidAt: isoOf(data['linkedOrder']['paidAt']),
          refundedAt: isoOf(data['linkedOrder']['refundedAt']),
        }
      : undefined,
    payment: payment ? toPayment(payment) : undefined,
    invoice: toInvoice(data['invoice']),
    createdAt: isoOf(data['createdAt']),
    updatedAt: isoOf(data['updatedAt']),
  };
}

const peso = (amount: number) => `₱${amount.toLocaleString('en-PH')}`;

/** A message for the user for whatever went wrong while changing a booking. */
export function bookingErrorMessage(err: unknown): string {
  const fromFunction = functionErrorMessage(err);
  if (fromFunction) return fromFunction;
  const code = (err as { code?: string } | null)?.code;
  if (code === 'permission-denied') {
    return 'That change was not allowed. The time slot may have just been taken or the booking changed, so please refresh and try again.';
  }
  if (code === 'unavailable')
    return 'You seem to be offline. Please check your connection and try again.';
  return err instanceof Error && !code ? err.message : 'Something went wrong. Please try again.';
}

/**
 * Service bookings, stored in Firestore.
 *
 * - `services/{id}`: the catalog of bookable services (seed with `npm run seed:services`).
 * - `bookings/{id}`: one per request. Customers see their own; staff and admins see all of them.
 * - `bookingSlots/{date}T{HH:mm}`: one document per taken slot, created and deleted in the same batch as the
 *   booking that holds it. The id is the lock: creating a slot that exists is an update, which the rules deny,
 *   so two customers can never book the same slot. Every signed-in user can read the slots to see availability.
 * - Each booking has a chat (`conversations/{id}`, see MessageService) where the customer and staff discuss the
 *   problem, the quotation and any change of date. Every status change also posts an `event` line there.
 *
 * Flow: the customer books (Pending) → staff and customer discuss in chat → staff confirms with a quote
 * (Confirmed) → the customer pays the quote through PayMongo (`createBookingCheckout`), and PayMongo's webhook marks
 * the booking Paid and says so in the chat; or sends a bank / GCash transfer that staff verify; or, when the quote
 * allows it, pays on site and staff record it (ManualPaymentService) → staff mark it Completed. A paid booking is cancelled only by refunding it
 * (`refund`, the `refundPayment` function), which also frees its slot.
 */
@Injectable({ providedIn: 'root' })
export class BookingService {
  private readonly db = inject(FIRESTORE);
  private readonly functions = inject(FUNCTIONS);
  private readonly storage = inject(FIREBASE_STORAGE);
  private readonly auth = inject(AuthService);
  private readonly messages = inject(MessageService);

  private readonly _services = signal<Service[]>([]);
  private readonly _bookings = signal<Booking[]>([]);
  private readonly _takenSlots = signal<ReadonlySet<string>>(new Set());
  private readonly _loading = signal(false);
  private readonly _error = signal(false);

  /** Every service, active or not (admins and staff manage these). */
  readonly services = this._services.asReadonly();
  /** What customers can see and book. */
  readonly activeServices = computed(() => this._services().filter((s) => s.isActive));
  /** Number of loaded bookings (any status) per service id. Staff and admins load every booking. */
  readonly bookingCountByService = computed(() => {
    const counts = new Map<string, number>();
    for (const b of this._bookings()) counts.set(b.serviceId, (counts.get(b.serviceId) ?? 0) + 1);
    return counts;
  });
  /** Newest first. Customers get their own bookings, staff and admins all of them. */
  readonly bookings = this._bookings.asReadonly();
  readonly byId = computed(() => new Map(this._bookings().map((b) => [b.id, b])));
  /** Ids (`date` + `T` + `time`) of slots that are booked from today on; see `slotId` in the schedule. */
  readonly takenSlots = this._takenSlots.asReadonly();
  /** True until the first bookings snapshot (or error) arrives. */
  readonly loading = this._loading.asReadonly();
  /** True when bookings could not be loaded. */
  readonly error = this._error.asReadonly();

  private readonly viewer = computed(() => {
    const user = this.auth.currentUser();
    return user ? { id: user.id, role: user.role } : null;
  });

  constructor() {
    effect((onCleanup) => {
      const viewer = this.viewer();
      untracked(() => {
        this._services.set([]);
        this._bookings.set([]);
        this._takenSlots.set(new Set());
        this._error.set(false);
        this._loading.set(viewer !== null);
      });
      if (!viewer) return;

      const unsubscribes = [
        onSnapshot(
          collection(this.db, SERVICES),
          (snapshot) => {
            const list = snapshot.docs.map((d) => toService(d.id, d.data()));
            this._services.set(
              list.sort((a, b) => a.price - b.price || a.title.localeCompare(b.title)),
            );
          },
          (err) => console.error('Could not load services', err),
        ),
        onSnapshot(
          viewer.role === 'customer'
            ? query(collection(this.db, BOOKINGS), where('customerId', '==', viewer.id))
            : collection(this.db, BOOKINGS),
          (snapshot) => {
            const list = snapshot.docs
              .map(toBooking)
              .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
            this._bookings.set(list);
            this._error.set(false);
            this._loading.set(false);
          },
          (err) => {
            console.error('Could not load bookings', err);
            this._error.set(true);
            this._loading.set(false);
          },
        ),
        onSnapshot(
          query(collection(this.db, SLOTS), where('date', '>=', toDateKey(new Date()))),
          (snapshot) => this._takenSlots.set(new Set(snapshot.docs.map((d) => d.id))),
          (err) => console.error('Could not load availability', err),
        ),
      ];
      onCleanup(() => unsubscribes.forEach((unsubscribe) => unsubscribe()));
    });
  }

  /** Books the slot, opens the booking's chat with the customer's description as the first message. */
  create(input: NewBooking): Observable<{ bookingId: string; conversationId: string }> {
    return this.commit((batch) => {
      const user = this.requireUser();
      if (!input.service.isActive) {
        throw new Error('This service is no longer available. Please pick another one.');
      }
      if (this._takenSlots().has(slotId(input.preferredDate, input.preferredTime))) {
        throw new Error('That time slot has just been booked. Please pick another one.');
      }
      const notes = input.notes.trim();
      if (notes.length < BOOKING_NOTES_MIN) {
        throw new Error('Please describe what you need done so our team can prepare a quotation.');
      }
      const bookingRef = doc(collection(this.db, BOOKINGS));
      const conversationId = this.messages.newId();

      batch.set(bookingRef, {
        serviceId: input.service.id,
        serviceName: input.service.title,
        servicePrice: input.service.price,
        customerId: user.id,
        customerName: input.customerName.trim(),
        customerEmail: input.customerEmail.trim(),
        customerMobile: normalizeMobile(input.customerMobile),
        preferredDate: input.preferredDate,
        preferredTime: input.preferredTime,
        notes,
        status: 'Pending',
        conversationId,
        ...(input.payWithOrder ? { payWithOrder: true } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      this.stageSlot(batch, input.preferredDate, input.preferredTime, bookingRef.id);
      this.messages.stageConversation(batch, conversationId, {
        customerId: user.id,
        customerName: input.customerName.trim(),
        subject: `Booking: ${input.service.title}`,
        bookingId: bookingRef.id,
        firstMessage:
          `Hi! I'd like to book ${input.service.title} on ${formatSlot(input.preferredDate, input.preferredTime)}.` +
          (notes ? `\n\n${notes}` : ''),
      });
      return { bookingId: bookingRef.id, conversationId };
    });
  }

  /** Cancels an unpaid booking and frees its slot (customer, staff or admin). Paid ones are cancelled with `refund`. */
  cancel(booking: Booking): Observable<void> {
    return this.commit((batch) => {
      const user = this.requireUser();
      this.requireStatus(booking, ['Pending', 'Confirmed']);
      const linked = this.current(booking).linkedOrder;
      if (linked) {
        throw new Error(
          user.role === 'customer'
            ? `This installation is in order ${linked.code}. Cancel that order first, or message us.`
            : `This installation is in order ${linked.code}. It is cancelled with that order.`,
        );
      }
      if (this.current(booking).payment?.status === 'Paid') {
        throw new Error(
          user.role === 'customer'
            ? 'This booking is already paid. Please message us to cancel it.'
            : 'This booking is paid. Use "Cancel & refund" instead.',
        );
      }
      if (proofUnderReview(this.current(booking).payment)) {
        throw new Error(
          user.role === 'customer'
            ? 'Your payment is being checked, so the booking can no longer be cancelled here. Please message us.'
            : 'The customer sent a transfer for this booking. Approve or reject it first.',
        );
      }
      batch.update(this.bookingRef(booking), { status: 'Cancelled', updatedAt: serverTimestamp() });
      batch.delete(this.slotRef(booking.preferredDate, booking.preferredTime));
      this.messages.stageMessage(
        batch,
        booking.conversationId,
        `${user.name} cancelled this booking.`,
        'event',
      );
    });
  }

  /**
   * Staff: sends the quotation and asks the customer to pay (status `Confirmed`, shown as "Awaiting payment"; the
   * booking only counts as booked once it is paid, or once the customer chose to pay on site when `allowOnsite`).
   * Can be repeated to change the amount until it is paid; a checkout opened for the old amount is replaced the next
   * time the customer pays.
   */
  confirm(booking: Booking, amount: number, note: string, allowOnsite: boolean): Observable<void> {
    return this.commit((batch) => {
      this.requireStatus(booking, ['Pending', 'Confirmed']);
      if (this.current(booking).payment?.status === 'Paid')
        throw new Error('The customer has already paid for this booking.');
      if (proofUnderReview(this.current(booking).payment))
        throw new Error('The customer sent a transfer for this quote. Approve or reject it first.');
      const linked = this.current(booking).linkedOrder;
      if (linked) {
        throw new Error(
          `The customer already placed order ${linked.code} with this quote. It can change only if that order is cancelled.`,
        );
      }
      if (!Number.isFinite(amount) || amount < MIN_CHECKOUT_AMOUNT) {
        throw new Error(`Enter an amount of at least ${peso(MIN_CHECKOUT_AMOUNT)}.`);
      }
      const quote = {
        amount: Math.round(amount * 100) / 100,
        note: note.trim(),
        quotedAt: serverTimestamp(),
        // An installation paid with the order is paid at checkout, never on site.
        allowOnsite: allowOnsite && !booking.payWithOrder,
      };
      batch.update(this.bookingRef(booking), {
        status: 'Confirmed',
        quote,
        updatedAt: serverTimestamp(),
      });
      this.messages.stageMessage(
        batch,
        booking.conversationId,
        `Quotation for ${formatSlot(booking.preferredDate, booking.preferredTime)}: ${peso(quote.amount)}.` +
          `${quote.note ? ` ${quote.note}` : ''} ` +
          (booking.payWithOrder
            ? 'Go back to checkout to pay for your products and this installation together.'
            : quote.allowOnsite
              ? 'Pay it in My Bookings (online or by bank / GCash transfer), or choose to pay on site.'
              : 'Your booking is confirmed once it is paid in My Bookings (online or by bank / GCash transfer).'),
        'event',
      );
    });
  }

  /** Staff: moves the booking to another free slot. */
  reschedule(booking: Booking, date: string, time: string): Observable<void> {
    return this.commit((batch) => {
      this.requireStatus(booking, ['Pending', 'Confirmed', 'Paid']);
      if (date === booking.preferredDate && time === booking.preferredTime) {
        throw new Error('Pick a different date or time.');
      }
      if (this._takenSlots().has(slotId(date, time))) {
        throw new Error('That time slot is already booked. Please pick another one.');
      }
      batch.update(this.bookingRef(booking), {
        preferredDate: date,
        preferredTime: time,
        updatedAt: serverTimestamp(),
      });
      batch.delete(this.slotRef(booking.preferredDate, booking.preferredTime));
      this.stageSlot(batch, date, time, booking.id);
      this.messages.stageMessage(
        batch,
        booking.conversationId,
        `Appointment moved to ${formatSlot(date, time)} (was ${formatSlot(booking.preferredDate, booking.preferredTime)}).`,
        'event',
      );
    });
  }

  /** Customer: opens (or reuses) the PayMongo checkout for the quote. Emits the checkout page to send them to. */
  payQuote(booking: Booking): Observable<string> {
    return defer(async () => {
      this.requireStatus(booking, ['Confirmed']);
      const res = await httpsCallable<
        { bookingId: string; origin: string },
        { checkoutUrl: string }
      >(
        this.functions,
        'createBookingCheckout',
      )({ bookingId: booking.id, origin: window.location.origin });
      return res.data.checkoutUrl;
    });
  }

  /**
   * Staff: refunds the booking's payment in full, cancels the booking (freeing its slot) and says so in the chat. Runs
   * in the `refundPayment` function. PayMongo payments are refunded through PayMongo; for a transfer, an on-site or a
   * QR Ph payment (`refundsManually`), staff give the money back themselves and enter its `refundReference`,
   * optionally with a screenshot of it (`proof`).
   */
  refund(
    booking: Booking,
    reason = '',
    refundReference = '',
    proof?: File | null,
  ): Observable<void> {
    return defer(async () => {
      const user = this.requireUser();
      if (user.role === 'customer') throw new Error('Only staff can do that.');
      const refundProofPath = proof
        ? await uploadRefundProof(
            this.storage,
            { kind: 'booking', id: booking.id, customerId: booking.customerId },
            proof,
          )
        : '';
      await httpsCallable<
        {
          kind: 'booking';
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
        kind: 'booking',
        id: booking.id,
        reason: reason.trim(),
        refundReference: refundReference.trim(),
        refundProofPath,
      });
    });
  }

  /** Staff: the service was carried out. */
  complete(booking: Booking): Observable<void> {
    return this.commit((batch) => {
      this.requireStatus(booking, ['Paid']);
      batch.update(this.bookingRef(booking), { status: 'Completed', updatedAt: serverTimestamp() });
      this.messages.stageMessage(
        batch,
        booking.conversationId,
        'Service completed. Thank you for choosing IOTEL!',
        'event',
      );
    });
  }

  private bookingRef(booking: Booking) {
    return doc(this.db, BOOKINGS, booking.id);
  }

  private slotRef(date: string, time: string) {
    return doc(this.db, SLOTS, slotId(date, time));
  }

  private stageSlot(batch: WriteBatch, date: string, time: string, bookingId: string): void {
    batch.set(this.slotRef(date, time), { date, time, bookingId });
  }

  /** The live copy of a booking: the screens hold on to the one they rendered, which can be a moment behind. */
  private current(booking: Booking): Booking {
    return this.byId().get(booking.id) ?? booking;
  }

  /** The screens hide actions that don't apply, but a booking can change under an open dialog. */
  private requireStatus(booking: Booking, allowed: readonly BookingStatus[]): void {
    const current = this.current(booking).status;
    if (!allowed.includes(current))
      throw new Error(`This booking is already ${current.toLowerCase()}.`);
  }

  // ─── service catalog (admins and staff; firestore.rules `match /services`) ───

  addService(input: ServiceInput): Observable<string> {
    return defer(() => addDoc(collection(this.db, SERVICES), toServiceDocument(input))).pipe(
      map((ref) => ref.id),
    );
  }

  /** Updates the service in place, so its id (and every booking's `serviceId`) stays the same. */
  updateService(id: string, input: ServiceInput): Observable<void> {
    return defer(() => updateDoc(doc(this.db, SERVICES, id), toServiceDocument(input)));
  }

  /** Services are retired this way, never deleted (firestore.rules denies deletes). */
  setServiceActive(id: string, isActive: boolean): Observable<void> {
    return defer(() => updateDoc(doc(this.db, SERVICES, id), { isActive }));
  }

  private requireUser() {
    const user = this.auth.currentUser();
    if (!user) throw new Error('Sign in to manage bookings.');
    return user;
  }

  private commit<T>(build: (batch: WriteBatch) => T): Observable<T> {
    try {
      const batch = writeBatch(this.db);
      const result = build(batch);
      return from(batch.commit().then(() => result));
    } catch (err) {
      return from(Promise.reject(err));
    }
  }
}
