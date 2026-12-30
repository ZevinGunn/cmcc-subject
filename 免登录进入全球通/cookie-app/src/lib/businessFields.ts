export function text(value: unknown, fallback = ''): string {
  if (value === null || value === undefined || value === '') return fallback
  return String(value)
}

export function readPath(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = text(obj[key])
    if (value) return value
  }
  return ''
}

// 先检查当前对象的候选键，再按接口返回顺序深度优先查找。
export function readDeepString(value: unknown, keys: string[]): string {
  const seen = new Set<unknown>()
  const walk = (node: unknown): string => {
    if (!node || seen.has(node) || typeof node !== 'object') return ''
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item)
        if (found) return found
      }
      return ''
    }
    const direct = readPath(node as Record<string, unknown>, keys)
    if (direct) return direct
    for (const child of Object.values(node)) {
      const found = walk(child)
      if (found) return found
    }
    return ''
  }
  return walk(value)
}
