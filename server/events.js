import { EventEmitter } from 'node:events';
// 'write'  -> a request changed data (backup journal flushes soon)
// 'upload' -> a proof-of-payment file was stored (copied, encrypted, to the backup store)
export const events = new EventEmitter();
