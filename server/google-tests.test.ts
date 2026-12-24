import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { saveMarketingSettings } from './marketing.ts';
import type { GoogleMutate, GoogleSearch } from './google-ads.ts';
import { GoogleAdsError, googleErrorInfo, googleProblem } from './google-ads.ts';
import { captureConsoleErrors, listErrors, logError, openErrorCount, resolveError } from './error-log.ts';
import {
  addGoogleAd,
  changeGoogleBudget,
  createGoogleTest,
  googleTestSuggestions,
  createInGoogle,
  getGoogleTest,
  listGoogleActions,
  pauseGoogleAd,
  runGoogleAutopilot,
  setGoogleAutopilot,
  startGoogleTest,
  syncGoogleTests,
  updateGoogleAd,
  uploadGoogleImage,
  whichParts,
  dropRefused,
} from './google-tests.ts';
import type { GoogleAdInput, GoogleTestInput } from '../shared/google-tests.ts';

const cfg = { customerId: '1234567890' };
const NOW = new Date('2026-12-15T06:00:00Z');
const input: GoogleTestInput = {
  name: 'Protein vs gift',
  daily_budget: 300,
  max_cpc: 10,
  days: 14,
  start_date: '2026-12-15',
  locations: [{ id: '20465', name: 'Kerala' }],
  keywords: ['Beef Jerky', ' beef jerky ', '"buy jerky online"'],
  link: 'https://kochinjerkycompany.com/',
  coupon_code: 'GOOG10',
};
const ad = (label: string): GoogleAdInput => ({
  label,
  headlines: ['Kochin Jerky Company', `${label} Beef Jerky`, 'Order Online Today'],
  descriptions: ['Slow-dried beef with Kerala spices.', 'Delivered across India.'],
  path1: 'beef jerky',
  path2: 'kerala',
  link: null,
});

/** A fake Google that answers like the mutate endpoint. */
function fakeMutate(opts: { refuseFields?: string[] } = {}) {
  const calls: Record<string, unknown>[][] = [];
  const refuse = [...(opts.refuseFields ?? [])];
  const mutate: GoogleMutate = async (ops) => {
    calls.push(structuredClone(ops));
    const create = (ops[1] as { campaignOperation?: { create?: Record<string, unknown> } } | undefined)?.campaignOperation?.create;
    const bad = refuse.find((f) => create && f in create);
    if (bad) {
      refuse.splice(refuse.indexOf(bad), 1);
      throw new GoogleAdsError(`Google Ads: Invalid JSON payload received. Unknown name "${bad}" at 'mutate_operations[1].campaign_operation.create': Cannot find field.`);
    }
    let ad = 0;
    return ops.map((o) => {
      if ('campaignBudgetOperation' in o) return { campaignBudgetResult: { resourceName: 'customers/1234567890/campaignBudgets/50' } };
      if ('campaignOperation' in o) return { campaignResult: { resourceName: 'customers/1234567890/campaigns/900' } };
      if ('adGroupOperation' in o) return { adGroupResult: { resourceName: 'customers/1234567890/adGroups/700' } };
      if ('adGroupAdOperation' in o) return { adGroupAdResult: { resourceName: `customers/1234567890/adGroupAds/700~${++ad + 80}` } };
      return { campaignCriterionResult: { resourceName: 'x' } };
    });
  };
  return { calls, mutate };
}

function setup() {
  const db = openDb(':memory:');
  saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
  const t = createGoogleTest(db, input);
  addGoogleAd(db, t.id, ad('Protein'));
  addGoogleAd(db, t.id, ad('Gift'));
  return { db, id: t.id };
}

