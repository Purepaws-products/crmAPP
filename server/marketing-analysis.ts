// A written read of the ads by Claude: what is working, what to stop, what to try next, in plain
// words for the owner. Built only from the numbers on the Ads page, and saved until asked again.
//
// Settings (environment):
//   ANTHROPIC_API_KEY   a Claude API key (console.anthropic.com)
import Anthropic from '@anthropic-ai/sdk';
import { setSetting, type Db } from './db.ts';
import type { AdRow, MarketingAnalysis, MarketingOverview } from '../shared/marketing.ts';

/** Sends the prompt to Claude and returns its answer (swapped out in tests). */
export type AnalysisCaller = (system: string, user: string) => Promise<string>;

export const analysisReady = (env: NodeJS.ProcessEnv = process.env) => !!env.ANTHROPIC_API_KEY?.trim();

export function claudeCaller(apiKey: string): AnalysisCaller {
  const client = new Anthropic({ apiKey });
  return async (system, user) => {
    const res = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      // If a safety check ever declines, the API retries on another model instead of failing.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content: user }],
    });
    if (res.stop_reason === 'refusal') throw new Error('Claude declined to write this analysis. Try again later.');
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!text) throw new Error('Claude sent back an empty answer. Try again.');
    return text;
  };
}

const SYSTEM = `You are the marketing analyst for Kochin Jerky Company, a small meat-jerky brand from Kochi, Kerala that sells on its own website and through a few stores.
The owner reads your note on the CRM's Ads page. They are not a marketer: write plain, warm, direct English, no jargon (say "people who clicked", not "CTR"; "cost per order", not "CPA"), amounts in rupees.

Rules:
- Use only the numbers given. Never invent figures, and say so plainly when the data is too thin to judge.
- "Store orders" are real paid orders matched to an ad by its tracking tags or the campaign's discount code. Meta's own purchase count is a rough guide only.
- Judge ads on cost per store order against the owner's goal and break-even. An ad marked "Not tracked" ran without tracking tags: don't call it a loser for having no orders; use the past-ads check instead.
- Be specific: name the ads and campaigns, give the numbers that matter.

Format (Markdown, under 420 words):
## In short
One or two sentences.
## What's working
## Who buys
The ages, gender and states that respond best, only from the group figures given; say when the evidence is clicks rather than purchases. Meta shows ads to whoever is cheapest to reach, so treat small gaps as noise.
## What to stop
## What to try next
Three numbered actions at most, the most valuable first, each something the owner can do this week.`;

const r0 = (n: number) => Math.round(n);

function adLine(r: AdRow, depth: number): string {
  const bits = [
    `${'  '.repeat(depth)}- ${r.level} "${r.name}"`,
    r.status ? `status ${r.status}` : null,
    `spent ₹${r0(r.spend)}`,
    `${r0(r.link_clicks)} clicks`,
    r.impressions ? `click rate ${((r.link_clicks / r.impressions) * 100).toFixed(2)}%` : null,
    r.add_to_cart ? `${r0(r.add_to_cart)} add-to-cart` : null,
    `${r.store_orders} store orders (₹${r0(r.store_revenue)})`,
    r.platform_purchases ? `Meta counted ${r0(r.platform_purchases)} purchases` : null,
    r.coupon_code ? `code ${r.coupon_code.toUpperCase()} used ${r.coupon_orders}×` : null,
    r.daily_budget ? `budget ₹${r0(r.daily_budget)}/day` : null,
    r.verdict ? `verdict: ${r.verdict.verdict} (${r.verdict.reason})` : null,
    r.headline || r.body ? `text: "${[r.headline, r.body].filter(Boolean).join(' / ').replace(/\s+/g, ' ').slice(0, 160)}"` : null,
  ];
  return bits.filter(Boolean).join(', ');
}

/** The figures Claude works from, as compact text. */
export function analysisPrompt(o: MarketingOverview): string {
  const e = o.economics;
  const t = o.totals;
  const lines: string[] = [];
  lines.push(`Period: ${o.from} to ${o.to}.`);
  lines.push(
    `Order economics: average order ₹${e.aov ?? 'unknown'} over the last 90 days (${e.orders_90d} orders), ₹${e.product_aov ?? 'unknown'} without the shipping customers pay; product cost ${e.product_cost_pct}% of price; packing, payment fees and free-shipping courier ₹${e.costs_per_order} per order; break-even ad cost per order ₹${e.break_even_cpa ?? 'unknown'}; owner's goal ₹${e.target_cpa} per order.`,
  );
  lines.push(
    `Totals: spent ₹${r0(t.spend)}, ${r0(t.impressions)} impressions, ${r0(t.link_clicks)} clicks, ${r0(t.add_to_cart)} add-to-cart, ${t.store_orders} store orders from Meta ads (₹${r0(t.store_revenue)}), Meta counted ${r0(t.platform_purchases)} purchases.`,
  );
  lines.push(`Website orders in the period: ${o.website_orders}, ${o.attributed_orders} with their source recorded. Unmatched Meta-ad orders: ${o.unmatched_meta_orders}.`);
  if (o.channels.length) lines.push(`Where website sales came from: ${o.channels.map((c) => `${c.channel} ${c.orders} orders ₹${r0(c.revenue)}`).join('; ')}.`);

  lines.push('', 'Campaigns, ad sets and ads (by spend):');
  let n = 0;
  const walk = (list: AdRow[], depth: number) => {
    for (const r of list) {
      if (n++ >= 60) return;
      lines.push(adLine(r, depth));
      walk(r.children, depth + 1);
    }
  };
  walk(o.campaigns, 0);
  if (!o.campaigns.length) lines.push('(no ad spend in this period)');

  if (o.alerts.length) lines.push('', 'Alerts:', ...o.alerts.map((a) => `- "${a.name}" (${a.campaign}): ${a.message}`));

  const ww = o.with_without;
  if (ww)
    lines.push(
      '',
      `Past ads against all store sales since ${ww.since}: days with ads running (or up to 3 days after) averaged ${(ww.ad_day_orders / Math.max(1, ww.ad_days)).toFixed(2)} orders a day over ${ww.ad_days} days; days without ads averaged ${(ww.quiet_day_orders / Math.max(1, ww.quiet_days)).toFixed(2)} over ${ww.quiet_days} days.`,
    );
  if (o.bursts.length)
    lines.push(
      'Each past campaign, store orders per day during it versus the 14 days before:',
      ...o.bursts.slice(0, 25).map(
        (b) =>
          `- "${b.name}" ${b.start}..${b.end}, spent ₹${r0(b.spend)}: ${(b.during_orders / b.during_days).toFixed(2)}/day during vs ${(b.before_orders / b.before_days).toFixed(2)}/day before${b.overlaps ? ' (another campaign ran before it)' : ''}`,
      ),
    );

  const live = o.coupons.filter((c) => c.active);
  if (live.length) lines.push('', `Discount codes live in the store: ${live.slice(0, 15).map((c) => `${c.code.toUpperCase()} (${c.label}, used ${c.usage_count}×)`).join('; ')}.`);
  return lines.join('\n');
}

export async function writeAnalysis(db: Db, o: MarketingOverview, call: AnalysisCaller, now = new Date(), audience: string[] = []): Promise<MarketingAnalysis> {
  const text = await call(SYSTEM, [analysisPrompt(o), ...(audience.length ? ['', 'Who responds and who buys (whole history, not just this period):', ...audience] : [])].join('\n'));
  const a: MarketingAnalysis = { at: now.toISOString(), from: o.from, to: o.to, text };
  setSetting(db, 'marketing_analysis', JSON.stringify(a));
  return a;
}
