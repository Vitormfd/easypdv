import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  supabase: {},
  isSupabaseEnabled: () => false,
  getCurrentUserId: async () => null,
  isServerUnreachable: () => false,
}));

// Sem IndexedDB no teste, a conta dona dos dados é fixada aqui (a fila só envia
// quando a conta logada é a dona dos dados).
vi.mock("@/lib/persist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/persist")>()),
  getStorageOwner: () => "user-1",
}));

import { isLegacyId, isUuid, planLegacyRecords, remapDeep, type CandidateIds } from "@/lib/legacy-ids";
import {
  getLocalOnlyUploadPreview,
  getProducts,
  getCustomers,
  getAllSales,
  saveSale,
  sendLocalOnlyRecords,
  uploadLocalOnlyRecords,
  findMergedProducts,
  recoverMergedProducts,
} from "@/lib/store";
import { configureOutbox, enqueue, getDoneEntries, getPendingEntries, resetOutboxForTests, type OutboxOp } from "@/lib/outbox";
import { EMPTY_LOCAL_ONLY, getLocalOnly, updateSyncState } from "@/lib/sync-state";
import type { Customer, Product, Sale } from "@/types/pdv";

const OLD_P = "mnw6aoehiiukk3";
const OLD_P2 = "mnw6aoei7d2kq1";
const OLD_C = "mnw6b0f3x9z2ab";
const OLD_S = "mnw6c1aa2bb3cc";
const SRV_P = "11111111-1111-4111-8111-111111111111";
const SRV_C = "22222222-2222-4222-8222-222222222222";
const SRV_S = "33333333-3333-4333-8333-333333333333";
const NEW_S = "44444444-4444-4444-8444-444444444444";

const product = (id: string, code: string, extra: Partial<Product> = {}): Product => ({
  id, code, name: `Produto ${code}`, price: 5, cost: 3, stock: 10, unit: "un", minStock: 0, createdAt: "2026-01-01T00:00:00Z", ...extra,
});
const customer = (id: string, name: string, extra: Partial<Customer> = {}): Customer => ({
  id, name, phone: "", status: "active", createdAt: "2026-01-01T00:00:00Z", ...extra,
});
const sale = (id: string, total: number, createdAt: string, extra: Partial<Sale> = {}): Sale => ({
  id, total, createdAt, paymentMethod: "dinheiro",
  items: [{ productId: OLD_P, productName: "Suco", quantity: 1, unitPrice: total, subtotal: total }],
  payments: [{ method: "dinheiro", amount: total }], ...extra,
});
const candidates = (partial: Partial<CandidateIds>): CandidateIds => ({ ...EMPTY_LOCAL_ONLY, ...partial });
const gen = () => "999001";

describe("old record codes", () => {
  it("recognizes only the codes the old versions generated", () => {
    expect(isLegacyId(OLD_P)).toBe(true);
    expect(isLegacyId("mnw6aoeh-k3j2l1x9q0")).toBe(true);
    expect(isLegacyId(SRV_P)).toBe(false);
    expect(isLegacyId("manual_debt")).toBe(false);
    expect(isLegacyId("p1")).toBe(false);
  });

  it("replaces whole values and object keys, never pieces of text", () => {
    const map = new Map([[OLD_P, SRV_P]]);
    const { value, changed } = remapDeep({ items: [{ productId: OLD_P, name: `x ${OLD_P}` }], deltas: { [OLD_P]: -1 } }, map);
    expect(changed).toBe(true);
    expect(value).toEqual({ items: [{ productId: SRV_P, name: `x ${OLD_P}` }], deltas: { [SRV_P]: -1 } });
  });
});

