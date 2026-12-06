export interface JournalEntry {
  idx: number;
  tag: string;
  when: number;
  hash?: string;
}
export interface AppliedRow {
  hash: unknown;
  created_at: unknown;
}
export function readJournal(journal: unknown): JournalEntry[];
export function checkApplied(entries: JournalEntry[], rows: AppliedRow[]): JournalEntry[];
export function assertPlanRoleName(currentUser: string, nodeEnv: string | undefined): void;
