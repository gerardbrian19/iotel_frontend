import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzModalModule } from 'ng-zorro-antd/modal';
import { NzTagModule } from 'ng-zorro-antd/tag';
import { Product } from '../../../core/models';
import { AuthService } from '../../../core/services/auth.service';
import { ProductService } from '../../../core/services/product.service';

/** At most this many units left counts as low stock (same as the dashboard and Inventory). */
export const LOW_STOCK_LIMIT = 5;

const SEEN_KEY = 'iotel.stockAlertSeen';

const byName = (a: Product, b: Product) => a.name.localeCompare(b.name);

/**
 * The admin's stock alert: once per sign-in, as soon as the products have loaded, a popup lists the products for
 * sale (active) that are out of stock and those running low, in two separate lists that scroll together. "Understood"
 * closes it until the next sign-in (remembered per account in localStorage, against the sign-in time, so reloading
 * or opening another tab doesn't show it again).
 */
@Component({
  selector: 'app-stock-alert',
  standalone: true,
  imports: [NzButtonModule, NzIconModule, NzModalModule, NzTagModule],
  templateUrl: './stock-alert.component.html',
  styleUrl: './stock-alert.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StockAlertComponent {
  private readonly auth = inject(AuthService);
  private readonly products = inject(ProductService);
  private readonly router = inject(Router);

  readonly lowLimit = LOW_STOCK_LIMIT;
  readonly visible = signal(false);
  /** Closed in this page load: stays closed even if localStorage can't remember it, or the stock changes. */
  private readonly dismissed = signal(false);

  private readonly forSale = computed(() => this.products.products().filter((p) => p.isActive));
  readonly outOfStock = computed(() =>
    this.forSale()
      .filter((p) => p.stock <= 0)
      .sort(byName),
  );
  readonly lowStock = computed(() =>
    this.forSale()
      .filter((p) => p.stock > 0 && p.stock <= LOW_STOCK_LIMIT)
      .sort((a, b) => a.stock - b.stock || byName(a, b)),
  );
  readonly total = computed(() => this.outOfStock().length + this.lowStock().length);
  /** The one product, when only one needs attention: the popup then says it by name. */
  readonly only = computed(() =>
    this.total() === 1 ? (this.outOfStock()[0] ?? this.lowStock()[0]) : null,
  );

  /** "3 out of stock and 5 low on stock (5 or fewer left)." */
  readonly summary = computed(() => {
    const out = this.outOfStock().length;
    const low = this.lowStock().length;
    const parts = [
      out ? `${out} out of stock` : '',
      low ? `${low} low on stock (${LOW_STOCK_LIMIT} or fewer left)` : '',
    ].filter(Boolean);
    return `${parts.join(' and ')}. Restock them in Inventory.`;
  });

  constructor() {
    effect(() => {
      const user = this.auth.currentUser();
      if (!user || user.role !== 'admin' || this.products.loading()) return;
      const count = this.total();
      untracked(() => {
        if (count > 0 && !this.dismissed() && !this.seen(user.id)) this.visible.set(true);
      });
    });
  }

  understood(): void {
    const user = this.auth.currentUser();
    if (user) this.markSeen(user.id);
    this.dismissed.set(true);
    this.visible.set(false);
  }

  openInventory(): void {
    this.understood();
    this.router.navigate(['/admin/inventory']);
  }

  private seen(uid: string): boolean {
    const signedIn = this.auth.signedInAt();
    if (!signedIn) return false;
    try {
      return localStorage.getItem(`${SEEN_KEY}.${uid}`) === signedIn;
    } catch {
      return false;
    }
  }

  private markSeen(uid: string): void {
    const signedIn = this.auth.signedInAt();
    if (!signedIn) return;
    try {
      localStorage.setItem(`${SEEN_KEY}.${uid}`, signedIn);
    } catch {
      // Private mode or storage full: it simply shows again next time.
    }
  }
}
