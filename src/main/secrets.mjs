import { safeStorage } from 'electron';

const PREFIX = 'enc:v1:';

export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

export function isSecretStorageAvailable() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

export function encryptSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (isEncryptedSecret(text)) return text;
  if (!isSecretStorageAvailable()) {
    throw new Error('Windows 安全存储不可用，不能保存 API Key');
  }
  return `${PREFIX}${safeStorage.encryptString(text).toString('base64')}`;
}

export function decryptSecret(value) {
  const text = String(value || '');
  if (!text) return '';
  if (!isEncryptedSecret(text)) return text;
  if (!isSecretStorageAvailable()) {
    throw new Error('Windows 安全存储不可用，无法读取已保存的 API Key');
  }
  try {
    return safeStorage.decryptString(Buffer.from(text.slice(PREFIX.length), 'base64'));
  } catch {
    throw new Error('已保存的 API Key 无法解密，请重新填写');
  }
}
