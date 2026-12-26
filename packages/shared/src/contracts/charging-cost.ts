import { z } from 'zod';
import { idSchema, nonnegativeSchema, positiveSchema, timestampSchema } from './common.js';

/**
 * Charging tariff table and route charging-cost estimate (charging-tariffs/1.0.0, 2026-12-26).
 *
 * Since April 2026 Turkish operators publish one ad hoc energy price per kWh for AC and one for DC. The table records
 * those published prices per operator, with the page they were read from and when. A price that could not be read on
 * the operator's own page stays null with status `unverified`; it is never filled from news or third-party lists.
 * The cost estimate is a separate annotation beside the plan: it never changes the route, charging stops or durations.
 */
const priceRangeSchema = z.object({ minPerKwh: positiveSchema, maxPerKwh: positiveSchema }).strict()
  .refine((p) => p.minPerKwh <= p.maxPerKwh, 'Tariff minimum exceeds maximum');
const matchEvidenceSchema = z.object({ value: z.string().min(1).max(200), evidence: z.string().min(1).max(500) }).strict();
export const operatorTariffSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/), name: z.string().min(1).max(100),
  match: z.object({
    epdkLicenseNumbers: z.array(matchEvidenceSchema),
    ocmOperatorIds: z.array(matchEvidenceSchema),
  }).strict(),
  price: z.object({
    status: z.enum(['published', 'unverified']),
    ac: priceRangeSchema.nullable(), dc: priceRangeSchema.nullable(),
    vatIncluded: z.boolean().nullable(),
    validFrom: z.iso.date().nullable(),
    source: z.object({
      url: z.string().url(), readAt: timestampSchema.nullable(),
      readVia: z.enum(['live', 'cached_copy', 'manual', 'not_read']),
    }).strict(),
    notes: z.array(z.string().min(1).max(500)),
  }).strict().superRefine((p, ctx) => {
    if (p.status === 'published' && (!p.ac && !p.dc || !p.source.readAt || p.source.readVia === 'not_read'))
      ctx.addIssue({ code: 'custom', message: 'A published price needs at least one rate and a dated read of its source' });
    if (p.status === 'unverified' && (p.ac || p.dc))
      ctx.addIssue({ code: 'custom', message: 'An unverified price must not carry rates' });
  }),
}).strict();
export const chargingTariffTableSchema = z.object({
  schemaVersion: z.literal('charging-tariffs/1.0.0'),
  version: idSchema, countryCode: z.string().regex(/^[A-Z]{2}$/), currency: z.string().regex(/^[A-Z]{3}$/),
  collectedAt: timestampSchema, collectionMethod: z.string().min(1), scope: z.string().min(1),
  operators: z.array(operatorTariffSchema).min(1).max(500),
}).strict().superRefine((t, ctx) => {
  if (new Set(t.operators.map((o) => o.id)).size !== t.operators.length)
    ctx.addIssue({ code: 'custom', message: 'Duplicate operator id' });
  const keys = t.operators.flatMap((o) => [...o.match.epdkLicenseNumbers.map((m) => 'epdk:' + m.value), ...o.match.ocmOperatorIds.map((m) => 'ocm:' + m.value)]);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'One operator key is mapped to two operators' });
});

const moneyRangeSchema = z.object({ min: nonnegativeSchema, max: nonnegativeSchema }).strict()
  .refine((m) => m.min <= m.max, 'Cost minimum exceeds maximum');
export const stopChargingCostSchema = z.object({
  stopId: idSchema, stationId: idSchema,
  status: z.enum(['estimated', 'operator_unknown', 'price_unverified', 'power_type_unknown']),
  operator: z.object({ id: idSchema, name: z.string().min(1), matchedBy: z.enum(['epdk_license', 'ocm_operator']) }).strict().nullable(),
  powerType: z.enum(['ac', 'dc', 'unknown']),
  billedEnergyKwh: positiveSchema,
  pricePerKwh: z.object({ min: positiveSchema, max: positiveSchema }).strict().nullable(),
  cost: moneyRangeSchema.nullable(),
  vatIncluded: z.boolean().nullable(),
  priceSource: z.object({ url: z.string().url(), readAt: timestampSchema.nullable(), validFrom: z.iso.date().nullable() }).strict().nullable(),
}).strict().superRefine((s, ctx) => {
  if ((s.status === 'estimated') !== (s.cost !== null && s.pricePerKwh !== null))
    ctx.addIssue({ code: 'custom', message: 'Only an estimated stop carries a price and cost' });
});
export const chargingCostEstimateSchema = z.object({
  schemaVersion: z.literal('charging-cost/1.0.0'),
  basis: z.literal('published_ad_hoc_energy_price'),
  currency: z.string().regex(/^[A-Z]{3}$/),
  tariffTableVersion: idSchema, tariffCollectedAt: timestampSchema, evaluatedAt: timestampSchema,
  stops: z.array(stopChargingCostSchema),
  /** Total for the whole plan; null unless every stop is estimated. Unknown prices are never counted as zero. */
  total: moneyRangeSchema.nullable(),
  /** Sum of the estimated stops only, labelled partial when some stop is not estimated. */
  estimatedStopsSubtotal: moneyRangeSchema.nullable(),
  estimatedStopCount: z.number().int().nonnegative(),
  excluded: z.array(z.enum(['occupancy_fees', 'campaigns_and_memberships', 'time_of_day_discounts', 'energy_already_in_battery'])),
}).strict().superRefine((c, ctx) => {
  const estimated = c.stops.filter((s) => s.status === 'estimated');
  if (estimated.length !== c.estimatedStopCount) ctx.addIssue({ code: 'custom', message: 'Estimated stop count mismatch' });
  if ((c.total !== null) !== (estimated.length === c.stops.length))
    ctx.addIssue({ code: 'custom', path: ['total'], message: 'A total requires every stop to be estimated' });
  if ((c.estimatedStopsSubtotal !== null) !== (estimated.length > 0))
    ctx.addIssue({ code: 'custom', path: ['estimatedStopsSubtotal'], message: 'Subtotal exists only when some stop is estimated' });
});

export type OperatorTariff = z.infer<typeof operatorTariffSchema>;
export type ChargingTariffTable = z.infer<typeof chargingTariffTableSchema>;
export type StopChargingCost = z.infer<typeof stopChargingCostSchema>;
export type ChargingCostEstimate = z.infer<typeof chargingCostEstimateSchema>;