describe("plan for records that only exist on this computer", () => {
  it("joins a product with the server one of the same code and gives new codes to the others", () => {
    const plan = planLegacyRecords({
      products: [product(SRV_P, "100"), product(OLD_P, "100"), product(OLD_P2, "")],
      customers: [], sales: [], debtPayments: [], adjustments: [],
      candidates: candidates({ products: [OLD_P, OLD_P2] }),
    }, gen);
    expect(plan.idMap.get(OLD_P)).toBe(SRV_P);
    expect(plan.drop.products).toEqual([OLD_P]);
    const renamed = plan.idMap.get(OLD_P2)!;
    expect(isUuid(renamed)).toBe(true);
    expect(plan.send.products).toEqual([renamed]);
    expect(plan.newProductCodes.get(OLD_P2)).toBe("999001");
  });

  it("keeps a product that only shares the code with another one, giving it a new code", () => {
    const plan = planLegacyRecords({
      products: [
        product(SRV_P, "100", { name: "Arroz 5kg" }),
        product(OLD_P, "100", { name: "Suco Maratá Morango" }),
        product(OLD_P2, "100", { name: "  arroz  5KG " }),
      ],
      customers: [], sales: [], debtPayments: [], adjustments: [],
      candidates: candidates({ products: [OLD_P, OLD_P2] }),
    }, gen);
    expect(plan.drop.products).toEqual([OLD_P2]);
    expect(plan.idMap.get(OLD_P2)).toBe(SRV_P);
    expect(plan.send.products).toEqual([plan.idMap.get(OLD_P)]);
    expect(plan.newProductCodes.get(OLD_P)).toBe("999001");
  });

  it("joins customers by CPF, or old ones by name and phone, but never new ones by name only", () => {
    const NEW_C = "55555555-5555-4555-8555-555555555555";
    const plan = planLegacyRecords({
      products: [],
      customers: [
        customer(SRV_C, "Maria Silva", { phone: "(11) 99999-0000" }),
        customer(OLD_C, "maria silva", { phone: "11999990000" }),
        customer(NEW_C, "Maria Silva"),
      ],
      sales: [], debtPayments: [], adjustments: [],
      candidates: candidates({ customers: [OLD_C, NEW_C] }),
    }, gen);
    expect(plan.idMap.get(OLD_C)).toBe(SRV_C);
    expect(plan.drop.customers).toEqual([OLD_C]);
    expect(plan.send.customers).toEqual([NEW_C]);
  });

  it("drops an old sale only when the server has the same sale (time, value, customer)", () => {
    const plan = planLegacyRecords({
      products: [], customers: [],
      sales: [
        sale(SRV_S, 12.5, "2026-03-10T10:00:30Z"),
        sale(OLD_S, 12.5, "2026-03-10T10:00:00Z"),
        sale("mnw6c1aa2bb3cd", 12.5, "2026-03-10T15:00:00Z"),
        sale(NEW_S, 12.5, "2026-03-10T10:00:10Z"),
      ],
      debtPayments: [], adjustments: [],
      candidates: candidates({ sales: [OLD_S, "mnw6c1aa2bb3cd", NEW_S] }),
    }, gen);
    expect(plan.drop.sales).toEqual([OLD_S]);
    expect(plan.send.sales).toHaveLength(2);
    expect(plan.send.sales).toContain(NEW_S);
  });
});

describe("sending old records from the store", () => {
  beforeEach(() => {
    localStorage.clear();
    resetOutboxForTests();
  });

  function seedOldData() {
    localStorage.setItem("pdv_products", JSON.stringify([product(SRV_P, "100"), product(OLD_P, "200", { name: "Suco" }), product(OLD_P2, "100")]));
    localStorage.setItem("pdv_customers", JSON.stringify([customer(OLD_C, "Ana")]));
    localStorage.setItem("pdv_sales", JSON.stringify([
      sale(NEW_S, 3, "2026-11-29T10:00:00Z", {
        customerId: OLD_C, payments: [{ method: "fiado", amount: 3 }], paymentMethod: "fiado", fiadoAmount: 3,
        items: [{ productId: OLD_P, productName: "Suco", quantity: 1, unitPrice: 3, subtotal: 3 }],
      }),
    ]));
    updateSyncState({ localOnly: { ...EMPTY_LOCAL_ONLY, products: [OLD_P, OLD_P2], customers: [OLD_C], sales: [NEW_S] } });
  }

  const allStored = () => Object.keys(localStorage).map((k) => localStorage.getItem(k)).join("\n");

  it("shows what will happen before changing anything", () => {
    seedOldData();
    const before = allStored();
    const preview = getLocalOnlyUploadPreview();
    expect(preview.send).toMatchObject({ products: 1, customers: 1, sales: 1, salesTotal: 3 });
    expect(preview.duplicates).toMatchObject({ products: 1, customers: 0, sales: 0 });
    expect(allStored()).toBe(before);
  });

  it("sends records with new codes, updates every reference and leaves no old code behind", () => {
    seedOldData();
    sendLocalOnlyRecords();
    const ops = getPendingEntries().map((e) => e.op);
    const productOp = ops.find((op) => op.type === "product.create") as Extract<OutboxOp, { type: "product.create" }>;
    const customerOp = ops.find((op) => op.type === "customer.create") as Extract<OutboxOp, { type: "customer.create" }>;
    const saleOp = ops.find((op) => op.type === "sale.finalize") as Extract<OutboxOp, { type: "sale.finalize" }>;
    expect(ops.map((op) => op.type)).toEqual(["product.create", "customer.create", "sale.finalize"]);
    expect(isUuid(productOp.product.id)).toBe(true);
    expect(productOp.product.name).toBe("Suco");
    expect(saleOp.sale.items[0].productId).toBe(productOp.product.id);
    expect(saleOp.sale.customerId).toBe(customerOp.customer.id);

    // A cópia do produto de código 100 foi unificada com o do servidor.
    expect(getProducts().map((p) => p.id).sort()).toEqual([SRV_P, productOp.product.id].sort());
    expect(getCustomers()[0].id).toBe(customerOp.customer.id);
    expect(getAllSales()[0].customerId).toBe(customerOp.customer.id);
    expect(getLocalOnly()).toEqual(EMPTY_LOCAL_ONLY);
    expect(allStored()).not.toMatch(/mnw6/);
  });

  it("fixes an old product stuck in the queue when it is sold again", () => {
    localStorage.setItem("pdv_products", JSON.stringify([product(OLD_P, "200", { name: "Suco" })]));
    enqueue({ type: "product.create", product: product(OLD_P, "200", { name: "Suco" }), initialStock: 10 });

    const created = saveSale({
      items: [{ productId: OLD_P, productName: "Suco", quantity: 1, unitPrice: 5, subtotal: 5 }],
      total: 5, payments: [{ method: "dinheiro", amount: 5 }], paymentMethod: "dinheiro",
    });
    const ops = getPendingEntries().map((e) => e.op);
    expect(ops.map((op) => op.type)).toEqual(["product.create", "sale.finalize"]);
    const newId = (ops[0] as Extract<OutboxOp, { type: "product.create" }>).product.id;
    expect(isUuid(newId)).toBe(true);
    expect(created.items[0].productId).toBe(newId);
    expect(getProducts()[0]).toMatchObject({ id: newId, stock: 9 });
    expect(allStored()).not.toMatch(/mnw6/);
  });

  it("uploads in batches and reports progress", async () => {
    const execute = vi.fn(async () => ({ status: "created" }));
    configureOutbox({ execute, getUserId: async () => "user-1" });
    seedOldData();

    const progress: number[] = [];
    const result = await uploadLocalOnlyRecords((sent) => progress.push(sent));
    expect(result).toEqual({ ok: true, sent: 3, total: 3 });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(progress.at(-1)).toBe(3);
    expect(getPendingEntries()).toHaveLength(0);
    expect(getDoneEntries()).toHaveLength(3);
  });

  it("stops and keeps the rest when the server refuses something", async () => {
    const execute = vi.fn(async (op: OutboxOp) => {
      if (op.type === "customer.create") throw Object.assign(new Error("duplicate key"), { code: "23505" });
      return { status: "created" };
    });
    configureOutbox({ execute, getUserId: async () => "user-1" });
    seedOldData();

    const result = await uploadLocalOnlyRecords();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/duplicado/);
    // A venda depende do cliente: espera na fila, nada se perde.
    expect(getPendingEntries().map((e) => e.op.type)).toEqual(["customer.create", "sale.finalize"]);
  });
});