describe('Google ad tests', () => {
  test('drafts clean the keywords and check the ads against Google\'s limits', () => {
    const { db, id } = setup();
    const t = getGoogleTest(db, id)!;
    assert.deepEqual(t.keywords, ['beef jerky', 'buy jerky online']);
    assert.equal(t.coupon_code, 'goog10');
    assert.equal(t.ads[0].path1, 'beef-jerky');
    assert.throws(() => addGoogleAd(db, id, { ...ad('X'), headlines: ['one', 'two'] }), /3 to 15 headlines/);
    assert.throws(() => addGoogleAd(db, id, { ...ad('X'), headlines: ['a', 'b', 'This headline is far too long for Google'] }), /30 at most/);
    assert.throws(() => addGoogleAd(db, id, { ...ad('X'), headlines: ['a', 'b', 'BUY NOW'] }), /capitals/);
    assert.throws(() => createGoogleTest(db, { ...input, keywords: [] }), /at least one keyword/);
    assert.throws(() => createGoogleTest(db, { ...input, daily_budget: 9000 }), /under ₹5000/);
    updateGoogleAd(db, id, t.ads[1].id, { ...ad('Gift box'), path1: null, path2: 'ignored' });
    assert.equal(getGoogleTest(db, id)!.ads[1].path2, null, 'no second link word without a first');
  });

  test('creates everything paused in one change, rotating ads evenly with our tracking', async () => {
    const { db, id } = setup();
    const g = fakeMutate();
    const t = await createInGoogle(db, cfg, g.mutate, id, NOW);
    assert.equal(g.calls.length, 1);
    const ops = g.calls[0] as Record<string, Record<string, Record<string, unknown>>>[];
    const camp = ops[1].campaignOperation.create;
    assert.equal(camp.status, 'PAUSED');
    assert.equal(camp.advertisingChannelType, 'SEARCH');
    assert.match(String(camp.finalUrlSuffix), /utm_content=\{creative\}/);
    assert.equal(camp.endDateTime, '2026-12-28 23:59:59');
    assert.deepEqual((camp.networkSettings as Record<string, boolean>).targetContentNetwork, false);
    assert.equal(ops[0].campaignBudgetOperation.create.amountMicros, '300000000');
    const group = ops.find((o) => o.adGroupOperation)!.adGroupOperation.create;
    assert.equal(group.adRotationMode, 'ROTATE_FOREVER');
    assert.equal(group.cpcBidMicros, '10000000');
    assert.equal(ops.filter((o) => o.adGroupCriterionOperation).length, 2);
    assert.equal(ops.filter((o) => o.adGroupAdOperation).length, 2);
    assert.ok(ops.some((o) => (o.campaignCriterionOperation?.create as { location?: { geoTargetConstant: string } })?.location?.geoTargetConstant === 'geoTargetConstants/20465'));

    assert.equal(t.status, 'created');
    assert.equal(t.campaign_id, '900');
    assert.equal(t.ad_group_id, '700');
    assert.deepEqual(t.ads.map((a) => a.ad_id), ['81', '82']);
    assert.equal(t.end_date, '2026-12-28');
    assert.equal((db.prepare("SELECT code FROM ad_coupons WHERE platform = 'google' AND campaign_id = '900'").get() as { code: string }).code, 'goog10');
    assert.equal(listGoogleActions(db, id)[0].action, 'create');
  });

  test('copes with renamed fields in another API version', async () => {
    const { db, id } = setup();
    const g = fakeMutate({ refuseFields: ['endDateTime', 'containsEuPoliticalAdvertising'] });
    const t = await createInGoogle(db, cfg, g.mutate, id, NOW);
    assert.equal(t.status, 'created');
    const camp = (g.calls.at(-1)![1] as { campaignOperation: { create: Record<string, unknown> } }).campaignOperation.create;
    assert.equal(camp.endDate, '2026-12-28');
    assert.ok(!('containsEuPoliticalAdvertising' in camp));
  });

  test('a refusal keeps the draft and says why', async () => {
    const { db, id } = setup();
    const mutate: GoogleMutate = async () => {
      throw new GoogleAdsError('Google Ads: A policy was violated (policy: ALCOHOL)');
    };
    await assert.rejects(createInGoogle(db, cfg, mutate, id, NOW), /policy/);
    const t = getGoogleTest(db, id)!;
    assert.equal(t.status, 'draft');
    assert.match(t.error!, /ALCOHOL/);
  });

  test('results, store orders by ad id, test mode and the end date', async () => {
    const { db, id } = setup();
    const g = fakeMutate();
    await createInGoogle(db, cfg, g.mutate, id, NOW);
    await startGoogleTest(db, cfg, g.mutate, id, NOW);
    assert.deepEqual((g.calls.at(-1)![0] as { campaignOperation: unknown }).campaignOperation, { update: { resourceName: 'customers/1234567890/campaigns/900', status: 'ENABLED' }, updateMask: 'status' });
    db.prepare("UPDATE google_tests SET started_at = '2026-12-05T06:00:00.000Z' WHERE id = ?").run(id);

    const search: GoogleSearch = async (q) =>
      q.includes('metrics.cost_micros')
        ? [
            { adGroupAd: { ad: { id: '81' } }, metrics: { costMicros: '900000000', impressions: '3000', clicks: '90', conversions: 0 } },
            { adGroupAd: { ad: { id: '82' } }, metrics: { costMicros: '200000000', impressions: '2000', clicks: '40', conversions: 1 } },
          ]
        : [{ adGroupAd: { ad: { id: '81' }, policySummary: { approvalStatus: 'APPROVED' } } }, { adGroupAd: { ad: { id: '82' }, policySummary: { approvalStatus: 'APPROVED_LIMITED' } } }];
    await syncGoogleTests(db, search, NOW);
    db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', '2026-11-01T00:00:00.000Z')").run();
    const meta = ['google', 'cpc', '900', '700', '82'];
    const order: WooOrderFull = {
      id: 9100, status: 'processing', currency: 'INR', total: '640', date_created_gmt: '2026-12-10T08:00:00', payment_method: 'razorpay', transaction_id: 'p9100',
      billing: { first_name: 'Sample', email: 'gt@example.com', phone: '98470 00001' }, line_items: [],
      meta_data: ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'].map((k, i) => ({ key: `_wc_order_attribution_${k}`, value: meta[i] })).concat([{ key: '_wc_order_attribution_source_type', value: 'utm' }]),
    };
    importWooOrders(db, [order]);

    let t = getGoogleTest(db, id)!;
    assert.equal(t.ads[0].spend, 900);
    assert.equal(t.ads[0].approval, 'APPROVED');
    assert.equal(t.ads[1].store_orders, 1);
    assert.equal(t.ads[1].verdict?.verdict, 'keep');
    assert.equal(t.ads[0].verdict?.verdict, 'drop');

    // Test mode off: nothing paused.
    assert.deepEqual(await runGoogleAutopilot(db, cfg, g.mutate, NOW), []);
    setGoogleAutopilot(db, id, true);
    assert.deepEqual(await runGoogleAutopilot(db, cfg, g.mutate, NOW), ['Protein']);
    assert.deepEqual((g.calls.at(-1)![0] as { adGroupAdOperation: unknown }).adGroupAdOperation, { update: { resourceName: 'customers/1234567890/adGroupAds/700~81', status: 'PAUSED' }, updateMask: 'status' });
    t = getGoogleTest(db, id)!;
    assert.match(t.ads[0].paused_reason!, /test mode/);
    // The last ad running can't be paused by hand either.
    await assert.rejects(pauseGoogleAd(db, cfg, g.mutate, id, t.ads[1].id, true), /last ad/);

    // Past the end date the campaign is paused and the test finished.
    await runGoogleAutopilot(db, cfg, g.mutate, new Date('2026-12-30T06:00:00Z'));
    assert.equal(getGoogleTest(db, id)!.status, 'finished');
    assert.equal(((g.calls.at(-1)![0] as { campaignOperation: { update: { status: string } } }).campaignOperation.update.status), 'PAUSED');
  });
});

