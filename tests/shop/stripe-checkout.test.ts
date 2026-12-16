import type Stripe from 'stripe';
import { expect, it, vi } from 'vitest';

const { send, saveSession } = vi.hoisted(() => ({
  send: vi.fn<typeof fetch>(),
  saveSession: vi.fn(),
}));

// Serialize the actual SDK request, but never connect to a payment provider.
vi.mock('stripe', async (importOriginal) => {
  const { default: SDK } = await importOriginal<typeof import('stripe')>();
  return {
    default: class extends SDK {
      constructor(key: string, config: Stripe.StripeConfig) {
        super(key, { ...config, httpClient: SDK.createFetchHttpClient(send), maxNetworkRetries: 0 });
      }
    },
  };
});
vi.mock('@/lib/prisma', () => ({
  prisma: {
    businessProfile: { findUnique: async () => ({
      workspaceId: 'ws', shopEnabled: true, stripePublishableKey: 'pk_test_demo',
      stripeSecretKey: 'encrypted', workspace: { countryCode: 'US', baseCurrency: 'USD' },
    }) },
    product: { findMany: async () => [{
      id: 'item', sku: 'A1', name: 'Book', baselinePrice: 12.50, gstRate: 0, currentStock: 3,
    }] },
    shopOrder: { create: async () => ({ id: 'order', items: [{}] }), update: saveSession },
  },
}));
vi.mock('@/lib/modules', () => ({ isModuleEnabled: async () => true }));
vi.mock('@/lib/encryption', () => ({ decrypt: () => 'sk_test_demo' }));
vi.mock('@/lib/route-rate-limit', () => ({ enforceRouteRateLimit: async () => ({ ok: true }) }));
vi.mock('@/lib/notifications/dispatcher', () => ({ dispatchNotification: async () => {} }));
vi.mock('@/lib/security/activity-log', () => ({ logActivity: async () => {} }));

it('keeps shop checkout card-only and sends the catalogue price and order reference', async () => {
  send.mockResolvedValue(Response.json({ id: 'cs_test', url: 'https://example.test/checkout' }));
  const { POST } = await import('@/app/api/shop/[slug]/order/route');
  const response = await POST(new Request('https://example.test/api/shop/demo/order', {
    method: 'POST',
    body: JSON.stringify({
      buyerName: 'Test buyer', buyerEmail: 'buyer@example.test', shippingAddress: '123 Example Way',
      items: [{ productId: 'item', quantity: 2, unitPrice: 1 }],
    }),
  }), { params: Promise.resolve({ slug: 'demo' }) });

  expect(response.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0]!;
  expect(String(url)).toContain('/v1/checkout/sessions');
  expect(new Headers(init?.headers).get('stripe-version')).toBe('2026-11-18.endive');
  const form = new URLSearchParams(String(init?.body));
  expect(form.get('allowed_payment_method_types[0]')).toBe('card');
  expect(form.has('payment_method_types[0]')).toBe(false);
  expect(form.get('line_items[0][price_data][unit_amount]')).toBe('1250');
  expect(form.get('line_items[0][quantity]')).toBe('2');
  expect(form.get('metadata[shopOrderId]')).toBe('order');
  expect(saveSession).toHaveBeenCalledWith({ where: { id: 'order' }, data: { stripeSessionId: 'cs_test' } });
});
