import { getReceivedFileRecord } from '../../core/binaryStore';
import type { RuntimeMessage } from '../../core/types';

browser.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.type !== 'OFFSCREEN_CREATE_BLOB_URL' || !message.fileId) {
    return false;
  }
  return getReceivedFileRecord(message.fileId).then((record) => {
    if (!record) return null;
    const url = URL.createObjectURL(record.blob);
    // Keep the object URL alive long enough for Chrome downloads to finish streaming it.
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
    return { url };
  });
});
