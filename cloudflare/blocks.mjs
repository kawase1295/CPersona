// Port of cpersona/blocks.py segment() for memories without node bounds.
// The source policy counts Unicode code points. Expose UTF-16 offsets to JS.
const maxChars = 739
const maxBlocks = 512
const pairs = new Map(Array.from('「『（(［[【《〈', (ch, i) => [ch, '」』）)］]】》〉'[i]]))

function protectedCuts(chars) {
  // Count only balanced bracket pairs. An unmatched opening must not
  // suppress all sentence boundaries after it.
  const delta = new Int32Array(chars.length + 1)
  const pending = []
  const closers = new Map([...pairs.values()].map((c) => [c, []]))
  for (const [i, ch] of chars.entries()) {
    const close = pairs.get(ch)
    if (close) {
      closers.get(close).push(pending.length)
      pending.push({ close, i })
    } else if (closers.get(ch)?.length) {
      const at = closers.get(ch).pop()
      while (pending.length > at + 1) closers.get(pending.pop().close).pop()
      delta[pending.pop().i + 1]++
      delta[i + 1]--
    }
  }
  // Fences protect their contents up to and including a closing line.
  let fenced = false
  for (let i = 0; i < chars.length;) {
    const start = i
    while (i < chars.length && chars[i] !== '\n') i++
    if (i < chars.length) i++
    if (/^[ \t]*```/.test(chars.slice(start, i).join(''))) {
      if (fenced) delta[i]--
      else delta[start + 1]++
      fenced = !fenced
    }
  }
  for (let i = 1; i < delta.length; i++) delta[i] += delta[i - 1]
  return delta
}

export function segment(text) {
  if (!text) return []
  const chars = Array.from(text)
  const protectedAt = protectedCuts(chars)
  let start = 0
  let spans = []
  function push(end) {
    if (end <= start) return
    spans.push([start, end])
    start = end
  }
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    if (
      i + 1 < chars.length &&
      (protectedAt[i + 1] || !(/[。．！？\n]/.test(ch) || (/[.!?]/.test(ch) && /\s/.test(chars[i + 1]))))
    )
      continue
    while (i + 1 - start > maxChars) {
      const limit = start + maxChars
      let cut = limit
      outer: for (const weak of [/[、，,;；:：]/, /\s/]) {
        for (let k = limit; k >= start + Math.floor(maxChars / 2); k--)
          if (weak.test(chars[k - 1])) {
            cut = k
            break outer
          }
      }
      push(cut)
    }
    push(i + 1)
  }
  // Fold blank spans into the following span, or the preceding one at EOF.
  const folded = []
  let blank
  for (let [a, b] of spans) {
    if (blank) {
      if (b - blank[0] <= maxChars) a = blank[0]
      else folded.push(blank)
      blank = undefined
    }
    if (chars.slice(a, b).join('').trim()) folded.push([a, b])
    else blank = [a, b]
  }
  if (blank) {
    const last = folded.at(-1)
    if (last && blank[1] - last[0] <= maxChars) last[1] = blank[1]
    else folded.push(blank)
  }
  spans = folded
  if (spans.length > maxBlocks) {
    for (let least = Math.ceil(chars.length / maxBlocks); ; least = Math.min(least * 2, maxChars)) {
      const merged = []
      for (const [a, b] of folded) {
        const prev = merged.at(-1)
        if (prev && a - prev[0] < least && b - prev[0] <= maxChars) prev[1] = b
        else merged.push([a, b])
      }
      spans = merged
      if (spans.length <= maxBlocks || least >= maxChars) break
    }
  }
  let offset = 0
  return spans.map(([a, b]) => {
    const value = chars.slice(a, b).join('')
    const start = offset
    offset += value.length
    return { start, text: value }
  })
}

// cpersona/reconstruct.py rank_blocks: equal values share one rank, then
// combine the lexical and vector order. Ties keep the earlier block.
function trigrams(text) {
  const chars = Array.from(text.toLowerCase())
  if (chars.length < 3) return new Set(chars.length ? [chars.join('')] : [])
  return new Set(chars.slice(2).map((_, i) => chars.slice(i, i + 3).join('')))
}
function votes(values) {
  const order = [...new Set(values)].sort((a, b) => b - a)
  const rank = new Map(order.map((v, i) => [v, 1 / (61 + i)]))
  return values.map((v) => rank.get(v))
}
export function bestStart(body, query, scores) {
  const spans = segment(body)
  if (spans.length < 2) return 0
  const grams = trigrams(query)
  const lexical = votes(spans.map((s) => [...trigrams(s.text)].filter((g) => grams.has(g)).length))
  const vector = votes(spans.map((_, i) => scores?.get(i) ?? -Infinity))
  let best = 0
  for (let i = 1; i < spans.length; i++) if (lexical[i] + vector[i] > lexical[best] + vector[best]) best = i
  return spans[best].start
}
