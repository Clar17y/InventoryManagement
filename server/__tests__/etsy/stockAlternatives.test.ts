import { expect, it } from 'vitest'
import { allocateAlternatives } from '../../lib/etsy/sync/stockAlternatives'

// Exhaustive reference for tiny integer cases only. Try every eligible lot
// for one unit at a time, also allowing that unit to go unfilled.
function maximumFilled(units: number[][], free: number[], index = 0): number {
  if (index === units.length) return 0
  let best = maximumFilled(units, free, index + 1)
  for (const lot of units[index]) {
    if (!free[lot]) continue
    free[lot]--
    best = Math.max(best, 1 + maximumFilled(units, free, index + 1))
    free[lot]++
  }
  return best
}

it('matches exhaustive capacity and eligibility checks for all triples of nonempty choices over three lots', () => {
  const subsets = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]]
  const capacity = [2, 2, 1]
  const required = [2, 1, 2]
  for (const first of subsets) {
    for (const second of subsets) {
      for (const third of subsets) {
        const options = [first, second, third]
        const plans = allocateAlternatives(options.map((ids, index) => ({
          required: required[index],
          lots: ids.map(id => ({ id: String(id), remaining: capacity[id] })),
        })))
        const used = [0, 0, 0]
        for (const [index, plan] of plans.entries()) {
          let filled = 0
          for (const [id, amount] of plan.picks) {
            expect(options[index]).toContain(Number(id))
            expect(amount).toBeGreaterThanOrEqual(0)
            used[Number(id)] += amount
            filled += amount
          }
          expect(plan.missing).toBeGreaterThanOrEqual(0)
          expect(filled + plan.missing).toBe(required[index])
        }
        used.forEach((amount, id) => expect(amount).toBeLessThanOrEqual(capacity[id]))
        const units = [first, first, second, third, third]
        expect(used[0] + used[1] + used[2], JSON.stringify(options)).toBe(maximumFilled(units, [...capacity]))
      }
    }
  }
})
