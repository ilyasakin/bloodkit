export class BloodkitWasm {
  constructor(instance) {
    this.e = instance.exports;
    if (typeof this.e.__wasm_call_ctors === 'function') {
      this.e.__wasm_call_ctors();
    }
    this.enc = new TextEncoder();
    this.dec = new TextDecoder();
  }

  static async load(wasmUrl = './bloodkit.wasm') {
    const res = await fetch(wasmUrl);
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new BloodkitWasm(instance);
  }

  run(request) {
    const reqBytes = this.enc.encode(JSON.stringify(request));
    const inPtr = this.e.blood_alloc(reqBytes.length, 16) >>> 0;
    let outCap = 256 * 1024;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      let n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        this.e.blood_free(outPtr, outCap);
        outCap = -n + 1024;
        outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
        new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
        n = Number(this.e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      const raw = this.dec.decode(new Uint8Array(this.e.memory.buffer, outPtr, n));
      return JSON.parse(raw);
    } finally {
      this.e.blood_free(inPtr, reqBytes.length);
      this.e.blood_free(outPtr, outCap);
    }
  }
}
