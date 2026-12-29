import { captureConsoleErrors } from './error-log.ts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { DEFAULT_DB_PATH, openDb } from './db.ts';
import { isEmpty, seedDatabase } from './seed.ts';
import { authConfigFromEnv } from './auth.ts';
import { httpFetcher, scheduleSync, wooConfigFromEnv } from './woocommerce.ts';
import { httpShopApi, scheduleShop } from './wa-shop.ts';
import { claudeAssistantCaller, scheduleAssistant } from './wa-assistant.ts';
import { claudeSocialCaller, graphProfile, graphSender, scheduleSocial } from './social-chat.ts';
import { scheduleWhatsAppBot } from './chatbot.ts';
import { emailConfigFromEnv, resendSender } from './email.ts';
import { ensureDefaultWorkflows, scheduleWorkflows } from './workflows.ts';
import { scheduleDailyBackups, snapshotBeforeStart } from './backup.ts';
import { ensureCatalogue } from './inventory.ts';
import { scheduleOrderJob } from './order-sync.ts';
import { scheduleZohoSync, zohoConfigFromEnv } from './zoho.ts';
import { httpTransport, scheduleWhatsApp, waConfigFromEnv } from './whatsapp.ts';
import { scheduleOrderEmails } from './order-email.ts';
import { scheduleShippingSync, shippingProvidersFromEnv } from './shipping-sync.ts';
import { googleAdsConfigFromEnv, httpGoogleMutate, httpGooglePost, scheduleGoogleAdsSync } from './google-ads.ts';
import { refreshGoogleAudiences } from './google-audiences.ts';
import { httpMetaPost, metaAdsConfigFromEnv, scheduleMetaAdsSync } from './meta-ads.ts';
import { scheduleAdsReport } from './ads-report.ts';
import { scheduleSummary } from './owner-summary.ts';
import { scheduleOutreach } from './prospect-routes.ts';
import { claudeContentCaller } from './content-ai.ts';
import { currentBalances } from './ad-balance.ts';
import { refreshAudiences } from './meta-audiences.ts';
import { runAutopilot } from './ad-tests.ts';
import { syncAudience } from './audience.ts';
import { resetJobs, scheduleHealthCheck } from './health.ts';
import { scheduleRecovery } from './recovery.ts';
import { guardSender } from './suppression.ts';
import { scheduleCompetitors } from './competitors.ts';
import { scheduleSegments } from './segments.ts';
import { httpGraph, scheduleContent, socialConfigFromEnv } from './content-publish.ts';

const port = Number(process.env.PORT ?? 3001);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Keep a copy of the existing database before migrations run, then one a day.
try {
  const saved = snapshotBeforeStart(DEFAULT_DB_PATH);
  if (saved) console.log(`Database snapshot saved: ${path.basename(saved)}`);
} catch (err) {
  console.error('Startup snapshot failed:', err instanceof Error ? err.message : err);
}
const db = openDb();
// Every error the server prints also goes in the error log, for the owner to read.
captureConsoleErrors(db);
resetJobs(db); // each schedule below switches its own job on
scheduleDailyBackups(db, DEFAULT_DB_PATH);

// First run: load mock data so the app has something to show. Set SEED_ON_EMPTY=false to start blank.
if (process.env.SEED_ON_EMPTY !== 'false' && isEmpty(db)) {
  seedDatabase(db);
  console.log('Empty database: loaded mock data.');
}

// Ready-made email sequences, added once and paused until the team switches them on.
ensureDefaultWorkflows(db);
// The ERP item catalogue (names and units only, no stock or costs), added once.
ensureCatalogue(db);

const auth = authConfigFromEnv();
const woo = wooConfigFromEnv();
const app = createApp(db, { staticDir: path.join(rootDir, 'dist'), auth, woo, dbFile: DEFAULT_DB_PATH });

