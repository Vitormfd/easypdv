-- ============================================================================
-- Fase 1: operações financeiras e de estoque no servidor
--
-- O que muda:
--   * Vendas passam a ser canceladas (status + motivo) em vez de apagadas.
--   * Recebimentos de fiado podem ser cancelados (cancelled_at) junto com a
--     venda espelho.
--   * Estoque vira consequência de movimentações (stock_entries): toda venda,
--     cancelamento, edição de venda, entrada, saída e inventário gera uma linha
--     e o saldo é atualizado no banco (stock = stock + x), nunca enviado pronto.
--     O estoque pode ficar negativo, para a falta aparecer.
--   * Funções chamadas pelo app (RPC), todas com SECURITY INVOKER: rodam com o
--     usuário logado e respeitam o RLS de cada tabela.
--       pdv_finalize_sale     grava venda, itens, pagamentos e baixa o estoque
--       pdv_cancel_sale       cancela a venda e devolve o estoque
--       pdv_adjust_sale       grava a edição da venda e acerta o estoque
--       pdv_stock_movement    entrada, saída ou inventário de um produto
--       pdv_customer_debts    dívida de cada cliente calculada no servidor
--     As funções auxiliares ficam no schema pdv_private, que a API não expõe.
--   * updated_at em vendas e recebimentos, para o app baixar só o que mudou.
--
-- Compatível com a versão anterior do app: nenhuma coluna existente muda de
-- tipo e nada é apagado. Pode ser executada mais de uma vez.
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS pdv_private;
GRANT USAGE ON SCHEMA pdv_private TO authenticated;

-- ---------------------------------------------------------------------------
-- Colunas novas
-- ---------------------------------------------------------------------------

ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'completed';
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS is_debt_payment BOOLEAN;
ALTER TABLE public.sales ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE public.debt_payments ADD COLUMN IF NOT EXISTS sale_id UUID;
ALTER TABLE public.debt_payments ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE public.debt_payments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE public.stock_entries ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'entrada';
ALTER TABLE public.stock_entries ADD COLUMN IF NOT EXISTS reason TEXT;
-- origem detalhada: inicial | entrada | saida | inventario | venda | cancelamento | edicao_venda
ALTER TABLE public.stock_entries ADD COLUMN IF NOT EXISTS origin TEXT;
ALTER TABLE public.stock_entries ADD COLUMN IF NOT EXISTS sale_id UUID;
ALTER TABLE public.stock_entries ADD COLUMN IF NOT EXISTS balance_after DECIMAL(10, 3);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Hora em que o ajuste chegou ao servidor. created_at vem do computador que
-- fez a edição (pode ter sido offline), então não serve para baixar só o novo.
ALTER TABLE public.sale_adjustments ADD COLUMN IF NOT EXISTS inserted_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Linhas que já existiam: as colunas novas recebem a data do próprio registro
-- (e não a hora desta migração), para o app não achar que tudo mudou agora.
-- Os gatilhos ficam desligados só durante esta atualização.
ALTER TABLE public.sales DISABLE TRIGGER USER;
UPDATE public.sales SET updated_at = created_at WHERE updated_at = NOW();
ALTER TABLE public.sales ENABLE TRIGGER USER;

ALTER TABLE public.debt_payments DISABLE TRIGGER USER;
UPDATE public.debt_payments SET updated_at = created_at WHERE updated_at = NOW();
ALTER TABLE public.debt_payments ENABLE TRIGGER USER;

UPDATE public.sale_adjustments SET inserted_at = created_at WHERE inserted_at = NOW();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.sales'::regclass AND conname = 'sales_status_check'
  ) THEN
    ALTER TABLE public.sales
      ADD CONSTRAINT sales_status_check CHECK (status IN ('completed', 'cancelled'));
  END IF;
END $$;