describe("products merged by mistake", () => {
  beforeEach(() => {
    localStorage.clear();
    resetOutboxForTests();
  });

  const item = (productId: string, productName: string, quantity = 1, unitPrice = 5) =>
    ({ productId, productName, quantity, unitPrice, subtotal: quantity * unitPrice });

  function seed() {
    localStorage.setItem("pdv_products", JSON.stringify([
      product(SRV_P, "1", { name: "Farinha amarela" }),
      product(SRV_C, "2", { name: "Linguiça de frango" }),
    ]));
    localStorage.setItem("pdv_sales", JSON.stringify([
      sale("s1", 1.2, "2026-11-20T10:00:00Z", { items: [item(SRV_P, "Pão Francês", 2, 0.6), item(SRV_P, "Farinha amarela")] }),
      sale("s2", 0.7, "2026-11-24T10:00:00Z", { items: [item(SRV_P, "Pao frances", 1, 0.7)] }),
      sale("s3", 14, "2026-11-25T10:00:00Z", { items: [item(SRV_P, "Carne do sol", 0.3, 47)] }),
      sale("s4", 28, "2026-11-25T11:00:00Z", { items: [item(SRV_C, "Linguiça de fogo", 1, 28)] }),
    ]));
  }

  it("finds names sold that point to a product with another name", () => {
    seed();
    const found = findMergedProducts();
    expect(found.map((c) => c.name)).toEqual(["Pao frances", "Carne do sol", "Linguiça de fogo"]);
    expect(found[0]).toMatchObject({ sales: 2, price: 0.7, mergedIntoName: "Farinha amarela", similar: false, unit: "un" });
    expect(found[1].unit).toBe("kg");
    expect(found[2].similar).toBe(true);
  });

  it("re-creates the chosen products and points the sales back to them", () => {
    seed();
    const keys = findMergedProducts().filter((c) => !c.similar).map((c) => c.key);
    expect(recoverMergedProducts(keys)).toBe(2);

    const pao = getProducts().find((p) => p.name === "Pao frances")!;
    expect(isUuid(pao.id)).toBe(true);
    expect(pao).toMatchObject({ price: 0.7, stock: 0, unit: "un" });
    expect(pao.code).not.toBe("1");
    const sales = getAllSales();
    const s1 = sales.find((s) => s.id === "s1")!;
    expect(s1.items.map((i) => i.productId)).toEqual([pao.id, SRV_P]);
    expect(sales.find((s) => s.id === "s4")!.items[0].productId).toBe(SRV_C);
    expect(getPendingEntries().filter((e) => e.op.type === "product.create")).toHaveLength(2);
    expect(findMergedProducts().map((c) => c.name)).toEqual(["Linguiça de fogo"]);
  });
});