// Pull new store customers and orders automatically (hourly by default) once the app is protected.
if (woo && (auth.password || process.env.ALLOW_SYNC_WITHOUT_PASSWORD === 'true')) {
  scheduleSync(db, woo, Math.max(5, Number(process.env.WOO_SYNC_MINUTES) || 60));
  console.log('Online store sync enabled.');
}
// Orders: pick up store changes, send updates back to the store and auto-deliver, every 10 minutes.
scheduleOrderJob(db, woo && (auth.password || process.env.ALLOW_SYNC_WITHOUT_PASSWORD === 'true') ? woo : null);
const zoho = zohoConfigFromEnv();
if (zoho.cfg && (auth.password || process.env.ALLOW_SYNC_WITHOUT_PASSWORD === 'true')) {
  scheduleZohoSync(db, zoho.cfg, Math.max(10, Number(process.env.ZOHO_SYNC_MINUTES) || 30));
}
// WhatsApp: send due messages every 30 seconds once the API key is set and the app is protected.
const wa = waConfigFromEnv();
if (wa.cfg && auth.password) {
  scheduleWhatsApp(db, httpTransport(wa.cfg));
  // The WhatsApp shop: payment checks, unpaid carts, delivery charges and the product catalog.
  scheduleShop(db, httpShopApi(wa.cfg), httpTransport(wa.cfg), { storeUrl: woo?.url ?? null, fetcher: woo ? httpFetcher(woo) : null });
  // The reply assistant: Claude answers customer questions (switched on in WhatsApp settings).
  const claudeKey = process.env.ANTHROPIC_API_KEY?.trim();
  // The chat menu: answers with buttons, without Claude (switched on in WhatsApp settings).
  scheduleWhatsAppBot(db, httpTransport(wa.cfg));
  if (claudeKey) scheduleAssistant(db, claudeAssistantCaller(claudeKey), httpTransport(wa.cfg));
  console.log(`WhatsApp sending enabled (${wa.provider}).`);
}
// Instagram and Facebook chats: the shop link first, then the reply assistant (switches in Instagram & Facebook settings).
const socialChat = socialConfigFromEnv();
if (socialChat.token && auth.password) {
  const graph = httpGraph(socialChat.base, socialChat.token);
  const claudeKey = process.env.ANTHROPIC_API_KEY?.trim();
  scheduleSocial(db, { send: graphSender(db, graph), caller: claudeKey ? claudeSocialCaller(claudeKey) : null, profile: graphProfile(db, graph) });
  console.log('Instagram and Facebook replies enabled.');
}
// Workflow emails: enrol and send every 15 minutes once Resend is set up and the app is protected.
const email = emailConfigFromEnv();
if (email && auth.password) {
  scheduleWorkflows(db, email, guardSender(db, resendSender(email)), auth.secret, Math.max(5, Number(process.env.WORKFLOW_RUN_MINUTES) || 15));
  console.log(`Workflow emails enabled (sending as ${email.from}).`);
}
// Shipping emails to customers (shipped with tracking, out for delivery, failed delivery), every minute.
if (email && auth.password) scheduleOrderEmails(db, email, guardSender(db, resendSender(email)), path.join(path.dirname(DEFAULT_DB_PATH), 'uploads'));
// Shiprocket / Nimbuspost: AWBs and courier status every 15 minutes once their logins are set.
const shipping = shippingProvidersFromEnv();
if (shipping.length && auth.password) {
  scheduleShippingSync(db, shipping, Math.max(5, Number(process.env.SHIPPING_SYNC_MINUTES) || 15));
  console.log(`Shipping sync enabled (${shipping.map((p) => p.key).join(', ')}).`);
}
// Google ads: campaigns and results every 6 hours once its settings are in.
const googleAds = googleAdsConfigFromEnv();
if (googleAds.cfg && auth.password) {
  scheduleGoogleAdsSync(db, googleAds.cfg, Math.max(1, Number(process.env.GOOGLE_ADS_SYNC_HOURS) || 6));
  // Customer lists already sent to Google are refreshed once a week.
  const gcfg = googleAds.cfg;
  const gRefresh = () =>
    refreshGoogleAudiences(db, gcfg, httpGoogleMutate(gcfg), httpGooglePost(gcfg)).catch((err) => console.error('Google lists refresh failed:', err instanceof Error ? err.message : err));
  setTimeout(gRefresh, 6 * 60_000).unref();
  setInterval(gRefresh, 6 * 3_600_000).unref();
  console.log(`Google ads sync enabled (${googleAds.cfg.customerId}).`);
}
// Meta ads: campaigns, ads and results every 3 hours once the token is set.
const metaAds = metaAdsConfigFromEnv();
if (metaAds.cfg && auth.password) {
  // After each sync, creative tests in test mode may pause their losing creatives.
  // Who the ads reach and who responds (age, gender, state, placement) is re-read once a day.
  const adsCfg = metaAds.cfg;
  const autopilotPost = httpMetaPost(adsCfg);
  scheduleMetaAdsSync(db, metaAds.cfg, Math.max(1, Number(process.env.META_ADS_SYNC_HOURS) || 3), async () => {
    const paused = await runAutopilot(db, autopilotPost);
    if (paused.length) console.log(`Test mode paused: ${paused.join(', ')}`);
    await syncAudience(db, adsCfg);
  });
  console.log(`Meta ads sync enabled (${metaAds.cfg.accountId}).`);
  // Customer lists already sent to Meta are refreshed once a week.
  const cfg = metaAds.cfg;
  const refresh = () => refreshAudiences(db, cfg, httpMetaPost(cfg)).catch((err) => console.error('Meta audiences refresh failed:', err instanceof Error ? err.message : err));
  setTimeout(refresh, 5 * 60_000).unref();
  setInterval(refresh, 6 * 3_600_000).unref();
}
// The Monday ads report and overspend alerts, once someone is on the list (Ads page).
if (auth.password) scheduleAdsReport(db, { sender: email ? resendSender(email) : null, crmUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null });
// Prospecting: outreach emails from the connected Gmail, its replies, and contact emails from shop websites.
if (auth.password) scheduleOutreach(db, process.env.ANTHROPIC_API_KEY?.trim() ? claudeContentCaller(process.env.ANTHROPIC_API_KEY.trim()) : null);
// The morning summary to the same people, and B2B invoice reminders, once switched on.
if (auth.password)
  scheduleSummary(db, { sender: email ? resendSender(email) : null, crmUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null, balances: () => currentBalances(db) });
