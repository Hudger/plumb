// A fresh instance isolates each pure application step, including a failed import.
export function engine(bytes) {
  const module = new WebAssembly.Module(bytes)
  const encode = new TextEncoder(), decode = new TextDecoder()
  return (data, entry = 'render') => {
    const input = encode.encode(JSON.stringify(data))
    if (input.length > 24 * 1024 * 1024) throw Error('Project metadata is too large.')
    const api = new WebAssembly.Instance(module).exports
    api.__wasm_call_ctors()
    const src = api.blood_alloc(input.length, 16)
    if (!src) throw Error('Not enough memory for this document.')
    new Uint8Array(api.memory.buffer, src, input.length).set(input)
    let capacity = Math.max(input.length * 2, 65536)
    while (capacity <= 64 * 1024 * 1024) {
      const dest = api.blood_alloc(capacity, 16)
      if (!dest) break
      const size = api[entry](src, input.length, dest, capacity)
      if (!size) throw Error('Check the document format and numeric fields.')
      if (size <= capacity) return JSON.parse(decode.decode(new Uint8Array(api.memory.buffer, dest, size)))
      capacity = size
    }
    throw Error('The result is too large to open.')
  }
}
