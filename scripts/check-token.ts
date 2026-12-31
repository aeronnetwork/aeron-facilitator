/**
 * Verify the configured token and print the EIP-712 domain to pin.
 *
 * Run this from a machine with an unthrottled path to the RPC, then copy the
 * printed TOKEN_NAME / TOKEN_VERSION into wrangler.jsonc. The Worker trusts
 * those values so that no cold isolate has to ask the chain again.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertAsset } from '../src/boot.js'
import { createClients } from '../src/chain.js'
import { loadConfig } from '../src/config.js'
import { computeDomainSeparator, resolveDomain } from '../src/payments.js'

/** Local convenience: absent in CI and when checking a network by name. */
function loadDevVars(): void {
  const path = join(dirname(fileURLToPath(import.meta.url)), '..', '.dev.vars')
  let contents: string
  try {
    contents = readFileSync(path, 'utf8')
  } catch {
    return
  }
  for (const line of contents.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m && m[1] && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}

async function main(): Promise<void> {
  loadDevVars()
  // Discovery must actually run, so ignore any pinned pair for this check.
  delete process.env['TOKEN_NAME']
  delete process.env['TOKEN_VERSION']

  const cfg = loadConfig(process.env)
  const { publicClient } = createClients(cfg)

  await assertAsset(publicClient, cfg)
  const domain = await resolveDomain(publicClient, cfg)

  process.stdout.write(
    `token ${cfg.ASSET_ADDRESS} on ${cfg.CHAIN_NAME} (${cfg.CHAIN_ID}) is ` +
      `${cfg.ASSET_SYMBOL} with ${cfg.ASSET_DECIMALS} decimals\n` +
      `domain separator matches: ${computeDomainSeparator(domain)}\n\n` +
      'Pin these in wrangler.jsonc (or src/networks.ts, for a preset):\n' +
      `  "TOKEN_NAME": ${JSON.stringify(domain.name)},\n` +
      `  "TOKEN_VERSION": ${JSON.stringify(domain.version)}\n`,
  )
}

main().catch((err) => {
  process.stderr.write(`check failed: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
