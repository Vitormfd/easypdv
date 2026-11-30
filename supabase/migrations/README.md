# Migrations do banco (Supabase)

O schema base está em `SUPABASE_SCHEMA.sql`, na raiz do projeto. Toda mudança
depois dele fica nesta pasta, em ordem de data. Cada arquivo pode ser
executado mais de uma vez sem erro.

Para aplicar: abra o SQL Editor do Supabase, cole o arquivo inteiro e execute.

| Arquivo | O que faz |
|---|---|
| `20261128_sale_items_nullable_product_id.sql` | Permite item de venda sem produto (débito manual e saldo importado). |
| `20261129_drop_definer_views_cpf_per_store.sql` | Remove as views que ignoravam o RLS e deixa o CPF único por loja. |
| `20261130_phase1_server_operations.sql` | Fase 1: cancelamento de venda, estoque por movimentações, funções de venda/estoque/dívida no servidor e colunas para sincronização incremental. **Rode antes de publicar a versão do app que usa estas funções.** |
| `20261201_phase2_sale_discounts_costs.sql` | Fase 2: grava subtotal, desconto e acréscimo da venda e o desconto e o custo de cada item. **Rode antes de publicar a versão do app da Fase 2.** |
| `20261202_phase3_credit_promotions.sql` | Fase 3: dia de vencimento do cliente, promoção do produto e desconto de promoção nos itens da venda. **Rode antes de publicar a versão do app da Fase 3.** |

## Testes

`src/test/sql-functions.test.ts` roda o schema base e todas as migrations num
Postgres local (PGlite), com RLS ativo, e testa as funções como um usuário
logado. Rode com `npm test`.
