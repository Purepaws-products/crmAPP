import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { googleAdsConfigFromEnv, syncGoogleAds, type GoogleSearch } from './google-ads.ts';
import { googleInsights, googleInsightsText, syncGoogleInsights } from './google-insights.ts';
import { adAlerts, marketingOverview, orderEconomics, saveMarketingSettings, setCampaignCoupon } from './marketing.ts';
import { analysisPrompt, writeAnalysis } from './marketing-analysis.ts';
import { googleAdsStatus } from './google-ads.ts';

const cfg = googleAdsConfigFromEnv({
  GOOGLE_ADS_DEVELOPER_TOKEN: 'dev',
  GOOGLE_ADS_CLIENT_ID: 'cid',
  GOOGLE_ADS_CLIENT_SECRET: 'sec',
  GOOGLE_ADS_REFRESH_TOKEN: 'ref',
  GOOGLE_ADS_CUSTOMER_ID: '123-456-7890',
}).cfg!;
const NOW = new Date('2026-12-15T06:00:00Z');
const m = (spend: number, clicks: number, conversions = 0, value = 0) => ({ costMicros: String(spend * 1_000_000), impressions: String(clicks * 20), clicks: String(clicks), conversions, conversionsValue: value });

/** A fake Google with one search campaign and every detail report. */
function fakeGoogle(opts: { purchases?: boolean; refuse?: string } = {}) {
  const queries: string[] = [];
  const search: GoogleSearch = async (q) => {
    queries.push(q);
    if (opts.refuse && q.includes(opts.refuse)) throw new Error('Google Ads: not allowed');
    if (q.includes('FROM search_term_view'))
      return [
        { searchTermView: { searchTerm: 'Beef Jerky Online', status: 'NONE' }, metrics: m(300, 20, 3, 1500) },
        { searchTermView: { searchTerm: 'beef jerky online', status: 'NONE' }, metrics: m(60, 4, 0) },
        { searchTermView: { searchTerm: 'how to make jerky at home', status: 'NONE' }, metrics: m(900, 60, 0) },
        { searchTermView: { searchTerm: 'free dog treats', status: 'EXCLUDED' }, metrics: m(10, 1, 0) },
        { searchTermView: { searchTerm: 'jerky', status: 'ADDED' }, metrics: m(40, 5, 0) },
      ];
    if (q.includes('FROM keyword_view'))
      return [
        { adGroup: { id: '9', name: 'Jerky' }, adGroupCriterion: { criterionId: '1', keyword: { text: 'beef jerky', matchType: 'PHRASE' }, qualityInfo: { qualityScore: 3 }, status: 'ENABLED' }, metrics: m(800, 50, 1) },
      ];
    if (q.includes('FROM ad_group ')) return [{ adGroup: { id: '9', name: 'Jerky', status: 'ENABLED' }, campaign: { name: 'Search – jerky' }, metrics: m(1300, 90, 3) }];
    if (q.includes('segments.device'))
      return [
        { segments: { device: 'MOBILE' }, metrics: m(1000, 80, 3, 1500) },
        { segments: { device: 'DESKTOP' }, metrics: m(300, 10, 0) },
      ];
    if (q.includes('segments.hour')) return [{ segments: {}, metrics: m(100, 5) }, { segments: { hour: 20 }, metrics: m(1200, 85, 3) }];
    if (q.includes('segments.day_of_week')) return [{ segments: { dayOfWeek: 'SUNDAY' }, metrics: m(1300, 90, 3) }];
    if (q.includes('FROM age_range_view')) return [{ adGroupCriterion: { ageRange: { type: 'AGE_RANGE_25_34' } }, metrics: m(1300, 90, 3) }];
    if (q.includes('FROM gender_view')) return [{ adGroupCriterion: { gender: { type: 'MALE' } }, metrics: m(1300, 90, 3) }];
    if (q.includes('FROM geographic_view')) return [{ segments: { geoTargetRegion: 'geoTargetConstants/20465' }, metrics: m(1300, 90, 3) }];
    if (q.includes('FROM geo_target_constant')) return [{ geoTargetConstant: { resourceName: 'geoTargetConstants/20465', name: 'Kerala' } }];
    if (q.includes('search_impression_share'))
      return [{ campaign: { id: '111', name: 'Search – jerky', advertisingChannelType: 'SEARCH', biddingStrategyType: 'MAXIMIZE_CONVERSIONS' }, metrics: { costMicros: '1300000000', conversions: 3, searchImpressionShare: 0.4, searchBudgetLostImpressionShare: 0.35, searchRankLostImpressionShare: 0.25 } }];
    if (q.includes('metrics.all_conversions')) return opts.purchases === false ? [] : [{ conversionAction: { id: '5' }, metrics: { allConversions: 3 } }];
    if (q.includes('FROM conversion_action'))
      return opts.purchases === false ? [] : [{ conversionAction: { id: '5', name: 'Purchase', status: 'ENABLED', category: 'PURCHASE', type: 'WEBPAGE', primaryForGoal: true } }];
    if (q.includes('auto_tagging_enabled')) return [{ customer: { autoTaggingEnabled: false, finalUrlSuffix: 'utm_source=google&utm_campaign={campaignid}' } }];
    // the main sync
    if (q.includes('FROM customer')) return [{ customer: { descriptiveName: 'Kochin Jerky', currencyCode: 'INR', timeZone: 'Asia/Kolkata' } }];
    if (q.includes('segments.date')) return [{ campaign: { id: '111' }, segments: { date: '2026-12-10' }, metrics: m(1300, 90, 3, 1500) }];
    return [{ campaign: { id: '111', name: 'Search – jerky', status: 'ENABLED', advertisingChannelType: 'SEARCH' }, campaignBudget: { amountMicros: '500000000' } }];
  };
  return { queries, search };
}

