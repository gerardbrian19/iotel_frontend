/**
 * The shipping fee, by the number of items in the order (total quantity, not product lines):
 * ₱250 covers up to 5 items, and every item after the 5th adds ₱30. Product weight and size play no part.
 *
 * Self-contained on purpose: this file is an exact copy of src/app/core/shipping/shipping-calc.ts (createOrderCheckout charges with it),
 * so change both together.
 */

export const SHIPPING_BASE_FEE = 250;
export const SHIPPING_INCLUDED_ITEMS = 5;
export const SHIPPING_EXTRA_ITEM_FEE = 30;

/** How an order's shipping fee was worked out, kept on the order (`shippingQuote`) so later changes never alter it. */
export interface ShippingQuote {
  itemCount: number;
  baseFee: number;
  includedItems: number;
  extraItemFee: number;
  fee: number;
}

/** `250 + max(0, items − 5) × 30`; 0 for an empty order. */
export function shippingFeeForItems(itemCount: number): number {
  const items = Math.max(0, Math.floor(itemCount));
  if (!items) return 0;
  return SHIPPING_BASE_FEE + Math.max(0, items - SHIPPING_INCLUDED_ITEMS) * SHIPPING_EXTRA_ITEM_FEE;
}

/** The fee for these line quantities, with the rate used. */
export function shippingQuote(quantities: readonly number[]): ShippingQuote {
  const itemCount = quantities.reduce((sum, qty) => sum + Math.max(0, Math.floor(qty)), 0);
  return {
    itemCount,
    baseFee: SHIPPING_BASE_FEE,
    includedItems: SHIPPING_INCLUDED_ITEMS,
    extraItemFee: SHIPPING_EXTRA_ITEM_FEE,
    fee: shippingFeeForItems(itemCount),
  };
}

/** For sentences: "₱250 for up to 5 items, plus ₱30 for each item after that". */
export const SHIPPING_FEE_TEXT = `₱${SHIPPING_BASE_FEE} for up to ${SHIPPING_INCLUDED_ITEMS} items, plus ₱${SHIPPING_EXTRA_ITEM_FEE} for each item after that`;
