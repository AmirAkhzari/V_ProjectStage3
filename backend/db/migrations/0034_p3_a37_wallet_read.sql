-- A37 PR-A: single-entry shopkeeper wallet accounts and append-only ledger (bigint Toman),
-- fail-closed SELECT-only shopkeeper RLS (text compare, no GUC cast), and append-only triggers.

CREATE TABLE payment.wallet_accounts (
  shopkeeper_id uuid PRIMARY KEY NOT NULL REFERENCES customers.shopkeepers(id) ON DELETE NO ACTION,
  balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE payment.wallet_ledger (
  id uuid PRIMARY KEY,
  shopkeeper_id uuid NOT NULL REFERENCES payment.wallet_accounts(shopkeeper_id) ON DELETE NO ACTION,
  amount bigint NOT NULL CHECK (amount <> 0),
  kind text NOT NULL CHECK (kind IN ('topup', 'order', 'adjustment', 'refund')),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 16 AND 128),
  payment_id uuid NULL REFERENCES payment.payments(id),
  order_id uuid NULL,
  note text NULL,
  actor_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX wallet_ledger_shopkeeper_created_idx
  ON payment.wallet_ledger (shopkeeper_id, created_at DESC, id DESC);

ALTER TABLE payment.wallet_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment.wallet_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE payment.wallet_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment.wallet_ledger FORCE ROW LEVEL SECURITY;

CREATE POLICY wallet_accounts_shopkeeper_read ON payment.wallet_accounts
  FOR SELECT
  USING (
    shopkeeper_id IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM shopkeeper_id::text
  );

CREATE POLICY wallet_ledger_shopkeeper_read ON payment.wallet_ledger
  FOR SELECT
  USING (
    shopkeeper_id IS NOT NULL
    AND current_setting('app.shopkeeper_id', true) IS NOT DISTINCT FROM shopkeeper_id::text
  );

CREATE OR REPLACE FUNCTION payment.wallet_ledger_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, payment, pg_temp
AS $wallet_append_only$
BEGIN
  RAISE EXCEPTION 'payment.wallet_ledger is append-only; % is not allowed', TG_OP
    USING ERRCODE = '42501';
END;
$wallet_append_only$;

REVOKE ALL ON FUNCTION payment.wallet_ledger_append_only() FROM PUBLIC;

DROP TRIGGER IF EXISTS wallet_ledger_no_update_delete ON payment.wallet_ledger;
CREATE TRIGGER wallet_ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON payment.wallet_ledger
  FOR EACH ROW
  EXECUTE FUNCTION payment.wallet_ledger_append_only();

DROP TRIGGER IF EXISTS wallet_ledger_no_truncate ON payment.wallet_ledger;
CREATE TRIGGER wallet_ledger_no_truncate
  BEFORE TRUNCATE ON payment.wallet_ledger
  FOR EACH STATEMENT
  EXECUTE FUNCTION payment.wallet_ledger_append_only();

DO $a37$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_migrator') THEN
    ALTER TABLE payment.wallet_accounts OWNER TO vproject_migrator;
    ALTER TABLE payment.wallet_ledger OWNER TO vproject_migrator;
    ALTER FUNCTION payment.wallet_ledger_append_only() OWNER TO vproject_migrator;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vproject_app') THEN
    GRANT SELECT ON TABLE
      payment.wallet_accounts,
      payment.wallet_ledger
      TO vproject_app;
  END IF;
END
$a37$;

REVOKE ALL ON TABLE payment.wallet_accounts FROM PUBLIC;
REVOKE ALL ON TABLE payment.wallet_ledger FROM PUBLIC;

ALTER TABLE payment.wallet_accounts
  ADD CONSTRAINT wallet_accounts_balance_safe_check
  CHECK (balance BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE payment.wallet_ledger
  ADD CONSTRAINT wallet_ledger_amount_safe_check
  CHECK (amount BETWEEN -9007199254740991 AND 9007199254740991);

ALTER TABLE payment.wallet_ledger
  ADD CONSTRAINT wallet_ledger_amount_sign_check CHECK (
    (kind IN ('topup', 'refund') AND amount > 0)
    OR (kind = 'order' AND amount < 0)
    OR (kind = 'adjustment' AND amount <> 0)
  );

COMMENT ON COLUMN payment.wallet_accounts.balance IS 'Whole Toman (DL-04), never negative; cache of the sum of wallet_ledger.amount.';
COMMENT ON COLUMN payment.wallet_ledger.amount IS 'Whole Toman (DL-04), signed: credit positive, debit negative.';
