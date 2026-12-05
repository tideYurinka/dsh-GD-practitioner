/**
 * Test support for the attempt storage seam: an in-memory stand-in for
 * `ctx.storageDomain` that keeps the real contract (open once per name, schema
 * validation on every write, no partial merges) so the store runs against
 * behaviour rather than a mock of its own calls.
 */
import {
  ATTEMPTS_TABLE,
  type AttemptDomain,
  type AttemptTable,
  type DomainFacilityLike,
} from '../../src/host/attempt-store.js'
import type { DrillAttempt } from '../../src/shared/contract.js'

/** One opened domain of the in-memory facility. */
export interface MemoryDomain extends AttemptDomain {
  readonly spec: Parameters<DomainFacilityLike['open']>[0]
}

/** An in-memory `ctx.storageDomain`, restorable from a previous run's records. */
export interface MemoryFacility extends DomainFacilityLike {
  /** Records the domain holds, keyed by attempt id. */
  readonly records: Map<string, DrillAttempt>
  /** How many times a domain was opened, so a restart can be observed. */
  readonly opens: number
}

/** Create a facility, optionally pre-loaded with the records of a previous run. */
export function memoryFacility(seed: Iterable<DrillAttempt> = []): MemoryFacility {
  const records = new Map<string, DrillAttempt>()
  for (const attempt of seed) records.set(attempt.id, attempt)
  const open = new Set<string>()
  let opens = 0

  const facility = {
    records,
    get opens(): number {
      return opens
    },
    async open(spec: Parameters<DomainFacilityLike['open']>[0]): Promise<MemoryDomain> {
      if (open.has(spec.name)) throw new Error(`domain '${spec.name}' is already open`)
      open.add(spec.name)
      opens += 1
      const schema = spec.tables[ATTEMPTS_TABLE].valueSchema
      const table: AttemptTable = {
        get: key => records.get(key),
        entries: () => records.entries(),
        put: async (key, value) => {
          records.set(key, schema.parse(value))
        },
        delete: async key => records.delete(key),
      }
      return {
        spec,
        table: () => table,
        close: async () => { open.delete(spec.name) },
      }
    },
  } satisfies MemoryFacility
  return facility
}
