// Mock data generator. Produces a deterministic, realistic-looking set of leads spread over the past year.
// Run directly to wipe and re-seed:  npm run seed
import { pathToFileURL } from 'node:url';
import { openDb, transaction, type Db } from './db.ts';
import type { Source, Stage } from '../shared/domain.ts';
import { OPEN_STAGES, STAGE_LABELS } from '../shared/domain.ts';

const FIRST_NAMES = [
  'Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Ethan', 'Sophia', 'Mason', 'Isabella', 'Lucas', 'Mia', 'Elijah',
  'Amelia', 'James', 'Harper', 'Benjamin', 'Evelyn', 'Henry', 'Aria', 'Daniel', 'Chloe', 'Mateo', 'Layla',
  'Samuel', 'Zoe', 'David', 'Nora', 'Leo', 'Hannah', 'Owen', 'Maya', 'Gabriel', 'Leah', 'Isaac', 'Ruby',
];
const LAST_NAMES = [
  'Bennett', 'Carter', 'Diaz', 'Ellis', 'Foster', 'Garcia', 'Hughes', 'Iverson', 'Jensen', 'Kim', 'Lopez',
  'Murphy', 'Nguyen', 'Okafor', 'Patel', 'Quinn', 'Reyes', 'Singh', 'Turner', 'Underwood', 'Vasquez',
  'Walsh', 'Xu', 'Young', 'Zimmerman', 'Brooks', 'Coleman', 'Dawson', 'Fischer', 'Grant',
];
const COMPANIES = [
  'Northwind Logistics', 'Bluefin Analytics', 'Cedar & Pine Interiors', 'Brightpath Learning', 'Summit Dental Group',
  'Harborview Properties', 'Ironclad Manufacturing', 'Greenleaf Organics', 'Redstone Construction', 'Lumen Health',
  'Vertex Software', 'Coastal Fitness Co', 'Maple Street Bakery', 'Atlas Freight', 'Silverline Insurance',
  'Oakridge Veterinary', 'Pinnacle Legal', 'Riverbend Hotels', 'Copperfield Media', 'Evergreen Landscaping',
  'Nimbus Cloud Services', 'Granite Peak Outfitters', 'Horizon Travel', 'Keystone Accounting', 'Willow Creek Farms',
  'Beacon Marketing', 'Polaris Robotics', 'Sterling Auto Group', 'Juniper Wellness', 'Clearwater Plumbing',
  'Foxglove Florists', 'Trailhead Coffee', 'Meridian Architects', 'Quartz Security', 'Sunrise Senior Living',
];
const TITLES = [
  'Owner', 'CEO', 'Operations Manager', 'Marketing Director', 'Office Manager', 'COO', 'Head of Sales',
  'Purchasing Manager', 'General Manager', 'IT Director', 'Founder', 'VP Finance',
];
export const SEED_OWNERS = ['Alex Morgan', 'Jordan Lee', 'Priya Shah', 'Sam Rivera'];

const SOURCE_WEIGHTS: [Source, number][] = [
  ['website', 30], ['referral', 18], ['linkedin', 20], ['cold_outreach', 12], ['event', 10], ['advertising', 10],
];
// Some sources convert better than others, which makes the analytics tab more interesting.
const SOURCE_WIN_BIAS: Record<Source, number> = {
  website: 0.5, online_store: 0.6, referral: 0.72, linkedin: 0.48, cold_outreach: 0.3, event: 0.55, advertising: 0.38,
};

const NOTE_SNIPPETS = [
  'Interested in the annual plan; wants pricing for 10 seats.',
  'Asked for a case study from a similar business.',
  'Budget approval expected next quarter.',
  'Currently using a competitor, contract renews soon.',
  'Decision maker is the owner; schedule demo with both partners.',
  'Very responsive, prefers email over phone.',
  'Needs integration with their accounting software.',
  'Price-sensitive; consider offering the starter bundle.',
];
const CALL_SNIPPETS = [
  'Discovery call: walked through current workflow and pain points.',
  'Left voicemail, will try again Thursday.',
  'Follow-up call about implementation timeline.',
  'Quick check-in, still evaluating options.',
];
const EMAIL_SNIPPETS = [
  'Sent intro email with product overview.',
  'Sent proposal PDF and pricing sheet.',
  'Shared onboarding checklist.',
  'Followed up on open questions from the demo.',
];
const MEETING_SNIPPETS = [
  'Product demo with the team (45 min).',
  'On-site visit to review requirements.',
  'Contract review meeting with their finance lead.',
];

