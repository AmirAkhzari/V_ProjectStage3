-- Payment initiation and settlement are gated. A shared app role must not be
-- able to rewrite provider references or redirect URLs before a reviewed payment
-- service and a separate least-privilege authority are designed.
DO $payment_containment$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    REVOKE UPDATE (authority, redirect_url, updated_at) ON payment.payments FROM vproject_app;
  END IF;
END
$payment_containment$;
