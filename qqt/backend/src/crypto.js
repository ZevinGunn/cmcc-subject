import CryptoJS from "crypto-js";
import { AES_KEY, LOUNGE_SM2_PUBLIC_KEY, SM2_PUBLIC_KEY } from "./config.js";
import { legacySm2Encrypt } from "./sm2Legacy.js";

export function encryptPhone(phone) {
  const payload = `${phone}:${Date.now()}`;
  return legacySm2Encrypt(payload, SM2_PUBLIC_KEY);
}

export function encryptLoungePhone(phone) {
  return legacySm2Encrypt(`${phone}:${Date.now()}`, LOUNGE_SM2_PUBLIC_KEY);
}

export function encryptWithAes(value, keyValue = AES_KEY) {
  const key = CryptoJS.enc.Utf8.parse(keyValue);
  const src = CryptoJS.enc.Utf8.parse(value);
  return CryptoJS.AES.encrypt(src, key, {
    mode: CryptoJS.mode.ECB,
    padding: CryptoJS.pad.Pkcs7,
  }).toString();
}

