const PRO_EMAILS = [
  'bryanmadera@me.com', // Bryan — founder, lifetime Pro forever
];

function requireDemoPassword() {
  const password = process.env.FORGE_DEMO_PASSWORD;
  if (typeof password !== 'string' || !password.trim()) {
    throw new Error('Manual demo seeding requires FORGE_DEMO_PASSWORD');
  }
  return password;
}

// Both PostgreSQL adapters accept positional parameters. Never create an account here.
async function grantFounderPro(run) {
  for (const email of PRO_EMAILS) {
    try {
      await run('UPDATE users SET is_pro=1 WHERE email=$1', [email]);
    } catch {
      console.warn('Founder Pro update failed');
    }
  }
}

module.exports = { requireDemoPassword, grantFounderPro };