-- Estoque negativo passa a ser permitido (a falta fica visível em vez de zerada).
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~ '(^|[^_a-z])stock\s*>='
  LOOP
    EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_sales_user_updated_at ON public.sales(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_debt_payments_user_updated_at ON public.debt_payments(user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_debt_payments_sale_id ON public.debt_payments(sale_id) WHERE sale_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_entries_product_created ON public.stock_entries(product_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sale_adjustments_user_inserted ON public.sale_adjustments(user_id, inserted_at);

-- ---------------------------------------------------------------------------
-- updated_at automático
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pdv_private.touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS pdv_sales_touch_updated_at ON public.sales;
CREATE TRIGGER pdv_sales_touch_updated_at
  BEFORE UPDATE ON public.sales
  FOR EACH ROW EXECUTE FUNCTION pdv_private.touch_updated_at();

DROP TRIGGER IF EXISTS pdv_debt_payments_touch_updated_at ON public.debt_payments;
CREATE TRIGGER pdv_debt_payments_touch_updated_at
  BEFORE UPDATE ON public.debt_payments
  FOR EACH ROW EXECUTE FUNCTION pdv_private.touch_updated_at();

DROP TRIGGER IF EXISTS pdv_products_touch_updated_at ON public.products;
CREATE TRIGGER pdv_products_touch_updated_at
  BEFORE UPDATE ON public.products
  FOR EACH ROW EXECUTE FUNCTION pdv_private.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Políticas de RLS que as funções usam (criadas só se ainda não existirem)
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'debt_payments' AND cmd = 'UPDATE') THEN
    CREATE POLICY "Users can update their own debt payments" ON public.debt_payments
      FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sales' AND cmd = 'UPDATE') THEN
    CREATE POLICY "Users can update their own sales" ON public.sales
      FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'products' AND cmd = 'UPDATE') THEN
    CREATE POLICY "Users can update their own products" ON public.products
      FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stock_entries' AND cmd = 'INSERT') THEN
    CREATE POLICY "Users can insert their own stock entries" ON public.stock_entries
      FOR INSERT WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cash_registers' AND cmd = 'UPDATE') THEN
    CREATE POLICY "Users can update their own cash registers" ON public.cash_registers
      FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'customers' AND cmd = 'UPDATE') THEN
    CREATE POLICY "Users can update their own customers" ON public.customers
      FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Funções auxiliares (schema pdv_private, fora da API)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pdv_private.require_uid()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not_authenticated' USING ERRCODE = '28000';
  END IF;
  RETURN v_uid;
END;
$$;

CREATE OR REPLACE FUNCTION pdv_private.try_uuid(p_value TEXT)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_value IS NULL OR p_value = '' THEN
    RETURN NULL;
  END IF;
  RETURN p_value::UUID;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

-- Venda espelho de recebimento de fiado. Vendas antigas não têm a coluna
-- preenchida; vale a mesma regra que o app usava para reconhecê-las.
CREATE OR REPLACE FUNCTION pdv_private.sale_is_debt_payment(p_sale_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    s.is_debt_payment,
    s.customer_id IS NOT NULL
      AND s.total > 0
      AND s.payment_method <> 'fiado'
      AND COALESCE(s.fiado_amount, 0) <= 0
      AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id)
  )
  FROM sales s
  WHERE s.id = p_sale_id;
$$;

-- Itens que valem para a venda, somados por produto: os do ajuste mais
-- recente (se ele tiver itens) ou os originais. Mesma regra de
-- getLatestSaleItems no app. Itens sem produto (débito manual) ficam de fora.
CREATE OR REPLACE FUNCTION pdv_private.effective_sale_items(p_sale_id UUID)
RETURNS TABLE (product_id UUID, quantity NUMERIC)
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_latest UUID;
BEGIN
  SELECT a.id INTO v_latest
  FROM sale_adjustments a
  WHERE a.sale_id = p_sale_id
  ORDER BY a.created_at DESC
  LIMIT 1;

  IF v_latest IS NOT NULL AND EXISTS (SELECT 1 FROM adjustment_items ai WHERE ai.adjustment_id = v_latest) THEN
    RETURN QUERY
      SELECT ai.product_id, SUM(ai.quantity)
      FROM adjustment_items ai
      WHERE ai.adjustment_id = v_latest AND ai.product_id IS NOT NULL
      GROUP BY ai.product_id;
  ELSE
    RETURN QUERY
      SELECT si.product_id, SUM(si.quantity)
      FROM sale_items si
      WHERE si.sale_id = p_sale_id AND si.product_id IS NOT NULL
      GROUP BY si.product_id;
  END IF;