// Content studio: scheduled posts go out to Instagram, Facebook and WhatsApp when their time comes.
if (auth.password) {
  const social = socialConfigFromEnv();
  scheduleContent(db, { reviewRequired: !!process.env.ANTHROPIC_API_KEY?.trim(), graph: social.token ? httpGraph(social.base, social.token) : null, publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null });
}
// Failed payments and unfinished checkouts (WhatsApp and email switches), and old store events wiped.
if (auth.password) scheduleRecovery(db, { email, sender: email ? resendSender(email) : null, secret: auth.secret });
// Emails to customer segments, a few at a time.
if (auth.password && email) scheduleSegments(db, { email, sender: resendSender(email), secret: auth.secret });
// Competitors' prices and stock, about once a day.
if (auth.password) scheduleCompetitors(db);
// Watches the jobs and feeds above, and tells the owner when one stops.
scheduleHealthCheck(db, { sender: email && auth.password ? resendSender(email) : null, crmUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || null });
if (!auth.password) console.warn('APP_PASSWORD is not set: anyone who can reach this server can use the CRM.');

const server = app.listen(port, () => {
  console.log(`CRM API listening on http://localhost:${port}  (db: ${DEFAULT_DB_PATH})`);
});

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// A background job that throws outside its own error handling is logged, not allowed to stop the
// whole app (Node exits on unhandled rejections by default).
process.on('unhandledRejection', (err) => console.error('Unhandled error in a background task:', err instanceof Error ? err.message : err));
