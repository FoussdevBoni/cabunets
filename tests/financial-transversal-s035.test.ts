import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/services/metier/financialReconciliationEngine';
import { commercialValues, settlementValues } from '../src/services/metier/orderFinancialValues';
import { planRefundSeries } from '../src/services/metier/refundSeriesPlan';
import { refundFunding } from '../src/services/metier/refundAllocation';
import { historicalEffectsFrom } from '../src/services/metier/historicalEffects';
import { boundedHistoricalQuery, HISTORICAL_COLLECTION_LIMIT } from '../src/services/metier/historicalSnapshot';

const settings: any = { baseCurrency: 'USD', commissionRate: 10,
  exchangeRates: [{ currency: 'CDF', rate: 100, isActive: true }], getExchangeRate: () => 100 };
const sale = (status = 'COMPLETED') => ({ _id: 'sale', vendeurId: 'seller', price: 10000, currency: 'CDF', status,
  depositId: '11111111-1111-4111-8111-111111111111', depositPaymentStatus: 'COMPLETED',
  commercialSnapshot: { rate: 10, commission: 1000, sellerNet: 9000, currency: 'CDF' },
  settlementSnapshot: { saleAmount: 10000, currency: 'CDF', rate: 100, baseCurrency: 'USD',
    baseAmount: 100, baseCommission: 10, baseSellerNet: 90 } });

test('A — vente figée, livraison et changement de paramètres', () => {
  const old = sale();
  assert.equal(commercialValues(10000, 'CDF', 10).sellerNet, 9000);
  assert.equal(settlementValues(10000, 'CDF', commercialValues(10000, 'CDF', 10), settings).baseSellerNet, 90);
  const changed = { ...settings, commissionRate: 25, exchangeRates: [{ currency: 'CDF', rate: 200, isActive: true }], getExchangeRate: () => 200 };
  for (const status of ['COMPLETED', 'DELIVERED']) {
    const r = reconcile({ orders: [{ ...old, status }], withdrawals: [], openings: [], sellers: ['seller'], fees: [], setting: changed }, {});
    assert.equal(r.sellerBalances[0].available, 90);
    assert.equal(r.platformBalance?.available, 10);
  }
  const next = commercialValues(10000, 'CDF', 25);
  assert.equal(next.sellerNet, 7500);
  assert.equal(settlementValues(10000, 'CDF', next, changed).baseSellerNet, 37.5);
});

test('C–I — rapprochement indépendant avec remboursement, réservation et correction historique', () => {
  const input: any = { orders: [sale()], sellers: ['seller'], openings: [], fees: [], setting: settings,
    withdrawals: [{ _id: 'w', vendeurId: 'seller', type: 'vendeur', amount: 2000, currency: 'CDF', status: 'PENDING',
      payoutInitiationState: 'unknown', financialSnapshot: { amount: 2000, currency: 'CDF', rate: 100, baseCurrency: 'USD', baseAmount: 20 } }],
    refunds: [{ _id: 'r', orderId: 'sale', sellerId: 'seller', state: 'UNKNOWN', amount: 1000, currency: 'CDF',
      baseCurrency: 'USD', sellerBase: 9, platformBase: 1, allocation: { sellerReserve: 9, platformReserve: 1 } }],
    adjustments: [{ refundId: 'previous', sellerId: 'seller', currency: 'USD', sellerCredit: 0, sellerDebit: 27,
      platformDebit: 3, debtInitial: 0, recovered: 0 }],
    historical: [{ owner: 'vendeur:seller', kind: 'debit', currency: 'USD', delta: -5 }],
    operational: { seller: { available: 30, reserved: 29 }, cabunet: { available: 6, reserved: 1 } } };
  const r = reconcile(input, {});
  // Calcul manuel en USD : 90 - 27 - 5 - 20 - 9 = 29 et 10 - 3 - 1 = 6.
  assert.equal(r.sellerBalances[0].available, 29);
  assert.equal(r.sellerBalances[0].reserved, 29);
  assert.equal(r.platformBalance?.available, 6);
  assert.equal(r.platformBalance?.reserved, 1);
  assert.ok(r.issues.some(i => i.category === 'wallet_difference' && i.difference === 1));
  assert.ok(r.issues.some(i => i.category === 'refund_uncertain'));
  assert.equal(input.refunds[0].state, 'UNKNOWN');
});

test('E–G — plafond, arrondis cumulés, avance et suspension', () => {
  const base = { currency: 'USD', paid: '100', requested: '33.33', sellerBase: '90', platformBase: '10', entries: [] };
  assert.equal(planRefundSeries(base).sellerBase, '30.00');
  const entries = [{ reference: 'first', amount: '33.33', state: 'COMPLETED' as const }];
  const last = planRefundSeries({ ...base, requested: '66.67', entries });
  assert.deepEqual([last.sellerBase, last.platformBase, last.remaining], ['60.00', '6.67', '0.00']);
  assert.throws(() => planRefundSeries({ ...base, requested: '66.68', entries }));
  assert.throws(() => planRefundSeries({ ...base, entries: [{ ...entries[0], state: 'UNKNOWN' }] }));
  assert.deepEqual(refundFunding(90, 10, 5, 30, 75, 'platform_advance'),
    { sellerReserve: 30, platformReserve: 75, deficit: 60, debt: 60 });
  assert.equal(refundFunding(90, 10, 5, 30, 75, 'platform_loss').debt, 0);
  const effects = [{ _id: 'hold', owner: 'vendeur:seller', kind: 'hold' },
    { owner: 'vendeur:seller', kind: 'debit', currency: 'USD', delta: -5 }];
  assert.deepEqual(historicalEffectsFrom(effects, 'vendeur:seller', 'USD'), { delta: -5, blocked: true });
  assert.deepEqual(historicalEffectsFrom([...effects, { owner: 'vendeur:seller', kind: 'resolve', sourceId: 'hold' }],
    'vendeur:seller', 'USD'), { delta: -5, blocked: false });
});

test('G — limite historique exacte et dépassement refusé avant simulation ou approbation', async () => {
  const query = (n: number) => {
    const q: any = { sort: () => q, limit: (limit: number) => { assert.equal(limit, 4001); return q; },
      maxTimeMS: () => q, session: () => q, lean: async () => Array(n).fill({}) };
    return q;
  };
  assert.equal(HISTORICAL_COLLECTION_LIMIT, 4000);
  assert.equal((await boundedHistoricalQuery(query(4000), null as any)).length, 4000);
  await assert.rejects(boundedHistoricalQuery(query(4001), null as any), (e: any) => e.code === 'HISTORICAL_SCOPE_INCOMPLETE');
});