describe('Google ads details', () => {
  test('reads every report and turns them into to-dos', async () => {
    const db = openDb(':memory:');
    saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
    const g = fakeGoogle();
    await syncGoogleAds(db, cfg, g.search, NOW);
    const n = await syncGoogleInsights(db, g.search, { now: NOW });
    assert.ok(n > 0);
    // Runs at most once in 20 hours unless forced.
    assert.equal(await syncGoogleInsights(db, g.search, { now: NOW }), 0);

    const i = googleInsights(db);
    assert.equal(i.from, '2026-09-17');
    assert.equal(i.totals.spend, 1300);
    // The same search in different cases is one row.
    const buy = i.search_terms.find((t) => t.term === 'beef jerky online')!;
    assert.equal(buy.spend, 360);
    assert.equal(buy.action, 'add');
    const waste = i.search_terms.find((t) => t.term === 'how to make jerky at home')!;
    assert.equal(waste.action, 'block');
    assert.deepEqual(i.negatives, ['[how to make jerky at home]']);
    assert.equal(i.wasted, 900);
    assert.equal(i.search_terms.find((t) => t.term === 'free dog treats')!.action, 'blocked');
    assert.equal(i.search_terms.find((t) => t.term === 'jerky')!.action, 'watch');

    assert.equal(i.keywords[0].quality, 3);
    assert.match(i.keywords[0].note!, /Low quality/);
    assert.equal(i.splits.region[0].label, 'Kerala');
    assert.equal(i.splits.hour[0].label, '12 am', 'Google leaves hour 0 out of its answer');
    assert.equal(i.splits.age[0].label, '25-34');
    assert.equal(i.splits.device[0].label, 'Phones');
    assert.match(i.campaigns[0].advice!, /Missed 35% of searches to budget, but it isn.t profitable yet/);

    // Setup check: suffix set, auto-tagging off, purchases tracked and recorded.
    const labels = Object.fromEntries(i.checks.map((c) => [c.label, c.ok]));
    assert.equal(labels['Auto-tagging is off'], false);
    assert.equal(labels['Final URL suffix set: store orders name their campaign'], true);
    assert.equal(labels['Purchases tracked (Purchase)'], true);
    assert.ok(i.tips.some((t) => /Auto-tagging/.test(t)));
    assert.ok(i.tips.some((t) => /Block 1 search/.test(t)));

    const text = googleInsightsText(i).join('\n');
    assert.match(text, /how to make jerky at home.*block/);
    assert.match(text, /lost to budget 35%/);
  });

  test("doesn't call searches waste while Google can't count purchases", async () => {
    const db = openDb(':memory:');
    const g = fakeGoogle({ purchases: false });
    await syncGoogleInsights(db, g.search, { now: NOW });
    const i = googleInsights(db);
    assert.equal(i.search_terms.find((t) => t.term === 'how to make jerky at home')!.action, 'watch');
    assert.equal(i.negatives.length, 0);
    assert.equal(i.checks.find((c) => c.label === 'Google is not told about purchases')!.ok, false);
  });

  test('one refused report keeps the rest', async () => {
    const db = openDb(':memory:');
    const g = fakeGoogle({ refuse: 'FROM gender_view' });
    await syncGoogleInsights(db, g.search, { now: NOW });
    const i = googleInsights(db);
    assert.equal(i.partial_errors.length, 1);
    assert.match(i.partial_errors[0], /gender/);
    assert.ok(i.search_terms.length > 0);
  });

  test('alerts, discount codes and the written analysis work for Google campaigns', async () => {
    const db = openDb(':memory:');
    saveMarketingSettings(db, { target_cpa: 100, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2, free_ship_cost: 0 });
    const g = fakeGoogle();
    await syncGoogleAds(db, cfg, g.search, NOW);
    // Tracked campaign, ₹1300 in the last 14 days, no store orders.
    db.prepare("UPDATE ad_objects SET url_tags = 'utm_campaign={campaignid}' WHERE platform = 'google'").run();
    const alerts = adAlerts(db, orderEconomics(db, '2026-12-15'), '2026-12-15', 'google');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].ad_id, '111');
    assert.equal(adAlerts(db, orderEconomics(db, '2026-12-15'), '2026-12-15').length, 0, 'Meta alerts stay separate');

    setCampaignCoupon(db, '111', 'GOOG10', 'google');
    const o = marketingOverview(db, '2026-12-01', '2026-12-15', googleAdsStatus(db, cfg, []), { platform: 'google', today: '2026-12-15', analysisReady: true });
    assert.equal(o.campaigns[0].coupon_code, 'goog10');
    assert.equal(o.analysis_ready, true);
    assert.match(analysisPrompt(o), /Google counted 3 conversions/);

    let system = '';
    let user = '';
    await writeAnalysis(db, o, async (s, u) => ((system = s), (user = u), 'ok'), NOW, ['extra line']);
    assert.match(system, /Searches to block or add/);
    assert.match(user, /Google details \(last 90 days\):\nextra line/);
    assert.equal(marketingOverview(db, '2026-12-01', '2026-12-15', googleAdsStatus(db, cfg, []), { platform: 'google' }).analysis?.text, 'ok');
    assert.equal(marketingOverview(db, '2026-12-01', '2026-12-15', googleAdsStatus(db, cfg, [])).analysis, null, "Meta's analysis is kept apart");
  });
});