describe('Google ad tests: audience, customer lists and Claude', () => {
  test('ages and gender become left-out groups on the ad group', async () => {
    const { db, id } = setup();
    db.prepare('UPDATE google_tests SET settings = ? WHERE id = ?').run(JSON.stringify({ ...input, keywords: ['beef jerky'], age_min: 25, age_max: 44, gender: 'men' }), id);
    const g = fakeMutate();
    await createInGoogle(db, cfg, g.mutate, id, NOW);
    const crit = (g.calls[0] as { adGroupCriterionOperation?: { create: Record<string, unknown> } }[]).filter((o) => o.adGroupCriterionOperation?.create.negative).map((o) => o.adGroupCriterionOperation!.create);
    assert.deepEqual(crit.filter((c) => c.ageRange).map((c) => (c.ageRange as { type: string }).type), ['AGE_RANGE_18_24', 'AGE_RANGE_45_54', 'AGE_RANGE_55_64', 'AGE_RANGE_65_UP']);
    assert.deepEqual(crit.find((c) => c.gender)!.gender, { type: 'FEMALE' });
  });

  test('customer lists: made once, then replaced, with Google-format hashes', async () => {
    const { googleIdentifiers, sendGoogleAudience, googleAudienceStatus } = await import('./google-audiences.ts');
    const crypto = await import('node:crypto');
    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
    assert.deepEqual(googleIdentifiers({ email: ' Some.One+x@Gmail.com ', phone: '98470 12345' }), [{ hashedEmail: sha('someone@gmail.com') }, { hashedPhoneNumber: sha('+919847012345') }]);
    const db = openDb(':memory:');
    db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', '2026-11-01T00:00:00.000Z')").run();
    importWooOrders(db, [
      { id: 9300, status: 'processing', currency: 'INR', total: '500', date_created_gmt: '2026-12-10T08:00:00', payment_method: 'razorpay', transaction_id: 'p9300', billing: { first_name: 'A', email: 'a@example.com', phone: '98470 00002' }, line_items: [], meta_data: [] },
    ]);
    const mutates: unknown[] = [];
    const posts: [string, Record<string, unknown>][] = [];
    const mutate: GoogleMutate = async (ops) => (mutates.push(ops), [{ userListResult: { resourceName: 'customers/1234567890/userLists/555' } }]);
    const post = async (path: string, body: Record<string, unknown>) => (posts.push([path, body]), path.endsWith(':create') ? { resourceName: 'customers/1234567890/offlineUserDataJobs/77' } : {});
    await sendGoogleAudience(db, cfg, mutate, post, 'all_buyers', NOW);
    await sendGoogleAudience(db, cfg, mutate, post, 'all_buyers', NOW);
    assert.equal(mutates.length, 1, 'the list is made once');
    assert.deepEqual(posts.map((p) => p[0]), [
      'customers/1234567890/offlineUserDataJobs:create',
      'customers/1234567890/offlineUserDataJobs/77:addOperations',
      'customers/1234567890/offlineUserDataJobs/77:run',
      'customers/1234567890/offlineUserDataJobs:create',
      'customers/1234567890/offlineUserDataJobs/77:addOperations',
      'customers/1234567890/offlineUserDataJobs/77:run',
    ]);
    const ops = posts[1][1].operations as Record<string, unknown>[];
    assert.deepEqual(ops[0], { removeAll: true });
    assert.equal(ops.length, 2);
    const s = googleAudienceStatus(db).find((a) => a.key === 'all_buyers')!;
    assert.equal(s.audience_id, '555');
    assert.equal(s.sent, 1);
  });

  test('Claude writes ads into the draft, dropping lines Google would refuse', async () => {
    const { googleAdIdeas } = await import('./google-ad-ideas.ts');
    const db = openDb(':memory:');
    const t = createGoogleTest(db, input);
    let prompt = '';
    const call = (async (_s: string, u: string) => {
      prompt = u;
      return {
        summary: 'Taste against protein.',
        ads: [
          { label: 'Taste', why: 'x', headlines: ['Kochin Jerky Company', 'Kerala Spiced Beef Jerky', 'Slow Dried Beef', 'This headline is much too long for Google'], descriptions: ['Beef dried slowly with Kerala spices.', 'Order online today.'], path1: 'beef jerky', path2: '' },
          { label: 'Too short', why: 'x', headlines: ['One', 'Two'], descriptions: ['a', 'b'], path1: '', path2: '' },
        ],
      };
    }) as unknown as import('./content-ai.ts').ContentCaller;
    const r = await googleAdIdeas(db, call, { test_id: t.id, count: 2, brief: '' }, NOW);
    assert.match(prompt, /Keywords the ads show on: beef jerky, buy jerky online/);
    assert.equal(r.test.ads.length, 1);
    assert.equal(r.test.ads[0].headlines.length, 3, 'the long headline is dropped');
    assert.equal(r.test.ads[0].path1, 'beef-jerky');
    assert.match(r.notes[0], /Too short.*left out/);
  });
});

