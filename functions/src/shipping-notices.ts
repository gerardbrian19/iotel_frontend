/**
 * `onShippingAdjustment`: emails the customer when staff ship an order whose actual courier fee is higher than the
 * checkout estimate (`shippingAdjustment`, written by the app's OrderService.ship). It only informs: nothing is
 * charged, and staff agree any extra payment with the customer before marking it collected or waived.
 */
import { getAuth } from 'firebase-admin/auth';
import { logger } from 'firebase-functions';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { orderCode } from './activity.js';
import { MAIL_SECRETS, sendMail } from './mail.js';
import { peso } from './payment-common.js';

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const onShippingAdjustment = onDocumentUpdated(
  { document: 'orders/{orderId}', secrets: MAIL_SECRETS },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (
      !after ||
      before?.['shippingAdjustment'] ||
      after['shippingAdjustment']?.['status'] !== 'pending'
    ) {
      return;
    }
    const code = orderCode(after['number']);
    const customerId = String(after['customerId'] ?? '');
    const to = customerId
      ? await getAuth()
          .getUser(customerId)
          .then(
            (u) => u.email,
            () => undefined,
          )
      : undefined;
    if (!to) {
      logger.warn('No email for the shipping difference notice', { orderId: event.params.orderId });
      return;
    }
    const estimate = Number(after['shippingFee']) || 0;
    const actual = Number(after['shipment']?.['actualFee']) || 0;
    const difference = Number(after['shippingAdjustment']['amount']) || 0;
    const courier = String(after['shipment']?.['courier'] ?? 'the courier');
    const name = String(after['customerName'] ?? 'there');
    const lines = [
      `Hi ${name},`,
      `Your order ${code} has been handed to ${courier}.`,
      `The shipping fee at checkout was an estimate of ${peso(estimate)}. ${courier} charged ${peso(actual)}, ${peso(difference)} more.`,
      'Nothing has been charged. Our team will message you about this difference before collecting anything, and you can ask us any questions in IOTEL.',
      'IOTEL by Goldcomm',
    ];
    try {
      await sendMail({
        to,
        subject: `Shipping fee update for your IOTEL order ${code}`,
        text: lines.join('\n\n'),
        html: `<!doctype html><html><body style="margin:0;padding:24px;background:#F5F5F5;font-family:Arial,Helvetica,sans-serif;color:#1A1A1A">
  <div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:8px;padding:24px">
    ${lines.map((l) => `<p style="margin:0 0 12px;line-height:1.5">${escapeHtml(l)}</p>`).join('\n    ')}
  </div></body></html>`,
      });
    } catch (err) {
      logger.error('Could not send the shipping difference notice', {
        orderId: event.params.orderId,
        err: String(err),
      });
    }
  },
);
