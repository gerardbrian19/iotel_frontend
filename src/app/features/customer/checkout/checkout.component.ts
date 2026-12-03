import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { CurrencyPipe } from '@angular/common';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzCardModule } from 'ng-zorro-antd/card';
import { NzDividerModule } from 'ng-zorro-antd/divider';
import { NzEmptyModule } from 'ng-zorro-antd/empty';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzModalModule, NzModalService } from 'ng-zorro-antd/modal';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzInputModule } from 'ng-zorro-antd/input';
import { ProductCategory } from '../../../core/models';
import {
  ACCEPTED_PAYMENT_METHODS,
  MIN_CHECKOUT_AMOUNT,
  UNPAID_ORDER_MINUTES,
} from '../../../core/payments/payment-methods';
import { receiverLabel } from '../../../core/payments/manual-payments';
import { FREE_SHIPPING_VOUCHER } from '../../../core/orders/delivery-estimate';
import { AddressService } from '../../../core/services/address.service';
import { CartService } from '../../../core/services/cart.service';
import { OrderService, PlaceOrder, orderErrorMessage } from '../../../core/services/order.service';
import { PaymentReceiverService } from '../../../core/services/payment-receiver.service';
import {
  BookingService,
  BOOKING_NOTES_MIN,
  bookingErrorMessage,
} from '../../../core/services/booking.service';
import { AuthService } from '../../../core/services/auth.service';
import { ProductService } from '../../../core/services/product.service';
import { SlotPickerComponent } from '../../../shared/components/slot-picker/slot-picker.component';
import { MobileInputDirective } from '../../../shared/directives/mobile-input.directive';
import {
  emailFormat,
  minLengthTrimmed,
  normalizeMobile,
  personName,
  phMobile,
  requiredTrimmed,
} from '../../../shared/utils/validators';
import { PLACEHOLDER_IMAGE, onImageError } from '../../../shared/utils/product-image';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { finalize } from 'rxjs';

/** Products we install on site; buying any of them asks about installation. */
const INSTALLABLE_CATEGORIES: readonly ProductCategory[] = ['Antennas', 'CCTV', 'Networking'];
/** The seeded "On-site Installation" service (scripts/seed-services.mjs). */
const INSTALLATION_SERVICE_ID = 'on-site-installation';

