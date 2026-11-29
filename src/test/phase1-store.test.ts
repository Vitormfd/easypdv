import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  supabase: {},
  isSupabaseEnabled: () => false,
  getCurrentUserId: async () => null,
}));

import {
  cancelSale,
  getAllSales,
  getCustomerDebt,
  getDebtPayments,
  getProducts,
  getSales,
  saveDebtPayment,
  saveProduct,
  saveSale,
  saveSaleAdjustment,
  updateProduct,
  registerStockMovement,
  sendLocalOnlyRecords,
} from "@/lib/store";
import { getPendingEntries, resetOutboxForTests } from "@/lib/outbox";
import { setDebtSnapshot, updateSyncState, getLocalOnly, EMPTY_LOCAL_ONLY } from "@/lib/sync-state";
import { buildProductsView, mergeSaleRecord } from "@/lib/supabase/sync";
import type { Customer, Product, Sale } from "@/types/pdv";

const product = (id: string, stock: number): Product => ({
  id, code: id, name: `Produto ${id}`, price: 10, cost: 5, stock, unit: "un", minStock: 0, createdAt: "2026-01-01T00:00:00Z",
});
const customer = (id: string): Customer => ({ id, name: `Cliente ${id}`, phone: "", status: "active", createdAt: "" });

function seed(products: Product[], customers: Customer[] = []) {
  localStorage.setItem("pdv_products", JSON.stringify(products));
  localStorage.setItem("pdv_customers", JSON.stringify(customers));
}

const opTypes = () => getPendingEntries().map((e) => e.op.type);
const stockOf = (id: string) => getProducts().find((p) => p.id === id)!.stock;

