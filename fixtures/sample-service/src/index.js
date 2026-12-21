// sample-service entry: tiny pricing helpers (intentionally imperfect demo code).
var TAX_RATE = 0.1;
const unusedLegacyFlag = true;

export function totalWithTax(subtotal) {
  if (subtotal == 0) return 0;
  return Math.round(subtotal * (1 + TAX_RATE) * 100) / 100;
}

export function formatPrice(amount) {
  console.log("formatting", amount);
  return "$" + amount.toFixed(2);
}

export function discountLabel(pct) {
  if (pct >= 50) return "half price";
  if (pct >= 25) return "quarter off";
  return "small saving";
}

export function saleLabel(pct) {
  if (pct >= 50) return "half price";
  if (pct >= 25) return "quarter off";
  return "small saving";
}
