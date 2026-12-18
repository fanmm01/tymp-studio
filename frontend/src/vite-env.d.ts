/// <reference types="vite/client" />

declare module 'onnxruntime-web/wasm' {
  const ort: Record<string, unknown>;
  export default ort;
}


