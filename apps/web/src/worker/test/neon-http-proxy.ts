// Test only. Answers Neon's HTTP query protocol from a plain Postgres server,
// so tests run the real driver, the real SQL and real row locks without
// touching Neon. Covers only what drizzle-orm/neon-http uses: single queries
// and array transactions.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { neonConfig } from '@neondatabase/serverless'
import pg from 'pg'

type Query = { query: string; params?: unknown[] }

const rawText = { getTypeParser: () => (value: unknown) => value }

async function run(client: pg.Client, { query, params }: Query) {
  const result = await client.query({ text: query, values: params ?? [], rowMode: 'array', types: rawText as never })
  return {
    command: result.command,
    rowCount: result.rowCount,
    rowAsArray: true,
    fields: result.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })),
    rows: result.rows,
  }
}

export async function startNeonHttpProxy(serverUrl: string): Promise<{ close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      const target = new URL(serverUrl)
      target.pathname = new URL(String(req.headers['neon-connection-string'])).pathname
      const client = new pg.Client({ connectionString: target.toString() })
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      try {
        await client.connect()
        const body = JSON.parse(Buffer.concat(chunks).toString()) as Query | { queries: Query[] }
        if (!('queries' in body)) return reply(200, await run(client, body))

        await client.query('begin')
        const results = []
        for (const query of body.queries) results.push(await run(client, query))
        await client.query('commit')
        reply(200, { results })
      } catch (err) {
        const { message, code, constraint } = err as { message: string; code?: string; constraint?: string }
        reply(400, { message, code, constraint })
      } finally {
        await client.end().catch(() => undefined)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  neonConfig.fetchEndpoint = () => `http://127.0.0.1:${port}/sql`
  return { close: () => new Promise((resolve) => server.close(() => resolve())) }
}
