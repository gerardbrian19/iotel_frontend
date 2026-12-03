import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { NzBadgeModule } from 'ng-zorro-antd/badge';
import { NzLayoutModule } from 'ng-zorro-antd/layout';
import { NzMenuModule } from 'ng-zorro-antd/menu';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzDrawerModule } from 'ng-zorro-antd/drawer';
import { AuthService } from '../../../core/services/auth.service';
import { BookingService, needsStaffAction } from '../../../core/services/booking.service';
import { ManualPaymentService } from '../../../core/services/manual-payment.service';
import { MessageService } from '../../../core/services/message.service';
import { OrderService } from '../../../core/services/order.service';
import { NzModalModule } from 'ng-zorro-antd/modal';
import { injectConfirmSignOut } from '../../../shared/utils/confirm-sign-out';

@Component({
  selector: 'app-staff-shell',
  standalone: true,
  imports: [RouterLink, RouterLinkActive, RouterOutlet, NzBadgeModule, NzLayoutModule, NzMenuModule, NzIconModule, NzButtonModule, NzDrawerModule, NzModalModule],
  templateUrl: './staff-shell.component.html',
  styleUrl: './staff-shell.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StaffShellComponent {
  private readonly auth = inject(AuthService);
  private readonly manualPayments = inject(ManualPaymentService);
  private readonly orders = inject(OrderService);
  private readonly bookings = inject(BookingService);
  private readonly messages = inject(MessageService);
  readonly user = this.auth.currentUser;
  /** Bank / GCash transfers waiting to be checked, for the Payments menu badge. */
  readonly toVerify = computed(() => this.manualPayments.toVerify().length);
  /** New booking requests to quote (plus transfers to check and payments to refund), for the Bookings badge. */
  readonly bookingsToAct = computed(() => this.bookings.bookings().filter(needsStaffAction).length);
  /** Chats with messages staff haven't read yet, for the Messages badge. */
  readonly unreadChats = computed(
    () => this.messages.conversations().filter((c) => c.unreadCount > 0).length,
  );
  /** Paid orders customers asked to cancel, for the Cancellations menu badge. */
  readonly toReview = computed(() => this.orders.openCancelRequests().length);
  readonly siderCollapsed = signal(false);
  readonly drawerVisible = signal(false);

  readonly logout = injectConfirmSignOut();
  openDrawer(): void { this.drawerVisible.set(true); }
  closeDrawer(): void { this.drawerVisible.set(false); }
}
