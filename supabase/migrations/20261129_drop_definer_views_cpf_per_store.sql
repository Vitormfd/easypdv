-- Fase 0 da auditoria: itens S1 e S2.
--
-- 1) Remove as views criadas com SECURITY DEFINER. Elas ignoravam o RLS e
--    expunham vendas, dívidas e estoque de todas as lojas pela API (alerta
--    CRITICAL do Supabase). O app não usa nenhuma delas. A v_customer_debt
--    ainda somava errado (juntava vendas e pagamentos do mesmo cliente e
--    multiplicava os valores).
--
-- 2) O CPF do cliente era único no banco inteiro: uma loja não conseguia
--    cadastrar um CPF já usado em outra, e o erro revelava que ele existia.
--    Passa a ser único por loja (user_id + cpf).
--
-- Seguro rodar mais de uma vez.

DROP VIEW IF EXISTS public.v_sales_detailed;
DROP VIEW IF EXISTS public.v_customer_debt;
DROP VIEW IF EXISTS public.v_stock_summary;

DO $$
DECLARE
  constraint_name text;
BEGIN
  -- Remove a restrição UNIQUE que usa só a coluna cpf (o nome padrão é customers_cpf_key).
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'customers'
      AND con.contype = 'u'
      AND con.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = rel.oid AND attname = 'cpf')]::smallint[]
  LOOP
    EXECUTE format('ALTER TABLE public.customers DROP CONSTRAINT %I', constraint_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customers_user_id_cpf_key'
  ) THEN
    ALTER TABLE public.customers
      ADD CONSTRAINT customers_user_id_cpf_key UNIQUE (user_id, cpf);
  END IF;
END $$;