END;
$$;

-- Produto da loja do usuário, ou NULL (produto apagado ou de débito manual).
CREATE OR REPLACE FUNCTION pdv_private.own_product(p_value TEXT)
RETURNS UUID
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT p.id
  FROM products p
  WHERE p.id = pdv_private.try_uuid(p_value)
    AND p.user_id = pdv_private.require_uid();
$$;

-- Aplica uma variação de estoque e registra a movimentação.
-- Retorna o saldo final, ou NULL se o produto não existir para este usuário.
CREATE OR REPLACE FUNCTION pdv_private.apply_stock_delta(
  p_product_id UUID,
  p_delta NUMERIC,
  p_origin TEXT,
  p_reason TEXT DEFAULT NULL,
  p_sale_id UUID DEFAULT NULL,
  p_created_at TIMESTAMPTZ DEFAULT NULL,
  p_entry_id UUID DEFAULT NULL,
  p_record_zero BOOLEAN DEFAULT FALSE
)
RETURNS NUMERIC
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := pdv_private.require_uid();
  v_stock NUMERIC;
  v_type TEXT;
BEGIN
  IF p_product_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF COALESCE(p_delta, 0) = 0 AND NOT p_record_zero THEN
    SELECT stock INTO v_stock FROM products WHERE id = p_product_id AND user_id = v_uid;
    RETURN v_stock;
  END IF;

  UPDATE products
  SET stock = stock + COALESCE(p_delta, 0)
  WHERE id = p_product_id AND user_id = v_uid
  RETURNING stock INTO v_stock;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- type continua com os valores antigos (entrada | saida | ajuste);
  -- o detalhe fica em origin.
  v_type := CASE
    WHEN p_origin IN ('inventario', 'edicao_venda') THEN 'ajuste'
    WHEN COALESCE(p_delta, 0) < 0 THEN 'saida'
    ELSE 'entrada'
  END;

  INSERT INTO stock_entries (id, user_id, product_id, quantity, type, origin, reason, sale_id, balance_after, created_at)
  VALUES (
    COALESCE(p_entry_id, gen_random_uuid()),
    v_uid,
    p_product_id,
    COALESCE(p_delta, 0),
    v_type,
    p_origin,
    NULLIF(TRIM(p_reason), ''),
    p_sale_id,
    v_stock,
    COALESCE(p_created_at, NOW())
  );

  RETURN v_stock;
END;
$$;

-- ---------------------------------------------------------------------------
-- pdv_finalize_sale: grava a venda inteira numa transação. Idempotente pelo id
-- da venda (reenviar a mesma venda não duplica nada).
--
-- p_sale: { id, createdAt, total, paymentMethod, customerId, customerName,
--           fiadoAmount, isDebtPayment, items: [{productId, productName,
--           quantity, unitPrice, subtotal}], payments: [{method, amount}] }
-- p_apply_stock = false para vendas antigas reenviadas, cujo estoque já foi
-- descontado pela versão anterior do app.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pdv_finalize_sale(p_sale JSONB, p_apply_stock BOOLEAN DEFAULT TRUE)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := pdv_private.require_uid();
  v_sale_id UUID := pdv_private.try_uuid(p_sale->>'id');
  v_created_at TIMESTAMPTZ := COALESCE(NULLIF(p_sale->>'createdAt', '')::TIMESTAMPTZ, NOW());
  v_customer_id UUID := pdv_private.try_uuid(p_sale->>'customerId');
  v_is_debt BOOLEAN := COALESCE((p_sale->>'isDebtPayment')::BOOLEAN, FALSE);
  v_item JSONB;
  v_product_id UUID;
  v_quantity NUMERIC;
