-- Finances: the cashbooks, finance accounts and transactions of an application's tenant.
--
-- A transaction names whom it acts for in app.application_id and app.tenant_id. Without them no row is visible. The owner
-- of a cashbook is the application's person or group, named by its id, or the tenant itself; nothing here knows who
-- they are or who belongs to a group, so the service decides who sees a cashbook from what each call says.
-- A balance is never stored: it is computed from the recorded transactions.

CREATE TABLE IF NOT EXISTS public.cashbook (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT cashbook_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT cashbook_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  owner_kind text NOT NULL CONSTRAINT cashbook_owner_kind_check CHECK (owner_kind IN ('PERSON', 'GROUP', 'TENANT')),
  owner_id text CONSTRAINT cashbook_owner_id_check CHECK (length(owner_id) BETWEEN 1 AND 200),
  name text NOT NULL CONSTRAINT cashbook_name_check CHECK (btrim(name) <> ''),
  currency text NOT NULL CONSTRAINT cashbook_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  summary_offered_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT cashbook_owner_check CHECK ((owner_kind = 'TENANT') = (owner_id IS NULL)),
  CONSTRAINT cashbook_scope_id_key UNIQUE (application_id, tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cashbook_owner_name_idx
  ON public.cashbook (application_id, tenant_id, owner_kind, COALESCE(owner_id, ''), lower(name));

CREATE TABLE IF NOT EXISTS public.finance_account (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT finance_account_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT finance_account_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  cashbook_id uuid NOT NULL,
  name text NOT NULL CONSTRAINT finance_account_name_check CHECK (btrim(name) <> ''),
  kind text NOT NULL CONSTRAINT finance_account_kind_check CHECK (kind IN ('MONEY', 'DEBT', 'INCOME', 'EXPENSE')),
  parent_account_id uuid,
  card_closing_day integer CONSTRAINT finance_account_closing_day_check CHECK (card_closing_day BETWEEN 1 AND 28),
  card_due_day integer CONSTRAINT finance_account_due_day_check CHECK (card_due_day BETWEEN 1 AND 28),
  archived_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT finance_account_cashbook_fkey FOREIGN KEY (application_id, tenant_id, cashbook_id)
    REFERENCES public.cashbook (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT finance_account_scope_id_key UNIQUE (application_id, tenant_id, cashbook_id, id),
  CONSTRAINT finance_account_parent_fkey FOREIGN KEY (application_id, tenant_id, cashbook_id, parent_account_id)
    REFERENCES public.finance_account (application_id, tenant_id, cashbook_id, id),
  CONSTRAINT finance_account_card_days_check CHECK (
    (card_closing_day IS NULL AND card_due_day IS NULL) OR (kind = 'DEBT' AND card_closing_day IS NOT NULL
      AND card_due_day IS NOT NULL)),
  CONSTRAINT finance_account_parent_kind_check CHECK (parent_account_id IS NULL OR kind IN ('INCOME', 'EXPENSE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_account_name_idx
  ON public.finance_account (application_id, tenant_id, cashbook_id, COALESCE(parent_account_id::text, ''), lower(name));

-- DRAFT counts in no balance and may lack its accounts; SCHEDULED is a future expense, such as an installment or a
-- bill to pay, and counts in no balance either; RECORDED counts; CANCELLED counts in none, as if it never came in.
CREATE TABLE IF NOT EXISTS public.finance_transaction (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT finance_transaction_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT finance_transaction_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  cashbook_id uuid NOT NULL,
  transaction_date date NOT NULL,
  amount_cents bigint NOT NULL CONSTRAINT finance_transaction_amount_check CHECK (amount_cents > 0),
  from_account_id uuid,
  to_account_id uuid,
  description text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  status text NOT NULL CONSTRAINT finance_transaction_status_check
    CHECK (status IN ('DRAFT', 'SCHEDULED', 'RECORDED', 'CANCELLED')),
  origin text NOT NULL DEFAULT 'PERSON' CONSTRAINT finance_transaction_origin_check
    CHECK (origin IN ('PERSON', 'APPLICATION')),
  -- The application's own id of a transaction it sent: a repeat of it is the same transaction.
  external_id text CONSTRAINT finance_transaction_external_id_check CHECK (length(external_id) BETWEEN 1 AND 200),
  refund_of_id uuid,
  -- The due date of the card bill the transaction belongs to, for an installment or a card purchase.
  bill_due_date date,
  reminder_id text CONSTRAINT finance_transaction_reminder_id_check CHECK (length(reminder_id) BETWEEN 1 AND 200),
  created_by_id text CONSTRAINT finance_transaction_created_by_id_check CHECK (length(created_by_id) BETWEEN 1 AND 200),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT finance_transaction_cashbook_fkey FOREIGN KEY (application_id, tenant_id, cashbook_id)
    REFERENCES public.cashbook (application_id, tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT finance_transaction_from_fkey FOREIGN KEY (application_id, tenant_id, cashbook_id, from_account_id)
    REFERENCES public.finance_account (application_id, tenant_id, cashbook_id, id),
  CONSTRAINT finance_transaction_to_fkey FOREIGN KEY (application_id, tenant_id, cashbook_id, to_account_id)
    REFERENCES public.finance_account (application_id, tenant_id, cashbook_id, id),
  CONSTRAINT finance_transaction_scope_id_key UNIQUE (application_id, tenant_id, id),
  CONSTRAINT finance_transaction_refund_fkey FOREIGN KEY (application_id, tenant_id, refund_of_id)
    REFERENCES public.finance_transaction (application_id, tenant_id, id),
  CONSTRAINT finance_transaction_accounts_check CHECK (
    status = 'DRAFT' OR (from_account_id IS NOT NULL AND to_account_id IS NOT NULL
      AND from_account_id <> to_account_id)),
  CONSTRAINT finance_transaction_external_check CHECK (origin = 'APPLICATION' OR (external_id IS NULL
    AND refund_of_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS finance_transaction_external_idx
  ON public.finance_transaction (application_id, tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS finance_transaction_cashbook_date_idx
  ON public.finance_transaction (application_id, tenant_id, cashbook_id, transaction_date);
CREATE INDEX IF NOT EXISTS finance_transaction_bill_idx
  ON public.finance_transaction (cashbook_id, bill_due_date) WHERE bill_due_date IS NOT NULL;

-- The service keeps its own copy of a receipt for as long as its transaction lives. The row says where the file is.
CREATE TABLE IF NOT EXISTS public.finance_receipt (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  application_id text NOT NULL DEFAULT nullif(current_setting('app.application_id', true), '')
    CONSTRAINT finance_receipt_application_id_check CHECK (length(application_id) BETWEEN 1 AND 200),
  tenant_id text NOT NULL DEFAULT nullif(current_setting('app.tenant_id', true), '')
    CONSTRAINT finance_receipt_tenant_id_check CHECK (length(tenant_id) BETWEEN 1 AND 200),
  transaction_id uuid NOT NULL,
  file_name text NOT NULL CONSTRAINT finance_receipt_file_name_check CHECK (btrim(file_name) <> ''),
  content_type text NOT NULL CONSTRAINT finance_receipt_content_type_check CHECK (btrim(content_type) <> ''),
  -- The file is in the receipt storage, outside the database, under this key.
  storage_key text NOT NULL CONSTRAINT finance_receipt_storage_key_check CHECK (btrim(storage_key) <> ''),
  size_bytes bigint NOT NULL CONSTRAINT finance_receipt_size_check CHECK (size_bytes BETWEEN 1 AND 10485760),
  read_amount_cents bigint CONSTRAINT finance_receipt_amount_check CHECK (read_amount_cents > 0),
  read_date date,
  read_merchant text CONSTRAINT finance_receipt_merchant_check CHECK (read_merchant IS NULL OR btrim(read_merchant) <> ''),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT finance_receipt_transaction_fkey FOREIGN KEY (application_id, tenant_id, transaction_id)
    REFERENCES public.finance_transaction (application_id, tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS finance_receipt_transaction_idx ON public.finance_receipt (transaction_id);

ALTER TABLE public.cashbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cashbook FORCE ROW LEVEL SECURITY;
ALTER TABLE public.finance_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_account FORCE ROW LEVEL SECURITY;
ALTER TABLE public.finance_transaction ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_transaction FORCE ROW LEVEL SECURITY;
ALTER TABLE public.finance_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.finance_receipt FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['cashbook', 'finance_account', 'finance_transaction', 'finance_receipt'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', name);
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I
      USING (application_id = nullif(current_setting(''app.application_id'', true), '''')
        AND tenant_id = nullif(current_setting(''app.tenant_id'', true), ''''))', name);
    EXECUTE format('DROP POLICY IF EXISTS owner_access ON public.%I', name);
    EXECUTE format('CREATE POLICY owner_access ON public.%I TO finances_owner USING (true)', name);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cashbook, public.finance_account, public.finance_transaction,
  public.finance_receipt TO finances_runtime;

-- The storage keys of the receipts in a person's own cashbooks, or in a group's. The service deletes the files first and
-- erases the rows after, so a failure of the storage leaves the rows, and with them the keys, for a second try.
CREATE OR REPLACE FUNCTION public.finance_person_receipt_keys(erased_person_id text)
RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(array_agg(rc.storage_key), '{}')
  FROM public.finance_receipt AS rc
  JOIN public.finance_transaction AS tx ON tx.id = rc.transaction_id
  JOIN public.cashbook AS book ON book.id = tx.cashbook_id
  WHERE book.owner_kind = 'PERSON' AND book.owner_id = erased_person_id
$$;

CREATE OR REPLACE FUNCTION public.finance_group_receipt_keys(erased_group_id text)
RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(array_agg(rc.storage_key), '{}')
  FROM public.finance_receipt AS rc
  JOIN public.finance_transaction AS tx ON tx.id = rc.transaction_id
  JOIN public.cashbook AS book ON book.id = tx.cashbook_id
  WHERE book.owner_kind = 'GROUP' AND book.owner_id = erased_group_id
$$;

-- Erase a person: their own cashbooks go with all they hold, and in the others they are no one's author.
CREATE OR REPLACE FUNCTION public.finance_erase_person(erased_person_id text)
RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.finance_transaction SET created_by_id = NULL WHERE created_by_id = erased_person_id;
  DELETE FROM public.cashbook WHERE owner_kind = 'PERSON' AND owner_id = erased_person_id;
END
$$;

-- Erase a group: its cashbooks go.
CREATE OR REPLACE FUNCTION public.finance_erase_group(erased_group_id text)
RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  DELETE FROM public.cashbook WHERE owner_kind = 'GROUP' AND owner_id = erased_group_id
$$;

GRANT EXECUTE ON FUNCTION public.finance_person_receipt_keys(text), public.finance_group_receipt_keys(text),
  public.finance_erase_person(text), public.finance_erase_group(text) TO finances_runtime;
