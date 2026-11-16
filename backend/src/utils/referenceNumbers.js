function buildReferenceNo(prefix, date = new Date(), rng = Math.random) {
  const timestampTail = date.getTime().toString().slice(-4);
  const random = Math.floor(100 + rng() * 900);
  return `${prefix}-${date.getFullYear()}-${timestampTail}${random}`;
}

async function generateUniqueReference({ prefix, exists, maxAttempts = 5, now, rng = Math.random }) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const candidate = buildReferenceNo(prefix, now ? now() : new Date(), rng);
    if (!(await exists(candidate))) {
      return candidate;
    }
  }

  throw new Error(`Unable to generate a unique ${prefix} reference after ${maxAttempts} attempts`);
}

module.exports = { buildReferenceNo, generateUniqueReference };
