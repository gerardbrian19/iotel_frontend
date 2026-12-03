import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { CartItem, Product } from '../models';
import { shippingFeeForItems } from '../shipping/shipping-calc';
import { AuthService } from './auth.service';
import { ProductService } from './product.service';

/** localStorage key of an account's saved cart. */
const CART_KEY = 'iotel.cart';
/** Most lines kept, matching MAX_ORDER_LINES in functions/src/payments.ts. */
const MAX_LINES = 50;

/** The cart saved for this account in this browser; anything malformed is dropped. */
function loadCart(uid: string): CartItem[] {
  try {
    const raw = localStorage.getItem(`${CART_KEY}.${uid}`);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (i): i is CartItem =>
          !!i &&
          typeof i.productId === 'string' &&
          !!i.productId &&
          typeof i.name === 'string' &&
          typeof i.price === 'number' &&
          Number.isFinite(i.price) &&
          Number.isInteger(i.qty) &&
          i.qty > 0,
      )
      .slice(0, MAX_LINES)
      .map((i) => ({
        productId: i.productId,
        name: i.name,
        price: i.price,
        qty: Math.min(i.qty, 999),
        imageUrl: typeof i.imageUrl === 'string' ? i.imageUrl : '',
      }));
  } catch {
    return [];
  }
}

function saveCart(uid: string, items: readonly CartItem[]): void {
  try {
    if (items.length) localStorage.setItem(`${CART_KEY}.${uid}`, JSON.stringify(items));
    else localStorage.removeItem(`${CART_KEY}.${uid}`);
  } catch {
    // Private mode or storage full: the cart still works, it just isn't kept after a reload.
  }
}

/**
 * unavailable – inactive, deleted, without a price, or out of stock.
 * stock       – fewer units in stock than the cart holds.
 * price       – the catalog price differs from the cart line's.
 */
export interface CartProblem {
  productId: string;
  kind: 'unavailable' | 'stock' | 'price';
  message: string;
}

const peso = (amount: number) => `₱${amount.toLocaleString('en-PH')}`;

/** What is wrong with the cart lines when compared with the live catalog; empty when they can all be bought as they are. */
export function cartProblems(
  items: readonly CartItem[],
  catalog: ReadonlyMap<string, Product>,
): CartProblem[] {
  const problems: CartProblem[] = [];
  for (const item of items) {
    const product = catalog.get(item.productId);
    if (!product || !product.isActive || product.price === null) {
      problems.push({
        productId: item.productId,
        kind: 'unavailable',
        message: `${item.name} is no longer available.`,
      });
    } else if (product.stock <= 0) {
      problems.push({
        productId: item.productId,
        kind: 'unavailable',
        message: `${item.name} is out of stock.`,
      });
    } else if (item.qty > product.stock) {
      problems.push({
        productId: item.productId,
        kind: 'stock',
        message: `Only ${product.stock} of ${item.name} left in stock (you have ${item.qty} in your cart).`,
      });
    } else if (item.price !== product.price) {
      problems.push({
        productId: item.productId,
        kind: 'price',
        message: `The price of ${item.name} changed from ${peso(item.price)} to ${peso(product.price)}.`,
      });
    }
  }
  return problems;
}

/**
 * The customer's cart. It is saved per account in this browser's localStorage (`iotel.cart.<uid>`), so it survives a
 * reload and signing out and back in; signing out only hides it, and another account on the same browser has its own.
 * Prices, names and pictures are refreshed from the live catalog, and checkout re-checks everything server-side.
 */
@Injectable({ providedIn: 'root' })
export class CartService {
  private readonly products = inject(ProductService);
  private readonly auth = inject(AuthService);

  readonly items = signal<CartItem[]>([]);
  /** The account whose saved cart `items` holds; nothing is saved until it is loaded. */
  private readonly loadedFor = signal<string | null>(null);
  private readonly uid = computed(() => {
    const user = this.auth.currentUser();
    return user?.role === 'customer' ? user.id : null;
  });

  /** Lines that can't be bought as they are right now. Empty until the catalog has loaded. */
  readonly problems = computed(() =>
    this.products.loading() ? [] : cartProblems(this.items(), this.products.byId()),
  );

  constructor() {
    // Load the signed-in customer's saved cart; signing out empties the screen but keeps what was saved.
    effect(() => {
      const uid = this.uid();
      untracked(() => {
        this.items.set(uid ? loadCart(uid) : []);
        this.loadedFor.set(uid);
      });
    });
    // Save every change for that account.
    effect(() => {
      const items = this.items();
      const uid = this.loadedFor();
      if (uid && uid === untracked(this.uid)) saveCart(uid, items);
    });
    // Keep the lines in step with the live catalog, so the customer always sees (and pays) the current price.
    effect(() => {
      const catalog = this.products.byId();
      if (this.products.loading()) return;
      untracked(() =>
        this.items.update((list) => {
          let changed = false;
          const next = list.map((item) => {
            const live = catalog.get(item.productId);
            if (!live || live.price === null) return item;
            if (
              live.price === item.price &&
              live.name === item.name &&
              live.imageUrl === item.imageUrl
            )
              return item;
            changed = true;
            return { ...item, price: live.price, name: live.name, imageUrl: live.imageUrl };
          });
          return changed ? next : list;
        }),
      );
    });
  }

  readonly itemCount = (() => {
    const items = this.items;
    return { value: () => items().reduce((sum, i) => sum + i.qty, 0) };
  })();

  get count(): number {
    return this.items().reduce((sum, i) => sum + i.qty, 0);
  }

  get subtotal(): number {
    return this.items().reduce((sum, i) => sum + i.price * i.qty, 0);
  }

  /** ₱250 for up to 5 items, +₱30 per item after that (shipping-calc.ts); createOrderCheckout charges the same. */
  get shippingFee(): number {
    return shippingFeeForItems(this.count);
  }

  get total(): number {
    return this.subtotal + this.shippingFee;
  }

  /** The most units of a product the cart can hold: its live stock. Products we can't look up aren't capped. */
  maxQty(productId: string): number {
    return this.products.byId().get(productId)?.stock ?? Infinity;
  }

  /** Adds one unit. Returns false, leaving the cart unchanged, when that would exceed the stock on hand. */
  addItem(item: Omit<CartItem, 'qty'>): boolean {
    const existing = this.items().find((i) => i.productId === item.productId);
    const qty = (existing?.qty ?? 0) + 1;
    if (qty > this.maxQty(item.productId)) return false;
    if (existing) {
      this.updateQty(item.productId, qty);
    } else {
      this.items.update((list) => [...list, { ...item, qty }]);
    }
    return true;
  }

  updateQty(productId: string, qty: number): void {
    if (qty <= 0) {
      this.removeItem(productId);
      return;
    }
    const capped = Math.min(qty, this.maxQty(productId));
    this.items.update((list) =>
      list.map((i) => (i.productId === productId ? { ...i, qty: capped } : i)),
    );
  }

  removeItem(productId: string): void {
    this.items.update((list) => list.filter((i) => i.productId !== productId));
  }

  /** Drops lines that can't be bought any more and lowers quantities to what is in stock. */
  fitToStock(): void {
    const catalog = this.products.byId();
    this.items.update((list) =>
      list.flatMap((item) => {
        const live = catalog.get(item.productId);
        if (!live || !live.inStock || live.price === null) return [];
        return [{ ...item, qty: Math.min(item.qty, live.stock) }];
      }),
    );
  }

  clear(): void {
    this.items.set([]);
  }
}