@Component({
  selector: 'app-checkout',
  standalone: true,
  imports: [
    RouterLink,
    CurrencyPipe,
    NzAlertModule,
    NzButtonModule,
    NzCardModule,
    NzDividerModule,
    NzEmptyModule,
    NzIconModule,
    NzModalModule,
    ReactiveFormsModule,
    NzFormModule,
    NzInputModule,
    SlotPickerComponent,
    MobileInputDirective,
  ],
  templateUrl: './checkout.component.html',
  styleUrl: './checkout.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CheckoutComponent {
  private readonly cart = inject(CartService);
  private readonly orders = inject(OrderService);
  private readonly addresses = inject(AddressService);
  private readonly msg = inject(NzMessageService);
  private readonly modal = inject(NzModalService);
  private readonly router = inject(Router);
  private readonly receivers = inject(PaymentReceiverService);
  private readonly bookings = inject(BookingService);
  private readonly auth = inject(AuthService);
  private readonly products = inject(ProductService);
  private readonly fb = inject(FormBuilder);

  readonly items = this.cart.items;
  readonly subtotal = computed(() => this.cart.subtotal);
  readonly shippingFee = computed(() => this.cart.shippingFee);
  /** Only applied when the customer clicks it, and removable until the order is placed. */
  readonly voucherApplied = signal(false);
  readonly voucherCode = FREE_SHIPPING_VOUCHER;
  readonly shippingDiscount = computed(() => (this.voucherApplied() ? this.shippingFee() : 0));
  readonly finalShippingFee = computed(() => this.shippingFee() - this.shippingDiscount());
  readonly total = computed(() => this.cart.total - this.shippingDiscount());

  /** Lines that can't be bought as they are (out of stock, not enough stock, price changed); see `CartService`. */
  readonly problems = this.cart.problems;
  readonly problemByProduct = computed(
    () => new Map(this.problems().map((p) => [p.productId, p.message])),
  );

  readonly acceptedMethods = ACCEPTED_PAYMENT_METHODS;
  readonly unpaidMinutes = UNPAID_ORDER_MINUTES;
  /** True from the click until the browser has left for PayMongo or the order page (or the request failed). */
  readonly placing = signal(false);

  /** PayMongo's checkout, or a bank / GCash transfer the customer sends proof of from the order page. */
  readonly provider = signal<PlaceOrder['provider']>('paymongo');
  /** Transfers are offered once an admin has added an account to pay into. */
  readonly transferReceivers = this.receivers.activeReceivers;
  readonly transferNames = computed(() =>
    [...new Set(this.transferReceivers().map((r) => receiverLabel(r)))].join(', '),
  );

  /** Ships to the customer's default saved address; they change it on the addresses page. */
  readonly address = this.addresses.defaultAddress;
  readonly addressLoading = this.addresses.loading;

  /**
   * Everything but the address and the installation is ready. The Pay button stays clickable then, and a click
   * explains what is missing (add an address; answer, book or finish the installation quote in chat).
   */
  readonly readyButAddress = computed(() => {
    return (
      !this.placing() &&
      this.items().length > 0 &&
      this.problems().length === 0 &&
      (this.provider() === 'paymongo' || this.transferReceivers().length > 0)
    );
  });
  readonly canPlace = computed(
    () => this.readyButAddress() && !!this.address() && this.installationReady(),
  );

  readonly placeholder = PLACEHOLDER_IMAGE;
  readonly onImageError = onImageError;

  // ─── On-site installation, paid together with the products (functions/src/installations.ts) ───

  /** Cart lines we can install on site. */
  readonly eligibleInstallationItems = computed(() =>
    this.items().filter((item) => {
      const category = this.products.byId().get(item.productId)?.category;
      return !!category && INSTALLABLE_CATEGORIES.includes(category);
    }),
  );
  /**
   * The customer's open installation request from checkout (newest first), still to be paid and not in an order
   * yet. It is read from their live bookings, so it survives leaving for the chat and reloading the page.
   */
  readonly installationBooking = computed(() => {
    // Only Antennas / CCTV / Networking orders can carry an installation. Any other cart (radios, accessories,
    // infrastructure, marine & PA, software) is products only, even while an earlier request is still open: that one
    // waits for a later checkout with installable products, or is cancelled from Services.
    if (!this.eligibleInstallationItems().length) return null;
    return (
      this.bookings
        .bookings()
        .find(
          (b) =>
            b.payWithOrder &&
            !b.linkedOrder &&
            (b.status === 'Pending' || b.status === 'Confirmed') &&
            b.payment?.status !== 'Paid',
        ) ?? null
    );
  });
  /** Asked only when the cart has installable products. */
  readonly showInstallation = computed(() => this.eligibleInstallationItems().length > 0);
  private readonly installationAnswer = signal<'yes' | 'no' | null>(null);
  /** An open request counts as yes. */
  readonly installationChoice = computed(() =>
    this.installationBooking() ? 'yes' : this.installationAnswer(),
  );
  /** Staff sent the quote, so it can be paid with this order. */
  readonly installationConfirmed = computed(() => {
    const booking = this.installationBooking();
    return booking?.status === 'Confirmed' && (booking.quote?.amount ?? 0) >= MIN_CHECKOUT_AMOUNT;
  });
  readonly installationAmount = computed(() =>
    this.installationConfirmed() ? (this.installationBooking()?.quote?.amount ?? 0) : 0,
  );
  /** Products, shipping and the agreed installation: one payment. */
  readonly combinedTotal = computed(() => this.total() + this.installationAmount());
  /** No installation question pending: answered no, or yes with the quote agreed. */
  readonly installationReady = computed(
    () =>
      !this.showInstallation() ||
      this.installationChoice() === 'no' ||
      this.installationConfirmed(),
  );

  readonly installationService = computed(
    () =>
      this.bookings.activeServices().find((service) => service.id === INSTALLATION_SERVICE_ID) ??
      null,
  );
  readonly installationModalVisible = signal(false);
  readonly installationSubmitting = signal(false);
  readonly preferredDate = signal<string | null>(null);
  readonly preferredTime = signal<string | null>(null);
  readonly submitAttempted = signal(false);

  readonly installationForm = this.fb.nonNullable.group({
    customerName: ['', [requiredTrimmed, personName]],
    customerEmail: ['', [requiredTrimmed, emailFormat, Validators.maxLength(100)]],
    customerMobile: ['', [requiredTrimmed, phMobile]],
    notes: ['', [requiredTrimmed, minLengthTrimmed(BOOKING_NOTES_MIN), Validators.maxLength(800)]],
  });

  constructor() {
    const user = this.auth.currentUser();
    if (user) {
      this.installationForm.patchValue({
        customerName: user.name,
        customerEmail: user.email,
        customerMobile: normalizeMobile(user.phone ?? ''),
      });
    }
  }

  chooseInstallation(choice: 'yes' | 'no'): void {
    if (choice === 'yes') {
      this.installationAnswer.set('yes');
      if (!this.installationBooking()) this.openInstallationForm();
      return;
    }
    const booking = this.installationBooking();
    if (!booking) {
      this.installationAnswer.set('no');
      return;
    }
    // Saying no to an open request cancels it, which frees its time slot.
    this.modal.confirm({
      nzTitle: 'Cancel the installation request?',
      nzContent: `Your ${booking.serviceName} request for ${booking.preferredDate} ${booking.preferredTime} is cancelled, and you pay for the products only.`,
      nzOkText: 'Cancel installation',
      nzOkDanger: true,
      nzCancelText: 'Keep it',
      nzOnOk: () =>
        new Promise<void>((resolve) =>
          this.bookings.cancel(booking).subscribe({
            next: () => {
              this.installationAnswer.set('no');
              this.msg.success('Installation request cancelled.');
              resolve();
            },
            error: (err) => {
              this.msg.error(bookingErrorMessage(err));
              resolve();
            },
          }),
        ),
    });
  }

  openInstallationForm(): void {
    if (!this.installationService()) {
      this.msg.error(
        'On-site installation cannot be booked right now. Please message us, or continue without it.',
      );
      return;
    }
    this.submitAttempted.set(false);
    this.installationModalVisible.set(true);
  }

  /** Books the installation, then opens its chat to agree the price with staff. */
  submitInstallation(): void {
    if (this.installationSubmitting()) return;
    this.submitAttempted.set(true);
    const service = this.installationService();
    const date = this.preferredDate();
    const time = this.preferredTime();
    if (!service) {
      this.msg.error('On-site installation cannot be booked right now. Please message us.');
      return;
    }
    if (!date || !time || this.installationForm.invalid) {
      Object.values(this.installationForm.controls).forEach((control) => {
        control.markAsDirty();
        control.updateValueAndValidity({ onlySelf: true });
      });
      this.msg.warning('Choose a date and time and complete the installation details.');
      return;
    }
    const value = this.installationForm.getRawValue();
    const products = this.eligibleInstallationItems()
      .map((item) => `${item.qty} × ${item.name}`)
      .join(', ');
    this.installationSubmitting.set(true);
    this.bookings
      .create({
        service,
        preferredDate: date,
        preferredTime: time,
        customerName: value.customerName,
        customerEmail: value.customerEmail,
        customerMobile: value.customerMobile,
        notes: `Installation for my order: ${products}.\n\n${value.notes.trim()}`.slice(0, 1000),
        payWithOrder: true,
      })
      .pipe(finalize(() => this.installationSubmitting.set(false)))
      .subscribe({
        next: ({ conversationId }) => {
          this.installationModalVisible.set(false);
          this.msg.success(
            'Installation requested. Agree the price with our team here, then come back to checkout to pay.',
          );
          this.router.navigate(['/customer/messages'], {
            queryParams: { conversation: conversationId },
          });
        },
        error: (err) => this.msg.error(bookingErrorMessage(err)),
      });
  }

  private askForAddress(): void {
    this.modal.confirm({
      nzTitle: 'Please add your shipping address',
      nzContent:
        'We need to know where to deliver your order before you can pay. Add an address, then come back to checkout.',
      nzOkText: 'Add address',
      nzCancelText: 'Not now',
      nzOnOk: () =>
        void this.router.navigate(['/customer/addresses'], {
          queryParams: { add: 1, from: 'checkout' },
        }),
    });
  }

  /** Explains why the order can't be paid yet because of the installation, and offers the next step. */
  private askAboutInstallation(): void {
    const booking = this.installationBooking();
    if (this.installationChoice() === null) {
      this.modal.info({
        nzTitle: 'Do you want on-site installation?',
        nzContent:
          'Your cart has antennas, CCTV or networking products. Under "On-site installation", choose "Yes, install it for me" or "No, products only" before you pay.',
        nzOkText: 'Show me',
        nzOnOk: () => this.scrollToInstallation(),
      });
      return;
    }
    if (!booking) {
      this.modal.confirm({
        nzTitle: 'Book your installation first',
        nzContent:
          'Click "Book the installation" below "On-site installation" and pick a date. Then message our staff or admin in the chat that opens to finalize the installation price. Once they send it, you pay for the products and the installation together here.',
        nzOkText: 'Book the installation',
        nzCancelText: 'Products only',
        nzOnOk: () => this.openInstallationForm(),
        nzOnCancel: () => this.chooseInstallation('no'),
      });
      return;
    }
    this.modal.confirm({
      nzTitle: 'Finalize your installation payment with our team',
      nzContent:
        'Message our staff or admin in the installation chat to agree and finalize the installation price. When they send it, it is added to your total here and you can pay for the products and the installation in one payment. To pay for the products only now, choose "No, products only".',
      nzOkText: 'Message staff',
      nzCancelText: 'Not now',
      nzOnOk: () =>
        void this.router.navigate(['/customer/messages'], {
          queryParams: { conversation: booking.conversationId },
        }),
    });
  }

  private scrollToInstallation(): void {
    document
      .getElementById('checkout-installation')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  fixCart(): void {
    this.cart.fitToStock();
  }

  /**
   * Creates the order on the backend, then hands the customer over to PayMongo's checkout page, or, for a transfer,
   * to the order page where they find the accounts and send the proof.
   */
  placeOrder(): void {
    const saved = this.address();
    if (!saved && !this.addressLoading()) {
      this.askForAddress();
      return;
    }
    if (this.readyButAddress() && !this.installationReady()) {
      this.askAboutInstallation();
      return;
    }
    if (!this.canPlace() || !saved) return;
    this.placing.set(true);
    // The order keeps a snapshot of the shipping details only, so later edits to the saved address don't alter it.
    const { fullName, addressLine, city, province, zip, mobile } = saved;
    this.orders
      .checkout({
        items: this.items(),
        address: { fullName, addressLine, city, province, zip, mobile },
        provider: this.provider(),
        voucher: this.voucherApplied() ? this.voucherCode : null,
        installationBookingIds:
          this.installationChoice() === 'yes' && this.installationConfirmed()
            ? [this.installationBooking()!.id]
            : [],
      })
      .subscribe({
        next: ({ orderId, checkoutUrl }) => {
          // The order exists now; if the customer comes back without paying, it waits on their Orders page.
          this.cart.clear();
          if (checkoutUrl) window.location.assign(checkoutUrl);
          else this.router.navigate(['/customer/orders', orderId, 'confirmation']);
        },
        error: (err) => {
          this.placing.set(false);
          this.msg.error(orderErrorMessage(err));
        },
      });
  }
}
