/** Whether a complete JSON error body refuses the account's billing.
 * @param {Uint8Array|null} body */
export function isBillingError(body, status = 0) {
  if (!body) return false;
  try {
    const data = JSON.parse(Buffer.from(body).toString('utf8'));
    const error = data?.error;
    if (status === 402 && error?.code === 402 && typeof error.message === 'string'
        && /insufficient credits|requires more credits|out of credits/i.test(error.message)) return true;
    return data?.type === 'error' && (error?.type === 'billing_error'
      || (error?.type === 'invalid_request_error' && typeof error.message === 'string'
        && error.message.startsWith('Your credit balance is too low to access the Anthropic API.')));
  } catch { return false; }
}