BEGIN
  IF v_sale_id IS NULL THEN
    RAISE EXCEPTION 'invalid_sale_id' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sales WHERE id = v_sale_id) THEN
    RETURN jsonb_build_object('status', 'exists');
  END IF;

  IF v_customer_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM customers WHERE id = v_customer_id AND user_id = v_uid) THEN
    RAISE EXCEPTION 'customer_not_found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO sales (
    id, user_id, customer_id, customer_name, total, fiado_amount, payment_method,
    is_debt_payment, status, created_at
  ) VALUES (
    v_sale_id,
    v_uid,
    v_customer_id,
    NULLIF(p_sale->>'customerName', ''),
    COALESCE((p_sale->>'total')::NUMERIC, 0),
    COALESCE((p_sale->>'fiadoAmount')::NUMERIC, 0),
    COALESCE(NULLIF(p_sale->>'paymentMethod', ''), 'dinheiro'),
    v_is_debt,
    'completed',
    v_created_at
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_sale->'items', '[]'::JSONB))
  LOOP
    -- Produto apagado em outro computador: o item fica registrado só pelo nome.
    v_product_id := pdv_private.own_product(v_item->>'productId');
    v_quantity := COALESCE((v_item->>'quantity')::NUMERIC, 0);

    INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, subtotal)
    VALUES (
      v_sale_id,
      v_product_id,
      COALESCE(NULLIF(TRIM(v_item->>'productName'), ''), 'Produto'),
      v_quantity,
      COALESCE((v_item->>'unitPrice')::NUMERIC, 0),
      COALESCE((v_item->>'subtotal')::NUMERIC, 0)
    );

    IF p_apply_stock AND NOT v_is_debt AND v_product_id IS NOT NULL THEN
      PERFORM pdv_private.apply_stock_delta(v_product_id, -v_quantity, 'venda', NULL, v_sale_id, v_created_at);
    END IF;
  END LOOP;

  INSERT INTO sale_payments (sale_id, method, amount)
  SELECT v_sale_id, p->>'method', COALESCE((p->>'amount')::NUMERIC, 0)
  FROM jsonb_array_elements(COALESCE(p_sale->'payments', '[]'::JSONB)) AS p;

  RETURN jsonb_build_object('status', 'created');
END;
$$;

