import { POSTGRES_SSL_ENABLED } from '@/app/config';
import { removeParamsFromUrl } from '@/utility/url';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { Client, QueryResultRow } from 'pg';

// Workers has no long-lived pool: Hyperdrive pools connections globally,
// so a fresh Client per query is cheap (Cloudflare-recommended pattern).
// Outside Workers (scripts, tests, plain `next dev`) fall back to
// POSTGRES_URL with a direct connection.
const getConnectionTarget = () => {
  try {
    const { env } = getCloudflareContext();
    const hyperdrive = (
      env as { HYPERDRIVE?: { connectionString?: string } }
    ).HYPERDRIVE;
    if (hyperdrive?.connectionString) {
      return { connectionString: hyperdrive.connectionString, ssl: false };
    }
  } catch {
    // Not running in a Worker context
  }
  const url = process.env.POSTGRES_URL;
  return url ? {
    connectionString: removeParamsFromUrl(url, ['sslmode']),
    ssl: POSTGRES_SSL_ENABLED,
  } : {};
};

export type Primitive = string | number | boolean | undefined | null;

export const query = async <T extends QueryResultRow = any>(
  queryString: string,
  values: Primitive[] = [],
) => {
  const client = new Client(getConnectionTarget());
  try {
    await client.connect();
    return await client.query<T>(queryString, values);
  } finally {
    await client.end().catch(() => undefined);
  }
};

export const sql = <T extends QueryResultRow>(
  strings: TemplateStringsArray,
  ...values: Primitive[]
) => {
  if (!isTemplateStringsArray(strings) || !Array.isArray(values)) {
    throw new Error('Invalid template literal argument');
  }

  let result = strings[0] ?? '';

  for (let i = 1; i < strings.length; i++) {
    result += `$${i}${strings[i] ?? ''}`;
  }

  return query<T>(result, values);
};

const isTemplateStringsArray = (
  strings: unknown,
): strings is TemplateStringsArray => {
  return (
    Array.isArray(strings) && 'raw' in strings && Array.isArray(strings.raw)
  );
};

export const testDatabaseConnection = async () =>
  query('SELECt COUNT(*) FROM pg_stat_user_tables');
