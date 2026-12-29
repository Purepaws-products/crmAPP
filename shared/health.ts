// What has stopped or looks wrong. See server/health.ts.
export interface JobState {
  job: string;
  every_minutes: number;
  last_ok_at: string | null;
  last_error: string | null;
  fails: number;
  stopped: boolean;
}

export interface HealthProblem {
  id: string;
  /** stopped: a job or feed isn't delivering. data: figures will be off until it's fixed. */
  kind: 'stopped' | 'data';
  title: string;
  detail: string;
  /** A page in the CRM where it can be fixed. */
  link: string | null;
}

export interface HealthReport {
  problems: HealthProblem[];
  jobs: JobState[];
}
