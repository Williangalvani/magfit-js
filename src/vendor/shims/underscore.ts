// The two underscore functions mavlink.js uses, with the same semantics for
// arrays, array-likes (Buffer) and objects
type Collection = ArrayLike<unknown> | Record<string, unknown> | null | undefined
type Iteratee = (value: unknown, key: number | string, list: Collection) => void

function each(list: Collection, iteratee: Iteratee, context?: unknown): Collection {
  const fn = context === undefined ? iteratee : iteratee.bind(context)
  if (typeof list?.length === 'number') {
    const array = list as ArrayLike<unknown>
    for (let i = 0; i < array.length; i += 1) {
      fn(array[i], i, list)
    }
  } else if (list) {
    const object = list as Record<string, unknown>
    Object.keys(object).forEach((key) => fn(object[key], key, list))
  }
  return list
}

function has(object: unknown, key: string): boolean {
  return object != null && Object.prototype.hasOwnProperty.call(object, key)
}

export default { each, has }
