export interface Invoice { id: number; amount: number; }
export function createInvoice(amount: number): Invoice {
  return finalize({ id: 1, amount });
}
function finalize(inv: Invoice): Invoice {
  return { ...inv, amount: Math.round(inv.amount) };
}
