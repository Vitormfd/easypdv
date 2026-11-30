/* eslint-disable @typescript-eslint/no-explicit-any -- resultados de SQL sem tipo */
/**
 * Roda o schema e as migrations num Postgres local (PGlite) e testa as funções
 * da Fase 1 como um usuário logado, com RLS ativo, como no Supabase.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite, type Transaction } from "@electric-sql/pglite";

const root = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

const USER_A = "00000000-0000-4000-8000-00000000000a";
const USER_B = "00000000-0000-4000-8000-00000000000b";
const LEGACY_CUSTOMER = "20000000-0000-4000-8000-000000000001";
const LEGACY_SALE = "20000000-0000-4000-8000-000000000002";
const LEGACY_PAYMENT = "20000000-0000-4000-8000-000000000003";

let db: PGlite;
let counter = 0;
const uuid = () => {
  counter += 1;
  return `10000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
};

async function asUser<T>(userId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await tx.exec("set local role authenticated");
    return fn(tx);
  });
}

async function rpc<T = any>(userId: string, sql: string, params: unknown[] = []): Promise<T> {
  return asUser(userId, async (tx) => {
    const result = await tx.query<Record<string, unknown>>(sql, params);
    return Object.values(result.rows[0] ?? {})[0] as T;
  });
}

async function createProduct(userId: string, stock: number) {
  const id = uuid();
  await asUser(userId, (tx) =>
    tx.query(
      "insert into products (id, user_id, code, name, price, cost, stock) values ($1, $2, $3, 'Produto', 10, 5, $4)",
      [id, userId, `P${counter}`, stock],
    ),
  );
  return id;
}

async function createCustomer(userId: string) {
  const id = uuid();
  await asUser(userId, (tx) =>
    tx.query("insert into customers (id, user_id, name) values ($1, $2, 'Cliente')", [id, userId]),
  );
  return id;
}

async function stockOf(productId: string) {
  const r = await db.query<{ stock: string }>("select stock from products where id = $1", [productId]);
  return Number(r.rows[0].stock);
}

function finalize(userId: string, sale: Record<string, unknown>, applyStock = true) {
  return rpc(userId, "select pdv_finalize_sale($1::jsonb, $2)", [JSON.stringify(sale), applyStock]);
}

async function debts(userId: string) {
  return asUser(userId, async (tx) => {
    const r = await tx.query<{ customer_id: string; debt: string }>("select * from pdv_customer_debts()");
    return Object.fromEntries(r.rows.map((row) => [row.customer_id, Number(row.debt)]));
  });
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated, anon;
    create function public.uuid_generate_v4() returns uuid language sql as $$ select gen_random_uuid() $$;
  `);

  const schema = read("SUPABASE_SCHEMA.sql").replace(/CREATE EXTENSION[^;]*;/i, "");
  await db.exec(schema);
  await db.exec(read("supabase/migrations/20261128_sale_items_nullable_product_id.sql"));
  await db.exec(read("supabase/migrations/20261129_drop_definer_views_cpf_per_store.sql"));

  // Dados de antes da Fase 1
  await db.exec(`
    insert into customers (id, user_id, name) values ('${LEGACY_CUSTOMER}', '${USER_A}', 'Antigo');
    insert into sales (id, user_id, customer_id, total, payment_method, created_at, updated_at)
      values ('${LEGACY_SALE}', '${USER_A}', '${LEGACY_CUSTOMER}', 10, 'fiado', '2026-01-05T12:00:00Z', '2026-01-05T12:00:00Z');
    insert into debt_payments (id, user_id, customer_id, amount, created_at)
      values ('${LEGACY_PAYMENT}', '${USER_A}', '${LEGACY_CUSTOMER}', 4, '2026-01-06T12:00:00Z');
  `);

  const phase1 = read("supabase/migrations/20261130_phase1_server_operations.sql");
  await db.exec(phase1);
  await db.exec(phase1); // precisa poder rodar de novo sem erro
  const phase2 = read("supabase/migrations/20261201_phase2_sale_discounts_costs.sql");
  await db.exec(phase2);
  await db.exec(phase2);
  const phase3 = read("supabase/migrations/20261202_phase3_credit_promotions.sql");
  await db.exec(phase3);
  await db.exec(phase3);

  await db.exec(`
    grant usage on schema public to authenticated, anon;
    grant all on all tables in schema public to authenticated;
  `);
}, 120000);

describe("test setup", () => {
  it("enforces RLS like Supabase", async () => {
    const productOfA = await createProduct(USER_A, 1);
    const seenByB = await asUser(USER_B, (tx) => tx.query("select id from products where id = $1", [productOfA]));
    const seenByA = await asUser(USER_A, (tx) => tx.query("select id from products where id = $1", [productOfA]));
    expect(seenByB.rows).toHaveLength(0);
    expect(seenByA.rows).toHaveLength(1);
  });

  it("does not expose helper functions to the API schema", async () => {
    const r = await db.query<{ n: string }>(
      "select count(*)::text as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'pdv\\_%' escape '\\'",
    );
    expect(Number(r.rows[0].n)).toBe(5);
  });
});

describe("migration on existing data", () => {
  it("keeps old rows with their own dates so they are not downloaded again", async () => {
    const payment = await db.query<{ updated_at: Date; created_at: Date; cancelled_at: Date | null }>(
      "select updated_at, created_at, cancelled_at from debt_payments where id = $1", [LEGACY_PAYMENT]);
    expect(payment.rows[0].updated_at.toISOString()).toBe(payment.rows[0].created_at.toISOString());
    expect(payment.rows[0].cancelled_at).toBeNull();

    const sale = await db.query<{ status: string; updated_at: Date }>(
      "select status, updated_at from sales where id = $1", [LEGACY_SALE]);
    expect(sale.rows[0].status).toBe("completed");
    expect(sale.rows[0].updated_at.toISOString()).toBe("2026-01-05T12:00:00.000Z");
  });

  it("counts old fiado sales in the debt", async () => {
    expect((await debts(USER_A))[LEGACY_CUSTOMER]).toBe(6);
  });

  it("bumps updated_at when a row changes", async () => {
    await rpc(USER_A, "select pdv_cancel_sale($1, 'teste')", [LEGACY_SALE]);
    const sale = await db.query<{ updated_at: Date }>("select updated_at from sales where id = $1", [LEGACY_SALE]);
    expect(sale.rows[0].updated_at.getTime()).toBeGreaterThan(new Date("2026-06-01").getTime());
    expect((await debts(USER_A))[LEGACY_CUSTOMER]).toBe(-4);
  });
});

describe("pdv_finalize_sale", () => {
  it("records the sale and lowers stock once, even if sent twice", async () => {
    const productId = await createProduct(USER_A, 10);
    const sale = {
      id: uuid(),
      createdAt: "2026-11-29T10:00:00Z",
      total: 30,
      paymentMethod: "dinheiro",
      items: [{ productId, productName: "Arroz", quantity: 3, unitPrice: 10, subtotal: 30 }],
      payments: [{ method: "dinheiro", amount: 30 }],
    };

    expect(await finalize(USER_A, sale)).toEqual({ status: "created" });
    expect(await finalize(USER_A, sale)).toEqual({ status: "exists" });
    expect(await stockOf(productId)).toBe(7);

    const items = await db.query("select * from sale_items where sale_id = $1", [sale.id]);
    const payments = await db.query("select * from sale_payments where sale_id = $1", [sale.id]);
    const moves = await db.query<{ quantity: string; origin: string; type: string; balance_after: string }>(
      "select quantity, origin, type, balance_after from stock_entries where sale_id = $1",
      [sale.id],
    );
    expect(items.rows).toHaveLength(1);
    expect(payments.rows).toHaveLength(1);
    expect(moves.rows).toHaveLength(1);
    expect(Number(moves.rows[0].quantity)).toBe(-3);
    expect(moves.rows[0]).toMatchObject({ origin: "venda", type: "saida" });
    expect(Number(moves.rows[0].balance_after)).toBe(7);
  });

  it("lets stock go negative instead of hiding the shortage", async () => {
    const productId = await createProduct(USER_A, 2);
    await finalize(USER_A, {
      id: uuid(), total: 50, paymentMethod: "pix",
      items: [{ productId, productName: "Feijão", quantity: 5, unitPrice: 10, subtotal: 50 }],
      payments: [{ method: "pix", amount: 50 }],
    });
    expect(await stockOf(productId)).toBe(-3);
  });

  it("does not touch stock for re-sent legacy sales", async () => {
    const productId = await createProduct(USER_A, 10);
    await finalize(USER_A, {
      id: uuid(), total: 10, paymentMethod: "dinheiro",
      items: [{ productId, productName: "Café", quantity: 1, unitPrice: 10, subtotal: 10 }],
      payments: [{ method: "dinheiro", amount: 10 }],
    }, false);
    expect(await stockOf(productId)).toBe(10);
  });

  it("keeps manual debt items without a product", async () => {
    const customerId = await createCustomer(USER_A);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 15, paymentMethod: "fiado", customerId, fiadoAmount: 15,
      items: [{ productId: "manual_debt", productName: "Débito manual", quantity: 1, unitPrice: 15, subtotal: 15 }],
      payments: [{ method: "fiado", amount: 15 }],
    });
    const items = await db.query<{ product_id: string | null }>("select product_id from sale_items where sale_id = $1", [saleId]);
    expect(items.rows[0].product_id).toBeNull();
  });

  it("cannot touch another store's product", async () => {
    const productOfA = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_B, {
      id: saleId, total: 10, paymentMethod: "dinheiro",
      items: [{ productId: productOfA, productName: "X", quantity: 4, unitPrice: 2.5, subtotal: 10 }],
      payments: [{ method: "dinheiro", amount: 10 }],
    });
    expect(await stockOf(productOfA)).toBe(10);
    const items = await db.query<{ product_id: string | null }>("select product_id from sale_items where sale_id = $1", [saleId]);
    expect(items.rows[0].product_id).toBeNull();
  });

  it("waits for the customer to exist", async () => {
    await expect(finalize(USER_A, {
      id: uuid(), total: 10, paymentMethod: "fiado", customerId: uuid(), fiadoAmount: 10,
      items: [], payments: [{ method: "fiado", amount: 10 }],
    })).rejects.toThrow(/customer_not_found/);
  });

  it("is not available without login", async () => {
    await expect(db.transaction(async (tx) => {
      await tx.exec("set local role anon");
      await tx.query("select pdv_finalize_sale('{}'::jsonb)");
    })).rejects.toThrow(/permission denied/);
  });
});

describe("pdv_cancel_sale", () => {
  it("marks the sale cancelled and returns the stock once", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 20, paymentMethod: "dinheiro",
      items: [{ productId, productName: "Óleo", quantity: 2, unitPrice: 10, subtotal: 20 }],
      payments: [{ method: "dinheiro", amount: 20 }],
    });
    expect(await stockOf(productId)).toBe(8);

    const cancel = "select pdv_cancel_sale($1, $2)";
    expect(await rpc(USER_A, cancel, [saleId, "Cliente desistiu"])).toEqual({ status: "cancelled" });
    expect(await rpc(USER_A, cancel, [saleId, "de novo"])).toEqual({ status: "already_cancelled" });
    expect(await stockOf(productId)).toBe(10);

    const sale = await db.query<{ status: string; cancel_reason: string; cancelled_at: string | null }>(
      "select status, cancel_reason, cancelled_at from sales where id = $1", [saleId]);
    expect(sale.rows[0]).toMatchObject({ status: "cancelled", cancel_reason: "Cliente desistiu" });
    expect(sale.rows[0].cancelled_at).not.toBeNull();
  });

  it("returns the items of the latest edit, not the original ones", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 30, paymentMethod: "dinheiro",
      items: [{ productId, productName: "Leite", quantity: 3, unitPrice: 10, subtotal: 30 }],
      payments: [{ method: "dinheiro", amount: 30 }],
    });
    await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: uuid(), saleId, previousTotal: 30, newTotal: 10, difference: -20, reason: "Devolveu 2",
      items: [{ productId, productName: "Leite", quantity: 1, unitPrice: 10, subtotal: 10 }],
      payments: [{ method: "dinheiro", amount: 10 }],
    })]);
    expect(await stockOf(productId)).toBe(9);

    await rpc(USER_A, "select pdv_cancel_sale($1, 'erro')", [saleId]);
    expect(await stockOf(productId)).toBe(10);
  });

  it("cancels the linked debt payment of a receipt", async () => {
    const customerId = await createCustomer(USER_A);
    const fiadoSale = uuid();
    await finalize(USER_A, {
      id: fiadoSale, total: 50, paymentMethod: "fiado", customerId, fiadoAmount: 50,
      items: [], payments: [{ method: "fiado", amount: 50 }],
    });
    const receiptSale = uuid();
    const paymentId = uuid();
    await finalize(USER_A, {
      id: receiptSale, total: 20, paymentMethod: "dinheiro", customerId, isDebtPayment: true,
      items: [], payments: [{ method: "dinheiro", amount: 20 }],
    });
    await asUser(USER_A, (tx) => tx.query(
      "insert into debt_payments (id, user_id, customer_id, amount, payment_method, sale_id) values ($1, $2, $3, 20, 'dinheiro', $4)",
      [paymentId, USER_A, customerId, receiptSale],
    ));
    expect((await debts(USER_A))[customerId]).toBe(30);

    await rpc(USER_A, "select pdv_cancel_sale($1, 'lançado errado')", [receiptSale]);
    expect((await debts(USER_A))[customerId]).toBe(50);
  });

  it("refuses sales of another store", async () => {
    const saleId = uuid();
    await finalize(USER_A, { id: saleId, total: 5, paymentMethod: "pix", items: [], payments: [{ method: "pix", amount: 5 }] });
    await expect(rpc(USER_B, "select pdv_cancel_sale($1, 'x')", [saleId])).rejects.toThrow(/sale_not_found/);
  });
});

describe("pdv_adjust_sale", () => {
  it("applies only the difference to stock and is idempotent", async () => {
    const productA = await createProduct(USER_A, 10);
    const productB = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 40, paymentMethod: "dinheiro",
      items: [
        { productId: productA, productName: "A", quantity: 2, unitPrice: 10, subtotal: 20 },
        { productId: productB, productName: "B", quantity: 2, unitPrice: 10, subtotal: 20 },
      ],
      payments: [{ method: "dinheiro", amount: 40 }],
    });
    const adjustment = JSON.stringify({
      id: uuid(), saleId, previousTotal: 40, newTotal: 50, difference: 10, reason: "Troca",
      items: [{ productId: productA, productName: "A", quantity: 5, unitPrice: 10, subtotal: 50 }],
      payments: [{ method: "dinheiro", amount: 50 }],
    });
    expect(await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [adjustment])).toEqual({ status: "created" });
    expect(await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [adjustment])).toEqual({ status: "exists" });
    expect(await stockOf(productA)).toBe(5);
    expect(await stockOf(productB)).toBe(10);
  });

  it("refuses to edit a cancelled sale", async () => {
    const saleId = uuid();
    await finalize(USER_A, { id: saleId, total: 5, paymentMethod: "pix", items: [], payments: [{ method: "pix", amount: 5 }] });
    await rpc(USER_A, "select pdv_cancel_sale($1, 'x')", [saleId]);
    await expect(rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: uuid(), saleId, previousTotal: 5, newTotal: 6, difference: 1, reason: "x", items: [], payments: [],
    })])).rejects.toThrow(/sale_cancelled/);
  });
});

describe("pdv_stock_movement", () => {
  it("adds, removes and counts stock with a movement for each", async () => {
    const productId = await createProduct(USER_A, 10);
    const move = (m: Record<string, unknown>) => rpc(USER_A, "select pdv_stock_movement($1::jsonb)", [JSON.stringify(m)]);

    const entrada = { id: uuid(), productId, mode: "delta", quantity: 5, origin: "entrada" };
    expect(await move(entrada)).toMatchObject({ status: "applied", delta: 5, balance: 15 });
    expect(await move(entrada)).toMatchObject({ status: "exists", delta: 5 });
    expect(await move({ id: uuid(), productId, mode: "delta", quantity: -2, origin: "saida", reason: "Quebra" }))
      .toMatchObject({ delta: -2, balance: 13 });
    expect(await move({ id: uuid(), productId, mode: "set", quantity: 11, origin: "inventario", reason: "Contagem" }))
      .toMatchObject({ delta: -2, balance: 11 });
    expect(await move({ id: uuid(), productId, mode: "set", quantity: 11, origin: "inventario" }))
      .toMatchObject({ delta: 0, balance: 11 });

    const moves = await db.query<{ type: string; origin: string }>(
      "select type, origin from stock_entries where product_id = $1 order by created_at, quantity desc", [productId]);
    expect(moves.rows.map((m) => m.origin)).toEqual(["entrada", "saida", "inventario", "inventario"]);
    expect(moves.rows.map((m) => m.type)).toEqual(["entrada", "saida", "ajuste", "ajuste"]);
  });

  it("refuses products of another store", async () => {
    const productOfA = await createProduct(USER_A, 1);
    await expect(rpc(USER_B, "select pdv_stock_movement($1::jsonb)", [JSON.stringify({
      id: uuid(), productId: productOfA, mode: "delta", quantity: 100,
    })])).rejects.toThrow(/product_not_found/);
    expect(await stockOf(productOfA)).toBe(1);
  });
});

describe("pdv_customer_debts", () => {
  it("adds fiado sales and subtracts payments, ignoring cancelled ones", async () => {
    const customerId = await createCustomer(USER_A);
    const fiado = (total: number, extra: Record<string, unknown> = {}) => {
      const id = uuid();
      return finalize(USER_A, {
        id, total, paymentMethod: "fiado", customerId, fiadoAmount: total,
        items: [], payments: [{ method: "fiado", amount: total }], ...extra,
      }).then(() => id);
    };

    await fiado(100);
    const cancelled = await fiado(40);
    // venda dividida: 30 em dinheiro + 20 fiado
    await finalize(USER_A, {
      id: uuid(), total: 50, paymentMethod: "dinheiro", customerId, fiadoAmount: 20,
      items: [], payments: [{ method: "dinheiro", amount: 30 }, { method: "fiado", amount: 20 }],
    });
    await rpc(USER_A, "select pdv_cancel_sale($1, 'x')", [cancelled]);
    await asUser(USER_A, (tx) => tx.query(
      "insert into debt_payments (id, user_id, customer_id, amount) values ($1, $2, $3, 25)",
      [uuid(), USER_A, customerId],
    ));

    expect((await debts(USER_A))[customerId]).toBe(95);
    expect((await debts(USER_B))[customerId]).toBeUndefined();
  });

  it("uses the latest edit of a fiado sale", async () => {
    const customerId = await createCustomer(USER_A);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 60, paymentMethod: "fiado", customerId, fiadoAmount: 60,
      items: [], payments: [{ method: "fiado", amount: 60 }],
    });
    await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: uuid(), saleId, previousTotal: 60, newTotal: 45, difference: -15, reason: "Desconto",
      items: [], payments: [{ method: "dinheiro", amount: 15 }, { method: "fiado", amount: 30 }],
    })]);
    expect((await debts(USER_A))[customerId]).toBe(30);
  });

  it("keeps the old rule for legacy edits that stored only the difference", async () => {
    const customerId = await createCustomer(USER_A);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 60, paymentMethod: "fiado", customerId, fiadoAmount: 60,
      items: [], payments: [{ method: "fiado", amount: 60 }],
    });
    // formato antigo: pagamentos do ajuste = só a diferença (-10 pago em dinheiro)
    await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: uuid(), saleId, previousTotal: 60, newTotal: 50, difference: -10, reason: "x",
      items: [], payments: [{ method: "dinheiro", amount: 10 }],
    })]);
    expect((await debts(USER_A))[customerId]).toBe(50);
  });
});

describe("phase 2: discount, surcharge and cost", () => {
  it("stores the sale discount, surcharge and each item's cost", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 47, subtotal: 45, discountAmount: 3, surchargeAmount: 5, paymentMethod: "pix",
      items: [{ productId, productName: "Café", quantity: 5, unitPrice: 10, subtotal: 45, discount: 10, unitCost: 6.5 }],
      payments: [{ method: "pix", amount: 47 }],
    });
    const sale = await db.query<{ subtotal: string; discount_amount: string; surcharge_amount: string }>(
      "select subtotal, discount_amount, surcharge_amount from sales where id = $1", [saleId]);
    expect(sale.rows[0]).toMatchObject({ subtotal: "45.00", discount_amount: "3.00", surcharge_amount: "5.00" });
    const item = await db.query<{ discount: string; unit_cost: string }>(
      "select discount, unit_cost from sale_items where sale_id = $1", [saleId]);
    expect(item.rows[0]).toMatchObject({ discount: "10.00", unit_cost: "6.50" });
    expect(await stockOf(productId)).toBe(5);
  });

  it("keeps old app payloads working (no new fields)", async () => {
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 8, paymentMethod: "dinheiro",
      items: [{ productId: "manual_debt", productName: "X", quantity: 1, unitPrice: 8, subtotal: 8 }],
      payments: [{ method: "dinheiro", amount: 8 }],
    });
    const sale = await db.query<{ subtotal: string | null; discount_amount: string }>(
      "select subtotal, discount_amount from sales where id = $1", [saleId]);
    expect(sale.rows[0]).toMatchObject({ subtotal: null, discount_amount: "0.00" });
    const item = await db.query<{ unit_cost: string | null }>("select unit_cost from sale_items where sale_id = $1", [saleId]);
    expect(item.rows[0].unit_cost).toBeNull();
  });

  it("stores the cost of edited items", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 10, paymentMethod: "dinheiro",
      items: [{ productId, productName: "A", quantity: 1, unitPrice: 10, subtotal: 10, unitCost: 4 }],
      payments: [{ method: "dinheiro", amount: 10 }],
    });
    const adjustmentId = uuid();
    await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: adjustmentId, saleId, previousTotal: 10, newTotal: 20, difference: 10, reason: "x",
      items: [{ productId, productName: "A", quantity: 2, unitPrice: 10, subtotal: 20, unitCost: 4 }],
      payments: [{ method: "dinheiro", amount: 20 }],
    })]);
    const item = await db.query<{ unit_cost: string }>("select unit_cost from adjustment_items where adjustment_id = $1", [adjustmentId]);
    expect(item.rows[0].unit_cost).toBe("4.00");
    expect(await stockOf(productId)).toBe(8);
  });
});

describe("phase 3: credit due day and promotions", () => {
  it("stores the promotion discount of each sale item", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 20, subtotal: 20, paymentMethod: "dinheiro",
      items: [{ productId, productName: "Refri", quantity: 3, unitPrice: 10, subtotal: 20, unitCost: 4, promoDiscount: 10, promoLabel: "Leve 3 pague 2" }],
      payments: [{ method: "dinheiro", amount: 20 }],
    });
    const item = await db.query<{ promo_discount: string; promo_label: string }>(
      "select promo_discount, promo_label from sale_items where sale_id = $1", [saleId]);
    expect(item.rows[0]).toMatchObject({ promo_discount: "10.00", promo_label: "Leve 3 pague 2" });
    expect(await stockOf(productId)).toBe(7);
  });

  it("keeps the promotion when a sale is edited", async () => {
    const productId = await createProduct(USER_A, 10);
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 10, paymentMethod: "dinheiro",
      items: [{ productId, productName: "Refri", quantity: 1, unitPrice: 10, subtotal: 10 }],
      payments: [{ method: "dinheiro", amount: 10 }],
    });
    const adjustmentId = uuid();
    await rpc(USER_A, "select pdv_adjust_sale($1::jsonb)", [JSON.stringify({
      id: adjustmentId, saleId, previousTotal: 10, newTotal: 20, difference: 10, reason: "x",
      items: [{ productId, productName: "Refri", quantity: 3, unitPrice: 10, subtotal: 20, promoDiscount: 10, promoLabel: "Leve 3 pague 2" }],
      payments: [{ method: "dinheiro", amount: 20 }],
    })]);
    const item = await db.query<{ promo_discount: string; promo_label: string }>(
      "select promo_discount, promo_label from adjustment_items where adjustment_id = $1", [adjustmentId]);
    expect(item.rows[0]).toMatchObject({ promo_discount: "10.00", promo_label: "Leve 3 pague 2" });
  });

  it("old payloads store no promotion", async () => {
    const saleId = uuid();
    await finalize(USER_A, {
      id: saleId, total: 8, paymentMethod: "dinheiro",
      items: [{ productId: "manual_debt", productName: "X", quantity: 1, unitPrice: 8, subtotal: 8 }],
      payments: [{ method: "dinheiro", amount: 8 }],
    });
    const item = await db.query<{ promo_discount: string; promo_label: string | null }>(
      "select promo_discount, promo_label from sale_items where sale_id = $1", [saleId]);
    expect(item.rows[0]).toMatchObject({ promo_discount: "0.00", promo_label: null });
  });

  it("stores the product promotion and the customer due day, checking the day", async () => {
    const productId = await createProduct(USER_A, 1);
    const promotion = { type: "buy_pay", buyQuantity: 3, payQuantity: 2, endsOn: "2026-12-31" };
    await asUser(USER_A, (tx) => tx.query("update products set promotion = $1::jsonb where id = $2", [JSON.stringify(promotion), productId]));
    const row = await db.query<{ promotion: Record<string, unknown> }>("select promotion from products where id = $1", [productId]);
    expect(row.rows[0].promotion).toEqual(promotion);

    const customerId = await createCustomer(USER_A);
    await asUser(USER_A, (tx) => tx.query("update customers set due_day = 15 where id = $1", [customerId]));
    const customer = await db.query<{ due_day: number }>("select due_day from customers where id = $1", [customerId]);
    expect(customer.rows[0].due_day).toBe(15);

    await expect(asUser(USER_A, (tx) => tx.query("update customers set due_day = 31 where id = $1", [customerId])))
      .rejects.toThrow(/customers_due_day_check/);
  });
});
