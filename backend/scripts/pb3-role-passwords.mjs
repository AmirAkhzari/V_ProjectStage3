// PB-3 dry run only: generate passwords for vproject_migrator and vproject_plan with a CSPRNG, set them through the
// OWNER connection, and hand the two connection URLs to the rest of the job through GITHUB_ENV.
// Nothing is printed except mask lines. The SQL goes to a 0600 file in RUNNER_TEMP that the workflow deletes right
// after psql (the workflow never prints it). Passwords expire after 12 hours (VALID UNTIL).
import { randomBytes } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'; // no characters that need quoting
const LENGTH = 40;

export function generatePassword(length = LENGTH) {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(64)) {
      // Rejection sampling: 248 = 62 * 4, so the modulo is unbiased.
      if (byte < 248 && out.length < length) out += ALPHABET[byte % ALPHABET.length];
    }
  }
  return out;
}

function main() {
  const ownerUrl = process.env.NEON_DRYRUN_OWNER_URL;
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!ownerUrl || !runnerTemp)
    throw new Error('NEON_DRYRUN_OWNER_URL and RUNNER_TEMP are required');
  const owner = new URL(ownerUrl);
  const roles = ['vproject_migrator', 'vproject_plan'];
  const passwords = Object.fromEntries(roles.map((role) => [role, generatePassword()]));
  const validUntil = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

  for (const pw of Object.values(passwords)) console.log(`::add-mask::${pw}`);
  const urls = {};
  for (const role of roles) {
    const u = new URL(owner.href);
    u.username = role;
    u.password = passwords[role];
    urls[role] = u.href;
    console.log(`::add-mask::${u.href}`);
  }

  const sql =
    roles
      .map(
        (role) =>
          `ALTER ROLE ${role} WITH LOGIN PASSWORD '${passwords[role]}' VALID UNTIL '${validUntil}';`,
      )
      .join('\n') + '\n';
  writeFileSync(`${runnerTemp}/pb3-passwords.sql`, sql, { mode: 0o600 });

  if (process.env.GITHUB_ENV) {
    appendFileSync(
      process.env.GITHUB_ENV,
      `NEON_MIGRATOR_URL=${urls.vproject_migrator}\nNEON_PLAN_URL=${urls.vproject_plan}\n`,
    );
  }
  console.log(
    `generated passwords for ${roles.join(' and ')}, valid until ${validUntil} (values not printed)`,
  );
}

// Run only when executed directly, so the unit test can import generatePassword without side effects.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