/** Small seeded PRNG (mulberry32) so mock data is identical on every run. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedDatabase(db: Db, { count = 140, now = new Date(), seed = 42 } = {}) {
  const rand = rng(seed);
  const pick = <T>(arr: readonly T[]) => arr[Math.floor(rand() * arr.length)];
  const between = (min: number, max: number) => min + rand() * (max - min);
  const weighted = <T>(items: [T, number][]) => {
    const total = items.reduce((s, [, w]) => s + w, 0);
    let r = rand() * total;
    for (const [item, w] of items) if ((r -= w) <= 0) return item;
    return items[items.length - 1][0];
  };
  const DAY = 86_400_000;
  const nowMs = now.getTime();
  const iso = (ms: number) => new Date(Math.min(ms, nowMs)).toISOString();

  const insertLead = db.prepare(
    `INSERT INTO leads (first_name, last_name, email, phone, company, title, source, stage, value, owner, notes,
                        expected_close_date, created_at, updated_at, stage_changed_at, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertActivity = db.prepare(
    'INSERT INTO activities (lead_id, type, description, created_at) VALUES (?, ?, ?, ?)',
  );

  transaction(db, () => {
    for (let i = 0; i < count; i++) {
      const first = pick(FIRST_NAMES);
      const last = pick(LAST_NAMES);
      const company = pick(COMPANIES);
      const source = weighted(SOURCE_WEIGHTS);
      const owner = pick(SEED_OWNERS);
      // Skew creation dates towards recent months so the pipeline looks like a growing business.
      // The first few leads are fresh inbound from the last few hours.
      const fresh = i < 5;
      const ageDays = fresh ? 0 : Math.floor(Math.pow(rand(), 1.4) * 360);
      const createdMs = fresh
        ? nowMs - Math.floor(rand() * 6 * 3_600_000)
        : nowMs - ageDays * DAY - Math.floor(rand() * DAY);
      // Long-tailed deal sizes (~$1.6k to ~$17k), rounded to the nearest $50.
      const value = Math.round((between(1, 25) ** 1.6 * 100 + 1500) / 50) * 50;

      // Older leads are more likely to have been closed.
      let stage: Stage;
      const closeChance = Math.min(0.85, ageDays / 150);
      if (fresh) {
        stage = 'new';
      } else if (rand() < closeChance) {
        stage = rand() < SOURCE_WIN_BIAS[source] ? 'won' : 'lost';
      } else {
        stage = weighted<Stage>([['new', 26], ['contacted', 24], ['qualified', 20], ['proposal', 16], ['negotiation', 14]]);
      }

      // Walk the lead through each stage up to its current one, logging activity on the way.
      const path: Stage[] = [];
      const finalOpenIndex =
        stage === 'won' ? 4 : stage === 'lost' ? Math.floor(rand() * 5) : OPEN_STAGES.indexOf(stage);
      for (let s = 0; s <= finalOpenIndex; s++) path.push(OPEN_STAGES[s]);
      if (stage === 'won' || stage === 'lost') path.push(stage);

      const span = Math.max(1, (nowMs - createdMs) / DAY);
      const stepDays = Math.min(span / path.length, between(4, 18));
      const events: { type: string; description: string; at: number }[] = [
        { type: 'created', description: `Lead created in ${STAGE_LABELS.new}`, at: createdMs },
      ];
      let t = createdMs;
      for (let s = 1; s < path.length; s++) {
        t += stepDays * DAY * between(0.6, 1.4);
        events.push({
          type: 'stage_change',
          description: `Stage changed from ${STAGE_LABELS[path[s - 1]]} to ${STAGE_LABELS[path[s]]}`,
          at: t,
        });
      }
      const stageChangedMs = Math.min(t, nowMs);
      const lastMs = Math.max(stageChangedMs, createdMs);
      const touches = 1 + Math.floor(rand() * (path.length + 1));
      for (let k = 0; k < touches; k++) {
        const kind = pick(['call', 'email', 'email', 'meeting', 'note'] as const);
        const description =
          kind === 'call' ? pick(CALL_SNIPPETS)
          : kind === 'email' ? pick(EMAIL_SNIPPETS)
          : kind === 'meeting' ? pick(MEETING_SNIPPETS)
          : pick(NOTE_SNIPPETS);
        events.push({ type: kind, description, at: between(createdMs, Math.min(lastMs + DAY, nowMs)) });
      }

      const isClosed = stage === 'won' || stage === 'lost';
      const expectedClose = isClosed
        ? null
        : new Date(nowMs + between(7, 90) * DAY).toISOString().slice(0, 10);
      const updatedMs = Math.max(...events.map((e) => Math.min(e.at, nowMs)));

      const result = insertLead.run(
        first,
        last,
        `${first}.${last}@${company.toLowerCase().replace(/[^a-z]+/g, '')}.com`.toLowerCase(),
        `(${Math.floor(between(201, 989))}) 555-${String(Math.floor(between(1000, 9999)))}`,
        company,
        pick(TITLES),
        source,
        stage,
        value,
        owner,
        rand() < 0.6 ? pick(NOTE_SNIPPETS) : null,
        expectedClose,
        iso(createdMs),
        iso(updatedMs),
        iso(stageChangedMs),
        isClosed ? iso(stageChangedMs) : null,
      );
      const leadId = Number(result.lastInsertRowid);
      for (const e of events) insertActivity.run(leadId, e.type, e.description, iso(e.at));
    }
  });
}

export function resetDatabase(db: Db) {
  db.exec('DELETE FROM activities; DELETE FROM leads; DELETE FROM sqlite_sequence;');
}

export function isEmpty(db: Db) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM leads').get() as { n: number };
  return row.n === 0;
}

// CLI entry point: `npm run seed`
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = openDb();
  resetDatabase(db);
  seedDatabase(db);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM leads').get() as { n: number };
  console.log(`Seeded ${n} mock leads.`);
  db.close();
}
