-- Permite itens de venda sem produto cadastrado.
--
-- "Débito manual" (Clientes) e "Saldo importado" (importação de clientes) criam
-- vendas com itens que não apontam para um produto. Antes, o app mandava
-- product_id = 'manual_debt' / 'import', que não é UUID, e o Supabase respondia
-- 400 em todo sync (o app reenvia a cada intervalo, sem parar).
--
-- Agora o app envia product_id = NULL nesses casos. A FK continua valendo para
-- os itens que têm produto.

ALTER TABLE public.sale_items       ALTER COLUMN product_id DROP NOT NULL;
ALTER TABLE public.adjustment_items ALTER COLUMN product_id DROP NOT NULL;