-- ---------------------------------------------------------------------------
-- pdv_cancel_sale: cancela (não apaga) a venda, devolve o estoque dos itens
-- efetivos e, se for recebimento de fiado, cancela o pagamento ligado.
-- Idempotente: cancelar de novo não muda nada.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pdv_cancel_sale(
  p_sale_id UUID,
  p_reason TEXT,
  p_cancelled_at TIMESTAMPTZ DEFAULT NULL,
  p_debt_payment_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := pdv_private.require_uid();
  v_status TEXT;
  v_is_debt BOOLEAN;
  v_at TIMESTAMPTZ := COALESCE(p_cancelled_at, NOW());
  r RECORD;
BEGIN
  SELECT status INTO v_status
  FROM sales
  WHERE id = p_sale_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sale_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'cancelled' THEN
    RETURN jsonb_build_object('status', 'already_cancelled');
  END IF;

  v_is_debt := pdv_private.sale_is_debt_payment(p_sale_id);

  UPDATE sales
  SET status = 'cancelled',
      cancelled_at = v_at,
      cancel_reason = NULLIF(TRIM(p_reason), '')
  WHERE id = p_sale_id;

  IF v_is_debt THEN
    UPDATE debt_payments
    SET cancelled_at = v_at
    WHERE user_id = v_uid
      AND cancelled_at IS NULL
      AND (id = p_debt_payment_id OR sale_id = p_sale_id);
  ELSE
    FOR r IN SELECT * FROM pdv_private.effective_sale_items(p_sale_id) LOOP
      PERFORM pdv_private.apply_stock_delta(r.product_id, r.quantity, 'cancelamento', p_reason, p_sale_id, v_at);
    END LOOP;
  END IF;

  RETURN jsonb_build_object('status', 'cancelled');
END;
$$;

-- ---------------------------------------------------------------------------
-- pdv_adjust_sale: grava a edição de uma venda e acerta o estoque pela
-- diferença entre os itens efetivos antes e depois. Idempotente pelo id do
-- ajuste.
--
-- p_adjustment: { id, saleId, createdAt, previousTotal, newTotal, difference,
--                 reason, items: [...], payments: [...] }
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pdv_adjust_sale(p_adjustment JSONB, p_apply_stock BOOLEAN DEFAULT TRUE)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := pdv_private.require_uid();
  v_adjustment_id UUID := pdv_private.try_uuid(p_adjustment->>'id');
  v_sale_id UUID := pdv_private.try_uuid(p_adjustment->>'saleId');
  v_created_at TIMESTAMPTZ := COALESCE(NULLIF(p_adjustment->>'createdAt', '')::TIMESTAMPTZ, NOW());
  v_status TEXT;
  v_is_debt BOOLEAN;
  v_before JSONB;
  v_item JSONB;
  r RECORD;
BEGIN
  IF v_adjustment_id IS NULL OR v_sale_id IS NULL THEN
    RAISE EXCEPTION 'invalid_adjustment' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM sale_adjustments WHERE id = v_adjustment_id) THEN
    RETURN jsonb_build_object('status', 'exists');
  END IF;

  SELECT status INTO v_status
  FROM sales
  WHERE id = v_sale_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'sale_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'sale_cancelled' USING ERRCODE = '55000';
  END IF;

  v_is_debt := pdv_private.sale_is_debt_payment(v_sale_id);

  SELECT COALESCE(jsonb_agg(jsonb_build_object('product_id', e.product_id, 'quantity', e.quantity)), '[]'::JSONB)
  INTO v_before
  FROM pdv_private.effective_sale_items(v_sale_id) e;

  INSERT INTO sale_adjustments (id, user_id, sale_id, previous_total, new_total, difference, reason, created_at)
  VALUES (
    v_adjustment_id,
    v_uid,
    v_sale_id,
    COALESCE((p_adjustment->>'previousTotal')::NUMERIC, 0),
    COALESCE((p_adjustment->>'newTotal')::NUMERIC, 0),
    COALESCE((p_adjustment->>'difference')::NUMERIC, 0),
    COALESCE(NULLIF(TRIM(p_adjustment->>'reason'), ''), 'Edição de venda'),
    v_created_at
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_adjustment->'items', '[]'::JSONB))
  LOOP
    INSERT INTO adjustment_items (adjustment_id, product_id, product_name, quantity, unit_price, subtotal)
    VALUES (
      v_adjustment_id,
      pdv_private.own_product(v_item->>'productId'),
      COALESCE(NULLIF(TRIM(v_item->>'productName'), ''), 'Produto'),
      COALESCE((v_item->>'quantity')::NUMERIC, 0),
      COALESCE((v_item->>'unitPrice')::NUMERIC, 0),
      COALESCE((v_item->>'subtotal')::NUMERIC, 0)
    );
  END LOOP;

  INSERT INTO adjustment_payments (adjustment_id, method, amount)
  SELECT v_adjustment_id, p->>'method', COALESCE((p->>'amount')::NUMERIC, 0)
  FROM jsonb_array_elements(COALESCE(p_adjustment->'payments', '[]'::JSONB)) AS p;

  IF p_apply_stock AND NOT v_is_debt THEN
    FOR r IN
      SELECT COALESCE(b.product_id, a.product_id) AS product_id,
             COALESCE(b.quantity, 0) - COALESCE(a.quantity, 0) AS delta
      FROM jsonb_to_recordset(v_before) AS b(product_id UUID, quantity NUMERIC)
      FULL OUTER JOIN pdv_private.effective_sale_items(v_sale_id) a ON a.product_id = b.product_id
    LOOP
      IF r.delta <> 0 THEN
        PERFORM pdv_private.apply_stock_delta(
          r.product_id, r.delta, 'edicao_venda',
          p_adjustment->>'reason', v_sale_id, v_created_at
        );
      END IF;
    END LOOP;
  END IF;

  -- Faz outros computadores baixarem a venda de novo.
  UPDATE sales SET updated_at = NOW() WHERE id = v_sale_id;

  RETURN jsonb_build_object('status', 'created');