function sell(productId: string, quantity: number, extra: Partial<Sale> = {}) {
  return saveSale({
    items: [{ productId, productName: "X", quantity, unitPrice: 10, subtotal: quantity * 10 }],
    total: quantity * 10,
    payments: [{ method: "dinheiro", amount: quantity * 10 }],
    paymentMethod: "dinheiro",
    ...extra,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetOutboxForTests();
});

describe("sales", () => {
  it("lowers stock (even below zero) and queues the sale", () => {
    seed([product("p1", 2)]);
    const sale = sell("p1", 5);

    expect(stockOf("p1")).toBe(-3);
    const [entry] = getPendingEntries();
    expect(entry.op).toMatchObject({ type: "sale.finalize", applyStock: true });
    expect(entry.stockDeltas).toEqual({ p1: -5 });
    expect((entry.op as { sale: Sale }).sale.id).toBe(sale.id);
  });

  it("cancels instead of deleting, with reason, stock back and a queued cancel", () => {
    seed([product("p1", 10)]);
    const sale = sell("p1", 3);
    expect(cancelSale(sale.id, "  Cliente desistiu ")).toBe(true);
    expect(cancelSale(sale.id, "de novo")).toBe(false);

    expect(stockOf("p1")).toBe(10);
    expect(getSales()).toHaveLength(0);
    const [stored] = getAllSales();
    expect(stored).toMatchObject({ status: "cancelled", cancelReason: "Cliente desistiu" });
    expect(stored.cancelledAt).toBeTruthy();

    const cancel = getPendingEntries().find((e) => e.op.type === "sale.cancel")!;
    expect(cancel.op).toMatchObject({ saleId: sale.id, reason: "Cliente desistiu" });
    expect(cancel.stockDeltas).toEqual({ p1: 3 });
  });

  it("changes stock only by the difference when a sale is edited", () => {
    seed([product("p1", 10), product("p2", 10)]);
    const sale = sell("p1", 2);
    saveSaleAdjustment({
      saleId: sale.id,
      items: [{ productId: "p2", productName: "Y", quantity: 1, unitPrice: 10, subtotal: 10 }],
      previousTotal: 20, newTotal: 10, difference: -10, reason: "Troca",
      payments: [{ method: "dinheiro", amount: 10 }],
    });
    expect(stockOf("p1")).toBe(10);
    expect(stockOf("p2")).toBe(9);
    expect(getPendingEntries().at(-1)!.stockDeltas).toEqual({ p1: 2, p2: -1 });
  });
});

describe("customer debt", () => {
  it("adds what was not sent yet to the server value", () => {
    seed([], [customer("c1")]);
    setDebtSnapshot({ fetchedFrom: Date.now() - 1000, debts: { c1: 50 } });
    expect(getCustomerDebt("c1")).toBe(50);

    const sale = saveSale({
      items: [], total: 20, payments: [{ method: "fiado", amount: 20 }], paymentMethod: "fiado",
      customerId: "c1", fiadoAmount: 20,
    });
    expect(getCustomerDebt("c1")).toBe(70);

    cancelSale(sale.id, "erro");
    expect(getCustomerDebt("c1")).toBe(50);
  });

  it("links a debt payment to its receipt and restores the debt when cancelled", () => {
    seed([], [customer("c1")]);
    setDebtSnapshot({ fetchedFrom: Date.now() - 1000, debts: { c1: 80 } });

    const payment = saveDebtPayment({ customerId: "c1", amount: 30, paymentMethod: "pix" });
    expect(getCustomerDebt("c1")).toBe(50);
    const receipt = getAllSales().find((s) => s.isDebtPayment)!;
    expect(payment.saleId).toBe(receipt.id);
    expect(opTypes()).toEqual(["debt_payment.create", "sale.finalize"]);

    cancelSale(receipt.id, "lançado errado");
    expect(getDebtPayments()).toHaveLength(0);
    expect(getCustomerDebt("c1")).toBe(80);
    const cancel = getPendingEntries().find((e) => e.op.type === "sale.cancel")!;
    expect(cancel.op).toMatchObject({ debtPaymentId: payment.id });
  });

  it("falls back to local data while there is no server value", () => {
    seed([], [customer("c1")]);
    saveSale({
      items: [], total: 15, payments: [{ method: "fiado", amount: 15 }], paymentMethod: "fiado",
      customerId: "c1", fiadoAmount: 15,
    });
    expect(getCustomerDebt("c1")).toBe(15);
  });
});

describe("products", () => {
  it("sends a new product with zero stock plus an initial-stock movement", () => {
    seed([]);
    const created = saveProduct({ code: "1", name: "Novo", price: 5, cost: 2, stock: 7, unit: "un", minStock: 0 });
    expect(stockOf(created.id)).toBe(7);
    const [create, movement] = getPendingEntries();
    expect(create.op).toMatchObject({ type: "product.create", initialStock: 0 });
    expect(movement.op).toMatchObject({ type: "stock.movement", movement: { mode: "delta", quantity: 7, origin: "inicial" } });
  });

  it("turns a stock edit into an inventory and never sends stock in the product update", () => {
    seed([product("p1", 10)]);
    updateProduct("p1", { name: "Renomeado", stock: 4 });
    expect(stockOf("p1")).toBe(4);
    const [update, movement] = getPendingEntries();
    expect(update.op).toMatchObject({ type: "product.update", updates: { name: "Renomeado" } });
    expect((update.op as { updates: object }).updates).not.toHaveProperty("stock");
    expect(movement.op).toMatchObject({ type: "stock.movement", movement: { mode: "set", quantity: 4 } });
    expect(movement.stockSet).toEqual({ productId: "p1", value: 4 });
  });

  it("records exits and counts with a reason", () => {
    seed([product("p1", 10)]);
    registerStockMovement({ productId: "p1", kind: "saida", quantity: 3, reason: "Quebra" });
    expect(stockOf("p1")).toBe(7);
    registerStockMovement({ productId: "p1", kind: "inventario", quantity: 9, reason: "Contagem" });
    expect(stockOf("p1")).toBe(9);
    expect(getPendingEntries().map((e) => (e.op as { movement: { origin: string } }).movement.origin)).toEqual(["saida", "inventario"]);
  });
});

describe("records that only exist on this computer", () => {
  it("sends an old customer before a new sale that uses it", () => {
    seed([], [customer("old")]);
    updateSyncState({ localOnly: { ...EMPTY_LOCAL_ONLY, customers: ["old"] } });

    saveSale({
      items: [], total: 10, payments: [{ method: "fiado", amount: 10 }], paymentMethod: "fiado",
      customerId: "old", fiadoAmount: 10,
    });

    expect(opTypes()).toEqual(["customer.create", "sale.finalize"]);
    expect(getLocalOnly().customers).toEqual([]);
  });

  it("re-sends old sales without touching server stock", () => {
    seed([product("p1", 5)], [customer("c1")]);
    const old: Sale = {
      id: "legacy", items: [{ productId: "p1", productName: "X", quantity: 1, unitPrice: 10, subtotal: 10 }],
      total: 10, payments: [{ method: "fiado", amount: 10 }], paymentMethod: "fiado", customerId: "c1",
      fiadoAmount: 10, createdAt: "2026-10-01T10:00:00Z",
    };
    localStorage.setItem("pdv_sales", JSON.stringify([old]));
    updateSyncState({ localOnly: { ...EMPTY_LOCAL_ONLY, sales: ["legacy"], customers: ["c1"] } });
    setDebtSnapshot({ fetchedFrom: Date.now() - 1000, debts: {} });
    expect(getCustomerDebt("c1")).toBe(10); // conta como "só local"

    sendLocalOnlyRecords();

    expect(opTypes()).toEqual(["customer.create", "sale.finalize"]);
    expect(getPendingEntries()[1].op).toMatchObject({ applyStock: false });
    expect(getCustomerDebt("c1")).toBe(10); // agora conta pela fila, sem dobrar
    expect(stockOf("p1")).toBe(5);
  });
});

describe("sync merge", () => {
  it("builds the product list from the server plus what is still queued", () => {
    seed([product("p1", 10), product("local-only", 3), product("new", 0)]);
    const created = saveProduct({ code: "N", name: "Novo", price: 1, cost: 0, stock: 4, unit: "un", minStock: 0 });
    sell("p1", 2);

    const view = buildProductsView(
      [{ ...product("p1", 10), name: "Nome no servidor" }],
      getProducts(),
      getPendingEntries(),
    );
    const byId = new Map(view.map((p) => [p.id, p]));
    expect(byId.get("p1")).toMatchObject({ name: "Nome no servidor", stock: 8 });
    expect(byId.get(created.id)!.stock).toBe(4);
    expect(byId.get("local-only")!.stock).toBe(3);
  });

  it("never un-cancels a sale", () => {
    const base = { id: "s", items: [], total: 5, payments: [], paymentMethod: "pix" as const, createdAt: "" };
    const merged = mergeSaleRecord(
      { ...base, status: "cancelled", cancelReason: "x", cancelledAt: "t" },
      { ...base, status: "completed" },
    );
    expect(merged).toMatchObject({ status: "cancelled", cancelReason: "x" });
  });
});
