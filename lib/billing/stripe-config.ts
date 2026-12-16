import type Stripe from 'stripe';

// Keep all outbound requests on one reviewed version. Webhook payload versions
// are configured independently on the provider's endpoint.
export const STRIPE_API_VERSION = '2026-11-18.endive' satisfies Stripe.LatestApiVersion;
