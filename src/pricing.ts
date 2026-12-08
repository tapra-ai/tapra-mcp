import type { TapraPrices } from '@tapra/sdk';

export type ScribeService = 'offline' | 'realtime';

type ScribeTierRates = {
  offlineTndPerUnit?: number;
  realtimeTndPerUnit?: number;
  offlineMicroTndPerUnit?: number;
  realtimeMicroTndPerUnit?: number;
};

type ScribePriceList = TapraPrices & {
  scribeFlashOfflineTndPerUnit?: number;
  scribeFlashRealtimeTndPerUnit?: number;
  scribeFlashOfflineMicroTndPerUnit?: number;
  scribeFlashRealtimeMicroTndPerUnit?: number;
  scribeV2?: {
    flash?: ScribeTierRates;
    full?: ScribeTierRates;
  };
};

function positive(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function microFromTnd(prices: TapraPrices, tnd: number | undefined): number | undefined {
  const value = positive(tnd);
  return value === undefined ? undefined : Math.round(value * (prices.microTndPerTnd || 1_000_000));
}

function firstRate(...rates: (number | undefined)[]): number | undefined {
  return rates.find((rate) => rate !== undefined);
}

/**
 * Exact micro-TND for one charge unit (normally one audio minute) of Scribe.
 * New price lists expose Flash separately; older ones only have services.offline/realtime,
 * which then becomes the fallback for both tiers.
 */
export function scribeRateMicroTnd(prices: TapraPrices, service: ScribeService, flash = true): number {
  const spec = prices.services[service];
  if (!spec) throw new Error(`The price list has no ${service} service.`);
  const list = prices as ScribePriceList;
  const nested = flash ? list.scribeV2?.flash : list.scribeV2?.full;
  const directMicro = service === 'offline' ? list.scribeFlashOfflineMicroTndPerUnit : list.scribeFlashRealtimeMicroTndPerUnit;
  const directTnd = service === 'offline' ? list.scribeFlashOfflineTndPerUnit : list.scribeFlashRealtimeTndPerUnit;
  const nestedMicro = service === 'offline' ? nested?.offlineMicroTndPerUnit : nested?.realtimeMicroTndPerUnit;
  const nestedTnd = service === 'offline' ? nested?.offlineTndPerUnit : nested?.realtimeTndPerUnit;
  const rate = flash
    ? firstRate(positive(directMicro), microFromTnd(prices, directTnd), positive(nestedMicro), microFromTnd(prices, nestedTnd), positive(spec.microTndPerUnit))
    : firstRate(positive(spec.microTndPerUnit), positive(nestedMicro), microFromTnd(prices, nestedTnd));
  if (rate === undefined) throw new Error(`The price list has no usable ${service} Scribe rate.`);
  return rate;
}

/** Exact metered cost for audio milliseconds, with no minimum (audio has none). */
export function scribeCostMicroTnd(prices: TapraPrices, service: ScribeService, quantity: number, flash = true): number {
  const spec = prices.services[service];
  if (!spec) throw new Error(`The price list has no ${service} service.`);
  if (!Number.isFinite(quantity) || quantity < 0) throw new Error('Quantity must be a non-negative number.');
  return Math.ceil((Math.ceil(quantity) * scribeRateMicroTnd(prices, service, flash)) / spec.unitsPerChargeUnit);
}

/** The displayed rate for one charge unit (one minute for Scribe), in TND. */
export function scribeRateTndPerUnit(prices: TapraPrices, service: ScribeService, flash = true): number {
  const spec = prices.services[service];
  if (!spec) throw new Error(`The price list has no ${service} service.`);
  return scribeCostMicroTnd(prices, service, spec.unitsPerChargeUnit, flash) / (prices.microTndPerTnd || 1_000_000);
}

/** Meter v2 counts NFC-normalised, trimmed code points, including effect/emotion tags. */
export function billableCharacters(text: string): number {
  return [...text.normalize('NFC').trim()].length;
}

/** Exact total for the individual speech requests, including each request's minimum. */
export function speechCostMicroTnd(prices: TapraPrices, texts: readonly string[], flash = false): number {
  const speak = prices.services.tts;
  if (!speak) throw new Error('The price list has no tts service.');
  // The explicit Flash field postdates the published SDK's types.
  const list = prices as TapraPrices & { ttsFlashMicroTndPerUnit?: number };
  const rate = flash
    ? list.ttsFlashMicroTndPerUnit ?? Math.round(speak.microTndPerUnit * prices.ttsFlashMultiplier)
    : speak.microTndPerUnit;
  return texts.reduce((total, text) => {
    const characters = billableCharacters(text);
    if (characters === 0) return total;
    return total + Math.max(
      prices.minimumChargeMicroTnd,
      Math.ceil((characters * rate) / speak.unitsPerChargeUnit)
    );
  }, 0);
}
