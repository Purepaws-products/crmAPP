import type { SQLInputValue } from 'node:sqlite';
import { transaction, type Db } from './db.ts';
import type { Activity, ActivityType, Lead, LeadWithActivities, Stage } from '../shared/domain.ts';
import { CLOSED_STAGES, STAGE_LABELS } from '../shared/domain.ts';

export type LeadInput = Omit<
  Lead,
  | 'id' | 'created_at' | 'updated_at' | 'stage_changed_at' | 'closed_at'
  | 'external_source' | 'external_id' | 'orders_count' | 'last_order_at' | 'email_opt_out_at'
>;

export interface LeadFilters {
  search?: string;
  stage?: Stage;
  source?: string;
  owner?: string;
  sort?: SortColumn;
  order?: 'asc' | 'desc';
}

export const SORT_COLUMNS = ['created_at', 'updated_at', 'value', 'company', 'last_name', 'stage', 'owner'] as const;
export type SortColumn = (typeof SORT_COLUMNS)[number];

const now = () => new Date().toISOString();

export function listLeads(db: Db, f: LeadFilters = {}): Lead[] {
  const where: string[] = [];
  const params: SQLInputValue[] = [];

  if (f.search) {
    where.push(
      `(first_name || ' ' || last_name LIKE ? OR email LIKE ? OR company LIKE ? OR IFNULL(phone, '') LIKE ?)`,
    );
    const like = `%${f.search}%`;
    params.push(like, like, like, like);
  }
  if (f.stage) {
    where.push('stage = ?');
    params.push(f.stage);
  }
  if (f.source) {
    where.push('source = ?');
    params.push(f.source);
  }
  if (f.owner) {
    where.push('owner = ?');
    params.push(f.owner);
  }

  // Sort column comes from a fixed allow-list, so interpolation is safe here.
  const sort: SortColumn = f.sort ?? 'created_at';
  const order = f.order === 'asc' ? 'ASC' : 'DESC';
  const sql = `SELECT * FROM leads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY ${sort} ${order}, id DESC`;
  return db.prepare(sql).all(...params) as unknown as Lead[];
}

export function getLead(db: Db, id: number): Lead | undefined {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as unknown as Lead | undefined;
}

export function getLeadWithActivities(db: Db, id: number): LeadWithActivities | undefined {
  const lead = getLead(db, id);
  if (!lead) return undefined;
  const activities = db
    .prepare('SELECT * FROM activities WHERE lead_id = ? ORDER BY created_at DESC, id DESC')
    .all(id) as unknown as Activity[];
  return { ...lead, activities };
}

export function addActivity(db: Db, leadId: number, type: ActivityType, description: string, at = now()): Activity {
  const result = db
    .prepare('INSERT INTO activities (lead_id, type, description, created_at) VALUES (?, ?, ?, ?)')
    .run(leadId, type, description, at);
  return db.prepare('SELECT * FROM activities WHERE id = ?').get(result.lastInsertRowid) as unknown as Activity;
}

export function createLead(db: Db, input: LeadInput): Lead {
  return transaction(db, () => {
    const ts = now();
    const closedAt = CLOSED_STAGES.includes(input.stage) ? ts : null;
    const result = db
      .prepare(
        `INSERT INTO leads (first_name, last_name, email, phone, company, title, source, stage, value, owner,
                            notes, expected_close_date, created_at, updated_at, stage_changed_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.first_name,
        input.last_name,
        input.email,
        input.phone,
        input.company,
        input.title,
        input.source,
        input.stage,
        input.value,
        input.owner,
        input.notes,
        input.expected_close_date,
        ts,
        ts,
        ts,
        closedAt,
      );
    const id = Number(result.lastInsertRowid);
    addActivity(db, id, 'created', `Lead created in ${STAGE_LABELS[input.stage]}`, ts);
    return getLead(db, id)!;
  });
}

export function updateLead(db: Db, id: number, patch: Partial<LeadInput>): Lead | undefined {
  return transaction(db, () => {
    const existing = getLead(db, id);
    if (!existing) return undefined;

    const ts = now();
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined) continue;
      fields.push(`${key} = ?`);
      params.push(val as SQLInputValue);
    }

    if (patch.stage && patch.stage !== existing.stage) {
      fields.push('stage_changed_at = ?', 'closed_at = ?');
      params.push(ts, CLOSED_STAGES.includes(patch.stage) ? ts : null);
      addActivity(
        db,
        id,
        'stage_change',
        `Stage changed from ${STAGE_LABELS[existing.stage]} to ${STAGE_LABELS[patch.stage]}`,
        ts,
      );
    }

    if (fields.length === 0) return existing;
    fields.push('updated_at = ?');
    params.push(ts, id);
    // Column names come from the validated (zod-stripped) patch object, never from raw input.
    db.prepare(`UPDATE leads SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return getLead(db, id);
  });
}

export function deleteLead(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM leads WHERE id = ?').run(id).changes > 0;
}

export function listOwners(db: Db): string[] {
  const rows = db.prepare('SELECT DISTINCT owner FROM leads ORDER BY owner').all() as { owner: string }[];
  return rows.map((r) => r.owner);
}
