/** ISO 4217 codes by the number of decimal places of their minor unit. `Intl` is no substitute: its
 * list and its decimal places differ between runtimes (Node reports 0 for HUF, ISO 4217 says 2).
 * Keep a withdrawn code here, otherwise a stored snapshot that uses it can no longer be read. */
const codes = {
  0: "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF",
  2:
    "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF " +
    "CHF CNY COP CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD " +
    "HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK " +
    "MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD " +
    "RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS " +
    "UAH USD UYU UZS VED VES WST XCD XCG YER ZAR ZMW ZWG",
  3: "BHD IQD JOD KWD LYD OMR TND",
};
const decimalPlaces = new Map(
  Object.entries(codes).flatMap(([digits, list]) =>
    list.split(" ").map((code) => [code, Number(digits)] as const),
  ),
);

export const isCurrency = (code: string) => decimalPlaces.has(code);

export function formatPrice(
  { amountMinor, currency }: { amountMinor: number; currency: string },
  locale: string,
) {
  const digits = decimalPlaces.get(currency) ?? 2;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amountMinor / 10 ** digits);
}
