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
export function assertNoSessionOptions(url: URL): void;
export function assertPlanIdentity(identity: {
  nodeEnv: string | undefined;
  urlUser: string;
  sessionUser: string;
  currentUser: string;
}): void;