END;
$$;

-- ---------------------------------------------------------------------------
-- pdv_stock_movement: entrada, saída ou inventário de um produto.
-- Idempotente pelo id da movimentação.
--
-- p_movement: { id, productId, mode: 'delta' | 'set', quantity,
--               origin: 'inicial' | 'entrada' | 'saida' | 'inventario',
--               reason, createdAt }
--   mode 'delta': soma quantity ao estoque (negativo para saída).
--   mode 'set':   inventário; o estoque passa a ser quantity e a diferença é
--                 registrada.
-- Retorna { status, delta, balance }.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pdv_stock_movement(p_movement JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := pdv_private.require_uid();
  v_id UUID := pdv_private.try_uuid(p_movement->>'id');
  v_product_id UUID := pdv_private.try_uuid(p_movement->>'productId');
  v_mode TEXT := COALESCE(p_movement->>'mode', 'delta');
  v_quantity NUMERIC := COALESCE((p_movement->>'quantity')::NUMERIC, 0);
  v_origin TEXT := COALESCE(NULLIF(p_movement->>'origin', ''), 'entrada');
  v_created_at TIMESTAMPTZ := COALESCE(NULLIF(p_movement->>'createdAt', '')::TIMESTAMPTZ, NOW());
  v_current NUMERIC;
  v_delta NUMERIC;
  v_balance NUMERIC;
  v_existing RECORD;
BEGIN
  IF v_id IS NULL OR v_product_id IS NULL THEN
    RAISE EXCEPTION 'invalid_movement' USING ERRCODE = '22023';
  END IF;

  SELECT quantity, balance_after INTO v_existing FROM stock_entries WHERE id = v_id;
  IF FOUND THEN
    RETURN jsonb_build_object('status', 'exists', 'delta', v_existing.quantity, 'balance', v_existing.balance_after);
  END IF;

  SELECT stock INTO v_current
  FROM products
  WHERE id = v_product_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'product_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_delta := CASE WHEN v_mode = 'set' THEN v_quantity - v_current ELSE v_quantity END;

  v_balance := pdv_private.apply_stock_delta(
    v_product_id, v_delta, v_origin, p_movement->>'reason', NULL, v_created_at, v_id,
    v_mode = 'set'  -- inventário sem diferença também fica registrado
  );

  RETURN jsonb_build_object('status', 'applied', 'delta', v_delta, 'balance', v_balance);
END;
$$;

-- ---------------------------------------------------------------------------
-- pdv_customer_debts: saldo devedor de cada cliente, a partir de todas as
-- vendas fiado não canceladas (com a edição mais recente) menos os
-- recebimentos não cancelados. Mesmas regras de getCustomerDebt no app.
-- O valor pode ser negativo (cliente pagou a mais); o app arredonda para zero.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pdv_customer_debts()
RETURNS TABLE (customer_id UUID, debt NUMERIC)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  WITH me AS (
    SELECT pdv_private.require_uid() AS uid
  ),
  fiado_sales AS (
    SELECT s.id, s.customer_id, s.total, s.fiado_amount, s.payment_method
    FROM sales s, me
    WHERE s.user_id = me.uid
      AND s.customer_id IS NOT NULL
      AND s.status <> 'cancelled'
      AND NOT COALESCE(
        s.is_debt_payment,
        s.total > 0
          AND s.payment_method <> 'fiado'
          AND COALESCE(s.fiado_amount, 0) <= 0
          AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id)
      )
  ),
  base AS (
    SELECT
      fs.id,
      fs.customer_id,
      CASE
        WHEN COALESCE(fs.fiado_amount, 0) > 0 THEN fs.fiado_amount
        WHEN EXISTS (SELECT 1 FROM sale_payments sp WHERE sp.sale_id = fs.id) THEN
          (SELECT COALESCE(SUM(sp.amount), 0) FROM sale_payments sp WHERE sp.sale_id = fs.id AND sp.method = 'fiado')
        WHEN fs.payment_method = 'fiado' THEN fs.total
        ELSE 0
      END AS base_fiado
    FROM fiado_sales fs
  ),
  latest_adjustment AS (
    SELECT DISTINCT ON (a.sale_id)
      a.sale_id,
      a.new_total,
      COALESCE((SELECT SUM(ap.amount) FROM adjustment_payments ap WHERE ap.adjustment_id = a.id), 0) AS paid_total,
      COALESCE((SELECT SUM(ap.amount) FROM adjustment_payments ap WHERE ap.adjustment_id = a.id AND ap.method = 'fiado'), 0) AS paid_fiado,
      COALESCE((SELECT SUM(CASE WHEN ap.method = 'fiado' THEN ap.amount ELSE -ap.amount END)
                FROM adjustment_payments ap WHERE ap.adjustment_id = a.id), 0) AS legacy_delta
    FROM sale_adjustments a, me
    WHERE a.user_id = me.uid
    ORDER BY a.sale_id, a.created_at DESC
  ),
  effective AS (
    SELECT
      b.customer_id,
      CASE
        WHEN la.sale_id IS NULL THEN b.base_fiado
        WHEN ABS(la.paid_total - la.new_total) < 0.01 THEN la.paid_fiado
        ELSE GREATEST(0, ROUND(b.base_fiado + la.legacy_delta, 2))
      END AS fiado
    FROM base b
    LEFT JOIN latest_adjustment la ON la.sale_id = b.id
  ),
  payments AS (
    SELECT dp.customer_id, SUM(dp.amount) AS paid
    FROM debt_payments dp, me
    WHERE dp.user_id = me.uid AND dp.cancelled_at IS NULL
    GROUP BY dp.customer_id
  ),
  fiado_by_customer AS (
    SELECT e.customer_id, SUM(e.fiado) AS fiado
    FROM effective e
    GROUP BY e.customer_id
  )
  SELECT
    COALESCE(f.customer_id, p.customer_id) AS customer_id,
    ROUND(COALESCE(f.fiado, 0) - COALESCE(p.paid, 0), 2) AS debt
  FROM fiado_by_customer f
  FULL OUTER JOIN payments p ON p.customer_id = f.customer_id;
$$;

-- ---------------------------------------------------------------------------
-- Permissões: só usuários logados chamam as funções. As auxiliares ficam em
-- pdv_private, que a API não expõe.
-- ---------------------------------------------------------------------------

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pdv_private FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pdv_private TO authenticated;

REVOKE ALL ON FUNCTION public.pdv_finalize_sale(JSONB, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pdv_cancel_sale(UUID, TEXT, TIMESTAMPTZ, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pdv_adjust_sale(JSONB, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pdv_stock_movement(JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pdv_customer_debts() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.pdv_finalize_sale(JSONB, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pdv_cancel_sale(UUID, TEXT, TIMESTAMPTZ, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pdv_adjust_sale(JSONB, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pdv_stock_movement(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pdv_customer_debts() TO authenticated;

COMMIT;

-- Faz a API do Supabase enxergar as funções novas imediatamente.
NOTIFY pgrst, 'reload schema';
