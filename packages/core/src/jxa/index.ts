// Executor
export {
  runJxa,
  runWithApp,
  runNativeScript,
  JxaExecutionError,
  MAX_OUTPUT_BYTES,
  type JxaExecutionErrorOptions,
  type JxaExecutorOptions,
  type JxaFailureKind,
  type RunNativeScriptOptions,
} from './executor.js'

// Native value codec (in-process wire <-> native conversion)
export {
  NATIVE_CODEC,
  NATIVE_DECODE_FUNCTION,
  NATIVE_ENCODE_FUNCTION,
  NATIVE_CODEC_ERROR_NAME,
  NATIVE_COLLECTION_CHANGED_ERROR_NAME,
  type NativeAddressing,
  type NativeCollectionAddressing,
  type NativePositionalAddressing,
  type NativeRootAddressing,
  type NativeCodec,
  type NativeCodecEnvironment,
  type NativeReferencePlans,
  type NativeReferenceTable,
  type NativeScript,
  type NativeFailure,
  type NativeOutcome,
} from './native-codec.js'

// Native executor (the macOS provider's implementation of the executor seam)
export {
  createNativeExecutor,
  type NativeExecutorOptions,
  type NativeRunOptions,
  type NativeTransport,
} from './native-executor.js'
export { buildNativeBody, type NativeBodyOptions } from './native-scripts.js'
