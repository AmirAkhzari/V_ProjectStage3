export interface TestAssertion {
  fullName: string;
  status: string;
}
export interface TestFileResult {
  name: string;
  assertionResults?: TestAssertion[];
}
export interface VitestJsonReport {
  testResults?: TestFileResult[];
}
export const ALLOWED_SKIPPED_FILES: Map<string, string>;
export const ALLOWED_TODO_FILES: Map<string, string>;
export function findUnexpectedSkips(report: VitestJsonReport): string[];