describe('Google picture ad tests', () => {
  const pic = (label: string, n: number): GoogleAdInput => ({
    label,
    headlines: [`${label} beef jerky from Kerala`],
    descriptions: ['Slow-dried beef with Kerala spices, delivered across India.'],
    path1: 'ignored',
    path2: null,
    link: null,
    image_landscape: `customers/1234567890/assets/${n}1`,
    image_square: `customers/1234567890/assets/${n}2`,
    image_url: 'data:image/jpeg;base64,AAAA',
    content_post_id: null,
  });
  /** Numbers each campaign, ad group and ad by its place, like Google does. */
  function fakeGoogle() {
    const calls: Record<string, unknown>[][] = [];
    const mutate: GoogleMutate = async (ops) => {
      calls.push(structuredClone(ops));
      let c = 0, g = 0, a = 0;
      return ops.map((o) => {
        if ('assetOperation' in o) return { assetResult: { resourceName: 'customers/1234567890/assets/555' } };
        if ('campaignOperation' in o) return { campaignResult: { resourceName: `customers/1234567890/campaigns/${900 + c++}` } };
        if ('adGroupOperation' in o) return { adGroupResult: { resourceName: `customers/1234567890/adGroups/${700 + g++}` } };
        if ('adGroupAdOperation' in o) return { adGroupAdResult: { resourceName: `customers/1234567890/adGroupAds/${700 + a}~${81 + a++}` } };
        return {};
      });
    };
    return { calls, mutate };
  }
  function pictureSetup(logo: string | null = 'customers/1234567890/assets/9') {
    const db = openDb(':memory:');
    saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
    const t = createGoogleTest(db, { ...input, kind: 'picture', daily_budget: 300, logo_asset: logo, logo_url: null, business_name: 'Kochin Jerky Company' });
    addGoogleAd(db, t.id, pic('Protein', 1));
    addGoogleAd(db, t.id, pic('Gift', 2));
    return { db, id: t.id };
  }

  test('no keywords, a picture and short text per ad, and a budget per ad', () => {
    const { db, id } = pictureSetup();
    const t = getGoogleTest(db, id)!;
    assert.equal(t.kind, 'picture');
    assert.deepEqual(t.keywords, []);
    assert.equal(t.ads[0].path1, null);
    assert.throws(() => addGoogleAd(db, id, { ...pic('X', 3), image_square: null }), /Upload a picture/);
    assert.throws(() => addGoogleAd(db, id, { ...pic('X', 3), headlines: ['This headline is much longer than forty letters'] }), /40/);
    assert.throws(() => createGoogleTest(db, { ...input, kind: 'picture', daily_budget: 50 }), /₹100/);
  });

  test('images upload as assets', async () => {
    const g = fakeGoogle();
    assert.deepEqual(await uploadGoogleImage(g.mutate, Buffer.from('jpeg'), 'square', NOW), { asset: 'customers/1234567890/assets/555' });
    const op = (g.calls[0][0] as { assetOperation: { create: { type: string; imageAsset: { data: string } } } }).assetOperation.create;
    assert.equal(op.type, 'IMAGE');
    assert.equal(op.imageAsset.data, Buffer.from('jpeg').toString('base64'));
  });

  test('each ad gets its own paused Demand Gen campaign; start, pause and sync use them', async () => {
    const { db, id } = pictureSetup();
    const noLogo = pictureSetup(null);
    await assert.rejects(createInGoogle(noLogo.db, cfg, fakeGoogle().mutate, noLogo.id, NOW), /logo/);
    const g = fakeGoogle();
    const t = await createInGoogle(db, cfg, g.mutate, id, NOW);
    const ops = g.calls[0] as Record<string, Record<string, Record<string, unknown>>>[];
    const camps = ops.filter((o) => o.campaignOperation).map((o) => o.campaignOperation.create);
    assert.equal(camps.length, 2);
    assert.ok(camps.every((c) => c.advertisingChannelType === 'DEMAND_GEN' && c.status === 'PAUSED'));
    assert.deepEqual(camps[0].targetSpend, {}, 'maximize clicks with no cap: Demand Gen refuses a cap');
    assert.match(String(camps[0].finalUrlSuffix), /utm_content=\{creative\}/);
    assert.deepEqual(ops.filter((o) => o.campaignBudgetOperation).map((o) => o.campaignBudgetOperation.create.amountMicros), ['150000000', '150000000']);
    const adOp = ops.find((o) => o.adGroupAdOperation)!.adGroupAdOperation.create as { ad: { demandGenMultiAssetAd: Record<string, unknown> } };
    const dg = adOp.ad.demandGenMultiAssetAd;
    assert.deepEqual(dg.marketingImages, [{ asset: 'customers/1234567890/assets/11' }]);
    assert.deepEqual(dg.squareMarketingImages, [{ asset: 'customers/1234567890/assets/12' }]);
    assert.deepEqual(dg.logoImages, [{ asset: 'customers/1234567890/assets/9' }]);
    assert.equal(dg.businessName, 'Kochin Jerky Company');
    assert.ok(!ops.some((o) => o.adGroupCriterionOperation?.create && 'keyword' in o.adGroupCriterionOperation.create), 'no keywords');
    // Demand Gen: places and language on each ad group, never on the campaign.
    assert.ok(!ops.some((o) => o.campaignCriterionOperation), 'no campaign targeting');
    const groupIdx = ops.findIndex((o) => o.adGroupOperation);
    const placeIdx = ops.findIndex((o) => (o.adGroupCriterionOperation?.create as { location?: unknown } | undefined)?.location);
    assert.ok(placeIdx > groupIdx, 'the ad group comes before its targeting');
    assert.equal(ops.filter((o) => (o.adGroupCriterionOperation?.create as { language?: unknown } | undefined)?.language).length, 2);
    assert.equal(whichParts(ops, ['mutate_operations[1].campaign_operation', `mutate_operations[${placeIdx}].ad_group_criterion_operation`]), 'the campaign "Protein vs gift – CRM test 1 – Protein", ad group place');
    assert.deepEqual(camps[0].demandGenCampaignSettings, { upgradedTargeting: true });
    assert.equal(
      whichParts(ops, ['mutate_operations[2].campaign_criterion_operation', 'mutate_operations[1].campaign_operation.create.target_spend'], ['mutateError.RESOURCE_NOT_FOUND', 'contextError.OPERATION_NOT_PERMITTED_FOR_CONTEXT']),
      'the campaign "Protein vs gift – CRM test 1 – Protein" (target spend)',
      'the real cause, with its setting; knock-ons left out',
    );

    assert.deepEqual(t.ads.map((a) => [a.campaign_id, a.ad_group_id, a.ad_id]), [['900', '700', '81'], ['901', '701', '82']]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ad_coupons WHERE platform = 'google'").get()!.n, 0, 'a code is not tied to one of the campaigns');

    await startGoogleTest(db, cfg, g.mutate, id, NOW);
    const started = (g.calls.at(-1)! as { campaignOperation: { update: { resourceName: string; status: string } } }[]).map((o) => o.campaignOperation.update);
    assert.deepEqual(started.map((u) => [u.resourceName, u.status]), [['customers/1234567890/campaigns/900', 'ENABLED'], ['customers/1234567890/campaigns/901', 'ENABLED']]);

    await pauseGoogleAd(db, cfg, g.mutate, id, t.ads[0].id, true);
    assert.deepEqual((g.calls.at(-1)![0] as { campaignOperation: unknown }).campaignOperation, { update: { resourceName: 'customers/1234567890/campaigns/900', status: 'PAUSED' }, updateMask: 'status' });

    const queries: string[] = [];
    await syncGoogleTests(db, async (q) => (queries.push(q), []), NOW);
    assert.ok(queries.some((q) => /campaign\.id IN \(900, ?901\)/.test(q)), queries.join('\n'));
  });
});

describe("Google's budget minimum and the error log", () => {
  const refusal = {
    error: {
      code: 400,
      message: 'Request contains an invalid argument.',
      details: [
        {
          errors: [
            {
              errorCode: { campaignBudgetError: 'BUDGET_PER_DAY_MINIMUM_ERROR' },
              message: 'Budget amount or total amount must be above the per-day minimum.',
              location: { fieldPathElements: [{ fieldName: 'mutate_operations', index: 0 }, { fieldName: 'campaign_budget_operation' }] },
              details: { budgetPerDayMinimumErrorDetails: { currencyCode: 'INR', minimumBudgetAmountMicros: '425000000', failedBudgetAmountMicros: '150000000' } },
            },
            { errorCode: { mutateError: 'RESOURCE_NOT_FOUND' }, message: 'Resource was not found.', location: { fieldPathElements: [{ fieldName: 'mutate_operations', index: 1 }] } },
          ],
        },
      ],
    },
  };

  test('reads the minimum, names the cause (not the knock-on), remembers it and offers it next time', async () => {
    const msg = googleProblem(400, refusal);
    assert.match(msg, /at least ₹425 a day/);
    assert.doesNotMatch(msg, /not found/i);
    const info = googleErrorInfo(refusal);
    assert.equal(info.minDaily, 425);
    assert.equal(info.parts[1].field, 'mutate_operations[1]');

    const { db, id } = setup();
    const mutate: GoogleMutate = async () => {
      throw new GoogleAdsError(googleProblem(400, refusal), googleErrorInfo(refusal));
    };
    await assert.rejects(createInGoogle(db, cfg, mutate, id, NOW), (err: { details?: { min_daily: number } }) => err.details?.min_daily === 425);
    assert.match(getGoogleTest(db, id)!.error!, /₹425/);
    assert.equal(googleTestSuggestions(db).min_daily?.search, 425);
    // The next try stops before Google, with the amount.
    await assert.rejects(createInGoogle(db, cfg, fakeMutate().mutate, id, NOW), /at least ₹425/);
  });

  test('budget and click limit change in Google on a created test', async () => {
    const { db, id } = setup();
    const g = fakeMutate();
    await createInGoogle(db, cfg, g.mutate, id, NOW);
    const search: GoogleSearch = async () => [{ campaign: { id: '900', campaignBudget: 'customers/1234567890/campaignBudgets/50' } }];
    const t = await changeGoogleBudget(db, cfg, search, g.mutate, id, { daily_budget: 500, max_cpc: 12 });
    assert.deepEqual(g.calls.at(-1), [
      { campaignBudgetOperation: { update: { resourceName: 'customers/1234567890/campaignBudgets/50', amountMicros: '500000000' }, updateMask: 'amount_micros' } },
      { adGroupOperation: { update: { resourceName: 'customers/1234567890/adGroups/700', cpcBidMicros: '12000000' }, updateMask: 'cpc_bid_micros' } },
    ]);
    assert.equal(t.daily_budget, 500);
    assert.equal(t.max_cpc, 12);
    assert.equal(listGoogleActions(db, id)[0].action, 'budget');
  });

  test('the error log counts repeats, gives a fix, and keeps console errors', () => {
    const db = openDb(':memory:');
    logError(db, { area: 'Google ads', title: 'POST /api/marketing/google/tests/1/create', message: googleProblem(400, refusal), link: '/marketing/google-tests/1' });
    logError(db, { area: 'Google ads', title: 'POST /api/marketing/google/tests/1/create', message: googleProblem(400, refusal) });
    let list = listErrors(db, { open: true });
    assert.equal(list.length, 1);
    assert.equal(list[0].count, 2);
    assert.equal(list[0].link, '/marketing/google-tests/1');
    assert.match(list[0].hint!, /Raise the budget/);

    const original = console.error;
    console.error = () => undefined;
    try {
      captureConsoleErrors(db);
      console.error('WhatsApp run failed:', new Error('fetch failed'));
    } finally {
      console.error = original;
    }
    list = listErrors(db, { open: true });
    assert.equal(list.length, 2);
    const wa = list.find((e) => e.area === 'WhatsApp')!;
    assert.equal(wa.title, 'WhatsApp run failed');
    assert.equal(wa.message, 'fetch failed');
    assert.ok(wa.hint);
    resolveError(db, 'all');
    assert.equal(openErrorCount(db), 0);
  });
});

describe('Google picture tests: one total a day, split between the ads', () => {
  test("Google's minimum is per picture ad, so the total it asks for is that × the ads", async () => {
    const db = openDb(':memory:');
    saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
    const t = createGoogleTest(db, { ...input, kind: 'picture', daily_budget: 300, logo_asset: 'customers/1234567890/assets/9', logo_url: null, business_name: 'Kochin Jerky Company' });
    for (const [label, n] of [['A', 1], ['B', 2]] as const)
      addGoogleAd(db, t.id, { label, headlines: [`${label} jerky`], descriptions: ['Kerala beef jerky.'], path1: null, path2: null, link: null, image_landscape: `customers/1234567890/assets/${n}1`, image_square: `customers/1234567890/assets/${n}2`, image_url: null, content_post_id: null });
    db.prepare("INSERT INTO settings (key, value) VALUES ('google_min_daily_picture', '200')").run();
    await assert.rejects(createInGoogle(db, cfg, fakeMutate().mutate, t.id, NOW), (err: Error & { details?: { min_total: number } }) => /at least ₹400 a day/.test(err.message) && err.details?.min_total === 400);
  });

  test('settings Google refuses that the test can do without are left out and it tries again', async () => {
    const db = openDb(':memory:');
    saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
    const t = createGoogleTest(db, { ...input, kind: 'picture', daily_budget: 300, logo_asset: 'customers/1234567890/assets/9', logo_url: null, business_name: 'Kochin Jerky Company' });
    for (const [label, n] of [['A', 1], ['B', 2]] as const)
      addGoogleAd(db, t.id, { label, headlines: [`${label} jerky`], descriptions: ['Kerala beef jerky.'], path1: null, path2: null, link: null, image_landscape: `customers/1234567890/assets/${n}1`, image_square: `customers/1234567890/assets/${n}2`, image_url: null, content_post_id: null });
    const ok = fakeMutate();
    const sent: Record<string, unknown>[][] = [];
    let first = true;
    const mutate: GoogleMutate = async (ops) => {
      sent.push(JSON.parse(JSON.stringify(ops)));
      if (first) {
        first = false;
        const part = (i: number) => ({ errorCode: { contextError: 'OPERATION_NOT_PERMITTED_FOR_CONTEXT' }, message: 'The operation is not allowed for the given context.', location: { fieldPathElements: [{ fieldName: 'mutate_operations', index: i }, { fieldName: 'campaign_operation' }, { fieldName: 'create' }, { fieldName: 'demand_gen_campaign_settings' }] } });
        const body = { error: { details: [{ errors: [part(1), part(9)] }] } };
        throw new GoogleAdsError('Google Ads: The operation is not allowed for the given context.', googleErrorInfo(body));
      }
      return ok.mutate(ops);
    };
    const done = await createInGoogle(db, cfg, mutate, t.id, NOW);
    assert.equal(done.status, 'created');
    assert.equal(sent.length, 2);
    const camps = (ops: Record<string, unknown>[]) => ops.filter((o) => o.campaignOperation).map((o) => (o.campaignOperation as { create: Record<string, unknown> }).create);
    assert.ok(camps(sent[0]).every((c) => 'demandGenCampaignSettings' in c));
    assert.ok(camps(sent[1]).every((c) => !('demandGenCampaignSettings' in c)), 'left out of every campaign');
    assert.match(listGoogleActions(db, t.id)[0].detail, /didn't take the upgraded targeting setting/);
    // Age and gender groups Google refuses are taken out whole.
    const withAudience = [{ adGroupOperation: { create: { name: 'A' } } }, { adGroupCriterionOperation: { create: { adGroup: 'g', negative: true, ageRange: { type: 'AGE_RANGE_18_24' } } } }, { adGroupCriterionOperation: { create: { adGroup: 'g', negative: true, gender: { type: 'MALE' } } } }];
    assert.deepEqual(dropRefused(withAudience, ['mutate_operations[1].ad_group_criterion_operation.create.age_range', 'mutate_operations[2].ad_group_criterion_operation.create.gender'], ['criterionError.X', 'criterionError.X']), ['the gender setting (shown to all)', 'the age groups (shown to all ages)']);
    assert.equal(withAudience.length, 1);
    // Picture tests send no age or gender groups at all.
    assert.ok(!sent[0].some((o) => o.adGroupCriterionOperation && ('ageRange' in (o.adGroupCriterionOperation as { create: Record<string, unknown> }).create || 'gender' in (o.adGroupCriterionOperation as { create: Record<string, unknown> }).create)));
    // Something it can't do without is never dropped.
    assert.equal(dropRefused(sent[1], ['mutate_operations[1].campaign_operation.create.campaign_budget'], ['contextError.X']), null);
  });
});
