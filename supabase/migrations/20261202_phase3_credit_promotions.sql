-- ============================================================================
-- Fase 3: crediário com vencimento e promoções
--
--   * customers.due_day: dia de vencimento do fiado do cliente (1 a 28).
--     Vazio = usa o dia padrão configurado no app.
--   * products.promotion: promoção do produto (preço por período, atacado por
--     quantidade ou leve X pague Y), em JSON.
--   * sale_items.promo_discount / promo_label e os mesmos campos em
--     adjustment_items: quanto a promoção descontou no item e qual foi.
--   * pdv_finalize_sale e pdv_adjust_sale passam a gravar esses campos
--     (iguais à Fase 2 no resto).
--
-- Multa e juros do crediário são calculados no app a partir das compras e dos
-- pagamentos; não há tabela nova para eles.
--
-- Compatível com a versão anterior do app. Pode ser executada mais de uma vez.
-- ============================================================================

BEGIN;

ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS due_day SMALLINT;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_due_day_check') THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_due_day_check CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 28);
  END IF;
END;
$$;

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS promotion JSONB;

ALTER TABLE public.sale_items ADD COLUMN IF NOT EXISTS promo_discount DECIMAL(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.sale_items ADD COLUMN IF NOT EXISTS promo_label TEXT;
ALTER TABLE public.adjustment_items ADD COLUMN IF NOT EXISTS promo_discount DECIMAL(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.adjustment_items ADD COLUMN IF NOT EXISTS promo_label TEXT;

-- ---------------------------------------------------------------------------
-- pdv_finalize_sale e pdv_adjust_sale: iguais à Fase 2, agora gravando o
-- desconto e o nome da promoção de cada item.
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
    is_debt_payment, status, created_at, subtotal, discount_amount, surcharge_amount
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
    v_created_at,
    NULLIF(p_sale->>'subtotal', '')::NUMERIC,
    COALESCE(NULLIF(p_sale->>'discountAmount', '')::NUMERIC, 0),
    COALESCE(NULLIF(p_sale->>'surchargeAmount', '')::NUMERIC, 0)
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_sale->'items', '[]'::JSONB))
  LOOP
    -- Produto apagado em outro computador: o item fica registrado só pelo nome.
    v_product_id := pdv_private.own_product(v_item->>'productId');
    v_quantity := COALESCE((v_item->>'quantity')::NUMERIC, 0);

    INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, subtotal, discount, unit_cost, promo_discount, promo_label)
    VALUES (
      v_sale_id,
      v_product_id,
      COALESCE(NULLIF(TRIM(v_item->>'productName'), ''), 'Produto'),
      v_quantity,
      COALESCE((v_item->>'unitPrice')::NUMERIC, 0),
      COALESCE((v_item->>'subtotal')::NUMERIC, 0),
      COALESCE(NULLIF(v_item->>'discount', '')::NUMERIC, 0),
      NULLIF(v_item->>'unitCost', '')::NUMERIC,
      COALESCE(NULLIF(v_item->>'promoDiscount', '')::NUMERIC, 0),
      NULLIF(TRIM(v_item->>'promoLabel'), '')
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
-- pdv_adjust_sale: igual à Fase 2, agora gravando também a promoção de
-- cada item do ajuste.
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
    INSERT INTO adjustment_items (adjustment_id, product_id, product_name, quantity, unit_price, subtotal, discount, unit_cost, promo_discount, promo_label)
    VALUES (
      v_adjustment_id,
      pdv_private.own_product(v_item->>'productId'),
      COALESCE(NULLIF(TRIM(v_item->>'productName'), ''), 'Produto'),
      COALESCE((v_item->>'quantity')::NUMERIC, 0),
      COALESCE((v_item->>'unitPrice')::NUMERIC, 0),
      COALESCE((v_item->>'subtotal')::NUMERIC, 0),
      COALESCE(NULLIF(v_item->>'discount', '')::NUMERIC, 0),
      NULLIF(v_item->>'unitCost', '')::NUMERIC,
      COALESCE(NULLIF(v_item->>'promoDiscount', '')::NUMERIC, 0),
      NULLIF(TRIM(v_item->>'promoLabel'), '')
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

REVOKE ALL ON FUNCTION public.pdv_finalize_sale(JSONB, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pdv_adjust_sale(JSONB, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pdv_finalize_sale(JSONB, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pdv_adjust_sale(JSONB, BOOLEAN) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
