interface Choice {
  required: number
  lots: ReadonlyArray<{ id: string; remaining: number }>
}

interface Step {
  index: number
  amount: number
  from?: { step: Step; lotId: string }
}

// One category, in thousandths. Lots are already ordered by mapping priority
// and pick rule, with explicit substitutions deducted from their capacities.
export function allocateAlternatives(choices: Choice[]) {
  const free = new Map<string, number>()
  const plans = choices.map(({ required, lots }) => {
    for (const lot of lots) {
      // Different variant reads can observe a change to the same lot.
      free.set(lot.id, Math.min(free.get(lot.id) ?? lot.remaining, lot.remaining))
    }
    return { missing: required, picks: new Map<string, number>() }
  })

  // Find the shortest chain of automatic picks that can move to a free lot.
  // Each edge back to a holder is limited by what that holder actually picked.
  function augment(start: number) {
    const queue: Step[] = [{ index: start, amount: plans[start].missing }]
    const visited = new Set([start])
    const seenLots = new Set<string>()
    for (const step of queue) {
      for (const { id } of choices[step.index].lots) {
        if (seenLots.has(id)) continue
        seenLots.add(id)
        const available = free.get(id) ?? 0
        if (available > 0) {
          const amount = Math.min(available, step.amount)
          free.set(id, available - amount)
          // Only the last lot loses free capacity. All others change hands.
          let current = step
          let lotId = id
          while (true) {
            const picks = plans[current.index].picks
            picks.set(lotId, (picks.get(lotId) ?? 0) + amount)
            if (!current.from) return amount
            lotId = current.from.lotId
            picks.set(lotId, picks.get(lotId)! - amount)
            current = current.from.step
          }
        }
        for (let index = 0; index < start; index++) {
          if (visited.has(index)) continue
          const held = plans[index].picks.get(id)
          if (!held) continue
          visited.add(index)
          queue.push({ index, amount: Math.min(step.amount, held), from: { step, lotId: id } })
        }
      }
    }
    return 0
  }

  for (const [index, { lots }] of choices.entries()) {
    const plan = plans[index]
    for (const { id } of lots) {
      if (!plan.missing) break
      const available = free.get(id) ?? 0
      const take = Math.min(plan.missing, available)
      if (take <= 0) continue
      plan.picks.set(id, take)
      free.set(id, available - take)
      plan.missing -= take
    }
    while (plan.missing > 0) {
      const moved = augment(index)
      if (!moved) break
      plan.missing -= moved
    }
  }
  return plans
}
