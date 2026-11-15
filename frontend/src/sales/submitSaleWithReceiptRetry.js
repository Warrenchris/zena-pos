export const MAX_RECEIPT_RETRIES = 5;

/**
 * Submits a sale payload to the backend with bounded retry on 409 receipt collisions.
 * On each 409 collision up to maxRetries, bumps the local receipt counter and updates
 * currentSale.receiptNumber before re-submitting. If the retry budget is exhausted,
 * clears currentSale.receiptNumber to null and re-throws the error.
 */
export async function submitSaleWithReceiptRetry({
  api,
  saleData,
  idempotencyKey,
  receiptNumber,
  currentSale,
  bumpAndGetNextReceiptNumber,
  maxRetries = MAX_RECEIPT_RETRIES,
  endpoint = '/api/sales'
}) {
  let attempt = 0;
  let attemptData = saleData;
  let attemptReceiptNumber = receiptNumber;
  while (true) {
    try {
      const response = await api.post(endpoint, attemptData, {
        headers: { 'Idempotency-Key': idempotencyKey }
      });
      if (currentSale) {
        currentSale.receiptNumber = attemptReceiptNumber;
      }
      return { response, finalReceiptNumber: attemptReceiptNumber };
    } catch (postErr) {
      const isCollision = postErr.response?.status === 409 &&
        (postErr.response?.data?.code === 'RECEIPT_NUMBER_ALREADY_EXISTS' ||
         String(postErr.response?.data?.error || postErr.response?.data?.message || '').toLowerCase().includes('receipt number'));
      if (isCollision && attempt < maxRetries) {
        attempt++;
        const bumped = await bumpAndGetNextReceiptNumber();
        if (currentSale) {
          currentSale.receiptNumber = bumped;
        }
        attemptReceiptNumber = bumped;
        attemptData = { ...saleData, receiptNumber: bumped };
      } else if (isCollision) {
        if (currentSale) {
          currentSale.receiptNumber = null;
        }
        throw postErr;
      } else {
        throw postErr;
      }
    }
  }
}
