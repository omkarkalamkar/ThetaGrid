// Which index expires first. On expiry day that's the index expiring today.
// Uses the live expiry dates from the server (holiday-shifted); before data arrives,
// falls back to the usual weekdays: NIFTY on Tuesday, SENSEX on Thursday.
export function expiryIndex(marketData) {
  const n = marketData?.nifty?.expiry
  const s = marketData?.sensex?.expiry
  if (n && s) return s < n ? 'SENSEX' : 'NIFTY'
  const day = new Date(Date.now() + 5.5 * 3600e3).getUTCDay() // IST weekday
  return day === 3 || day === 4 ? 'SENSEX' : 'NIFTY'
}
