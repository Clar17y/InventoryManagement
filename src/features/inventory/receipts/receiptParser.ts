export interface ReceiptLine {
  original: string
  label: string
  quantity: number
  totalPence: number
  uncertain: boolean
}

export interface Receipt {
  lines: ReceiptLine[]
  ignored: string[]
  totalPence: number | null
  conflictingTotals: boolean
  adjustments: boolean
}

const totalLabel = /^(?:grand total|total(?: to pay| due| paid| amount| incl\.? vat)?|balance due|amount due|to pay)\s*:?\s*$/i
const adjustment = /\b(?:discounts?|reductions?|reduced by|coupons?|vouchers?|savings?|saved|offers?|promotions?|promo|multibuy|refunds?|returns?|money off|clubcard price)\b|% *off|[-−–—]\s*(?:£|\d)|£\s*[-−]|\d\s*[-−]$|\(\s*£?\d+\.?\d*\s*\)$/i
const nonItem = /\b(?:sub\s*total|total\w*|vat|v\.a\.t|tax|tender\w*|visa|master\s*card|maestro|amex|debit|credit|cash|cashback|change|payments?|paid|balance|contactless|paypal|apple pay|google pay|points|loyalty|rounding|receipt|amount due)\b|\d{1,4}[/.:]\d{1,2}[/.:]\d{1,4}|\d{1,2}:\d{2}/i
// "Birthday card" and "Date & walnut cake" are products, unlike a card tender or a timestamp.
const tillLabel = /^(?:(?:gift\s*)?card|(?:\d+\s+)?items?|time|date)\s*:?\s*$/i
// Only interpret a colon as a decimal mark next to a currency sign, never in a time.
const unclearPrice = /(?:^|\s)(£\s*\d{1,8}[:,]|\d{1,8},)\d{2}(?:\s*[ABZ*])?$/i

// A price needs a decimal point or an explicit currency marker. Never read a
// bare product code or a pack count as a price.
function takePrice(text: string) {
  const match = /(?:^|\s)(?:(?:£|GBP)\s*(\d{1,8}(?:\.\d{2})?)|(\d{1,8}\.\d{2}|\.\d{2})(?:\s*GBP)?|(\d{1,10})p)(?:\s*[ABZ*])?$/i.exec(text)
  if (!match) return null
  const pence = match[3] ? Number(match[3]) : Math.round(Number(match[1] ?? match[2]) * 100)
  return { pence, rest: text.slice(0, match.index).trim() }
}

function normalise(line: string) {
  return line.replace(/(\S)£/g, '$1 £').replace(/\s+/g, ' ')
    .replace(/(\d)\s*([x×@])(?=\d*\.\d{2}\b|\d+p\b)/gi, '$1 $2 ')
}

// Some tills put only the quantity and unit price (and sometimes a
// repeated total) below the product. Never consume another named item.
function parseDetail(line: string) {
  const last = takePrice(line)
  const unit = last && takePrice(last.rest)
  const match = /^(\d{1,7})\s*(?:xx|[x×@])$/i.exec(unit?.rest ?? last?.rest ?? line)
  if (!match || !Number(match[1])) return null
  return { quantity: Number(match[1]), unit: (unit ?? last)?.pence, total: unit ? last?.pence : undefined }
}

function parseItem(text: string, original: string, detail: ReturnType<typeof parseDetail>): ReceiptLine | null {
  const last = takePrice(text)
  const previous = last && takePrice(last.rest)
  const name = previous?.rest ?? last?.rest ?? text
  const suffix = /^(.+?)\s+(\d{1,7})\s*(?:xx|[x×@])$/i.exec(name)
  const product = suffix?.[1] ?? name
  // OCR can double a standalone x. Keep sizes like XXL and pack dimensions intact.
  const prefix = /^(\d{1,7})\s*(?:xx\s+|x(?!x)\s*|×\s*)(.+)$/i.exec(product)
  const packSize = /^\d+(?:\.\d+)?\s*(?:ml|cl|l|g|kg|oz|pack|pk)\b/i
  const hasPrefix = prefix && !packSize.test(prefix[2]!)
  const label = hasPrefix ? prefix[2]! : product
  if (!/[a-z]/i.test(label) || label.length > 200 || /[£@]|(?:^|\s)\d+\s*(?:xx|[x×])$/i.test(label)) return null
  const quantity = hasPrefix ? Number(prefix[1]) : suffix ? Number(suffix[2]) : detail?.quantity ?? 1
  if (!quantity) return null

  // Prefer a printed total. A lone price is a unit price only after a
  // trailing multiplier ("PRODUCT 2 x PRICE") or on the detail line.
  const unitOnly = suffix && !previous ? last : null
  const unit = previous?.pence ?? unitOnly?.pence ?? detail?.unit
  const printed = unitOnly ? detail?.total : last?.pence ?? detail?.total
  const totalPence = printed ?? (unit !== undefined ? unit * quantity : undefined)
  if (totalPence === undefined) return null

  // A bare leading number could be a count, a till code or part of the name.
  // Keep the original label and require a check even if the money adds up.
  const ambiguousCount = !prefix && !suffix && !detail && /^\d+\s+/.test(product)
  const uncertain = ambiguousCount || (hasPrefix && unit === undefined)
    || (previous && !hasPrefix && !suffix && !detail)
    || (suffix && Number(suffix[2]) !== quantity)
    || (unit !== undefined && unit * quantity !== totalPence)
    || (detail && (detail.quantity !== quantity || detail.unit === undefined || detail.unit !== unit))
    || (detail?.total !== undefined && detail.total !== totalPence)
  return { original, label, quantity, totalPence, uncertain: Boolean(uncertain) }
}

export function parseReceipt(text: string): Receipt {
  const raw = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const result: Receipt = { lines: [], ignored: [], totalPence: null, conflictingTotals: false, adjustments: false }
  const totals = new Set<number>()
  for (let i = 0; i < raw.length; i++) {
    const original = raw[i]!
    const rawLine = normalise(original)
    const unclear = unclearPrice.test(rawLine)
    const line = unclear ? rawLine.replace(/[:,](?=\d{2}(?:\s*[ABZ*])?$)/i, '.') : rawLine
    const price = takePrice(line)
    if (price && totalLabel.test(price.rest)) {
      if (unclear) result.ignored.push(original)
      else totals.add(price.pence)
      continue
    }
    if (adjustment.test(line) || nonItem.test(line) || (price && tillLabel.test(price.rest))) {
      result.adjustments ||= adjustment.test(line)
      result.ignored.push(original)
      continue
    }

    const next = raw[i + 1]
    const detail = next && /^\d/.test(next) ? parseDetail(normalise(next)) : null
    const item = parseItem(line, detail ? original + '\n' + next : original, detail)
    if (item) {
      item.uncertain ||= unclear
      result.lines.push(item)
      if (detail) i++
    } else result.ignored.push(original)
  }
  result.conflictingTotals = totals.size > 1
  if (totals.size === 1) result.totalPence = [...totals][0]!
  return result
}
